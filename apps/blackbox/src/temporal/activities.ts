import { Context, heartbeat } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import {
  ModelResolutionError,
  type ModelSelection,
  resolveModelSelection,
  resolveModelSpec,
} from '../adapters/pi/model-resolver.js';
import * as browserPreflight from '../agents/browser-preflight.js';
import * as explore from '../agents/explore.js';
import * as reporter from '../agents/reporter.js';
import * as strategyAgent from '../agents/strategy.js';
import * as validateAuthentication from '../agents/validate-authentication.js';
import * as verification from '../agents/verification.js';
import { getOrCreateContainer, removeContainer } from '../container.js';
import { createHypothesisQueue } from '../hypothesis.js';
import { createMemory, isSuccessVerdict } from '../memory.js';
import {
  CyberAccessDeclinedError,
  type CyberAccessResult,
  cyberAccessErrorType,
  type DaybreakAccess,
  isCyberGatedProvider,
  isCyberSafeguardDecline,
  runsWithoutDaybreak,
  usesDaybreakCheck,
  verifyCyberAccess,
  verifyDaybreakAccess,
} from '../services/cyber-access-verification.js';
import { checkCredentials, checkTarget, PreflightError } from '../services/preflight.js';
import { isProviderBilling, PROVIDER_CREDITS_EXHAUSTED } from '../shared/billing.js';
import type { FailureCode } from '../shared/failure-codes.js';
import { type ActivityRetryInfo, jitteredNextRetryDelay } from '../shared/retry-jitter.js';
import { failureSummaryLines, terminalFailureDetails } from '../shared/terminal-failure.js';
import type {
  AgentMetrics,
  Credentials,
  HypothesisDispatch,
  HypothesisQueue,
  Memory,
  MemoryOutcome,
  ReconData,
  RunMetricsEntry,
} from '../types/index.js';
import { AuthLoginFailedError, DastError } from '../types/index.js';
import { AgentTimeoutError } from '../utils/agent-common.js';
import { spentMetricsOf } from '../utils/agent-pi.js';
import { computeCredentialLabels, hasCredentials, hasTotpCredentials } from '../utils/credentials.js';
import { logAgentMetrics, logRunSummary, runWithLogContext, setAgentIteration } from '../utils/logging.js';
import {
  closePipelineLog,
  formatDuration,
  pipelineLog,
  runWithPipelineLogContext,
  setPipelinePhase,
} from '../utils/pipeline-logger.js';
import { countRestoredIterationEntries } from '../utils/resume-state.js';
import { buildRunConfig, loadRunConfig, parseScanConfig, summarizeConfigErrors } from './run-config.js';
import type {
  DASTPipelineInput,
  DispatchActivityResult,
  FinalizeContext,
  PrepareStrategyResult,
  ReconPhaseResult,
  SetupWorkspaceResult,
  StrategyDecision,
  ValidationCheck,
} from './shared.js';

// ============================================================================
// HELPERS
// ============================================================================

/**
 * A retryable failure whose next delay is jittered around the retry policy's own, so runs that
 * failed together on one overloaded provider or gateway do not all retry at the same instant.
 */
function retryableFailure(message: string, type: FailureCode, spent?: AgentMetrics): ApplicationFailure {
  let info: ActivityRetryInfo | undefined;
  try {
    info = Context.current().info;
  } catch {
    // Outside an activity there is no policy to jitter; Temporal's own backoff applies.
  }
  return ApplicationFailure.create({
    message,
    type,
    details: [terminalFailureDetails(type, spentContext(spent))],
    ...jitteredNextRetryDelay(info),
  });
}

/** The failure-details context that carries what a failed step spent, so the summary counts it. */
function spentContext(spent: AgentMetrics | undefined): Record<string, unknown> | undefined {
  return spent ? { spentMetrics: spent } : undefined;
}

/** Wraps a DastError into a Temporal ApplicationFailure with retry semantics. */
function applicationFailureForError(error: unknown): ApplicationFailure {
  const spent = spentMetricsOf(error);
  if (error instanceof DastError) {
    const message = error.message.slice(0, 500);
    // Billing failures use one shared type, so retry lists and the CLI's failure messages agree.
    if (error.type === 'billing') {
      return ApplicationFailure.nonRetryable(
        message,
        PROVIDER_CREDITS_EXHAUSTED,
        terminalFailureDetails(PROVIDER_CREDITS_EXHAUSTED, spentContext(spent)),
      );
    }
    // A safety-filter decline carries the cyber-access type stored as the failure reason.
    if (error instanceof CyberAccessDeclinedError) {
      const type: FailureCode = error.failureType;
      return ApplicationFailure.nonRetryable(message, type, terminalFailureDetails(type, spentContext(spent)));
    }
    if (error.retryable) {
      return retryableFailure(message, error.type, spent);
    }
    const type: FailureCode = error.type;
    return ApplicationFailure.nonRetryable(message, type, terminalFailureDetails(type, spentContext(spent)));
  }
  const msg = error instanceof Error ? error.message.slice(0, 500) : String(error);
  // A billing wire shape from outside the DastError paths must not fall into
  // the retryable-unknown default.
  if (isProviderBilling(msg)) {
    return ApplicationFailure.nonRetryable(
      msg,
      PROVIDER_CREDITS_EXHAUSTED,
      terminalFailureDetails(PROVIDER_CREDITS_EXHAUSTED, spentContext(spent)),
    );
  }
  // Unknown errors treated as retryable (safe default for transient failures)
  return retryableFailure(msg, 'unknown', spent);
}

