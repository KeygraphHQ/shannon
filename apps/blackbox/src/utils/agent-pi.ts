import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { PiMetricsCollector } from '../adapters/pi/metrics.js';
import { resolveModelSelection } from '../adapters/pi/model-resolver.js';
import { buildPlaywrightSkill } from '../adapters/pi/playwright-skill.js';
import {
  buildSubmitResultTool,
  SUBMIT_RESULT_DIRECTIVE,
  validateStructuredOutput,
} from '../adapters/pi/structured-output.js';
import {
  CyberAccessDeclinedError,
  cyberAccessErrorType,
  cyberProgramProvider,
  isCyberSafeguardDeclineText,
} from '../services/cyber-access-verification.js';
import { isProviderBilling } from '../shared/billing.js';
import { providerCause, refusalErrorText } from '../shared/provider-reason.js';
import type { AgentMetrics } from '../types/index.js';
import { DastError } from '../types/index.js';
import { AGENT_TIMEOUT_MS, AgentOutputError, AgentTimeoutError, withTimeout } from './agent-common.js';
import { logEvent, setBatchContext } from './logging.js';
import { pipelineLog } from './pipeline-logger.js';
import { redactCredentials } from './redact.js';

// === Types ===

export interface RunAgentPiOptions {
  model?: string;
  agentName?: string;
  cwd?: string | null | undefined;
  timeoutMs?: number | null;
  abortController?: AbortController | undefined;
  customTools?: ToolDefinition[];
  toolAllowlist?: string[] | undefined;
  noExtensions?: boolean;
  /** Inject the playwright-cli skill so the agent can drive a browser via bash. */
  enableBrowser?: boolean;
  batchId?: number | null;
  workerIndex?: number | null;
  batchSize?: number | null;
  onSessionEnd?: () => Promise<void>;
  promptsDir?: string | undefined;
  /** Called after each session.prompt() completes. Return a string to re-prompt
   *  the same session (preserving message history, like SDK's `resume`). Return
   *  null/undefined to accept the result and dispose the session. */
  retryCheck?: () => string | null | undefined;
  maxRetryPrompts?: number;
  /** Propagate Pi session errors before follow-ups. Opt-in for reporting completeness. */
  stopOnSessionError?: boolean;
  /** Receives every tool call's arguments, as the session reports them. */
  onToolInput?: (args: unknown) => void;
}

// === Constants ===

const MAX_TIMEOUT_RETRIES: number = 2;
const MAX_CRASH_RETRIES: number = 2;
const MAX_OUTPUT_RETRIES: number = 2;

class SpentAttempts {
  private costUsd = 0;
  private durationMs = 0;
  private turns = 0;

  add(metrics: AgentMetrics): void {
    this.costUsd += metrics.cost_usd ?? 0;
    this.durationMs += metrics.duration_ms ?? 0;
    this.turns += metrics.num_turns ?? 0;
  }

  plus(metrics: AgentMetrics): AgentMetrics {
    return {
      cost_usd: (metrics.cost_usd ?? 0) + this.costUsd,
      duration_ms: (metrics.duration_ms ?? 0) + this.durationMs,
      num_turns: (metrics.num_turns ?? 0) + this.turns,
    };
  }

  get total(): AgentMetrics {
    return { cost_usd: this.costUsd, duration_ms: this.durationMs, num_turns: this.turns };
  }
}

const SPENT_METRICS = 'spentMetrics';

export function spentMetricsOf(err: unknown): AgentMetrics | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  return (err as Record<string, unknown>)[SPENT_METRICS] as AgentMetrics | undefined;
}

/** Non-enumerable, so failure payloads stay unchanged. */
function withSpentMetrics(err: unknown, spent: SpentAttempts): unknown {
  if (typeof err === 'object' && err !== null && !Object.isFrozen(err)) {
    Object.defineProperty(err, SPENT_METRICS, { value: spent.total, configurable: true });
  }
  return err;
}

function recordFailedAttempt(spent: SpentAttempts, collector: PiMetricsCollector): void {
  spent.add(collector.toAgentMetrics());
}

function isProcessCrashError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message.includes('process exited with code') || err.message.includes('process exited unexpectedly'))
  );
}

// === Event Logging ===

/** Redact an stdout line the same way agent.log is, keeping the same redaction marker. */
function redactForStdout(line: string): string {
  const { text, count } = redactCredentials(line);
  return count > 0 ? `${text} [redacted ${count} credential(s)]` : text;
}

