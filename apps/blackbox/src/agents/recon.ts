import { getToolAllowlist } from '../adapters/pi/permissions.js';
import { HEADLESS } from '../adapters/pi/playwright-cli-config.js';
import { buildScoutTool, ScoutUsage } from '../adapters/pi/tools/scout-launcher.js';
import type { AgentMetrics, Authentication, Credentials, ReconOutput } from '../types/index.js';
import { AGENT_TIMEOUT_LONG_MS, loadModule, loadPrompt } from '../utils/agent-common.js';
import { runAgentWithStructuredOutputPi } from '../utils/agent-pi.js';
import {
  buildLoginInstructions,
  buildReconCredentialsConstraint,
  buildReconCredentialsSection,
  buildReconCredentialsSelfCheck,
  buildScopeExceptionStrings,
  hasTotpCredentials,
} from '../utils/credentials.js';
import { pipelineLog } from '../utils/pipeline-logger.js';
import { RECON_OUTPUT_SCHEMA } from '../utils/schemas.js';

interface ReconBuildPromptOptions {
  credentials?: Credentials | Credentials[] | null | undefined;
  focus?: string | undefined;
  avoid?: string | undefined;
  rulesOfEngagement?: string | undefined;
  cwd?: string | undefined;
  totpEnabled?: boolean | undefined;
  authentication?: Authentication | null | undefined;
  promptsDir?: string | undefined;
}

interface ReconRunOptions extends ReconBuildPromptOptions {
  proxyPort?: number | undefined;
  headless?: boolean | undefined;
  hasTotpEnabled?: boolean | undefined;
  model?: string | undefined;
  abortController?: AbortController | undefined;
  credentialLabels?: string[] | undefined;
  workspacePath?: string | undefined;
}

/**
 * Builds the fully-interpolated recon prompt without executing the agent.
 * @param {string} url - Target application URL
 * @param {Object} options
 * @param {Object|Array} [options.credentials] - Auth credentials to use
 * @param {string} [options.focus] - Testing focus areas
 * @param {string} [options.avoid] - Areas to avoid
 * @param {string} [options.cwd] - Working directory for the agent (workspace)
 * @param {boolean} [options.totpEnabled] - Whether TOTP is enabled (pre-computed by run())
 * @returns {string} The fully-interpolated prompt
 */
export function buildPrompt(url: string, options: ReconBuildPromptOptions = {}): string {
  const { credentials, focus, avoid, rulesOfEngagement, totpEnabled = false, authentication } = options;

  // Build credential-conditional sections
  const credentialsSection: string = buildReconCredentialsSection(credentials);
  const credentialsConstraint: string = buildReconCredentialsConstraint(credentials);
  const credentialsSelfCheck: string = buildReconCredentialsSelfCheck(credentials);

  // Load 2FA module conditionally (totpEnabled is pre-computed by run())
  const twoFaSection: string = totpEnabled ? loadModule('2fa-instructions') : '';

  // Build login instructions from authentication config (empty string if not configured)
  const loginInstructions: string = buildLoginInstructions(authentication, credentials);

  // Build optional sections
  let focusSection = '';
  if (focus) {
    focusSection = `## Testing Focus — Endpoints & Paths

Prioritize exploring these specific endpoints, URL paths, domains, or HTTP methods during reconnaissance:

${focus}

Ensure these areas are thoroughly documented in your observations output.

`;
  }

  let avoidSection = '';
  if (avoid) {
    avoidSection = `## Out-of-Scope Targets — CRITICAL

**DO NOT** interact with, navigate to, or make requests to the following endpoints, paths, domains, or methods:

${avoid}

Skip these entirely during exploration. Any overlap is a scope violation.

`;
  }

  // Compute SSO scope exception strings
  const { ssoException, ssoExceptionNote } = buildScopeExceptionStrings(authentication);

  const rulesOfEngagementSection: string = rulesOfEngagement
    ? loadModule('rules-of-engagement', { rulesOfEngagement })
    : '';

  return loadPrompt(
    'recon',
    {
      url,
      credentialsSection,
      credentialsConstraint,
      credentialsSelfCheck,
      focusSection,
      avoidSection,
      rulesOfEngagementSection,
      scopeSection: loadModule('scope-enforcement', { url, ssoException, ssoExceptionNote }),
      twoFaSection,
      loginInstructions,
    },
    options.promptsDir,
  );
}

async function runPi(url: string, options: ReconRunOptions): Promise<ReconRunResult> {
  const { proxyPort, headless = HEADLESS, cwd, hasTotpEnabled } = options;
  const totpEnabled: boolean = hasTotpEnabled ?? hasTotpCredentials(options.credentials);
  const prompt: string = buildPrompt(url, { ...options, totpEnabled });

  const scoutUsage = new ScoutUsage();
  const scoutTool = buildScoutTool({
    targetUrl: url,
    proxyPort,
    headless,
    totpEnabled,
    parentAbortSignal: options.abortController?.signal,
    credentialLabels: options.credentialLabels,
    workspacePath: options.workspacePath,
    avoid: options.avoid,
    rulesOfEngagement: options.rulesOfEngagement,
    promptsDir: options.promptsDir,
    usage: scoutUsage,
  });

  const toolNames = getToolAllowlist('reconAgent', ['scout', 'submit_result']);

  const { result, metrics } = await runAgentWithStructuredOutputPi<ReconOutput>(prompt, RECON_OUTPUT_SCHEMA, {
    agentName: 'recon',
    cwd,
    customTools: [scoutTool],
    toolAllowlist: toolNames,
    noExtensions: true,
    timeoutMs: AGENT_TIMEOUT_LONG_MS,
    abortController: options.abortController,
    promptsDir: options.promptsDir,
  });

  return { reconOutput: result, metrics, scoutMetrics: scoutUsage.toAgentMetrics() };
}

export interface ReconRunResult {
  reconOutput: ReconOutput;
  metrics: AgentMetrics;
  scoutMetrics: AgentMetrics | null;
}

export async function run(url: string, options: ReconRunOptions = {}): Promise<ReconRunResult> {
  pipelineLog.info('Recon: Starting application exploration');

  const result = await runPi(url, options);
  pipelineLog.info('Recon agent completed exploration');
  return result;
}