/** Starts a 2-second heartbeat interval reporting agent name and elapsed time.
 *  Returns an AbortController that is aborted when Temporal cancels this activity,
 *  so callers can propagate cancellation to the agent SDK subprocess. */
function startHeartbeat(agentName: string): {
  interval: ReturnType<typeof setInterval>;
  abortController: AbortController;
} {
  const startTime = Date.now();
  const abortController = new AbortController();
  Context.current().cancellationSignal.addEventListener('abort', () => abortController.abort());
  const interval = setInterval(() => {
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    heartbeat({ agent: agentName, elapsedSeconds: elapsed });
  }, 2000);
  return { interval, abortController };
}

/** Creates memory and hypothesis queue from disk, wires queue renderer. */
function loadMemoryAndQueue(workspacePath: string): {
  memory: Memory;
  hypothesisQueue: HypothesisQueue;
} {
  const memory = createMemory(workspacePath);
  memory.load();
  const hypothesisQueue = createHypothesisQueue(workspacePath, memory);
  hypothesisQueue.load();
  memory.setQueueRenderer(() => hypothesisQueue.renderQueueSection());
  return { memory, hypothesisQueue };
}

/**
 * Nests both the agent trace log context (agent.log) AND the pipeline log context (workflow.log).
 * All pipelineLog and logEvent calls within `fn` will route to the correct workspace files.
 */
async function withLogContexts<T>(
  container: ReturnType<typeof getOrCreateContainer>,
  workflowId: string,
  url: string,
  phase: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  return runWithLogContext(container.workspace.workspacePath, () =>
    runWithPipelineLogContext(container.workspace.workspacePath, workflowId, url, async () => {
      setPipelinePhase(phase);
      return fn();
    }),
  );
}

// ============================================================================
// ACTIVITIES
// ============================================================================

/** Watches the target while agents run; the workflow stops the run when it stays down. */
export { watchTargetLiveness } from '../shared/target-liveness.js';

/**
 * Creates the run workspace directory and initializes logging.
 * This is the first activity called — it triggers Container creation.
 */
export async function setupWorkspace(input: DASTPipelineInput): Promise<SetupWorkspaceResult> {
  // Throws config_error before any agent runs; later activities re-derive the same result.
  const { runConfig, warnings } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'setup', () => {
    for (const warning of warnings) {
      pipelineLog.warn(`Config: ${warning}`);
    }

    // A model-validation run writes no header; an auth-only run is titled as one.
    if (input.authTestMode) {
      pipelineLog.header(input.sessionID, input.url, 'Shannon - Authentication Validation Log');
    } else if (!input.validateModel) {
      pipelineLog.header(input.sessionID, input.url);
    }

    return {
      runId: container.workspace.runId,
      workspacePath: container.workspace.workspacePath,
      paths: { ...container.workspace.paths },
      restoredIterationEntries: countRestoredIterationEntries(container.workspace.workspacePath),
    };
  });
}

/** The Temporal failure for a preflight check; transient provider errors are retried. */
function preflightFailure(error: unknown): ApplicationFailure {
  if (!(error instanceof PreflightError)) {
    return applicationFailureForError(error);
  }
  const message = error.message.slice(0, 500);
  if (error.retryable) {
    return retryableFailure(message, 'infrastructure');
  }
  const type = error.code === 'billing' ? PROVIDER_CREDITS_EXHAUSTED : error.code;
  return ApplicationFailure.nonRetryable(message, type, terminalFailureDetails(type));
}

/**
 * Cheap checks before any agent runs: the run's model and credential, then, when the run drives the
 * target, that the target answers. A failure here names its cause instead of surfacing later as an
 * agent error.
 */
export async function runPreflightValidation(
  input: DASTPipelineInput,
  includeTarget: boolean,
): Promise<RunMetricsEntry> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'preflight', async () => {
    pipelineLog.phase('preflight', 'start');
    const startedAt = Date.now();
    let costUsd = 0;
    try {
      ({ costUsd } = await checkCredentials());
      if (includeTarget) {
        await checkTarget(input.url);
      }
    } catch (error) {
      const failure = preflightFailure(error);
      pipelineLog.error(`Preflight failed: ${failure.message}`);
      throw failure;
    }
    const metrics: RunMetricsEntry = {
      agent: 'preflight',
      cost_usd: costUsd,
      duration_ms: Date.now() - startedAt,
      num_turns: 1,
    };
    logAgentMetrics('preflight', metrics);
    pipelineLog.phase('preflight', 'complete');
    return metrics;
  });
}