export function logPiEvent(agentName: string, event: { type: string; [key: string]: any }): void {
  if (event.type === 'turn_end') {
    const msg = event.message;
    if (msg?.content) {
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          console.log(redactForStdout(block.text));
          logEvent(agentName, 'assistant_text', { text: block.text.slice(0, 500) });
        }
      }
    }
  }

  if (event.type === 'tool_execution_start') {
    const toolName = event.toolName ?? '';
    const inputSummary =
      event.toolName === 'bash' || event.toolName === 'Bash'
        ? ((event.args as Record<string, unknown>)?.command ?? '')
        : JSON.stringify(event.args ?? {}).slice(0, 200);
    console.log(redactForStdout(`[tool:${toolName}] ${inputSummary}`));
    logEvent(agentName, 'tool_start', { tool: toolName, input: inputSummary });
  }

  if (event.type === 'tool_execution_end') {
    const toolName = event.toolName ?? '';
    const isError = event.isError ?? false;
    if (isError) {
      logEvent(agentName, 'tool_error', { tool: toolName });
    }
  }
}

// === Session Builder ===

async function createPiSession(prompt: string, options: RunAgentPiOptions) {
  const { cwd = null, customTools = [], toolAllowlist, noExtensions = true, enableBrowser = false } = options;

  const { model, modelRuntime, providerId } = await resolveModelSelection();

  const allCustomTools = [...customTools];
  const agentDir = getAgentDir();

  const systemPrompt = prompt;

  const loader = new DefaultResourceLoader({
    cwd: cwd ?? process.cwd(),
    agentDir,
    systemPrompt,
    extensionFactories: [
      (pi) => {
        pi.on('before_agent_start', () => ({ systemPrompt: systemPrompt }));
      },
    ],
    appendSystemPrompt: [],
    noExtensions,
    noContextFiles: true,
    ...(enableBrowser
      ? {
          skillsOverride: (base) => ({
            skills: [buildPlaywrightSkill()],
            diagnostics: base.diagnostics,
          }),
        }
      : { noSkills: true }),
  });
  await loader.reload();

  const sessionConfig: Record<string, unknown> = {
    cwd: cwd ?? process.cwd(),
    agentDir,
    resourceLoader: loader,
    model,
    modelRuntime,
    thinkingLevel: 'high',
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: false },
      // Temporal owns retries; pi's inner retry would multiply provider
      // calls under it and a version bump must not silently re-enable it.
      retry: { enabled: false },
    }),
  };

  if (allCustomTools.length > 0) {
    sessionConfig.customTools = allCustomTools;
  }

  if (toolAllowlist) {
    sessionConfig.tools = toolAllowlist;
  }

  const { session } = await createAgentSession(sessionConfig as any);

  return { session, model, providerId, systemPrompt };
}

/**
 * The status the session error puts before a throttled provider's text, so
 * downstream classification reads it as a rate limit whatever the provider's own wording.
 */
const RATE_LIMIT_STATUS = '429 Too Many Requests';

/**
 * The failure for a model call that ended in a session error. pi records a
 * provider's refusal in session state instead of throwing, so it surfaces
 * here and is classified by the provider rules. Billing is terminal. A
 * safety-filter decline is terminal too: a cyber-gated provider names its
 * cyber-access program, any other provider fails with no named cause. A rate
 * limit, like anything else, is retried by Temporal.
 *
 * `refused` is set when the turn stopped on a refusal, whose text pi-ai may
 * have replaced with the provider's explanation; `providerId` is the
 * cyber-access provider the model id's prefix names.
 */
function providerSessionError(agentName: string, message: string, providerId?: string, refused = false): DastError {
  const text = refused ? refusalErrorText(message) : message;
  const sessionMessage = `Agent '${agentName}' session error: ${text}`;
  if (isProviderBilling(text)) {
    return new DastError('billing', sessionMessage, false);
  }
  const cause = providerCause(text);
  const cyberType = providerId === undefined ? undefined : cyberAccessErrorType(providerId);
  const declined =
    cause === 'safety_refusal' ||
    (providerId !== undefined && cyberType !== undefined && isCyberSafeguardDeclineText(providerId, text));
  if (declined) {
    if (cyberType !== undefined) return new CyberAccessDeclinedError(cyberType, sessionMessage);
    return new DastError('agent_output', sessionMessage, false);
  }
  if (cause === 'provider_rate_limited') {
    return new DastError('infrastructure', `Agent '${agentName}' session error: ${RATE_LIMIT_STATUS}: ${text}`, true);
  }
  return new DastError('infrastructure', sessionMessage, true);
}

