import {
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  log,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';
import {
  TARGET_DOWN_ERROR_TYPE,
  TARGET_LIVENESS_ACTIVITY_RETRY,
  TARGET_LIVENESS_ACTIVITY_TIMEOUT,
  TARGET_LIVENESS_HEARTBEAT_TIMEOUT,
  TARGET_UNREACHABLE_MID_RUN_ERROR_TYPE,
  TARGET_UNREACHABLE_MID_RUN_MESSAGE,
} from '../shared/target-liveness-policy.js';
import { type TerminalFailureDetails, terminalFailureDetails } from '../shared/terminal-failure.js';
import type * as activities from './activities.js';
import type {
  AgentMetrics,
  DASTPipelineInput,
  DASTPipelineProgress,
  DispatchActivityResult,
  FinalizeContext,
  PipelineResult,
  PipelineRunMode,
  StrategyDecision,
  ValidationCheck,
} from './shared.js';
import {
  assertValidMaxIterations,
  getProgress,
  PRODUCTION_RETRY,
  resolveZeroAllowancePath,
  TESTING_RETRY,
  unwrapErrorTypeAndMessage,
  ZERO_ALLOWANCE_REFUSAL_MESSAGE,
  ZERO_ALLOWANCE_REFUSAL_TYPE,
} from './shared.js';

// ============================================================================
// ACTIVITY PROXIES
// ============================================================================

interface RetryProfile {
  readonly initialInterval: string;
  readonly maximumInterval: string;
  readonly backoffCoefficient: number;
  readonly maximumAttempts: number;
  readonly nonRetryableErrorTypes: readonly string[];
}

function buildRetryOptions(profile: RetryProfile) {
  return {
    initialInterval: profile.initialInterval,
    maximumInterval: profile.maximumInterval,
    backoffCoefficient: profile.backoffCoefficient,
    maximumAttempts: profile.maximumAttempts,
    nonRetryableErrorTypes: [...profile.nonRetryableErrorTypes],
  };
}

// ============================================================================
// HELPERS
// ============================================================================

// One long-running activity probes the target and runs its own retries, so healthy probes add
// nothing to history. TRY_CANCEL: the agents finishing need not wait for it to notice the cancel.
const livenessActs = proxyActivities<typeof activities>({
  startToCloseTimeout: TARGET_LIVENESS_ACTIVITY_TIMEOUT,
  heartbeatTimeout: TARGET_LIVENESS_HEARTBEAT_TIMEOUT,
  retry: TARGET_LIVENESS_ACTIVITY_RETRY,
  cancellationType: 'TRY_CANCEL',
});

/** Whether the liveness activity ended because the target stayed down, rather than for a reason of its own. */
function isTargetDown(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof ApplicationFailure && current.type === TARGET_DOWN_ERROR_TYPE) return true;
    current = current.cause;
  }
  return false;
}

/**
 * Runs `work` while a liveness check watches the target. When the target stays down through every
 * retry, the work is cancelled and the run fails with TargetUnreachableMidRunError. A liveness
 * activity that ends for any other reason, such as its worker restarting too often, only stops
 * the check.
 */