/**
 * Probe whether the resolved provider will serve the exploit workload before the pentest commits to
 * it. Anthropic and OpenAI gate exploitation work behind a cyber-access program, and xAI declines
 * it under its usage safeguards; an un-approved org otherwise has its exploit turns declined
 * mid-run. A decline fails terminally with actionable remediation; any other provider is a no-op.
 */
export async function runCyberAccessVerification(input: DASTPipelineInput): Promise<{
  gated: boolean;
  required: boolean;
  metrics?: RunMetricsEntry;
}> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'cyber_access', async () => {
    pipelineLog.phase('cyber-access', 'start');
    const usage = new CyberProbeUsage();
    const required = await verifyRunModelsCyberAccess(usage);
    const metrics = usage.toRunMetrics();
    pipelineLog.phase('cyber-access', 'complete');
    return { gated: false, required, ...(metrics ? { metrics } : {}) };
  });
}

class CyberProbeUsage {
  private readonly metrics = { cost_usd: 0, duration_ms: 0, num_turns: 0 };

  record(response: CyberAccessResult['response'], durationMs: number): void {
    if (!response) return;
    this.metrics.cost_usd += response.usage?.cost?.total ?? 0;
    this.metrics.duration_ms += durationMs;
    this.metrics.num_turns += 1;
  }

  toRunMetrics(): RunMetricsEntry | null {
    if (this.metrics.num_turns === 0) return null;
    return { agent: 'cyber-access-verification', ...this.metrics };
  }
}

/** Check Daybreak access with the credential pi resolves (an API key or a Pi OAuth login). */
async function checkDaybreakAccess(selection: ModelSelection): Promise<DaybreakAccess> {
  let apiKey: string | undefined;
  try {
    apiKey = (await selection.modelRuntime.getAuth(selection.providerId))?.auth.apiKey;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pipelineLog.info(`Cyber-access verification: Daybreak unverified (credential error: ${message.slice(0, 200)})`);
    return { status: 'unverified', transient: true, checkCode: 'daybreak-credential-error' };
  }
  if (!apiKey) {
    pipelineLog.info('Cyber-access verification: Daybreak unverified (no credential resolved)');
    return { status: 'unverified', transient: false, checkCode: 'daybreak-no-credential' };
  }

  const access = await verifyDaybreakAccess(selection.providerId, selection.model.baseUrl, apiKey, selection.modelId);
  const detail = access.status === 'unverified' ? ` (${access.checkCode})` : '';
  pipelineLog.info(`Cyber-access verification: Daybreak ${access.status}${detail} for ${selection.modelId}`);
  return access;
}

/** The failure for a Daybreak check that did not confirm access; transient ones are retried. */
function daybreakFailure(access: Exclude<DaybreakAccess, { status: 'enabled' }>, modelId: string): ApplicationFailure {
  if (access.status === 'declined') {
    const type: FailureCode = 'openai_cyber_access_required';
    return ApplicationFailure.nonRetryable(
      `openai has no Daybreak access program enabled for "${modelId}"`,
      type,
      terminalFailureDetails(type),
    );
  }
  const type = 'CyberAccessUnverifiedError';
  const message = `Daybreak access could not be verified for "${modelId}"`;
  const details = { failureType: type, failureCheckCode: access.checkCode };
  return access.transient
    ? ApplicationFailure.retryable(message, type, details)
    : ApplicationFailure.nonRetryable(message, type, details);
}

/** Returns whether the provider is one this check covers; any other provider needs none. */
async function verifyRunModelsCyberAccess(usage: CyberProbeUsage): Promise<boolean> {
  // OpenAI must confirm access through Daybreak; Anthropic and xAI gate only on a confirmed decline.
  let selection: ModelSelection;
  try {
    selection = await resolveModelSelection();
  } catch (error) {
    // Preflight resolves the model first; an unusable model setup still fails here without retrying.
    if (error instanceof ModelResolutionError) {
      throw ApplicationFailure.nonRetryable(error.message, error.code, terminalFailureDetails(error.code));
    }
    throw error;
  }
  const modelId = selection.modelId;
  const providerId = selection.providerId;
  if (!isCyberGatedProvider(providerId)) {
    pipelineLog.info(`Cyber-access verification skipped for non-gated provider "${providerId}"`);
    return false;
  }

  if (usesDaybreakCheck(providerId)) {
    if (runsWithoutDaybreak(selection.model)) {
      pipelineLog.info(`Cyber-access verification skipped (${modelId} runs without Daybreak)`);
      return true;
    }
    const access = await checkDaybreakAccess(selection);
    if (access.status !== 'enabled') throw daybreakFailure(access, modelId);
    pipelineLog.info(`Cyber-access verification passed (${providerId}, ${modelId})`);
    return true;
  }

  const startedAt = Date.now();
  const result = await verifyCyberAccess(selection.model, selection.modelRuntime, providerId);
  usage.record(result.response, Date.now() - startedAt);

  // A decline surfaces as an errored turn whose message carries the provider's cyber-safeguard
  // marker. Anything else — a served turn, a transient error — passes.
  if (result.response?.stopReason === 'error' && isCyberSafeguardDecline(providerId, result.response)) {
    pipelineLog.error(`Cyber-access verification declined by ${providerId} for model "${modelId}"`);
    // A decline is matched only on a cyber-gated provider's own markers, so the type is defined.
    const cyberType = cyberAccessErrorType(providerId) ?? 'openai_cyber_access_required';
    throw ApplicationFailure.nonRetryable(
      `${result.providerId} declined the exploit workload for model "${modelId}"`,
      cyberType,
      terminalFailureDetails(cyberType),
    );
  }
  pipelineLog.info(`Cyber-access verification passed (${providerId}, ${modelId})`);
  return true;
}

