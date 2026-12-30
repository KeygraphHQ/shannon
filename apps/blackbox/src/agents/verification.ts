import { join } from 'node:path';
import { closePlaywrightSession, writePlaywrightCliConfig } from '../adapters/pi/playwright-cli-config.js';
import { buildTotpTool } from '../adapters/pi/tools/blackbox-helper.js';
import type {
  AgentMetrics,
  Authentication,
  Credentials,
  HypothesisDispatch,
  VerificationOutput,
} from '../types/index.js';
import { AGENT_TIMEOUT_VERIFICATION_MS, loadModule, loadPrompt } from '../utils/agent-common.js';
import { runAgentWithStructuredOutputPi } from '../utils/agent-pi.js';
import {
  buildLoginInstructions,
  buildScopeExceptionStrings,
  buildVerificationCredentialsSection,
  describeCredentialIdentity,
  hasTotpCredentials,
  resolveCredentialByLabel,
  totpToolLine,
} from '../utils/credentials.js';
import { pipelineLog } from '../utils/pipeline-logger.js';
import { VERIFICATION_OUTPUT_SCHEMA } from '../utils/schemas.js';

interface VerificationBuildPromptOptions {
  credentials?: Credentials | Credentials[] | null | undefined;
  avoid?: string | undefined;
  rulesOfEngagement?: string | undefined;
  totpEnabled?: boolean | undefined;
  authentication?: Authentication | null | undefined;
  authProfileDir?: string | undefined;
  dispatchedCredentialLabel?: string | undefined;
  promptsDir?: string | undefined;
}

interface VerificationRunOptions extends VerificationBuildPromptOptions {
  cwd?: string | undefined;
  hasTotpEnabled?: boolean | undefined;
  model?: string | undefined;
  abortController?: AbortController | undefined;
}

/**
 * Builds the fully-interpolated verification prompt without executing the agent.
 * @param {Object} hypothesis - The hypothesis from the strategy agent
 * @param {string} url - Target URL
 * @param {Object} options
 * @param {Object|Array} [options.credentials] - Auth credentials
 * @param {string} [options.avoid] - Areas to avoid
 * @param {boolean} [options.totpEnabled] - Whether TOTP is enabled (pre-computed by run())
 * @returns {string} The fully-interpolated prompt
 */
export function buildPrompt(
  hypothesis: HypothesisDispatch,
  url: string,
  options: VerificationBuildPromptOptions = {},
): string {
  const {
    credentials,
    avoid,
    rulesOfEngagement,
    totpEnabled = false,
    authentication,
    authProfileDir,
    dispatchedCredentialLabel,
  } = options;
  const credentialsSection: string = buildVerificationCredentialsSection(credentials);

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

**DO NOT** send requests to or test the following endpoints, paths, domains, or methods:

${avoid}

If your assigned hypothesis overlaps with these, terminate immediately and report the target is out of scope.

`;
  }

  // Compute SSO scope exception strings
  const { ssoException, ssoExceptionNote } = buildScopeExceptionStrings(authentication);

  const rulesOfEngagementSection: string = rulesOfEngagement
    ? loadModule('rules-of-engagement', { rulesOfEngagement })
    : '';

  const prompt: string = loadPrompt(
    'verification',
    {
      url,
      target: hypothesis.target,
      description: hypothesis.description,
      context: hypothesis.context ?? '',
      category: hypothesis.category || 'Unknown',
      credentialsSection,
      avoidSection,
      rulesOfEngagementSection,
      sessionCheckSection,
      scopeSection: loadModule('scope-enforcement', { url, ssoException, ssoExceptionNote }),
      twoFaSection,
      totpToolLine: totpToolLine(totpEnabled),
      loginInstructions,
      playwrightSessionSection: loadModule('playwright-session', { playwrightSession: 'verification' }),
    },
    options.promptsDir,
  );

  return prompt;
}

async function runPi(
  hypothesis: HypothesisDispatch,
  url: string,
  options: VerificationRunOptions,
): Promise<{ result: VerificationOutput; metrics: AgentMetrics }> {
  const { cwd, hasTotpEnabled } = options;
  const totpEnabled: boolean = hasTotpEnabled ?? hasTotpCredentials(options.credentials);
  const prompt: string = buildPrompt(hypothesis, url, { ...options, totpEnabled });

  const agentCwd = join(cwd ?? process.cwd(), '.pw', 'verification');
  writePlaywrightCliConfig(agentCwd, {
    agentName: 'verification',
    authProfileDir: options.authProfileDir,
  });
  const customTools = totpEnabled ? [buildTotpTool()] : [];

  try {
    const { result, metrics } = await runAgentWithStructuredOutputPi<VerificationOutput>(
      prompt,
      VERIFICATION_OUTPUT_SCHEMA,
      {
        agentName: 'verification',
        cwd: agentCwd,
        enableBrowser: true,
        customTools,
        timeoutMs: AGENT_TIMEOUT_VERIFICATION_MS,
        abortController: options.abortController,
        promptsDir: options.promptsDir,
      },
    );

    return { result, metrics };
  } finally {
    await closePlaywrightSession('verification', agentCwd);
  }
}

export async function run(
  hypothesis: HypothesisDispatch,
  url: string,
  options: VerificationRunOptions = {},
): Promise<{ result: VerificationOutput; metrics: AgentMetrics }> {
  pipelineLog.info(`Verification Agent: Testing ${hypothesis.category} on ${hypothesis.target}`);
  return runPi(hypothesis, url, options);
}
