/**
 * Static description of the black-box (DAST) scan pipeline, plus the worker types the
 * CLI reads back from Temporal for it.
 *
 * The black-box engine is a linear pipeline whose core is a single iterative strategy
 * loop, not the fixed parallel class fan-out of the white-box engine, so it has its own
 * phase plan, progress shape, and activity mirror. The CLI cannot import from the worker
 * package, so this mirrors it. Keep in sync with:
 *   - apps/blackbox/src/temporal/shared.ts       (DASTPipelineProgress / PipelineResult)
 *   - apps/blackbox/src/temporal/workflows.ts    (phase / agent string values, agentMetrics keys)
 *   - apps/blackbox/src/temporal/activities.ts   (activity names -> `activityType`)
 *   - apps/blackbox/src/types/agents.ts          (RunMetricsEntry / AgentMetrics)
 */

// Type-only import: erased at compile time, so it adds no runtime dependency cycle with
// temporal-client.ts (which imports BLACKBOX_ACTIVITY_TO_PROGRESS from this module).
import type { RunningAgent } from '../temporal-client.js';

import type { RunState } from './derive.js';
import { isTerminal } from './derive.js';
import type { ActivityProgressSpec } from './pipeline.js';
import { safeCliIdentifier, safeTemporalStatus, safeTerminalFailure } from './safe-fields.js';

// === Worker types read back from Temporal (mirror of blackbox shared.ts / agents.ts) ===

/** Per-agent metrics, keyed by agent name. Mirror of the blackbox query's AgentMetrics. */
export interface BlackboxAgentMetrics {
  readonly durationMs: number;
  readonly costUsd: number;
  readonly numTurns: number;
}

/** One raw metric entry as it arrives in a terminal PipelineResult (snake_case from the worker). */
export interface RawMetricEntry {
  readonly agent: string;
  readonly duration_ms?: number;
  readonly cost_usd?: number;
  readonly num_turns?: number;
}

/** Live progress shape, mirror of DASTPipelineProgress (the getProgress query result). */
export interface DastProgress {
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly currentPhase: string | null;
  readonly currentAgent: string | null;
  readonly completedAgents: string[];
  readonly failedAgent: string | null;
  readonly error: string | null;
  readonly startTime: number;
  readonly elapsedMs: number;
  readonly agentMetrics: Record<string, BlackboxAgentMetrics>;
  readonly summary: {
    readonly totalCostUsd: number;
    readonly totalDurationMs: number;
    readonly totalTurns: number;
    readonly iterationsCompleted: number;
  } | null;
  readonly currentIteration: number;
  readonly maxIterations: number;
}

/** Terminal result shape, mirror of the subset of PipelineResult the CLI reads. */
export interface DastResult {
  readonly phase: string;
  readonly currentIteration: number;
  readonly metrics: readonly RawMetricEntry[];
  readonly agentCounts: Record<string, number>;
  readonly summary?: {
    readonly totalCostUsd: number;
    readonly totalDurationMs: number;
    readonly totalAgentTurns: number;
    readonly iterationsCompleted: number;
    readonly terminationReason?: string;
  };
  readonly error?: string;
  readonly cancelled?: boolean;
}

/**
 * Normalized progress the renderer and the JSON snapshot consume, built either from the
 * live query (DastProgress) or from the terminal result (DastResult). A terminal frame
 * has no live phase/agent pointer, so those are null and completion is read from metrics.
 */
export interface BlackboxProgress {
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly currentPhase: string | null;
  readonly currentAgent: string | null;
  readonly failedAgent: string | null;
  readonly agentMetrics: Record<string, BlackboxAgentMetrics>;
  readonly currentIteration: number;
  /** Live only; 0 when unknown (a terminal result does not carry the budget). */
  readonly maxIterations: number;
  readonly iterationsCompleted: number;
  readonly totalDurationMs?: number;
  readonly error: string | null;
}