/** Whether a finished turn stopped on the provider's refusal. */
function isRefusalTurn(message: unknown): boolean {
  return (message as { rawStopReason?: string } | undefined)?.rawStopReason === 'refusal';
}

// === runAgentPi ===

export async function runAgentPi(
  prompt: string,
  options: RunAgentPiOptions = {},
  runtime = {
    createSession: createPiSession,
    withTimeout,
    retryDelay: () => new Promise<void>((resolve) => setTimeout(resolve, 5000)),
  },
): Promise<{ metrics: AgentMetrics | null; sessionError?: DastError }> {
  const {
    agentName = 'unknown',
    timeoutMs = AGENT_TIMEOUT_MS,
    abortController,
    batchId = null,
    workerIndex = null,
    batchSize = null,
  } = options;

  if (batchId !== null) {
    setBatchContext(agentName, batchId, workerIndex ?? 0, batchSize ?? 0);
  }

  let timeoutRetry = 0;
  const spent = new SpentAttempts();

  while (true) {
    let activeSession: Awaited<ReturnType<typeof createPiSession>>['session'] | undefined;
    let stoppedBy: AgentTimeoutError | undefined;
    let swallowedError: string | undefined;
    let providerId: string | undefined;
    let refused = false;
    const metricsCollector = new PiMetricsCollector();

    try {
      const result = await runtime.withTimeout(
        (async () => {
          const { session, providerId: sessionProviderId } = await runtime.createSession(prompt, options);
          activeSession = session;
          providerId = cyberProgramProvider(sessionProviderId);

          session.subscribe((event: any) => {
            metricsCollector.handleEvent(event);
            logPiEvent(agentName, event);

            if (event.type === 'turn_end' && isRefusalTurn(event.message)) {
              refused = true;
            }
          });

          if (abortController) {
            if (abortController.signal.aborted) {
              session.dispose();
              throw new DastError('infrastructure', `Agent '${agentName}' was aborted`, false);
            }
            abortController.signal.addEventListener(
              'abort',
              () => {
                session.abort();
              },
              { once: true },
            );
          }

          function checkSessionError() {
            if (!options.stopOnSessionError) return;
            if (stoppedBy) throw stoppedBy;
            abortController?.signal.throwIfAborted();
            const message = session.agent?.state?.errorMessage;
            if (message) throw providerSessionError(agentName, message, providerId, refused);
          }
          try {
            checkSessionError();
            await session.prompt(prompt);
            checkSessionError();

            if (options.retryCheck) {
              const maxFollowUps = options.maxRetryPrompts ?? 3;
              for (let i = 0; i < maxFollowUps; i++) {
                // A follow-up may only re-prompt after a successful provider
                // response: a failed call ends the attempt, and Temporal
                // retries it once the provider can answer again.
                if (session.agent?.state?.errorMessage) break;
                const followUp = options.retryCheck();
                if (!followUp) break;
                pipelineLog.warn(`[${agentName}] retryCheck requested follow-up`, {
                  attempt: i + 1,
                });
                await session.prompt(followUp);
                checkSessionError();
              }
            }
          } finally {
            swallowedError = session.agent?.state?.errorMessage;
            const stats = (session as any).getSessionStats?.();
            metricsCollector.applyCostFallback(stats?.cost);
            session.dispose();
            await options.onSessionEnd?.();

            if (swallowedError) {
              pipelineLog.warn(`[${agentName}] Pi session error: ${swallowedError}`);
            }
          }

          // pi swallows provider errors into session state; returning metrics
          // here would report a billing death as agent success.
          if (swallowedError && isProviderBilling(swallowedError)) {
            throw providerSessionError(agentName, swallowedError, providerId, refused);
          }

          return metricsCollector.toAgentMetrics();
        })(),
        timeoutMs,
        agentName,
      );

      // Any other failed call is the caller's to raise, so a result the session
      // already recorded (a strategy selection) still wins over it.
      if (swallowedError) {
        abortController?.signal.throwIfAborted();
        return {
          metrics: result ? spent.plus(result) : result,
          sessionError: providerSessionError(agentName, swallowedError, providerId, refused),
        };
      }
      return { metrics: result ? spent.plus(result) : result };
    } catch (err) {
      recordFailedAttempt(spent, metricsCollector);
      if (err instanceof AgentTimeoutError) {
        if (options.stopOnSessionError) {
          stoppedBy = err;
          if (activeSession) await activeSession.abort();
          const message = activeSession?.agent?.state?.errorMessage;
          if (message && isProviderBilling(message)) {
            throw withSpentMetrics(
              new DastError('billing', `Agent '${agentName}' session error: ${message}`, false),
              spent,
            );
          }
          abortController?.signal.throwIfAborted();
        }
        timeoutRetry++;
        if (timeoutRetry <= MAX_TIMEOUT_RETRIES) {
          pipelineLog.warn('Agent timed out, retrying', {
            agentName,
            attempt: timeoutRetry,
            timeoutMs,
          });
          logEvent(agentName, 'agent_timeout_retry', { timeoutRetry, timeoutMs });
          await runtime.retryDelay();
          continue;
        }
        pipelineLog.error('Agent timed out, exhausted retries', { agentName });
        logEvent(agentName, 'agent_timeout_exhausted', { timeoutRetry, timeoutMs });
      }
      throw withSpentMetrics(err, spent);
    }
  }
}