async function runWhileTargetAnswers<T>(targetUrl: string, work: () => Promise<T>): Promise<T> {
  let targetLost = false;
  const workScope = new CancellationScope();
  const watchScope = new CancellationScope();
  const watching = watchScope.run(async () => {
    try {
      await livenessActs.watchTargetLiveness(targetUrl);
    } catch (error) {
      if (isCancellation(error)) return;
      if (isTargetDown(error)) {
        log.warn('Target stopped responding; stopping the pentest');
        targetLost = true;
        workScope.cancel();
        return;
      }
      log.warn('Target liveness check stopped', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  const targetUnreachable = () =>
    ApplicationFailure.nonRetryable(
      TARGET_UNREACHABLE_MID_RUN_MESSAGE,
      TARGET_UNREACHABLE_MID_RUN_ERROR_TYPE,
      terminalFailureDetails(TARGET_UNREACHABLE_MID_RUN_ERROR_TYPE),
    );
  try {
    const result = await workScope.run(work);
    if (targetLost) throw targetUnreachable();
    return result;
  } catch (error) {
    if (targetLost) throw targetUnreachable();
    throw error;
  } finally {
    watchScope.cancel();
    await watching;
  }
}

/** The terminal-failure details already attached to the error, else ones built from its type. */
function terminalFailureFor(error: unknown): TerminalFailureDetails {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof ApplicationFailure) {
      const first: unknown = current.details?.[0];
      if (
        first !== null &&
        typeof first === 'object' &&
        typeof (first as { failureType?: unknown }).failureType === 'string'
      ) {
        return first as TerminalFailureDetails;
      }
    }
    current = current.cause;
  }
  return terminalFailureDetails(unwrapErrorTypeAndMessage(error).type ?? 'unknown');
}

/** When a validation gate started and finished, in workflow time; unset until it starts. */
interface GateTiming {
  startedAt?: number;
  endedAt?: number;
  required?: boolean;
}

/** One Checks entry for a gate that started: OK when it finished, else failed or incomplete. */
function gateCheck(label: string, gate: GateTiming, runFailed: boolean, now: number): ValidationCheck | undefined {
  if (gate.startedAt === undefined) return undefined;
  if (gate.endedAt === undefined) {
    return { label, status: runFailed ? 'failed' : 'incomplete', durationMs: now - gate.startedAt };
  }
  if (gate.required === false) return { label, status: 'not-required' };
  return { label, status: 'completed', durationMs: gate.endedAt - gate.startedAt };
}

/** The spend a failed activity attached to its failure, if any, so the summary still counts it. */
type SpentMetrics = { cost_usd?: number; duration_ms?: number; num_turns?: number };
function spentMetricsFrom(error: unknown): SpentMetrics | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof ApplicationFailure) {
      const first: unknown = current.details?.[0];
      if (first !== null && typeof first === 'object') {
        const spent = (first as { spentMetrics?: unknown }).spentMetrics;
        if (spent !== null && typeof spent === 'object') return spent as SpentMetrics;
      }
    }
    current = current.cause;
  }
  return undefined;
}

/** Totals over every agent run so far, for the run summary. */
function summarize(
  state: PipelineResult,
  terminationReason: string | undefined,
): NonNullable<PipelineResult['summary']> {
  let totalCostUsd = 0;
  let totalDurationMs = 0;
  let totalAgentTurns = 0;
  for (const m of state.metrics) {
    totalCostUsd += m.cost_usd ?? 0;
    totalDurationMs += m.duration_ms ?? 0;
    totalAgentTurns += m.num_turns ?? 0;
  }
  return {
    totalCostUsd,
    totalDurationMs,
    totalAgentTurns,
    iterationsCompleted: state.currentIteration,
    terminationReason,
  };
}

function computeAgentMetrics(metrics: PipelineResult['metrics']): Record<string, AgentMetrics> {
  const result: Record<string, AgentMetrics> = {};
  for (const m of metrics) {
    const existing = result[m.agent];
    if (existing) {
      existing.durationMs += m.duration_ms ?? 0;
      existing.costUsd += m.cost_usd ?? 0;
      existing.numTurns += m.num_turns ?? 0;
    } else {
      result[m.agent] = {
        durationMs: m.duration_ms ?? 0,
        costUsd: m.cost_usd ?? 0,
        inputTokens: 0,
        outputTokens: 0,
        numTurns: m.num_turns ?? 0,
      };
    }
  }
  return result;
}

// ============================================================================
// WORKFLOW
// ============================================================================

/**
 * Main DAST pipeline workflow.
 *
 * Phases: setup -> recon -> prepare_strategy -> strategy_loop -> reporting -> finalize.
 *
 * Supports:
 * - Queryable progress via getProgress
 * - Cancellation handling (returns output with cancelled=true)
 * - Failure handling (finalizes, then fails the workflow with the cause in its details)
 * - Per-agent metrics tracking for cost analysis
 */