/** Aggregate raw metric entries into per-agent metrics, keyed by agent name. */
export function computeBlackboxAgentMetrics(metrics: readonly RawMetricEntry[]): Record<string, BlackboxAgentMetrics> {
  const result: Record<string, BlackboxAgentMetrics> = {};
  for (const m of metrics) {
    const existing = result[m.agent];
    if (existing) {
      result[m.agent] = {
        durationMs: existing.durationMs + (m.duration_ms ?? 0),
        costUsd: existing.costUsd + (m.cost_usd ?? 0),
        numTurns: existing.numTurns + (m.num_turns ?? 0),
      };
    } else {
      result[m.agent] = { durationMs: m.duration_ms ?? 0, costUsd: m.cost_usd ?? 0, numTurns: m.num_turns ?? 0 };
    }
  }
  return result;
}

/** Build the normalized progress from a live getProgress query result. */
export function normalizeLiveProgress(p: DastProgress): BlackboxProgress {
  return {
    status: p.status,
    currentPhase: p.currentPhase,
    currentAgent: p.currentAgent,
    failedAgent: p.failedAgent,
    agentMetrics: p.agentMetrics,
    currentIteration: p.currentIteration,
    maxIterations: p.maxIterations,
    iterationsCompleted: p.summary?.iterationsCompleted ?? p.currentIteration,
    ...(p.summary?.totalDurationMs !== undefined && { totalDurationMs: p.summary.totalDurationMs }),
    error: p.error,
  };
}

/** Build the normalized progress from a terminal PipelineResult (completed or cancelled; failures throw). */
export function normalizeTerminalResult(r: DastResult): BlackboxProgress {
  const status: BlackboxProgress['status'] = r.cancelled === true ? 'cancelled' : 'completed';
  return {
    status,
    currentPhase: null,
    currentAgent: null,
    failedAgent: null,
    agentMetrics: computeBlackboxAgentMetrics(r.metrics),
    currentIteration: r.currentIteration,
    maxIterations: 0,
    iterationsCompleted: r.summary?.iterationsCompleted ?? r.currentIteration,
    ...(r.summary?.totalDurationMs !== undefined && { totalDurationMs: r.summary.totalDurationMs }),
    error: r.error ?? null,
  };
}

// === Activity mirror (describeScan maps pendingActivities through this) ===

/**
 * Every black-box production activity that can be pending, mapped to a progress row.
 * describeScan fails closed on an unmapped activity type, so a worker activity added
 * without an entry here breaks `shannon status` loudly instead of hiding the new work.
 * `key` is the agent name used by the renderer's running overlay; `setup`, `finalize`,
 * and `liveness` are background rows the renderer ignores.
 */
export const BLACKBOX_ACTIVITY_TO_PROGRESS: Readonly<Record<string, ActivityProgressSpec>> = Object.freeze({
  setupWorkspace: { key: 'setup', label: 'Setup', kind: 'operation' },
  runPreflightValidation: { key: 'preflight', label: 'Preflight', kind: 'operation' },
  runCyberAccessVerification: { key: 'cyber-access-verification', label: 'Cyber access', kind: 'operation' },
  runBrowserPreflightCheck: { key: 'browser-preflight', label: 'Browser preflight', kind: 'agent' },
  runAuthenticationValidation: { key: 'validate-authentication', label: 'Authentication', kind: 'agent' },
  runReconPhase: { key: 'recon', label: 'Recon', kind: 'agent' },
  prepareStrategyPhase: { key: 'strategy', label: 'Strategy loop', kind: 'operation' },
  runStrategyAgent: { key: 'strategy', label: 'strategy', kind: 'agent' },
  runVerificationAgent: { key: 'verification', label: 'verification', kind: 'agent' },
  runExploreAgent: { key: 'explore', label: 'explore', kind: 'agent' },
  runReporterAgent: { key: 'reporter', label: 'Reporting', kind: 'agent' },
  finalizeRun: { key: 'finalize', label: 'Finalize', kind: 'operation' },
  watchTargetLiveness: { key: 'liveness', label: 'Target liveness', kind: 'operation' },
});

// === Static phase plan ===

interface BlackboxPhaseSpec {
  readonly key: string;
  readonly label: string;
  /** agentMetrics keys that prove the phase ran; also its completed-duration source. */
  readonly metricKeys: readonly string[];
  /** Running-overlay agent keys that belong to this phase. */
  readonly runnerKeys: readonly string[];
  readonly isLoop?: boolean;
}

/**
 * The black-box phases after preflight, in execution order. Setup and finalize are bookkeeping and
 * never rendered. Preflight is handled on its own (deriveBlackboxPhases), since it emits no metric.
 */