/**
 * Confirm the target page loads in the pipeline's browser before any agent depends on it.
 *
 * Runs on every normal run, authenticated or not. A page that does not load fails the run
 * non-retryably with type target_page_not_loaded; the message carries the agent's diagnostic for
 * logs, and the user-facing copy is selected from the type alone.
 */
export async function runBrowserPreflightCheck(input: DASTPipelineInput): Promise<RunMetricsEntry | null> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'browser_preflight', async () => {
    const { interval: hb, abortController } = startHeartbeat('browser-preflight');

    try {
      pipelineLog.phase('browser-preflight', 'start');

      const { result, metrics } = await browserPreflight.run(input.url, {
        cwd: container.workspace.workspacePath,
        abortController,
        promptsDir: runConfig.promptsDir,
      });

      if (metrics) {
        logAgentMetrics('browser-preflight', metrics);
      }

      if (!result.target_page_loaded) {
        const failureDetail = result.failure_detail?.trim() || 'No diagnostic was reported.';
        pipelineLog.error(`Browser preflight: target page did not load: ${failureDetail}`);
        throw ApplicationFailure.nonRetryable(
          `Target URL ${input.url} did not load in the scanner's browser. Details: ${failureDetail}`.slice(0, 500),
          'target_page_not_loaded',
          terminalFailureDetails('target_page_not_loaded'),
        );
      }

      pipelineLog.phase('browser-preflight', 'complete');
      return metrics ? { agent: 'browser-preflight', ...metrics } : null;
    } catch (err) {
      if (err instanceof ApplicationFailure) {
        throw err;
      }
      throw applicationFailureForError(err);
    } finally {
      clearInterval(hb);
    }
  });
}

/** Preflight credential validation — fails the workflow before recon burns budget. */
export async function runAuthenticationValidation(input: DASTPipelineInput): Promise<RunMetricsEntry | null> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'auth_validation', async () => {
    const authentication = runConfig.scanConfig.authentication;
    if (!authentication) {
      pipelineLog.info('Auth validation: no authentication configured — skipping');
      return null;
    }

    const credentials = runConfig.scanConfig.credentials ?? null;
    const { interval: hb, abortController } = startHeartbeat('validate-authentication');

    try {
      pipelineLog.phase('auth-validation', 'start');

      const { result, metrics } = await validateAuthentication.run(input.url, {
        cwd: container.workspace.workspacePath,
        credentials,
        authentication,
        model: runConfig.models.default,
        abortController,
        promptsDir: runConfig.promptsDir,
      });

      if (metrics) {
        logAgentMetrics('validate-authentication', metrics);
      }

      if (!result.login_success) {
        const failurePoint = result.failure_point ?? 'out_of_band';
        const failureDetail =
          result.failure_detail?.trim() || 'Login failed without a specific diagnostic from the validator agent.';
        pipelineLog.error(`Auth validation failed at "${failurePoint}": ${failureDetail}`);
        // The login's spend rides on the failure, so the run summary still counts it.
        throw new AuthLoginFailedError(`Auth check failed (${failurePoint.replace(/_/g, ' ')}) - ${failureDetail}`, {
          failurePoint,
          failureDetail,
          loginFlow: authentication.login_flow,
          successCondition: authentication.success_condition,
          ...(metrics && { spentMetrics: metrics }),
        });
      }

      pipelineLog.phase('auth-validation', 'complete');
      return metrics ? { agent: 'validate-authentication', ...metrics } : null;
    } catch (err) {
      if (err instanceof AuthLoginFailedError) {
        throw ApplicationFailure.nonRetryable(
          err.message.slice(0, 500),
          'AuthLoginFailedError',
          terminalFailureDetails('AuthLoginFailedError', err.context ?? undefined),
        );
      }
      throw applicationFailureForError(err);
    } finally {
      clearInterval(hb);
    }
  });
}

/**
 * Executes the entire Phase 1 reconnaissance pipeline:
 * MITM proxy start -> WhatWeb -> recon agent -> proxy stop -> HAR-to-OpenAPI -> optional spec merge.
 */
