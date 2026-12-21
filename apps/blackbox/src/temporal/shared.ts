import { ApplicationFailure, defineQuery } from '@temporalio/workflow';
import { PROVIDER_CREDITS_EXHAUSTED } from '../shared/billing.js';
import { FAILURE_CODE_INFO, type FailureCode } from '../shared/failure-codes.js';
import { terminalFailureDetails } from '../shared/terminal-failure.js';
import type { Credentials, ReconData, RunMetricsEntry } from '../types/index.js';

// ============================================================================
// PIPELINE INPUT / OUTPUT
// ============================================================================

/** Workflow input for the DAST pipeline, built by the worker entry point. */
export interface DASTPipelineInput {
  url: string;
  configYaml: string; // Raw YAML config string
  pipelineTesting: boolean;
  maxIterations: number;
  sessionID: string; // Pentest session ID for correlation
  workspaceName: string; // Workspace directory name
  authTestMode?: boolean; // true = one-off auth validation only, not a pentest
  validateModel?: boolean; // true = verify model/credential access only, then stop
}

// ============================================================================
// ACTIVITY RESULT TYPES (must be serializable)
// ============================================================================

/** One gate a validation-only run performs, as the run summary's Checks section lists it. */
export interface ValidationCheck {
  readonly label: string;
  readonly status: 'completed' | 'failed' | 'incomplete' | 'not-required';
  readonly durationMs?: number;
}

/** What the run summary needs beyond the metrics: wall time, validation checks, and the failure. */
export interface FinalizeContext {
  /** Elapsed time from the run's start, which the summary reports as its Duration. */
  readonly wallDurationMs?: number;
  readonly validation?: { readonly checks: readonly ValidationCheck[] };
  readonly failure?: { readonly failureType: string; readonly failureCheckCode?: string };
}

export interface SetupWorkspaceResult {
  runId: string;
  workspacePath: string;
  paths: {
    openapi: string;
    reconOutput: string;
    whatweb: string;
    har: string;
    report: string;
  };
  /**
   * Number of verification/explore entries in the workspace memory on resume.
   * Absent in results recorded before it existed (read as 0).
   */
  restoredIterationEntries?: number;
}

export interface ReconPhaseResult {
  reconData: ReconData;
  metrics: RunMetricsEntry[];
  skipped: boolean;
}

export interface PrepareStrategyResult {
  effectiveCredentials: Credentials | Credentials[] | null;
  hasTotpEnabled: boolean;
  credentialLabels: string[];
}

export interface StrategyDecision {
  shouldTerminate: boolean;
  terminationReason?: string | undefined;
  dispatchType?: 'verification' | 'explore' | undefined;
  hypothesisId?: string | undefined;
  hypothesisTarget?: string | undefined;
  hypothesisDescription?: string | undefined;
  hypothesisContext?: string | undefined;
  hypothesisCategory?: string | undefined;
  hypothesisCredential?: string | undefined;
  metrics: RunMetricsEntry[];
  isInit: boolean;
}

export interface DispatchActivityResult {
  metrics: RunMetricsEntry[];
  verdictDisplay: string;
  resultSummary: string;
  skipped: boolean;
}

export interface PipelineSummary {
  totalCostUsd: number;
  totalDurationMs: number;
  totalAgentTurns: number;
  iterationsCompleted: number;
  terminationReason?: string | undefined;
}

export interface PipelineResult {
  phase:
    | 'setup'
    | 'auth_validation'
    | 'recon'
    | 'prepare_strategy'
    | 'strategy_loop'
    | 'reporting'
    | 'finalize'
    | 'completed'
    | 'failed';
  currentIteration: number;
  metrics: RunMetricsEntry[];
  agentCounts: Record<string, number>;
  error?: string | undefined;
  summary?: PipelineSummary | undefined;
  reportPath?: string | undefined;
  workspacePath?: string | undefined;
  cancelled?: boolean | undefined;
  cancelledAtPhase?: string | undefined;
  cancelledAtAgent?: string | undefined;
}

// ============================================================================
// PROGRESS QUERY
// ============================================================================

/**
 * Per-agent metrics returned by the progress query.
 */
export interface AgentMetrics {
  durationMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  numTurns: number;
}

/**
 * Summary computed at phase boundaries and on completion.
 */
export interface DASTPipelineSummary {
  totalCostUsd: number;
  totalDurationMs: number;
  totalTurns: number;
  iterationsCompleted: number;
}

/**
 * Progress state returned by the getProgress query, including the DAST-specific
 * currentIteration / maxIterations fields.
 */
export interface DASTPipelineProgress {
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  currentPhase: string | null;
  currentAgent: string | null;
  completedAgents: string[];
  failedAgent: string | null;
  error: string | null;
  startTime: number;
  elapsedMs: number;
  agentMetrics: Record<string, AgentMetrics>;
  summary: DASTPipelineSummary | null;
  // DAST-specific fields
  currentIteration: number;
  maxIterations: number;
}