const BLACKBOX_PHASES: readonly BlackboxPhaseSpec[] = [
  {
    key: 'cyber-access',
    label: 'Cyber access',
    metricKeys: ['cyber-access-verification'],
    runnerKeys: ['cyber-access-verification'],
  },
  {
    key: 'browser-preflight',
    label: 'Browser preflight',
    metricKeys: ['browser-preflight'],
    runnerKeys: ['browser-preflight'],
  },
  {
    key: 'auth',
    label: 'Authentication',
    metricKeys: ['validate-authentication'],
    runnerKeys: ['validate-authentication'],
  },
  { key: 'recon', label: 'Recon', metricKeys: ['recon', 'scout'], runnerKeys: ['recon'] },
  {
    key: 'strategy',
    label: 'Strategy loop',
    metricKeys: ['strategy-init', 'strategy', 'verification', 'explore'],
    runnerKeys: ['strategy', 'verification', 'explore'],
    isLoop: true,
  },
  { key: 'reporting', label: 'Reporting', metricKeys: ['reporter'], runnerKeys: ['reporter'] },
];

/** The strategy-loop dispatch agents, for the child row that shows the current dispatch. */
const LOOP_DISPATCH_AGENTS = new Set(['strategy', 'strategy-init', 'verification', 'explore']);

// === Derivation ===

/** A derived phase row for the black-box progress tree. */
export interface DerivedBlackboxPhase {
  readonly key: string;
  readonly label: string;
  readonly state: RunState;
  readonly durationMs: number | null;
  readonly runningElapsedMs: number | null;
  readonly attempt: number;
  readonly error?: string;
  readonly isLoop: boolean;
  /** For the strategy loop: `iteration 7/20` (live) or `12 iterations` (terminal). */
  readonly iterationMeta?: string;
  /** For the strategy loop while running: the current dispatch agent. */
  readonly child?: { readonly label: string; readonly runningElapsedMs: number | null; readonly attempt: number };
}

/** The render/JSON input for a black-box scan (parallel to the white-box RenderInput). */
export interface BlackboxInput {
  readonly workspace: string;
  readonly workflowId?: string;
  readonly temporalStatus: string;
  readonly progress: BlackboxProgress | null;
  readonly running: readonly RunningAgent[];
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly failureMessage?: string;
  readonly failureType?: string;
  readonly failureCheckCode?: string;
}

/** Wall-clock elapsed: the final total for a closed scan, else live from the start time. */
export function blackboxElapsedMs(input: BlackboxInput, now: number): number | undefined {
  if (isTerminal(input.temporalStatus)) {
    if (input.progress?.totalDurationMs !== undefined) return input.progress.totalDurationMs;
    if (input.endedAt !== undefined && input.startedAt !== undefined) return input.endedAt - input.startedAt;
    return undefined;
  }
  return input.startedAt !== undefined ? now - input.startedAt : undefined;
}

/** Whether a phase is the one currently in flight, inferred from the live phase/agent pointer. */
function phaseIsRunning(key: string, currentPhase: string | null, currentAgent: string | null): boolean {
  switch (key) {
    // Cyber access runs under the `setup` phase before the browser preflight takes over the
    // agent pointer, so it is active only while nothing more specific is.
    case 'cyber-access':
      return currentPhase === 'setup' && currentAgent === null;
    case 'browser-preflight':
      return currentAgent === 'browser-preflight';
    case 'auth':
      return currentPhase === 'auth_validation' || currentAgent === 'validate-authentication';
    case 'recon':
      return currentPhase === 'recon' || currentAgent === 'recon';
    case 'strategy':
      return (
        currentPhase === 'prepare_strategy' ||
        currentPhase === 'strategy_loop' ||
        (currentAgent !== null && LOOP_DISPATCH_AGENTS.has(currentAgent))
      );
    case 'reporting':
      return currentPhase === 'reporting' || currentAgent === 'reporter';
    default:
      return false;
  }
}

function sumDuration(metrics: Record<string, BlackboxAgentMetrics>, keys: readonly string[]): number | null {
  let total = 0;
  let any = false;
  for (const key of keys) {
    const m = metrics[key];
    if (m !== undefined) {
      total += m.durationMs;
      any = true;
    }
  }
  return any ? total : null;
}