export async function dastPipelineWorkflow(input: DASTPipelineInput): Promise<PipelineResult> {
  // The run's model and credential are resolved directly from the environment (SHANNON_AI_MODEL +
  // the provider's API key) and validated by the preflight model probe.

  const maxIterations = assertValidMaxIterations(input.pipelineTesting ? 3 : input.maxIterations);

  const retryProfile = input.pipelineTesting ? TESTING_RETRY : PRODUCTION_RETRY;

  const acts = proxyActivities<typeof activities>({
    startToCloseTimeout: '30 minutes',
    heartbeatTimeout: '15 minutes',
    retry: buildRetryOptions(retryProfile),
  });

  // Recon can take 10+ minutes with MITM proxy + agent execution
  const longActs = proxyActivities<typeof activities>({
    startToCloseTimeout: '2 hours',
    heartbeatTimeout: '15 minutes',
    retry: buildRetryOptions(retryProfile),
  });

  const authActs = proxyActivities<typeof activities>({
    startToCloseTimeout: '10 minutes',
    heartbeatTimeout: '10 minutes',
    retry: buildRetryOptions({
      initialInterval: '10 seconds',
      maximumInterval: '1 minute',
      backoffCoefficient: 2,
      maximumAttempts: 3,
      nonRetryableErrorTypes: PRODUCTION_RETRY.nonRetryableErrorTypes,
    }),
  });

  // Preflight checks the model, credential and target in seconds; transient provider errors retry.
  const preflightActs = proxyActivities<typeof activities>({
    startToCloseTimeout: '2 minutes',
    heartbeatTimeout: '2 minutes',
    retry: buildRetryOptions({
      initialInterval: '10 seconds',
      maximumInterval: '1 minute',
      backoffCoefficient: 2,
      maximumAttempts: 3,
      nonRetryableErrorTypes: PRODUCTION_RETRY.nonRetryableErrorTypes,
    }),
  });

  // Cyber-access verification probes the run's model before the pentest starts.
  const cyberVerificationActs = proxyActivities<typeof activities>({
    startToCloseTimeout: '2 minutes',
    heartbeatTimeout: '2 minutes',
    retry: buildRetryOptions({
      initialInterval: '10 seconds',
      maximumInterval: '1 minute',
      backoffCoefficient: 2,
      maximumAttempts: 3,
      nonRetryableErrorTypes: PRODUCTION_RETRY.nonRetryableErrorTypes,
    }),
  });

  const startTime = Date.now();

  // Validation-only runs list the gates they ran in their summary, as the white-box summary does.
  const preflightGate: GateTiming = {};
  const cyberGate: GateTiming = {};
  const isValidationRun = input.validateModel === true || input.authTestMode === true;
  const finalizeContext = (runFailed: boolean, failure?: TerminalFailureDetails): FinalizeContext => {
    const now = Date.now();
    const checks: ValidationCheck[] = [];
    const preflight = gateCheck('Preflight (LLM credentials, target URL)', preflightGate, runFailed, now);
    if (preflight) checks.push(preflight);
    if (input.validateModel === true) {
      const cyber = gateCheck('Cyber access verification', cyberGate, runFailed, now);
      if (cyber) checks.push(cyber);
    }
    return {
      wallDurationMs: now - startTime,
      ...(isValidationRun && { validation: { checks } }),
      ...(failure && {
        failure: {
          failureType: failure.failureType,
          ...(failure.failureCheckCode !== undefined && { failureCheckCode: failure.failureCheckCode }),
        },
      }),
    };
  };

  const state: PipelineResult = {
    phase: 'setup',
    currentIteration: 0,
    metrics: [],
    agentCounts: {},
  };

  // === Progress Query Handler ===
  let progressStatus: DASTPipelineProgress['status'] = 'running';
  let progressPhase: string | null = 'setup';
  let progressAgent: string | null = null;
  const completedAgents: string[] = [];
  let failedAgent: string | null = null;
  let progressError: string | null = null;

  setHandler(
    getProgress,
    (): DASTPipelineProgress => ({
      status: progressStatus,
      currentPhase: progressPhase,
      currentAgent: progressAgent,
      completedAgents: [...completedAgents],
      failedAgent,
      error: progressError,
      startTime,
      elapsedMs: Date.now() - startTime,
      agentMetrics: computeAgentMetrics(state.metrics),
      summary: state.summary
        ? {
            totalCostUsd: state.summary.totalCostUsd,
            totalDurationMs: state.summary.totalDurationMs,
            totalTurns: state.summary.totalAgentTurns,
            iterationsCompleted: state.summary.iterationsCompleted,
          }
        : null,
      currentIteration: state.currentIteration,
      maxIterations,
    }),
  );

  let terminationReason: string | undefined;

  try {
    // Phase 0: Setup workspace
    state.phase = 'setup';
    progressPhase = 'setup';
    log.info('Phase: setup');
    const setupResult = await acts.setupWorkspace(input);
    state.workspacePath = setupResult.workspacePath;

    // === Model Validation Mode: verify model/credential access only, no pentest ===
    if (input.validateModel) {
      log.info('Model validation mode: verifying model access only');
      progressAgent = 'preflight';
      preflightGate.startedAt = Date.now();
      state.metrics.push(await preflightActs.runPreflightValidation(input, false));
      preflightGate.endedAt = Date.now();
      progressAgent = null;
      cyberGate.startedAt = Date.now();
      const cyberCheck = await cyberVerificationActs.runCyberAccessVerification(input);
      cyberGate.endedAt = Date.now();
      cyberGate.required = cyberCheck.required;
      if (cyberCheck?.metrics) state.metrics.push(cyberCheck.metrics);
      state.phase = 'completed';
      progressStatus = 'completed';
      progressPhase = null;
      state.summary = summarize(state, undefined);
      try {
        await acts.finalizeRun(input, state.metrics, 'completed', finalizeContext(false));
      } catch {
        log.warn('Failed to finalize validation run');
      }
      return state;
    }

    // The budget spans resumes: each iteration leaves one explore or verification entry in memory, so
    // a resume gets what the restored entries left. None left: go straight to reporting.
    let runMode: PipelineRunMode = 'pentest';
    if (input.authTestMode) {
      runMode = 'auth-test';
    }
    const iterationsBefore = Math.min(setupResult.restoredIterationEntries ?? 0, maxIterations);
    const iterationAllowance = maxIterations - iterationsBefore;
    state.currentIteration = iterationsBefore;
    const zeroAllowance = resolveZeroAllowancePath(iterationAllowance, iterationsBefore, runMode);
    if (zeroAllowance.path === 'refuse') {
      throw ApplicationFailure.nonRetryable(
        ZERO_ALLOWANCE_REFUSAL_MESSAGE,
        ZERO_ALLOWANCE_REFUSAL_TYPE,
        terminalFailureDetails(ZERO_ALLOWANCE_REFUSAL_TYPE),
      );
    }

    // The target is checked only when the run will drive it; a zero-allowance skip goes straight to
    // reporting, which needs the model alone.
    log.info('Phase: preflight');
    const runDrivesTarget = runMode === 'auth-test' || zeroAllowance.path === 'normal';
    progressAgent = 'preflight';
    preflightGate.startedAt = Date.now();
    state.metrics.push(await preflightActs.runPreflightValidation(input, runDrivesTarget));
    preflightGate.endedAt = Date.now();
    progressAgent = null;

    // === Auth Test Mode: validate login only, no pentest ===
    if (input.authTestMode) {
      log.info('Auth test mode: running auth validation only');
      state.phase = 'auth_validation';
      progressPhase = 'auth_validation';
      progressAgent = 'validate-authentication';

      // A rejected login fails the activity, and with it the run.
      const authMetrics = await authActs.runAuthenticationValidation(input);
      if (authMetrics === null) {
        throw ApplicationFailure.nonRetryable(
          'An auth-validation run needs an authentication block in the config.',
          'config_error',
          terminalFailureDetails('config_error'),
        );
      }
      state.metrics.push(authMetrics);

      completedAgents.push('validate-authentication');
      progressAgent = null;
      state.phase = 'completed';

      progressStatus = 'completed';
      progressPhase = null;
      state.summary = summarize(state, undefined);
      try {
        await acts.finalizeRun(input, state.metrics, 'completed', finalizeContext(false));
      } catch {
        log.warn('Failed to finalize validation run');
      }
      return state;
    }

    // === Normal Mode: full multi-phase pipeline ===

    // A zero allowance (skip) reaches reporting without auth, recon or the
    // strategy loop; none of them contributes to a report from restored memory.
    if (zeroAllowance.path === 'normal') {
      const cyberCheck = await cyberVerificationActs.runCyberAccessVerification(input);
      // The check reports usage only when it called the model.
      if (cyberCheck?.metrics) state.metrics.push(cyberCheck.metrics);

      // Load the target page in the agents' browser before any agent depends on it. Runs on resume
      // too, since the network may have changed.
      state.phase = 'setup';
      progressPhase = 'setup';
      progressAgent = 'browser-preflight';
      log.info('Phase: browser preflight');
      const preflightMetrics = await authActs.runBrowserPreflightCheck(input);
      if (preflightMetrics) state.metrics.push(preflightMetrics);
      progressAgent = null;

      // A resume always logs in again here, before recon: browser sessions are deleted when a run
      // ends and credentials may have changed, so a login failure on resume is an ordinary one.
      state.phase = 'auth_validation';
      progressPhase = 'auth_validation';
      progressAgent = 'validate-authentication';
      log.info('Phase: auth_validation');
      const authMetrics = await authActs.runAuthenticationValidation(input);
      if (authMetrics) state.metrics.push(authMetrics);
      completedAgents.push('validate-authentication');
      progressAgent = null;

      // Recon and the strategy loop run under a target-liveness check; reporting reads the run's
      // own memory, so a target that drops afterwards does not cost the report.
      await runWhileTargetAnswers(input.url, async () => {
        // Phase 1: Reconnaissance. A resume reuses existing recon deliverables as they are, without
        // checking whether the target changed since; reachability is still checked by the browser
        // preflight and by recon's app_unreachable failure.
        state.phase = 'recon';
        progressPhase = 'recon';
        progressAgent = 'recon';
        log.info('Phase: recon');
        const reconResult = await longActs.runReconPhase(input);
        state.metrics.push(...reconResult.metrics);
        state.agentCounts.recon = (state.agentCounts.recon ?? 0) + 1;
        completedAgents.push('recon');
        progressAgent = null;

        // Phase 1.5: Prepare strategy (credential resolution + memory seeding)
        state.phase = 'prepare_strategy';
        progressPhase = 'prepare_strategy';
        log.info('Phase: prepare_strategy');
        const prepResult = await acts.prepareStrategyPhase(input, reconResult);

        // Phase 2: Strategy loop
        state.phase = 'strategy_loop';
        progressPhase = 'strategy_loop';
        log.info('Phase: strategy_loop', { maxIterations, iterationsBefore, iterationAllowance });
        let lastResultSummary: string | null = null;
        let isFirstCall = true;

        for (let i = 0; i < iterationAllowance; i++) {
          state.currentIteration = iterationsBefore + i + 1;
          log.info('Strategy iteration', { iteration: state.currentIteration });

          progressAgent = 'strategy';
          const decision: StrategyDecision = await acts.runStrategyAgent(
            input,
            reconResult.reconData,
            prepResult.effectiveCredentials,
            prepResult.hasTotpEnabled,
            lastResultSummary,
            isFirstCall,
            prepResult.credentialLabels,
            state.currentIteration,
          );
          state.metrics.push(...decision.metrics);
          const strategyKey = isFirstCall ? 'strategy-init' : 'strategy';
          state.agentCounts[strategyKey] = (state.agentCounts[strategyKey] ?? 0) + 1;
          completedAgents.push(strategyKey);
          isFirstCall = false;

          if (decision.shouldTerminate) {
            log.info('Strategy terminated', { reason: decision.terminationReason });
            terminationReason = decision.terminationReason;
            break;
          }

          // Dispatch based on decision
          log.info('Dispatching agent', {
            type: decision.dispatchType,
            hypothesisId: decision.hypothesisId,
          });
          let dispatchResult: DispatchActivityResult;
          if (decision.dispatchType === 'verification') {
            progressAgent = 'verification';
            dispatchResult = await longActs.runVerificationAgent(
              input,
              decision.hypothesisId!,
              decision.hypothesisTarget!,
              decision.hypothesisDescription!,
              decision.hypothesisContext || '',
              decision.hypothesisCategory || '',
              prepResult.effectiveCredentials,
              prepResult.hasTotpEnabled,
              decision.hypothesisCredential,
              state.currentIteration,
            );
            state.agentCounts.verification = (state.agentCounts.verification ?? 0) + 1;
            completedAgents.push('verification');
          } else {
            progressAgent = 'explore';
            dispatchResult = await longActs.runExploreAgent(
              input,
              decision.hypothesisId!,
              decision.hypothesisTarget!,
              decision.hypothesisDescription!,
              decision.hypothesisContext || '',
              decision.hypothesisCategory || '',
              prepResult.effectiveCredentials,
              prepResult.hasTotpEnabled,
              decision.hypothesisCredential,
              state.currentIteration,
            );
            state.agentCounts.explore = (state.agentCounts.explore ?? 0) + 1;
            completedAgents.push('explore');
          }

          state.metrics.push(...dispatchResult.metrics);
          lastResultSummary = dispatchResult.resultSummary;
          progressAgent = null;
        }
      });
    }

    // If the loop ended naturally (exhausted iterations), record that
    if (terminationReason === undefined && state.currentIteration >= maxIterations) {
      terminationReason = 'Max iterations reached';
    }

    // Phase 3: Reporting
    state.phase = 'reporting';
    progressPhase = 'reporting';
    progressAgent = 'reporter';
    log.info('Phase: reporting');
    const reportMetrics = await longActs.runReporterAgent(input);
    state.metrics.push(...reportMetrics);
    state.agentCounts.reporter = (state.agentCounts.reporter ?? 0) + 1;
    completedAgents.push('reporter');
    progressAgent = null;

    // Finalize
    state.phase = 'finalize';
    progressPhase = 'finalize';
    log.info('Phase: finalize');
    const reportPath = await acts.finalizeRun(input, state.metrics, 'completed', finalizeContext(false));
    state.phase = 'completed';
    state.reportPath = reportPath;

    state.summary = summarize(state, terminationReason);

    progressStatus = 'completed';
    progressPhase = null;
    progressAgent = null;
  } catch (error) {
    // Check for cancellation FIRST
    if (isCancellation(error)) {
      state.phase = 'failed';
      state.cancelled = true;
      state.cancelledAtPhase = progressPhase ?? undefined;
      state.cancelledAtAgent = progressAgent ?? undefined;
      state.error = 'Workflow cancelled by user';

      state.summary = summarize(state, 'Cancelled by user');

      progressStatus = 'cancelled';
      progressError = 'Workflow cancelled by user';

      // This cancel branch skips the finalize below, so run a non-cancellable
      // finalize here to flush the run summary and clean up the workspace.
      try {
        await CancellationScope.nonCancellable(() =>
          acts.finalizeRun(input, state.metrics, 'cancelled', finalizeContext(false)),
        );
      } catch {
        // Best-effort; cancelled run still returns below.
      }

      // Return instead of throwing so the caller reads the cancelled flag
      return state;
    }

    state.phase = 'failed';
    const unwrapped = unwrapErrorTypeAndMessage(error);
    state.error = unwrapped.message;
    const failure = terminalFailureFor(error);
    const spent = spentMetricsFrom(error);
    if (spent) state.metrics.push({ agent: progressAgent ?? 'unknown', ...spent });
    log.error('Pipeline failed', { error: state.error, failureCheckCode: failure.failureCheckCode });

    progressStatus = 'failed';
    failedAgent = progressAgent;
    progressError = state.error;
    state.summary = summarize(state, undefined);

    try {
      await acts.finalizeRun(input, state.metrics, 'failed', finalizeContext(true, failure));
    } catch {
      log.warn('Failed to finalize failed workflow');
    }

    // WARNING: must be an ApplicationFailure; any other thrown type becomes a workflow-task failure
    // that Temporal retries indefinitely instead of closing the run as FAILED.
    throw ApplicationFailure.nonRetryable(state.error, 'PipelineExecutionError', failure);
  }

  return state;
}
