import { join } from 'node:path';
import { closePlaywrightSession, writePlaywrightCliConfig } from '../adapters/pi/playwright-cli-config.js';
import type { AgentMetrics } from '../types/index.js';
import { AGENT_TIMEOUT_MS, loadModule, loadPrompt } from '../utils/agent-common.js';
import { runAgentWithStructuredOutputPi } from '../utils/agent-pi.js';
import { pipelineLog } from '../utils/pipeline-logger.js';
import { BROWSER_PREFLIGHT_OUTPUT_SCHEMA } from '../utils/schemas.js';

const AGENT_NAME = 'browser-preflight';

export interface BrowserPreflightOutput {
  target_page_loaded: boolean;
  failure_detail?: string;
}

interface BrowserPreflightRunOptions {
  cwd?: string;
  abortController?: AbortController;
  promptsDir?: string;
}

export function buildPrompt(url: string, promptsDir?: string): string {
  return loadPrompt(
    AGENT_NAME,
    {
      url,
      playwrightSessionSection: loadModule('playwright-session', { playwrightSession: AGENT_NAME }),
    },
    promptsDir,
  );
}

/**
 * Loads the target page in the same playwright-cli browser the pipeline agents use and reports
 * whether it rendered. A target can answer the HTTP preflight yet hang in a real browser, for
 * example when the page blocks on assets the scanner's network cannot reach.
 */
export async function run(
  url: string,
  options: BrowserPreflightRunOptions = {},
): Promise<{ result: BrowserPreflightOutput; metrics: AgentMetrics }> {
  pipelineLog.info('Browser preflight: loading the target page in the browser');
  const agentCwd = join(options.cwd ?? process.cwd(), '.pw', AGENT_NAME);
  writePlaywrightCliConfig(agentCwd, { agentName: AGENT_NAME });

  try {
    return await runAgentWithStructuredOutputPi<BrowserPreflightOutput>(
      buildPrompt(url, options.promptsDir),
      BROWSER_PREFLIGHT_OUTPUT_SCHEMA,
      {
        agentName: AGENT_NAME,
        cwd: agentCwd,
        enableBrowser: true,
        customTools: [],
        timeoutMs: AGENT_TIMEOUT_MS,
        abortController: options.abortController,
        promptsDir: options.promptsDir,
      },
    );
  } finally {
    await closePlaywrightSession(AGENT_NAME, agentCwd);
  }
}
