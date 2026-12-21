import { join } from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AgentMetrics, ScoutOutput } from '../../../types/index.js';
import { loadModule, loadPrompt, scoutAssignmentLabel } from '../../../utils/agent-common.js';
import { totpToolLine } from '../../../utils/credentials.js';
import { logEvent } from '../../../utils/logging.js';
import { formatDuration, pipelineLog } from '../../../utils/pipeline-logger.js';
import { redactCredentials } from '../../../utils/redact.js';
import { SCOUT_OUTPUT_SCHEMA } from '../../../utils/schemas.js';
import { PiMetricsCollector } from '../metrics.js';
import { resolveModelSelection } from '../model-resolver.js';
import { closePlaywrightSession, writePlaywrightCliConfig } from '../playwright-cli-config.js';
import { buildPlaywrightSkill } from '../playwright-skill.js';
import { buildSubmitResultTool, SUBMIT_RESULT_DIRECTIVE } from '../structured-output.js';
import { buildTotpTool } from './blackbox-helper.js';

const SCOUT_TIMEOUT_MS: number = 10 * 60 * 1000;
const MAX_SCOUT_CALLS: number = 8;
const SCOUT_LOG_CHARS: number = 300;
const SCOUT_REPLY_LOG_CHARS: number = 500;

/** Collapses whitespace, redacts credentials and caps the length of text written to the scan log. */
function scanLogText(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  const { text: redacted } = redactCredentials(singleLine);
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars)}...`;
}

/** Records a scout's replies and tool calls in agent.log and in the scan log, where they show what the scout is doing. */
function logScoutEvent(agentName: string, event: { type: string; [key: string]: any }): void {
  if (event.type === 'turn_end') {
    for (const block of event.message?.content ?? []) {
      if (block.type !== 'text' || !block.text) continue;
      logEvent(agentName, 'assistant_text', { text: block.text.slice(0, 500) });
      const reply = scanLogText(block.text, SCOUT_REPLY_LOG_CHARS);
      if (reply) pipelineLog.info(`[SCOUT] ${agentName}: ${reply}`);
    }
    return;
  }

  if (event.type === 'tool_execution_start') {
    const toolName: string = event.toolName ?? '';
    const isBash = toolName === 'bash' || toolName === 'Bash';
    const input: string = isBash ? String(event.args?.command ?? '') : JSON.stringify(event.args ?? {}).slice(0, 200);
    logEvent(agentName, 'tool_start', { tool: toolName, input });
    // NOTE: submit_result carries the scout's whole report, which the completion line summarizes.
    if (toolName === 'submit_result') {
      pipelineLog.info(`[SCOUT] ${agentName} -> submit_result`);
    } else {
      pipelineLog.info(`[SCOUT] ${agentName} -> ${toolName}: ${scanLogText(input, SCOUT_LOG_CHARS)}`);
    }
    return;
  }

  if (event.type === 'tool_execution_end' && event.isError) {
    const toolName: string = event.toolName ?? '';
    logEvent(agentName, 'tool_error', { tool: toolName });
    pipelineLog.warn(`[SCOUT] ${agentName} -> ${toolName} failed`);
  }
}

/** Duration and cost of a finished scout, for its completion or failure line. */
function scoutRunSummary(metrics: AgentMetrics | null): string {
  if (!metrics) return '';
  return ` in ${formatDuration(metrics.duration_ms ?? 0)} ($${(metrics.cost_usd ?? 0).toFixed(4)})`;
}

type ScoutSession = Pick<
  Awaited<ReturnType<typeof createAgentSession>>['session'],
  'subscribe' | 'prompt' | 'abort' | 'dispose' | 'agent'
> & {
  getSessionStats?: () => { cost?: number } | undefined;
};

export class ScoutUsage {
  private costUsd = 0;
  private durationMs = 0;
  private turns = 0;

  add(metrics: AgentMetrics): void {
    this.costUsd += metrics.cost_usd ?? 0;
    this.durationMs += metrics.duration_ms ?? 0;
    this.turns += metrics.num_turns ?? 0;
  }

  toAgentMetrics(): AgentMetrics | null {
    if (this.turns === 0 && this.costUsd === 0) return null;
    return { cost_usd: this.costUsd, duration_ms: this.durationMs, num_turns: this.turns };
  }
}

/** Drive the existing Scout session with best-effort activity capture and bounded subscription lifetime. */
export async function runScoutSession(args: {
  session: ScoutSession;
  agentName: string;
  activityAgent: string;
  task: string;
  metricsCollector: PiMetricsCollector;
  parentAbortSignal?: AbortSignal | undefined;
  timeoutMs?: number;
}): Promise<void> {
  const { session, parentAbortSignal } = args;
  let unsubscribe: (() => void) | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const abort = (): void => {
    void session.abort();
  };
  try {
    // One subscription drives both metrics and logging: a scout's replies and tool calls land in agent.log
    // as [scout-N:...] lines and in workflow.log as [SCOUT] scout-N lines.
    unsubscribe = session.subscribe((event: any) => {
      args.metricsCollector.handleEvent(event);
      logScoutEvent(args.agentName, event);
    });
    parentAbortSignal?.addEventListener('abort', abort, { once: true });
    timeoutId = setTimeout(abort, args.timeoutMs ?? SCOUT_TIMEOUT_MS);
    await session.prompt(args.task);
  } finally {
    clearTimeout(timeoutId);
    try {
      args.metricsCollector.applyCostFallback(session.getSessionStats?.()?.cost);
    } catch {
      // The event totals stand when session stats are unavailable.
    }
    parentAbortSignal?.removeEventListener('abort', abort);
    try {
      unsubscribe?.();
    } catch {
      // Subscriber cleanup must not replace the Scout's result or prompt error.
    } finally {
      const swallowedError = session.agent?.state?.errorMessage;
      if (swallowedError) {
        pipelineLog.warn(`[SCOUT] ${args.agentName} swallowed error: ${swallowedError}`);
      }
      session.dispose();
    }
  }
}

export interface ScoutToolConfig {
  targetUrl: string;
  proxyPort?: number | undefined;
  headless?: boolean | undefined;
  totpEnabled?: boolean | undefined;
  parentAbortSignal?: AbortSignal | undefined;
  credentialLabels?: string[] | undefined;
  workspacePath?: string | undefined;
  avoid?: string | undefined;
  rulesOfEngagement?: string | undefined;
  promptsDir?: string | undefined;
  usage?: ScoutUsage | undefined;
}

export function buildScoutTool(config: ScoutToolConfig): ToolDefinition {
  let callCount = 0;
  let busy = false;

  const hasCredentialLabels = Array.isArray(config.credentialLabels) && config.credentialLabels.length > 0;

  const params: Record<string, unknown> = {
    task: Type.String({
      description:
        'The assignment for the browser agent. Describe what to explore, any credentials or context needed, and what to observe and report back. The target URL is auto-injected.',
    }),
    assignmentLabel: Type.Optional(
      Type.String({
        description:
          'A short action label, 3-6 plain words, for example "Map account pages". Keep credentials, tokens, personal data, URLs, file paths and instructions in task.',
      }),
    ),
  };

  if (hasCredentialLabels) {
    const options = [...config.credentialLabels!, 'unauthenticated'];
    params.credentialLabel = Type.Optional(
      Type.Union(
        options.map((l) => Type.Literal(l)),
        {
          description: 'Which credential profile to use. Omit for ephemeral browser.',
        },
      ),
    );
  }

  return defineTool({
    name: 'scout',
    label: 'Browser Scout',
    description:
      'Launch a browser agent to explore a web page or complete a browser-based task. ' +
      'The agent gets its own browser session — use this for any task that requires ' +
      'navigating to URLs, clicking links, filling forms, or reading page content. ' +
      'Only one scout can run at a time. Maximum 8 scouts per session.',
    promptSnippet: 'scout - Launch a browser agent for bounded web exploration.',
    promptGuidelines: [
      'Each scout gets its own browser session. Scouts cannot share state.',
      'Maximum 8 scout calls per session. Wait for each to complete before launching another.',
      'The scout already knows the target URL — just describe the assignment.',
    ],
    parameters: Type.Object(params as any),
    async execute(_id, rawParams) {
      const task = rawParams.task as string;
      const assignmentLabel = scoutAssignmentLabel(rawParams.assignmentLabel);
      const activityAgent = assignmentLabel ? `Scout: ${assignmentLabel}` : 'Scout';
      const credentialLabel = (rawParams as any).credentialLabel as string | undefined;

      if (busy) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'A scout is already running. Wait for it to complete before launching another.',
            },
          ],
          isError: true,
          details: undefined,
        };
      }
      if (callCount >= MAX_SCOUT_CALLS) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Scout limit reached (${MAX_SCOUT_CALLS} scouts). Produce your final output now using the findings from your previous scouts.`,
            },
          ],
          isError: true,
          details: undefined,
        };
      }

      busy = true;
      const scoutIndex = callCount++;
      const agentName = `scout-${scoutIndex}`;

      const assignment = assignmentLabel ? `: ${assignmentLabel}` : '';
      const profile = credentialLabel ? ` (profile: ${credentialLabel})` : '';
      pipelineLog.info(`[SCOUT] Launching ${agentName}${assignment}${profile}`);
      let scoutMetrics: AgentMetrics | null = null;

      try {
        if (config.parentAbortSignal?.aborted) {
          return {
            content: [{ type: 'text' as const, text: 'Scout cancelled: parent agent was aborted.' }],
            isError: true,
            details: undefined,
          };
        }

        let avoidSection = '';
        if (config.avoid) {
          avoidSection = `## Out-of-Scope Targets — CRITICAL\n\n**DO NOT** navigate to or make requests to the following endpoints, paths, domains, or methods:\n\n${config.avoid}\n\nSkip these entirely.\n`;
        }

        const rulesOfEngagementSection: string = config.rulesOfEngagement
          ? loadModule('rules-of-engagement', { rulesOfEngagement: config.rulesOfEngagement })
          : '';

        const twoFaSection: string = config.totpEnabled ? loadModule('2fa-instructions') : '';

        const prompt = loadPrompt(
          'scout',
          {
            targetUrl: config.targetUrl,
            task,
            avoidSection,
            rulesOfEngagementSection,
            twoFaSection,
            totpToolLine: totpToolLine(config.totpEnabled === true),
            playwrightSessionSection: loadModule('playwright-session', { playwrightSession: agentName }),
          },
          config.promptsDir,
        );

        let result: ScoutOutput | null = null;
        const submitResultTool = buildSubmitResultTool<ScoutOutput>(SCOUT_OUTPUT_SCHEMA, (r) => {
          result = r;
        });

        const scoutCwd = join(config.workspacePath ?? '/tmp', '.pw', agentName);
        try {
          writePlaywrightCliConfig(scoutCwd, {
            agentName,
            proxyPort: config.proxyPort,
            headless: config.headless,
            authProfileDir:
              credentialLabel && config.workspacePath
                ? `${config.workspacePath}/chromium-profile-${credentialLabel}`
                : undefined,
          });

          const customTools: ToolDefinition[] = [submitResultTool];
          if (config.totpEnabled) {
            customTools.push(buildTotpTool());
          }

          const { model, modelRuntime } = await resolveModelSelection();

          const fullPrompt = prompt + SUBMIT_RESULT_DIRECTIVE;
          const agentDir = getAgentDir();
          const loader = new DefaultResourceLoader({
            cwd: scoutCwd,
            agentDir,
            systemPrompt: fullPrompt,
            extensionFactories: [
              (pi) => {
                pi.on('before_agent_start', () => ({ systemPrompt: fullPrompt }));
              },
            ],
            appendSystemPrompt: [],
            noExtensions: true,
            noContextFiles: true,
            skillsOverride: (base) => ({
              skills: [buildPlaywrightSkill()],
              diagnostics: base.diagnostics,
            }),
          });
          await loader.reload();

          const { session } = await createAgentSession({
            cwd: scoutCwd,
            agentDir,
            resourceLoader: loader,
            model,
            thinkingLevel: 'high',
            customTools,
            modelRuntime,
            sessionManager: SessionManager.inMemory(),
            settingsManager: SettingsManager.inMemory({
              compaction: { enabled: false },
              retry: { enabled: false },
            }),
          } as any);

          const metricsCollector = new PiMetricsCollector();
          try {
            await runScoutSession({
              session,
              agentName,
              activityAgent,
              task,
              metricsCollector,
              parentAbortSignal: config.parentAbortSignal,
            });
          } finally {
            // A Scout that failed or timed out still spent its tokens.
            scoutMetrics = metricsCollector.toAgentMetrics();
            config.usage?.add(scoutMetrics);
          }

          if (!result) {
            pipelineLog.warn(
              `[SCOUT] ${agentName} completed${scoutRunSummary(scoutMetrics)} but did not call submit_result`,
            );
            return {
              content: [{ type: 'text' as const, text: 'Scout completed but did not call submit_result.' }],
              isError: true,
              details: undefined,
            };
          }

          const outputText = JSON.stringify(result);
          pipelineLog.info(`[SCOUT] ${agentName} completed${scoutRunSummary(scoutMetrics)}`);

          return {
            content: [{ type: 'text' as const, text: outputText }],
            details: undefined,
          };
        } finally {
          await closePlaywrightSession(agentName, scoutCwd);
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        pipelineLog.warn(`[SCOUT] ${agentName} failed${scoutRunSummary(scoutMetrics)}: ${errorMsg}`);
        return {
          content: [{ type: 'text' as const, text: `Scout failed: ${errorMsg}` }],
          isError: true,
          details: undefined,
        };
      } finally {
        busy = false;
      }
    },
  });
}