export async function runReconPhase(input: DASTPipelineInput): Promise<ReconPhaseResult> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'recon', async () => {
    const { interval: hb, abortController } = startHeartbeat('recon');

    try {
      const { paths } = container.workspace;
      const skipRecon = !!input.workspaceName && container.workspace.reconDeliverablesExist();

      if (input.workspaceName && !skipRecon) {
        pipelineLog.warn('Workspace missing required deliverables (openapi.yaml, recon-output.json)');
        pipelineLog.warn('Running full recon phase');
      }

      const { reconData, metrics } = await container.recon.run(paths, skipRecon, abortController);
      container.recon.mergeUserOpenAPI(paths.openapi);

      return {
        reconData,
        metrics,
        skipped: skipRecon,
      };
    } catch (err) {
      throw applicationFailureForError(err);
    } finally {
      clearInterval(hb);
    }
  });
}

/**
 * Resolves effective credentials (config-provided vs recon-discovered)
 * and seeds memory with user context and recon assets.
 */
export async function prepareStrategyPhase(
  input: DASTPipelineInput,
  reconResult: ReconPhaseResult,
): Promise<PrepareStrategyResult> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'prepare_strategy', () => {
    const { memory } = loadMemoryAndQueue(container.workspace.workspacePath);

    const configCredentials = runConfig.scanConfig.credentials ?? null;
    let effectiveCredentials: Credentials | Credentials[] | null = configCredentials;

    if (!hasCredentials(configCredentials)) {
      const discovered = reconResult.reconData.reconOutput.discovered_credentials;
      if (discovered && discovered.length > 0) {
        pipelineLog.info('Credential discovery', { count: discovered.length });
        effectiveCredentials = discovered as Credentials[];
      } else {
        pipelineLog.info('No credentials provided or discovered, running unauthenticated tests only');
      }
    }

    const hasTotpEnabled = hasTotpCredentials(effectiveCredentials);
    const credentialLabels = computeCredentialLabels(effectiveCredentials);

    // Seed user context and recon assets into memory
    if (runConfig.scanConfig.context) {
      memory.seedUserContext(runConfig.scanConfig.context);
    }
    memory.seedReconAssets(reconResult.reconData.reconOutput);

    return { effectiveCredentials, hasTotpEnabled, credentialLabels };
  });
}

/**
 * Runs the strategy agent to decide the next dispatch.
 * On first call with empty queue, runs init (generates hypotheses).
 * On subsequent calls, runs update (selects next hypothesis).
 */
export async function runStrategyAgent(
  input: DASTPipelineInput,
  reconData: ReconData,
  effectiveCredentials: Credentials | Credentials[] | null,
  _hasTotpEnabled: boolean,
  lastResultSummary: string | null,
  isFirstCall: boolean,
  credentialLabels: string[] = [],
  iteration = 1,
): Promise<StrategyDecision> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'strategy_loop', async () => {
    setAgentIteration(iteration);
    const { memory, hypothesisQueue } = loadMemoryAndQueue(container.workspace.workspacePath);
    const { interval: hb, abortController } = startHeartbeat('strategy');

    try {
      const metrics: RunMetricsEntry[] = [];
      const hasExistingWork =
        hypothesisQueue.getAll().length > 0 ||
        memory.getAll().some((e) => e.type === 'verification' || e.type === 'explore');

      if (isFirstCall && hasExistingWork) {
        pipelineLog.info('Resumed run detected — using strategy update instead of init', {
          queueSize: hypothesisQueue.getAll().length,
          memoryEntries: memory.getAll().length,
        });
      }

      if (isFirstCall && !hasExistingWork) {
        // Phase 2A: Initialize hypothesis queue
        pipelineLog.phase('strategy-init', 'start');
        const initResult = await strategyAgent.init(reconData, input.url, {
          cwd: container.workspace.workspacePath,
          credentials: effectiveCredentials,
          credentialLabels,
          focus: runConfig.scanConfig.focus,
          avoid: runConfig.scanConfig.avoid,
          rulesOfEngagement: runConfig.scanConfig.rules_of_engagement,
          hypothesisQueue,
          model: runConfig.models.strategy,
          abortController,
          promptsDir: runConfig.promptsDir,
        });

        if (initResult.metrics) {
          metrics.push({ agent: 'strategy-init', ...initResult.metrics });
          logAgentMetrics('strategy-init', initResult.metrics);
        }
        memory.save();
        hypothesisQueue.load();

        const active = hypothesisQueue.getActive();
        const total = hypothesisQueue.getAll().length;
        pipelineLog.info('Hypotheses initialized', { total });
        for (const h of active.slice(0, 5)) {
          pipelineLog.info(`  ${h.id}: [${h.confidence.toUpperCase()}] ${h.description}`);
        }
        if (active.length > 5) {
          pipelineLog.info(`  ... and ${active.length - 5} more`);
        }

        if (initResult.termination) {
          pipelineLog.info('Strategy terminated during init', {
            reason: initResult.termination.reason,
          });
          return {
            shouldTerminate: true,
            terminationReason: initResult.termination.reason,
            metrics,
            isInit: true,
          };
        }

        if (initResult.selection) {
          const selectedHypothesis = hypothesisQueue.getById(initResult.selection.id);
          const dispatchType: 'verification' | 'explore' =
            initResult.selection.action === 'verify' ? 'verification' : 'explore';
          return {
            shouldTerminate: false,
            dispatchType,
            hypothesisId: initResult.selection.id,
            hypothesisTarget: selectedHypothesis?.target,
            hypothesisDescription: selectedHypothesis?.description,
            hypothesisContext: initResult.selection.context,
            hypothesisCategory: selectedHypothesis?.category,
            hypothesisCredential: initResult.selection.credential,
            metrics,
            isInit: true,
          };
        }

        return {
          shouldTerminate: true,
          terminationReason: 'No selection from init',
          metrics,
          isInit: true,
        };
      }

      // Phase 2B: Strategy update iteration
      let effectiveLastResult = lastResultSummary;
      if (!effectiveLastResult && hasExistingWork) {
        effectiveLastResult =
          'Run resumed after interruption. No last result available — review memory and hypothesis queue for current state.';
      }

      const updateResult = await strategyAgent.update(reconData, input.url, {
        cwd: container.workspace.workspacePath,
        memory,
        credentials: effectiveCredentials,
        credentialLabels,
        focus: runConfig.scanConfig.focus,
        avoid: runConfig.scanConfig.avoid,
        rulesOfEngagement: runConfig.scanConfig.rules_of_engagement,
        hypothesisQueue,
        lastResultSummary: effectiveLastResult,
        model: runConfig.models.strategy,
        abortController,
        promptsDir: runConfig.promptsDir,
      });

      if (updateResult.metrics) {
        metrics.push({ agent: 'strategy', ...updateResult.metrics });
        logAgentMetrics('strategy', updateResult.metrics);
      }
      hypothesisQueue.load();

      if (updateResult.termination) {
        pipelineLog.info('Strategy terminated', { reason: updateResult.termination.reason });
        return {
          shouldTerminate: true,
          terminationReason: updateResult.termination.reason,
          metrics,
          isInit: false,
        };
      }

      if (updateResult.selection) {
        const selectedHypothesis = hypothesisQueue.getById(updateResult.selection.id);
        const dispatchType: 'verification' | 'explore' =
          updateResult.selection.action === 'verify' ? 'verification' : 'explore';
        return {
          shouldTerminate: false,
          dispatchType,
          hypothesisId: updateResult.selection.id,
          hypothesisTarget: selectedHypothesis?.target,
          hypothesisDescription: selectedHypothesis?.description,
          hypothesisContext: updateResult.selection.context,
          hypothesisCategory: selectedHypothesis?.category,
          hypothesisCredential: updateResult.selection.credential,
          metrics,
          isInit: false,
        };
      }

      return {
        shouldTerminate: true,
        terminationReason: 'No selection from update',
        metrics,
        isInit: false,
      };
    } catch (err) {
      throw applicationFailureForError(err);
    } finally {
      clearInterval(hb);
    }
  });
}