/**
 * Shape the static phase plan to one scan's observed state. A phase's `completed` is proven by
 * a metric key, `running` by the live phase/agent pointer or a pending activity, `failed` by the
 * query's failedAgent. A running scan also shows the not-yet-started phases as pending; a closed
 * scan shows only the phases that actually ran (so a model- or auth-only run shows just its step).
 */
export function deriveBlackboxPhases(input: BlackboxInput, now: number): DerivedBlackboxPhase[] {
  const progress = input.progress;
  const terminal = isTerminal(input.temporalStatus);
  const byAgent = new Map(input.running.map((r) => [r.agent, r]));
  const metrics = progress?.agentMetrics ?? {};
  const currentPhase = progress?.currentPhase ?? null;
  const currentAgent = progress?.currentAgent ?? null;
  const failedAgent = progress?.failedAgent ?? null;

  const rows: DerivedBlackboxPhase[] = [];

  for (const phase of BLACKBOX_PHASES) {
    const runner = phase.runnerKeys.map((key) => byAgent.get(key)).find((r) => r !== undefined);
    const ran = phase.metricKeys.some((key) => metrics[key] !== undefined);
    const failed = failedAgent !== null && phase.runnerKeys.includes(failedAgent);
    const running = !terminal && (runner !== undefined || phaseIsRunning(phase.key, currentPhase, currentAgent));

    let state: RunState;
    if (failed) state = 'failed';
    else if (running) state = 'running';
    else if (ran) state = 'completed';
    else state = 'pending';

    // A closed scan shows only what ran: an un-started phase on a model- or auth-only run never
    // appears. A running scan keeps its upcoming phases visible as pending.
    if (terminal && state === 'pending') continue;

    const runningElapsedMs = runner?.startedAt !== undefined ? now - runner.startedAt : null;
    const durationMs = sumDuration(metrics, phase.metricKeys);

    const row: DerivedBlackboxPhase = {
      key: phase.key,
      label: phase.label,
      state,
      durationMs: state === 'completed' ? durationMs : null,
      runningElapsedMs: state === 'running' ? runningElapsedMs : null,
      attempt: runner?.attempt ?? 1,
      isLoop: phase.isLoop === true,
      ...(state === 'failed' && progress?.error ? { error: progress.error } : {}),
    };

    if (phase.isLoop === true && progress !== undefined && progress !== null) {
      const iterationMeta = buildIterationMeta(progress, terminal);
      const child = buildLoopChild(state, currentAgent, byAgent, now);
      rows.push({ ...row, iterationMeta, ...(child !== undefined && { child }) });
      continue;
    }

    rows.push(row);
  }

  const preflight = derivePreflightPhase(input, rows, now);
  if (preflight !== undefined) rows.unshift(preflight);

  return rows;
}

/**
 * The preflight row (credential and target checks), which runs first and emits no metric. It is
 * `running` while its activity is in flight, `failed` when it is the failed agent, and `completed`
 * once the run has moved past it — proven by any later phase having started, or a clean terminal
 * scan. A terminal scan that never reached it (none here in practice) is hidden, like the others.
 */
function derivePreflightPhase(
  input: BlackboxInput,
  laterRows: readonly DerivedBlackboxPhase[],
  now: number,
): DerivedBlackboxPhase | undefined {
  const progress = input.progress;
  const terminal = isTerminal(input.temporalStatus);
  const currentAgent = progress?.currentAgent ?? null;
  const failedAgent = progress?.failedAgent ?? null;
  const runner = input.running.find((r) => r.agent === 'preflight');

  const failed = failedAgent === 'preflight';
  const running = !terminal && (runner !== undefined || currentAgent === 'preflight');
  // A terminal failure carries no per-phase progress, so — like the later phases — preflight is left
  // pending and hidden, and the "Ended — <reason>" line carries the cause.
  const movedPast = laterRows.some((row) => row.state !== 'pending') || (terminal && progress?.status === 'completed');

  let state: RunState;
  if (failed) state = 'failed';
  else if (running) state = 'running';
  else if (movedPast) state = 'completed';
  else state = 'pending';

  if (terminal && state === 'pending') return undefined;

  const durationMs = progress?.agentMetrics.preflight?.durationMs ?? null;

  return {
    key: 'preflight',
    label: 'Preflight',
    state,
    durationMs: state === 'completed' ? durationMs : null,
    runningElapsedMs: state === 'running' && runner?.startedAt !== undefined ? now - runner.startedAt : null,
    attempt: runner?.attempt ?? 1,
    isLoop: false,
    ...(state === 'failed' && progress?.error ? { error: progress.error } : {}),
  };
}