// === runAgentWithStructuredOutputPi ===

export async function runAgentWithStructuredOutputPi<T>(
  prompt: string,
  schema: Record<string, unknown>,
  options: RunAgentPiOptions = {},
  runtime = { createSession: createPiSession },
): Promise<{ result: T; metrics: AgentMetrics }> {
  const {
    agentName = 'unknown',
    timeoutMs = AGENT_TIMEOUT_MS,
    abortController,
    batchId = null,
    workerIndex = null,
    batchSize = null,
  } = options;

  if (batchId !== null) {
    setBatchContext(agentName, batchId, workerIndex ?? 0, batchSize ?? 0);
  }

  let timeoutRetry = 0;
  const spent = new SpentAttempts();
  let crashRetry = 0;
  let outputRetry = 0;

  while (true) {
    const metricsCollector = new PiMetricsCollector();
    let structuredResult: T | null = null;
    let lastText = '';
    let sessionError: string | undefined;
    let providerId: string | undefined;
    let refused = false;

    try {
      await withTimeout(
        (async () => {
          const submitResultTool = buildSubmitResultTool<T>(schema, (r) => {
            structuredResult = r;
          });

          const piOptions: RunAgentPiOptions = {
            ...options,
            customTools: [...(options.customTools ?? []), submitResultTool],
            toolAllowlist: options.toolAllowlist
              ? [...new Set([...options.toolAllowlist, 'submit_result'])]
              : undefined,
          };

          const augmentedPrompt = prompt + SUBMIT_RESULT_DIRECTIVE;
          // submit_result is already in piOptions.customTools — don't pass extraCustomTools
          const { session, providerId: sessionProviderId } = await runtime.createSession(augmentedPrompt, piOptions);
          providerId = cyberProgramProvider(sessionProviderId);

          session.subscribe((event: any) => {
            metricsCollector.handleEvent(event);
            logPiEvent(agentName, event);

            if (event.type === 'tool_execution_start' && options.onToolInput) {
              try {
                options.onToolInput(event.args);
              } catch {
                // A failing observer must not break the session.
              }
            }

            if (event.type === 'turn_end') {
              const msg = event.message;
              if (msg?.content) {
                for (const block of msg.content) {
                  if (block.type === 'text' && block.text) {
                    lastText += (lastText ? '\n' : '') + block.text;
                  }
                }
              }
              if (isRefusalTurn(msg)) refused = true;
            }
          });

          if (abortController) {
            if (abortController.signal.aborted) {
              session.dispose();
              throw new DastError('infrastructure', `Agent '${agentName}' was aborted`, false);
            }
            abortController.signal.addEventListener(
              'abort',
              () => {
                session.abort();
              },
              { once: true },
            );
          }

          try {
            await session.prompt(augmentedPrompt);
          } finally {
            sessionError = session.agent?.state?.errorMessage ?? undefined;
            const stats = (session as any).getSessionStats?.();
            metricsCollector.applyCostFallback(stats?.cost);
            session.dispose();
            await options.onSessionEnd?.();
          }
        })(),
        timeoutMs,
        agentName,
      );

      const piMetrics = metricsCollector.toAgentMetrics();

      // A billing failure terminates the attempt before any output-repair
      // re-prompt: the session is capped, so every further prompt is another
      // provider call that cannot succeed (measured: 3 calls before this
      // check existed).
      if (sessionError && isProviderBilling(sessionError)) {
        throw providerSessionError(agentName, sessionError, providerId, refused);
      }

      if (structuredResult) {
        return { result: structuredResult, metrics: spent.plus(piMetrics) };
      }

      // Any other failed call ends the attempt too: the session died mid-turn,
      // so its last text is no answer to read, and a re-run only makes more
      // provider calls. Temporal retries it once the provider can answer.
      if (sessionError) {
        abortController?.signal.throwIfAborted();
        throw providerSessionError(agentName, sessionError, providerId, refused);
      }

      // Fallback: extract JSON from last assistant text
      if (lastText) {
        const extracted = extractJsonFromText(lastText);
        if (extracted) {
          const validation = validateStructuredOutput<T>(schema, extracted);
          if (!validation.success) {
            if (outputRetry < MAX_OUTPUT_RETRIES) {
              outputRetry++;
              pipelineLog.warn('Agent produced invalid structured output, retrying', {
                agentName,
                attempt: outputRetry,
                errors: validation.errors,
              });
              logEvent(agentName, 'structured_output_retry', {
                outputRetry,
                errors: validation.errors,
              });
              recordFailedAttempt(spent, metricsCollector);
              await new Promise<void>((r) => setTimeout(r, 1000));
              continue;
            }
            // Retries exhausted: the structured output is genuinely invalid.
            throw new AgentOutputError(agentName, validation.errors, outputRetry + 1);
          }
          return { result: validation.value as T, metrics: spent.plus(piMetrics) };
        }
      }

      if (outputRetry < MAX_OUTPUT_RETRIES) {
        outputRetry++;
        pipelineLog.warn('Agent did not call submit_result, retrying', {
          agentName,
          attempt: outputRetry,
        });
        logEvent(agentName, 'structured_output_retry', { outputRetry });
        recordFailedAttempt(spent, metricsCollector);
        await new Promise<void>((r) => setTimeout(r, 1000));
        continue;
      }

      throw new AgentOutputError(agentName, ['Agent did not call submit_result after retries'], outputRetry + 1);
    } catch (err) {
      recordFailedAttempt(spent, metricsCollector);
      if (err instanceof AgentTimeoutError) {
        timeoutRetry++;
        if (timeoutRetry <= MAX_TIMEOUT_RETRIES) {
          pipelineLog.warn('Agent timed out, retrying', {
            agentName,
            attempt: timeoutRetry,
            timeoutMs,
          });
          logEvent(agentName, 'agent_timeout_retry', { timeoutRetry, timeoutMs });
          await new Promise<void>((r) => setTimeout(r, 5000));
          continue;
        }
        pipelineLog.error('Agent timed out, exhausted retries', { agentName });
        logEvent(agentName, 'agent_timeout_exhausted', { timeoutRetry, timeoutMs });
        throw withSpentMetrics(err, spent);
      }
      if (isProcessCrashError(err)) {
        crashRetry++;
        if (crashRetry <= MAX_CRASH_RETRIES) {
          pipelineLog.warn('Agent process crashed, retrying', {
            agentName,
            attempt: crashRetry,
          });
          logEvent(agentName, 'process_crash', {
            crashRetry,
            error: (err as Error).message,
          });
          await new Promise<void>((r) => setTimeout(r, 1000));
          continue;
        }
      }
      throw withSpentMetrics(err, spent);
    }
  }
}

// === JSON Extraction Fallback ===

function extractJsonFromText(text: string): unknown | null {
  const jsonBlocks = [...text.matchAll(/```json\s*([\s\S]*?)\s*```/g)];
  for (let i = jsonBlocks.length - 1; i >= 0; i--) {
    const match = jsonBlocks[i]?.[1];
    if (!match) continue;
    try {
      return JSON.parse(match);
    } catch {
      /* next */
    }
  }

  const allBlocks = [...text.matchAll(/```\s*([\s\S]*?)\s*```/g)];
  for (let i = allBlocks.length - 1; i >= 0; i--) {
    const match = allBlocks[i]?.[1];
    if (!match) continue;
    try {
      return JSON.parse(match);
    } catch {
      /* next */
    }
  }

  let lastValidJson: unknown | null = null;
  let braceCount = 0;
  let startIdx = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      if (braceCount === 0) startIdx = i;
      braceCount++;
    } else if (text[i] === '}') {
      braceCount--;
      if (braceCount === 0 && startIdx !== -1) {
        try {
          lastValidJson = JSON.parse(text.substring(startIdx, i + 1));
        } catch {
          /* not valid JSON */
        }
        startIdx = -1;
      }
    }
  }
  return lastValidJson;
}