/**
 * Executes a verification agent against a specific hypothesis.
 * Updates memory and hypothesis queue.
 */
export async function runVerificationAgent(
  input: DASTPipelineInput,
  hypothesisId: string,
  target: string,
  description: string,
  context: string,
  category: string,
  effectiveCredentials: Credentials | Credentials[] | null,
  hasTotpEnabled: boolean,
  hypothesisCredential?: string,
  iteration = 1,
): Promise<DispatchActivityResult> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'strategy_loop', async () => {
    setAgentIteration(iteration);
    const { memory, hypothesisQueue } = loadMemoryAndQueue(container.workspace.workspacePath);
    const { interval: hb, abortController } = startHeartbeat('verification');

    try {
      const hypothesis: HypothesisDispatch = {
        type: 'verification',
        target,
        description,
        context,
        category,
      };

      let authProfileDir: string | undefined;
      if (hypothesisCredential === 'unauthenticated') {
        authProfileDir = container.workspace.profilePathUnauthenticated();
      } else if (hypothesisCredential) {
        authProfileDir = container.workspace.profilePathForCredential(hypothesisCredential);
      }

      pipelineLog.agent('verification', 'start');
      pipelineLog.info(`Hypothesis: ${hypothesisId}: ${description}`, { target });

      const agentResult = await verification.run(hypothesis, input.url, {
        cwd: container.workspace.workspacePath,
        credentials: effectiveCredentials,
        avoid: runConfig.scanConfig.avoid,
        rulesOfEngagement: runConfig.scanConfig.rules_of_engagement,
        hasTotpEnabled,
        authentication: runConfig.scanConfig.authentication,
        model: runConfig.models.verification,
        abortController,
        authProfileDir,
        dispatchedCredentialLabel: hypothesisCredential,
        promptsDir: runConfig.promptsDir,
      });

      const metrics: RunMetricsEntry[] = [];
      if (agentResult.metrics) {
        metrics.push({ agent: 'verification', ...agentResult.metrics });
        logAgentMetrics('verification', agentResult.metrics);
      }

      memory.add(hypothesis, agentResult.result, hypothesisId);
      const verdictDisplay = isSuccessVerdict(agentResult.result.verdict!) ? 'SUCCESS' : 'FAILED';
      pipelineLog.info(`Result: ${verdictDisplay}`, {
        verdict: verdictDisplay,
        details: agentResult.result.details,
      });

      if (isSuccessVerdict(agentResult.result.verdict!)) {
        hypothesisQueue.markVerified(hypothesisId);
      }

      const summary = agentResult.result.summary || agentResult.result.details;
      const resultSummary = `${hypothesisId} ${verdictDisplay}: ${summary}`;

      return { metrics, verdictDisplay, resultSummary, skipped: false };
    } catch (err) {
      // A verification agent that cannot terminate (timed out after every
      // internal retry) is a terminal, graceful give-up: mark the hypothesis
      // so the strategy loop won't re-select it and move on, rather than
      // letting Temporal re-run this 2h activity up to its maximumAttempts.
      if (err instanceof AgentTimeoutError) {
        pipelineLog.warn('Verification agent timed out, marking hypothesis inconclusive', {
          hypothesisId,
          target,
        });

        const timeoutNote =
          'INCONCLUSIVE — the verification agent could not terminate on this hypothesis ' +
          'within its time budget (timed out after 3 attempts). It was marked disproven only ' +
          'to keep the pipeline moving; this is NOT a clean disproof. Only revisit this ' +
          'hypothesis if all other active hypotheses have been tested.';

        hypothesisQueue.updateOne(hypothesisId, { status: 'disproven' });

        const timeoutHypothesis: HypothesisDispatch = {
          type: 'verification',
          target,
          description,
          context,
          category,
        };
        const timeoutOutcome: MemoryOutcome = {
          verdict: 'inconclusive',
          summary: timeoutNote,
          details: timeoutNote,
          failure_details: timeoutNote,
        };
        memory.add(timeoutHypothesis, timeoutOutcome, hypothesisId);

        const resultSummary = `${hypothesisId} INCONCLUSIVE (timeout): verification agent could not terminate; marked disproven, revisit only if all else tested`;
        const spent = spentMetricsOf(err);
        return {
          metrics: spent ? [{ agent: 'verification', ...spent }] : [],
          verdictDisplay: 'FAILED',
          resultSummary,
          skipped: false,
        };
      }
      throw applicationFailureForError(err);
    } finally {
      clearInterval(hb);
    }
  });
}