// === JSON snapshot (shannon status --json) ===

/** Coarse scan status token, mirroring the human status badge in machine-friendly form. */
export type BlackboxScanStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'cancelled' | 'timed_out';

export interface BlackboxStatusJson {
  readonly engine: 'blackbox';
  readonly workspace: string;
  readonly workflowId?: string;
  readonly status: BlackboxScanStatus;
  readonly temporalStatus: string;
  readonly elapsedMs: number | null;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly currentIteration: number;
  /** Live only; 0 when unknown (a terminal result does not carry the budget). */
  readonly maxIterations: number;
  readonly iterationsCompleted: number;
  readonly failureMessage?: string;
  readonly phases: readonly DerivedBlackboxPhase[];
}

function deriveBlackboxStatus(input: BlackboxInput): BlackboxScanStatus {
  if (!isTerminal(input.temporalStatus)) return 'running';
  if (input.progress?.status === 'cancelled') return 'cancelled';
  switch (input.temporalStatus) {
    case 'COMPLETED':
      return 'completed';
    case 'TERMINATED':
      return 'stopped';
    case 'CANCELLED':
    case 'CANCELED':
      return 'cancelled';
    case 'TIMED_OUT':
      return 'timed_out';
    default:
      return 'failed';
  }
}

/** Build the machine-readable snapshot for a black-box scan at instant `now`. */
export function toBlackboxStatusJson(input: BlackboxInput, now: number): BlackboxStatusJson {
  const elapsedMs = blackboxElapsedMs(input, now);
  const failureMessage = safeTerminalFailure(input.failureMessage !== undefined, {
    failureType: input.failureType,
    failureCheckCode: input.failureCheckCode,
  });
  return {
    engine: 'blackbox',
    workspace: safeCliIdentifier(input.workspace),
    ...(input.workflowId !== undefined && { workflowId: safeCliIdentifier(input.workflowId) }),
    status: deriveBlackboxStatus(input),
    temporalStatus: safeTemporalStatus(input.temporalStatus),
    elapsedMs: elapsedMs ?? null,
    ...(input.startedAt !== undefined && { startedAt: new Date(input.startedAt).toISOString() }),
    ...(input.endedAt !== undefined && { endedAt: new Date(input.endedAt).toISOString() }),
    currentIteration: input.progress?.currentIteration ?? 0,
    maxIterations: input.progress?.maxIterations ?? 0,
    iterationsCompleted: input.progress?.iterationsCompleted ?? 0,
    ...(failureMessage !== undefined && { failureMessage }),
    phases: deriveBlackboxPhases(input, now),
  };
}

/** The strategy-loop meta: a live `iteration k/N` budget, or a terminal `N iterations` tally. */
function buildIterationMeta(progress: BlackboxProgress, terminal: boolean): string {
  if (terminal) {
    const n = progress.iterationsCompleted;
    return `${n} ${n === 1 ? 'iteration' : 'iterations'}`;
  }
  return `iteration ${progress.currentIteration}/${progress.maxIterations}`;
}

/** The strategy-loop child row: the dispatch agent currently in flight, while the loop runs. */
function buildLoopChild(
  state: RunState,
  currentAgent: string | null,
  byAgent: Map<string, RunningAgent>,
  now: number,
): DerivedBlackboxPhase['child'] | undefined {
  if (state !== 'running') return undefined;
  // Prefer the live agent pointer; fall back to whichever dispatch activity is pending.
  const label =
    currentAgent !== null && LOOP_DISPATCH_AGENTS.has(currentAgent)
      ? currentAgent
      : ['strategy', 'verification', 'explore'].find((key) => byAgent.has(key));
  if (label === undefined) return undefined;
  const runner = byAgent.get(label);
  return {
    label,
    runningElapsedMs: runner?.startedAt !== undefined ? now - runner.startedAt : null,
    attempt: runner?.attempt ?? 1,
  };
}
