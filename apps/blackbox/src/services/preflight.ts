/**
 * Preflight checks: cheap, deterministic checks that run before any agent, so a scan that cannot
 * work fails in seconds with a clear cause instead of partway through.
 *
 * 1. Credentials: the model resolves, a credential is set, and one minimal request to the run's own
 *    model succeeds.
 * 2. Target: the URL parses, resolves, is not link-local (cloud metadata) and answers over HTTP.
 */

import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net, { type LookupFunction } from 'node:net';
import os from 'node:os';
import { type AssistantMessage, isRetryableAssistantError } from '@earendil-works/pi-ai';
import {
  type AgentSession,
  createAgentSession,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { PiMetricsCollector } from '../adapters/pi/metrics.js';
import {
  ModelResolutionError,
  type ModelSelection,
  modelsConfigPath,
  piAuthPresent,
  resolveModelSelection,
  resolveModelSpec,
  resolveProviderCredentials,
} from '../adapters/pi/model-resolver.js';
import { isProviderBilling } from '../shared/billing.js';
import { pipelineLog } from '../utils/pipeline-logger.js';

const TARGET_URL_TIMEOUT_MS = 10_000;
const SERVER_ERROR_STATUS = 500;
const FAILURE_DETAIL_LIMIT = 300;

/** Why a preflight check failed; each maps to a failure type the CLI renders. */
export type PreflightFailureCode =
  | 'authentication'
  | 'billing'
  | 'infrastructure'
  | 'model_config_invalid'
  | 'model_not_found'
  | 'target_unreachable';

export class PreflightError extends Error {
  readonly code: PreflightFailureCode;
  readonly retryable: boolean;

  constructor(code: PreflightFailureCode, message: string, retryable = false) {
    super(message);
    this.name = 'PreflightError';
    this.code = code;
    this.retryable = retryable;
  }
}

// === Credential Check ===

/** Credential variables a curated provider reads, for "credential missing" messages. */
const PROVIDER_CREDENTIAL_HINT: Readonly<Record<string, string>> = {
  anthropic: 'ANTHROPIC_API_KEY (or CLAUDE_CODE_OAUTH_TOKEN)',
  openai: 'OPENAI_API_KEY',
  xai: 'XAI_API_KEY',
  'amazon-bedrock': 'AWS_BEARER_TOKEN_BEDROCK and AWS_REGION',
};

/** Which variable to set when a provider's credential is missing. */
function credentialHint(providerId: string): string {
  return PROVIDER_CREDENTIAL_HINT[providerId] ?? 'SHANNON_AI_API_KEY';
}

/** Human-readable label for which credential path the run is using. */
function describeAuth(providerId: string, baseUrl: string | undefined): string {
  if (baseUrl) return `custom endpoint (${baseUrl})`;
  if (piAuthPresent()) return `${providerId} credentials from pi auth.json`;
  if (providerId === 'amazon-bedrock') return 'Bedrock bearer token';
  return `${providerId} API key`;
}

/** Fails when the provider has no credential to use. A mounted pi auth.json is checked by the probe instead. */
function requireCredentialPresent(providerId: string, apiKey: string | undefined): void {
  if (piAuthPresent()) return;

  const isBedrock = providerId === 'amazon-bedrock';
  const missingBedrockVars = isBedrock
    ? ['AWS_REGION', 'AWS_BEARER_TOKEN_BEDROCK'].filter((name) => !process.env[name])
    : [];
  const missingApiKey = !isBedrock && !apiKey;
  if (missingBedrockVars.length > 0 || missingApiKey) {
    throw new PreflightError(
      'authentication',
      `No credentials found for provider "${providerId}". Set ${credentialHint(providerId)} in .env.`,
    );
  }
}

/** Resolves the run's model, failing with the model setup's own cause. */
async function resolveRunModel(): Promise<ModelSelection> {
  const modelsConfig = modelsConfigPath();
  if (modelsConfig) {
    pipelineLog.info(`Model config: ${modelsConfig}`);
  }
  try {
    return await resolveModelSelection();
  } catch (error) {
    if (error instanceof ModelResolutionError) {
      throw new PreflightError(error.code, error.message);
    }
    throw error;
  }
}

/** The failure for a probe the provider answered with an error. */
function probeTurnFailure(turn: AssistantMessage, authType: string): PreflightError {
  const detail = (turn.errorMessage ?? 'the provider returned an error').slice(0, FAILURE_DETAIL_LIMIT);
  const message = `${authType} validation failed: ${detail}`;
  if (isProviderBilling(detail)) {
    return new PreflightError('billing', message);
  }
  // Load, throttling and transport faults are transient; anything else on a one-word prompt is the
  // credential or the account's access to the model.
  if (isRetryableAssistantError(turn)) {
    return new PreflightError('infrastructure', message, true);
  }
  return new PreflightError('authentication', message);
}

/**
 * One minimal request to the run's own model, so a credential the account cannot use fails here.
 * Returns the probe's own cost, so the run accounts for the tokens it spends.
 */
async function probeCredential(selection: ModelSelection, authType: string): Promise<{ costUsd: number }> {
  let failedTurn: AssistantMessage | undefined;
  let session: (AgentSession & { getSessionStats?: () => { cost?: number } | undefined }) | undefined;
  const metrics = new PiMetricsCollector();
  try {
    ({ session } = await createAgentSession({
      cwd: os.tmpdir(),
      model: selection.model,
      noTools: 'all',
      modelRuntime: selection.modelRuntime,
      sessionManager: SessionManager.inMemory(),
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
    }));
    session.subscribe((event) => {
      metrics.handleEvent(event);
      if (event.type === 'turn_end' && event.message.role === 'assistant' && event.message.stopReason === 'error') {
        failedTurn = event.message;
      }
    });
    await session.prompt('hi');
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, FAILURE_DETAIL_LIMIT);
    const message = `${authType} validation failed: ${detail}`;
    if (isProviderBilling(detail)) {
      throw new PreflightError('billing', message);
    }
    throw new PreflightError('infrastructure', message, true);
  } finally {
    try {
      metrics.applyCostFallback(session?.getSessionStats?.()?.cost);
    } catch {
      // The event totals stand when session stats are unavailable.
    }
    session?.dispose();
  }

  if (failedTurn) {
    throw probeTurnFailure(failedTurn, authType);
  }
  return { costUsd: metrics.cost };
}