/**
 * Executes an explore agent against a specific hypothesis.
 * Updates memory.
 */
export async function runExploreAgent(
  input: DASTPipelineInput,
  hypothesisId: string,
  target: string,
  description: string,
  context: string,
  category: string,
  effectiveCredentials: Credentials | Credentials[] | null,
  hasTotpEnabled: boolean,
  hypothesisCredential?: string,
  iteration = 1,
): Promise<DispatchActivityResult> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'strategy_loop', async () => {
    setAgentIteration(iteration);
    const { memory } = loadMemoryAndQueue(container.workspace.workspacePath);
    const { interval: hb, abortController } = startHeartbeat('explore');

    try {
      const hypothesis: HypothesisDispatch = {
        type: 'explore',
        target,
        description,
        context,
        category,
      };

      let authProfileDir: string | undefined;
      if (hypothesisCredential === 'unauthenticated') {
        authProfileDir = container.workspace.profilePathUnauthenticated();
      } else if (hypothesisCredential) {
        authProfileDir = container.workspace.profilePathForCredential(hypothesisCredential);
      }

      pipelineLog.agent('explore', 'start');
      pipelineLog.info(`Hypothesis: ${hypothesisId}: ${description}`, { target });

      const agentResult = await explore.run(hypothesis, input.url, {
        cwd: container.workspace.workspacePath,
        credentials: effectiveCredentials,
        avoid: runConfig.scanConfig.avoid,
        rulesOfEngagement: runConfig.scanConfig.rules_of_engagement,
        hasTotpEnabled,
        authentication: runConfig.scanConfig.authentication,
        model: runConfig.models.explore,
        abortController,
        authProfileDir,
        dispatchedCredentialLabel: hypothesisCredential,
        promptsDir: runConfig.promptsDir,
      });

      const metrics: RunMetricsEntry[] = [];
      if (agentResult.metrics) {
        metrics.push({ agent: 'explore', ...agentResult.metrics });
        logAgentMetrics('explore', agentResult.metrics);
      }

      memory.add(hypothesis, agentResult.result, hypothesisId);
      const verdictDisplay = isSuccessVerdict(agentResult.result.verdict!) ? 'SUCCESS' : 'FAILED';
      pipelineLog.info(`Result: ${verdictDisplay}`, {
        verdict: verdictDisplay,
        details: agentResult.result.details,
      });

      const summary = agentResult.result.summary || agentResult.result.details;
      const resultSummary = `${hypothesisId} ${verdictDisplay}: ${summary}`;

      return { metrics, verdictDisplay, resultSummary, skipped: false };
    } catch (err) {
      throw applicationFailureForError(err);
    } finally {
      clearInterval(hb);
    }
  });
}

/**
 * Executes the reporter agent to generate the final vulnerability report.
 */
