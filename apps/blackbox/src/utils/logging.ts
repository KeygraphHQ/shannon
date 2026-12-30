import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMetrics, RunMetricsEntry } from '../types/index.js';
import { redactCredentials } from './redact.js';

interface BatchContext {
  batchId: number;
  workerIndex: number;
  batchSize: number;
}

interface LogState {
  logFilePath: string;
  currentLogAgent: string | null;
  currentIteration: number | null;
  agentIterations: Record<string, number>;
  agentBatchContext: Record<string, BatchContext>;
  headerWritten: Set<string>;
}

const logStorage = new AsyncLocalStorage<LogState>();

/** Returns the LogState for the current async context, or null if none. */
function getLogState(): LogState | null {
  return logStorage.getStore() ?? null;
}

/**
 * Initializes a per-workflow log context and runs the given function within it.
 * All logging calls inside `fn` will write to this workspace's agent.log.
 */
export function runWithLogContext<T>(workspacePath: string, fn: () => T): T {
  const state: LogState = {
    logFilePath: join(workspacePath, 'agent.log'),
    currentLogAgent: null,
    currentIteration: null,
    agentIterations: {},
    agentBatchContext: {},
    headerWritten: new Set(),
  };
  return logStorage.run(state, fn);
}

/** Sets the pipeline iteration number for the current log context.
 *  When set, agent headers use this instead of the auto-increment counter. */
export function setAgentIteration(iteration: number): void {
  const state = getLogState();
  if (!state) return;
  state.currentIteration = iteration;
}

export function setBatchContext(agentName: string, batchId: number, workerIndex: number, batchSize: number): void {
  const state = getLogState();
  if (!state) return;
  state.agentBatchContext[agentName] = { batchId, workerIndex, batchSize };
}

export function logEvent(agent: string, event: string, details: unknown): void {
  const state = getLogState();
  if (!state) return;
  try {
    let detailStr: string;
    if (Array.isArray(details)) {
      detailStr = details.join(', ');
    } else if (details && typeof details === 'object') {
      detailStr = JSON.stringify(details);
    } else {
      detailStr = String(details);
    }
    const rawLine = `[${agent}:${event}] ${detailStr}\n`;
    const { text: redactedLine, count: redactCount } = redactCredentials(rawLine);
    const suffix = redactCount > 0 ? `[redacted ${redactCount} credential(s)]\n` : '';
    appendFileSync(state.logFilePath, redactedLine + suffix);
  } catch {
    // Skip events that can't be serialized
  }
}

export function appendToLog(line: string): void {
  const state = getLogState();
  if (!state) return;
  try {
    const { text: redactedLine, count: redactCount } = redactCredentials(line);
    const suffix = redactCount > 0 ? ` [redacted ${redactCount} credential(s)]` : '';
    appendFileSync(state.logFilePath, `${redactedLine + suffix}\n`);
  } catch {
    // Skip if log file not available
  }
}

function formatDuration(ms: number): string {
  const totalSeconds: number = ms / 1000;

  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)}s`;
  }

  const hours: number = Math.floor(totalSeconds / 3600);
  const minutes: number = Math.floor((totalSeconds % 3600) / 60);
  const seconds: number = Math.floor(totalSeconds % 60);

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
}

export function logAgentMetrics(agentName: string, metrics: AgentMetrics | null): void {
  if (!metrics) return;
  const cost: string = metrics.cost_usd != null ? `$${metrics.cost_usd.toFixed(3)}` : '$?.???';
  const time: string = metrics.duration_ms != null ? formatDuration(metrics.duration_ms) : '?.?s';
  const turns: string | number = metrics.num_turns != null ? metrics.num_turns : '?';
  const line: string = `=== ${agentName} COMPLETE: ${cost}, ${time}, ${turns} turns ===`;
  appendToLog(line);
}

export function logRunSummary(allMetrics: RunMetricsEntry[] | null): void {
  if (!allMetrics || allMetrics.length === 0) {
    appendToLog('\n=== RUN SUMMARY ===\nNo metrics collected.');
    return;
  }

  const knownAgents: string[] = [
    'interactor',
    'discovery',
    'synthesizer',
    'strategy',
    'verification',
    'explore',
    'reporter',
  ];
  const aggregated: Record<string, { count: number; cost_usd: number; duration_ms: number; num_turns: number }> = {};
  for (const m of allMetrics) {
    const baseName: string = knownAgents.find((a) => m.agent.startsWith(a)) || m.agent.split('-')[0] || m.agent;
    if (!aggregated[baseName]) {
      aggregated[baseName] = { count: 0, cost_usd: 0, duration_ms: 0, num_turns: 0 };
    }
    aggregated[baseName]!.count++;
    aggregated[baseName]!.cost_usd += m.cost_usd || 0;
    aggregated[baseName]!.duration_ms += m.duration_ms || 0;
    aggregated[baseName]!.num_turns += m.num_turns || 0;
  }

  const lines: string[] = [
    '',
    '=== RUN SUMMARY ===',
    'Agent          Cost          Time  Turns',
    '──────────────────────────────────────────────',
  ];

  let totalCost = 0;
  let totalTime = 0;
  let totalTurns = 0;

  for (const [name, data] of Object.entries(aggregated)) {
    const displayName: string = data.count > 1 ? `${name}×${data.count}` : name;
    const cost: string = `$${data.cost_usd.toFixed(3)}`;
    const time: string = formatDuration(data.duration_ms);
    const turns: number = data.num_turns;

    lines.push(`${displayName.padEnd(14)} ${cost.padStart(8)}  ${time.padStart(12)}  ${String(turns).padStart(5)}`);

    totalCost += data.cost_usd;
    totalTime += data.duration_ms;
    totalTurns += data.num_turns;
  }

  lines.push('──────────────────────────────────────────────');
  const totalCostStr: string = `$${totalCost.toFixed(3)}`;
  const totalTimeStr: string = formatDuration(totalTime);
  lines.push(
    `${'TOTAL'.padEnd(14)} ${totalCostStr.padStart(8)}  ${totalTimeStr.padStart(12)}  ${String(totalTurns).padStart(5)}`,
  );

  const output: string = lines.join('\n');
  appendToLog(output);
}