/**
 * Checks the run's model and credential: resolution, presence, then one real request. Returns the
 * probe's cost so the run accounts for it.
 */
export async function checkCredentials(): Promise<{ costUsd: number }> {
  // 1. Parse SHANNON_AI_MODEL. A malformed spec fails before any network call.
  let providerId: string;
  let modelId: string;
  try {
    ({ providerId, modelId } = resolveModelSpec());
  } catch (error) {
    throw new PreflightError('model_not_found', error instanceof Error ? error.message : String(error));
  }
  pipelineLog.info(`Model: ${providerId}:${modelId}`);

  // 2. A credential must be set for the provider.
  const credentials = resolveProviderCredentials(providerId);
  requireCredentialPresent(providerId, credentials.apiKey);

  // 3. The model config and the model id must resolve.
  const selection = await resolveRunModel();

  // 4. One real request over the same endpoint and auth path the scan will use.
  const authType = describeAuth(providerId, credentials.baseUrl);
  pipelineLog.info(`Validating ${authType}...`);
  const probe = await probeCredential(selection, authType);
  pipelineLog.info(`${authType} OK`);
  return probe;
}

// === Target Check ===

// 169.254.0.0/16 hosts the cloud metadata service. Private ranges and loopback stay allowed, since
// scanning local targets is a supported use.
const metadataBlockList = new net.BlockList();
metadataBlockList.addSubnet('169.254.0.0', 16, 'ipv4');

function isBlockedAddress(address: string): boolean {
  switch (net.isIP(address)) {
    case 4:
      return metadataBlockList.check(address, 'ipv4');
    case 6:
      return metadataBlockList.check(address, 'ipv6');
    default:
      return false;
  }
}

function isLoopbackAddress(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '0.0.0.0';
}

/** DNS lookup pinned to already-checked addresses, so the socket cannot be re-pointed afterwards (DNS rebinding). */
function pinnedLookup(addresses: LookupAddress[]): LookupFunction {
  return (hostname, options, callback) => {
    const matching = options.family ? addresses.filter((entry) => entry.family === options.family) : addresses;
    const pool = matching.length > 0 ? matching : addresses;
    if (options.all) {
      callback(null, pool);
      return;
    }
    const first = pool[0];
    if (!first) {
      callback(new Error(`no resolved address for ${hostname}`), '', 0);
      return;
    }
    callback(null, first.address, first.family);
  };
}

/** HTTP request with TLS verification off: this checks that the target answers, not its certificate. */
function httpStatus(url: URL, method: 'HEAD' | 'GET', timeoutMs: number, addresses: LookupAddress[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      url,
      {
        method,
        timeout: timeoutMs,
        lookup: pinnedLookup(addresses),
        ...(isHttps && { rejectUnauthorized: false }),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Connection timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Checks the target answers from inside the worker container. A server error counts as down, as the
 * mid-run liveness check counts it.
 */
export async function checkTarget(targetUrl: string, timeoutMs = TARGET_URL_TIMEOUT_MS): Promise<void> {
  pipelineLog.info('Checking target URL reachability...');

  // 1. Parse the URL.
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    throw new PreflightError('target_unreachable', `Invalid target URL: ${targetUrl}`);
  }

  // 2. Resolve every address once; the request below connects only to these.
  const hostname = url.hostname;
  let addresses: LookupAddress[];
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new PreflightError(
      'target_unreachable',
      `Target URL ${targetUrl} is not reachable. Verify the URL is correct and the site is up.`,
    );
  }

  // 3. Refuse the link-local metadata range.
  const blocked = addresses.find((entry) => isBlockedAddress(entry.address));
  if (blocked) {
    throw new PreflightError(
      'target_unreachable',
      `Target URL ${targetUrl} resolves to ${blocked.address}, a link-local address (169.254.0.0/16). ` +
        'This range hosts the cloud instance metadata service and cannot be scanned.',
    );
  }

  // 4. HTTP request over the pinned addresses; GET is retried since some servers fail only on HEAD.
  let status: number;
  try {
    status = await httpStatus(url, 'HEAD', timeoutMs, addresses);
    if (status >= SERVER_ERROR_STATUS) {
      status = await httpStatus(url, 'GET', timeoutMs, addresses);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const resolvesToLoopback = addresses.some((entry) => isLoopbackAddress(entry.address));
    if (resolvesToLoopback) {
      const suggestion = targetUrl.replace(hostname, 'host.docker.internal');
      throw new PreflightError(
        'target_unreachable',
        `Target URL ${targetUrl} resolves to a loopback address and is not reachable. ` +
          `For local services, use host.docker.internal instead of ${hostname} (e.g., ${suggestion})`,
      );
    }
    throw new PreflightError('target_unreachable', `Target URL ${targetUrl} is not reachable: ${detail}`);
  }
  if (status >= SERVER_ERROR_STATUS) {
    throw new PreflightError(
      'target_unreachable',
      `Target URL ${targetUrl} answered with HTTP ${status}. Verify the site is up and serving.`,
    );
  }

  pipelineLog.info('Target URL OK');
}