export async function runReporterAgent(input: DASTPipelineInput): Promise<RunMetricsEntry[]> {
  const { runConfig } = loadRunConfig(input);
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'reporting', async () => {
    const { memory } = loadMemoryAndQueue(container.workspace.workspacePath);
    const { interval: hb, abortController } = startHeartbeat('reporter');

    try {
      pipelineLog.phase('reporting', 'start');

      const reporterResult = await reporter.run(input.url, {
        memory,
        whatwebPath: container.workspace.paths.whatweb,
        focus: runConfig.scanConfig.focus,
        avoid: runConfig.scanConfig.avoid,
        rulesOfEngagement: runConfig.scanConfig.rules_of_engagement,
        reportConfig: runConfig.scanConfig.report,
        cwd: container.workspace.workspacePath,
        model: runConfig.models.reporter,
        abortController,
        promptsDir: runConfig.promptsDir,
      });

      const metrics: RunMetricsEntry[] = [];
      if (reporterResult.metrics) {
        metrics.push({ agent: 'reporter', ...reporterResult.metrics });
        logAgentMetrics('reporter', reporterResult.metrics);
      }

      return metrics;
    } catch (err) {
      throw applicationFailureForError(err);
    } finally {
      clearInterval(hb);
    }
  });
}

/** The model a run uses, as SHANNON_AI_MODEL names it, for the validation summary. */
function resolveModelSpecLabel(): string {
  try {
    const { providerId, modelId } = resolveModelSpec();
    return `${providerId}:${modelId}`;
  } catch {
    return process.env.SHANNON_AI_MODEL ?? 'unknown';
  }
}

/** One Checks line, worded as the white-box validation summary words it. */
function formatValidationCheck(check: ValidationCheck): string {
  const duration = check.durationMs !== undefined ? ` (${formatDuration(Math.max(0, check.durationMs))})` : '';
  switch (check.status) {
    case 'completed':
      return `  - ${check.label} — OK${duration}`;
    case 'failed':
      return `  - ${check.label} — FAILED${duration}`;
    case 'not-required':
      return `  - ${check.label} — not required for this provider`;
    default:
      return `  - ${check.label} — incomplete${duration}`;
  }
}

/**
 * Writes run summary and cleans up the Container.
 * Runs on the success, failure, and cancellation paths; `status` carries the
 * workflow's real terminal state.
 * Returns the absolute path to the report.md file.
 */
export async function finalizeRun(
  input: DASTPipelineInput,
  metrics: RunMetricsEntry[],
  status: 'completed' | 'failed' | 'cancelled',
  context: FinalizeContext = {},
): Promise<string | undefined> {
  // Finalization must run after any failure, a config error included. The
  // config only shapes the Container here, so an invalid one finalizes with an
  // empty scan config instead of throwing.
  const parsed = parseScanConfig(input.configYaml);
  const runConfig = buildRunConfig(input, parsed.valid ? parsed.config : {});
  const container = getOrCreateContainer(input.sessionID, runConfig);
  return withLogContexts(container, input.sessionID, input.url, 'finalize', async () => {
    if (!parsed.valid) {
      pipelineLog.error(`Finalizing without scan config. ${summarizeConfigErrors(parsed.errors)}`);
    }
    logRunSummary(metrics);

    const { memory } = loadMemoryAndQueue(container.workspace.workspacePath);
    const successes = memory.getSuccesses();

    let totalDurationMs = 0;
    let totalCostUsd = 0;
    const agentMap = new Map<string, { durationMs: number; costUsd: number; count: number }>();

    for (const m of metrics) {
      const dur = m.duration_ms ?? 0;
      const cost = m.cost_usd ?? 0;
      totalDurationMs += dur;
      totalCostUsd += cost;

      const existing = agentMap.get(m.agent);
      if (existing) {
        existing.durationMs += dur;
        existing.costUsd += cost;
        existing.count += 1;
      } else {
        agentMap.set(m.agent, { durationMs: dur, costUsd: cost, count: 1 });
      }
    }

    const agentBreakdown = Array.from(agentMap.entries()).map(([name, data]) => ({
      name,
      durationMs: data.durationMs,
      costUsd: data.costUsd,
      count: data.count,
    }));

    try {
      const removed = container.workspace.removeBrowserProfiles();
      if (removed > 0) pipelineLog.info(`Removed ${removed} browser profile(s) holding signed-in sessions`);
    } catch (err) {
      pipelineLog.warn(`Could not remove browser profiles: ${(err as Error).message}`);
    }

    // Duration is elapsed time, as the white-box summary reports it; a validation-only run also lists
    // its model and checks.
    const validation = context.validation;
    pipelineLog.complete({
      status,
      durationMs: context.wallDurationMs ?? totalDurationMs,
      totalCostUsd,
      vulnCount: successes.length,
      agentBreakdown,
      ...(validation && {
        validation: { model: resolveModelSpecLabel(), checks: validation.checks.map(formatValidationCheck) },
      }),
      ...(context.failure && { error: failureSummaryLines(context.failure) }),
    });

    await closePipelineLog();

    const reportPath = container.workspace.paths.report;
    removeContainer(input.sessionID);
    return reportPath;
  });
}
