import { join } from 'node:path';
import { closePlaywrightSession, writePlaywrightCliConfig } from '../adapters/pi/playwright-cli-config.js';
import { buildTotpTool } from '../adapters/pi/tools/blackbox-helper.js';
import type { AgentMetrics, Authentication, Credentials } from '../types/index.js';
import { AGENT_TIMEOUT_MS, loadModule, loadPrompt } from '../utils/agent-common.js';
import { runAgentWithStructuredOutputPi } from '../utils/agent-pi.js';
import {
  buildLoginInstructions,
  buildVerificationCredentialsSection,
  hasTotpCredentials,
} from '../utils/credentials.js';
import { pipelineLog } from '../utils/pipeline-logger.js';
import { AUTH_VALIDATION_OUTPUT_SCHEMA } from '../utils/schemas.js';

export interface AuthValidationOutput {
  login_success: boolean;
  failure_point?: 'username_or_password' | 'totp_secret' | 'out_of_band';
  failure_detail?: string;
}

interface ValidateAuthBuildPromptOptions {
  credentials?: Credentials | Credentials[] | null;
  authentication?: Authentication | null;
  totpEnabled?: boolean;
  promptsDir?: string;
}

interface ValidateAuthRunOptions extends ValidateAuthBuildPromptOptions {
  cwd?: string;
  model?: string;
  abortController?: AbortController;
}

export function buildPrompt(url: string, options: ValidateAuthBuildPromptOptions = {}): string {
  const { credentials, authentication, totpEnabled = false } = options;

  const credentialsSection: string = buildVerificationCredentialsSection(credentials);
  const loginInstructions: string = buildLoginInstructions(authentication, credentials);
  const twoFaSection: string = totpEnabled ? loadModule('2fa-instructions') : '';

  return loadPrompt(
    'validate-authentication',
    {
      url,
      credentialsSection,
      loginInstructions,
      twoFaSection,
      playwrightSessionSection: loadModule('playwright-session', { playwrightSession: 'validate-auth' }),
    },
    options.promptsDir,
  );
}

async function runPi(
  url: string,
  options: ValidateAuthRunOptions,
): Promise<{ result: AuthValidationOutput; metrics: AgentMetrics }> {
  const { cwd } = options;
  const totpEnabled: boolean = hasTotpCredentials(options.credentials);
  const prompt: string = buildPrompt(url, { ...options, totpEnabled });

  const agentCwd = join(cwd ?? process.cwd(), '.pw', 'validate-auth');
  writePlaywrightCliConfig(agentCwd, {
    agentName: 'validate-auth',
  });
  // validate-auth drives the browser via the playwright-cli skill through Bash
  // (enableBrowser injects the skill; no toolAllowlist so Pi exposes its built-in
  // toolset). This matches explore/verification and lets the agent read the
  // accessibility snapshot refs. submit_result is appended by
  // runAgentWithStructuredOutputPi.
  const customTools = totpEnabled ? [buildTotpTool()] : [];

  let outcome: { result: AuthValidationOutput; metrics: AgentMetrics };
  try {
    outcome = await runAgentWithStructuredOutputPi<AuthValidationOutput>(prompt, AUTH_VALIDATION_OUTPUT_SCHEMA, {
      agentName: 'validate-auth',
      cwd: agentCwd,
      enableBrowser: true,
      customTools,
      timeoutMs: AGENT_TIMEOUT_MS,
      abortController: options.abortController,
      promptsDir: options.promptsDir,
    });
  } finally {
    await closePlaywrightSession('validate-auth', agentCwd);
  }

  return outcome;
}

export async function run(
  url: string,
  options: ValidateAuthRunOptions = {},
): Promise<{ result: AuthValidationOutput; metrics: AgentMetrics }> {
  pipelineLog.info('Auth validation: driving live browser through configured login flow');
  return runPi(url, options);
}
