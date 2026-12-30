import { join } from 'node:path';
import { closePlaywrightSession, writePlaywrightCliConfig } from '../adapters/pi/playwright-cli-config.js';
import { buildTotpTool } from '../adapters/pi/tools/blackbox-helper.js';
import type {
  AgentMetrics,
  Authentication,
  Credentials,
  ExploreOutput,
  HypothesisDispatch,
  MemoryOutcome,
} from '../types/index.js';
import { AGENT_TIMEOUT_LONG_MS, loadModule, loadPrompt } from '../utils/agent-common.js';
import { runAgentWithStructuredOutputPi } from '../utils/agent-pi.js';
import {
  buildExploreCredentialsSection,
  buildLoginInstructions,
  buildScopeExceptionStrings,
  describeCredentialIdentity,
  hasTotpCredentials,
  resolveCredentialByLabel,
  totpToolLine,
} from '../utils/credentials.js';
import { pipelineLog } from '../utils/pipeline-logger.js';
import { EXPLORE_OUTPUT_SCHEMA } from '../utils/schemas.js';

interface ExploreBuildPromptOptions {
  credentials?: Credentials | Credentials[] | null | undefined;
  avoid?: string | undefined;
  rulesOfEngagement?: string | undefined;
  totpEnabled?: boolean | undefined;
  authentication?: Authentication | null | undefined;
  authProfileDir?: string | undefined;
  dispatchedCredentialLabel?: string | undefined;
  promptsDir?: string | undefined;
}

interface ExploreRunOptions extends ExploreBuildPromptOptions {
  cwd?: string | undefined;
  hasTotpEnabled?: boolean | undefined;
  model?: string | undefined;
  abortController?: AbortController | undefined;
}

/**
 * Builds the fully-interpolated explore prompt without executing the agent.
 * @param {Object} request - The explore request from the strategy agent
 * @param {string} url - Target URL
 * @param {Object} options
 * @param {Object|Array} [options.credentials] - Auth credentials
 * @param {string} [options.avoid] - Areas to avoid
 * @param {boolean} [options.totpEnabled] - Whether TOTP is enabled (pre-computed by run())
 * @returns {string} The fully-interpolated prompt
 */
export function buildPrompt(request: HypothesisDispatch, url: string, options: ExploreBuildPromptOptions = {}): string {
  const {
    credentials,
    avoid,
    rulesOfEngagement,
    totpEnabled = false,
    authentication,
    authProfileDir,
    dispatchedCredentialLabel,
  } = options;
  const credentialsSection: string = buildExploreCredentialsSection(credentials);

  // Session-check section when using persistent browser profile with a real credential
  let sessionCheckSection = '';
  if (authProfileDir && dispatchedCredentialLabel && dispatchedCredentialLabel !== 'unauthenticated') {
    const dispatchedCred = resolveCredentialByLabel(credentials, dispatchedCredentialLabel);
    const expectedIdentity = describeCredentialIdentity(dispatchedCred, dispatchedCredentialLabel);
    sessionCheckSection = loadModule('session-check', { expectedIdentity, url });
  }

  // Load 2FA module conditionally (totpEnabled is pre-computed by run())
  const twoFaSection: string = totpEnabled ? loadModule('2fa-instructions') : '';

  // Build login instructions from authentication config
  const loginInstructions: string = buildLoginInstructions(authentication, credentials);

  // Build optional avoid section
  let avoidSection = '';
  if (avoid) {
    avoidSection = `## Out-of-Scope Targets — CRITICAL

**DO NOT** navigate to or send requests to the following endpoints, paths, domains, or methods:

${avoid}

If your assigned exploration target overlaps with these, terminate immediately and report the target is out of scope.

`;
  }

  // Compute SSO scope exception strings
  const { ssoException, ssoExceptionNote } = buildScopeExceptionStrings(authentication);

  const rulesOfEngagementSection: string = rulesOfEngagement
    ? loadModule('rules-of-engagement', { rulesOfEngagement })
    : '';

  const prompt: string = loadPrompt(
    'explore',
    {
      url,
      target: request.target,
      description: request.description,
      context: request.context || '',
      credentialsSection,
      avoidSection,
      rulesOfEngagementSection,
      sessionCheckSection,
      scopeSection: loadModule('scope-enforcement', { url, ssoException, ssoExceptionNote }),
      twoFaSection,
      totpToolLine: totpToolLine(totpEnabled),
      loginInstructions,
      playwrightSessionSection: loadModule('playwright-session', { playwrightSession: 'explore' }),
    },
    options.promptsDir,
  );

  return prompt;
}

async function runPi(
  request: HypothesisDispatch,
  url: string,
  options: ExploreRunOptions,
): Promise<{ result: MemoryOutcome; metrics: AgentMetrics }> {
  const { cwd, hasTotpEnabled } = options;
  const totpEnabled: boolean = hasTotpEnabled ?? hasTotpCredentials(options.credentials);
  const prompt: string = buildPrompt(request, url, { ...options, totpEnabled });

  const agentCwd = join(cwd ?? process.cwd(), '.pw', 'explore');
  writePlaywrightCliConfig(agentCwd, {
    agentName: 'explore',
    authProfileDir: options.authProfileDir,
  });
  const customTools = totpEnabled ? [buildTotpTool()] : [];

  try {
    const { result: data, metrics } = await runAgentWithStructuredOutputPi<ExploreOutput>(
      prompt,
      EXPLORE_OUTPUT_SCHEMA,
      {
        agentName: 'explore',
        cwd: agentCwd,
        enableBrowser: true,
        customTools,
        timeoutMs: AGENT_TIMEOUT_LONG_MS,
        abortController: options.abortController,
        promptsDir: options.promptsDir,
      },
    );

    return {
      result: {
        verdict: 'confirmed',
        details: data.findings,
        ...data,
        useful_data: data.relevant_data || [],
      },
      metrics,
    };
  } finally {
    await closePlaywrightSession('explore', agentCwd);
  }
}

export async function run(
  request: HypothesisDispatch,
  url: string,
  options: ExploreRunOptions = {},
): Promise<{ result: MemoryOutcome; metrics: AgentMetrics }> {
  pipelineLog.info(`Explore Agent: Investigating ${request.target}`);
  return runPi(request, url, options);
}