export const getProgress = defineQuery<DASTPipelineProgress>('getProgress');

// ============================================================================
// CONSTANTS
// ============================================================================

/** Codes whose failure-code retry contract tells Temporal to fail immediately. */
export const TERMINAL_SHANNON_BLACKBOX_FAILURE_CODES = (
  [
    PROVIDER_CREDITS_EXHAUSTED,
    'AuthLoginFailedError',
    'target_page_not_loaded',
    'target_unreachable',
    'InvalidConfigError',
    'agent_output',
    'agent_timeout',
    'authentication',
    'auth_login_failed',
    'billing',
    'config_error',
    'infrastructure',
    'openai_cyber_access_required',
    'anthropic_cyber_access_required',
    'xai_cyber_access_required',
    'recon',
    'unknown',
  ] as const satisfies readonly FailureCode[]
).filter((code) => !FAILURE_CODE_INFO[code].retryable);

// A provider outage or throttle gets five attempts over about 15 minutes of
// backoff; billing and the other terminal types are never retried.
export const PRODUCTION_RETRY = {
  initialInterval: '1 minute',
  maximumInterval: '8 minutes',
  backoffCoefficient: 2,
  maximumAttempts: 5,
  nonRetryableErrorTypes: [...TERMINAL_SHANNON_BLACKBOX_FAILURE_CODES],
} as const;

export const TESTING_RETRY = {
  initialInterval: '10 seconds',
  maximumInterval: '30 seconds',
  backoffCoefficient: 2,
  maximumAttempts: 5,
  nonRetryableErrorTypes: [...TERMINAL_SHANNON_BLACKBOX_FAILURE_CODES],
} as const;

// ============================================================================
// ITERATION ALLOWANCE
// ============================================================================

/**
 * Returns maxIterations when it is a non-negative integer and otherwise throws
 * a non-retryable InvalidConfigError. Zero is valid when restored strategy
 * history already used the whole iteration budget.
 */
export function assertValidMaxIterations(maxIterations: unknown): number {
  if (typeof maxIterations !== 'number' || !Number.isInteger(maxIterations) || maxIterations < 0) {
    throw ApplicationFailure.nonRetryable(
      `Invalid maxIterations: expected a non-negative integer, received ${String(maxIterations)}`,
      'InvalidConfigError',
      terminalFailureDetails('InvalidConfigError'),
    );
  }
  return maxIterations;
}

/** Which kind of run the pipeline was started for. */
export type PipelineRunMode = 'pentest' | 'auth-test';

/**
 * How the pipeline proceeds after workspace setup.
 * - normal: today's phases (auth, recon, strategy loop, reporting).
 * - skip: zero allowance with restored iteration history; go straight to reporting.
 * - refuse: zero allowance but the workspace holds no iteration history, so there
 *   is nothing to report from; fail instead.
 */
export interface ZeroAllowanceDecision {
  path: 'normal' | 'skip' | 'refuse';
}

export function resolveZeroAllowancePath(
  maxIterations: number,
  restoredIterationEntries: number,
  mode: PipelineRunMode,
): ZeroAllowanceDecision {
  if (mode !== 'pentest' || maxIterations > 0) {
    return { path: 'normal' };
  }
  if (restoredIterationEntries > 0) {
    return { path: 'skip' };
  }
  return { path: 'refuse' };
}

/**
 * Error type for a zero-allowance refusal: api_unavailable, which the CLI reports as a temporary
 * failure rather than a configuration error.
 */
export const ZERO_ALLOWANCE_REFUSAL_TYPE = 'api_unavailable';

export const ZERO_ALLOWANCE_REFUSAL_MESSAGE =
  'Restored strategy history is missing from the workspace; the report was not generated';

/**
 * Walk the .cause chain to find the innermost error carrying a string `.type`.
 * Temporal wraps an activity's ApplicationFailure inside an ActivityFailure whose
 * own message is the generic "Activity task failed" — the real type and message
 * live on the wrapped ApplicationFailure. Duck-types on `.type` to avoid importing
 * activity-only error classes into workflow code. The message is plaintext (it
 * survives the activity→workflow boundary), so callers can use it as the
 * AuthLoginFailedError diagnostic when the type matches.
 */
export function unwrapErrorTypeAndMessage(error: unknown): { type: string | null; message: string } {
  let current: unknown = error;
  let foundType: string | null = null;
  let foundMessage = error instanceof Error ? error.message : String(error);
  while (current instanceof Error) {
    const candidate = (current as { type?: unknown }).type;
    if (typeof candidate === 'string' && candidate.length > 0) {
      foundType = candidate;
      foundMessage = current.message;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return { type: foundType, message: foundMessage };
}
