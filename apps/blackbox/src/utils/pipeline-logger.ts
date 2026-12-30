/**
 * Pipeline Logger
 *
 * Per-workflow logging via AsyncLocalStorage context routing.
 * Produces a human-readable log file (workflow.log) with wall-clock
 * timestamps, optimized for `tail -f` viewing during pipeline execution.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { LogStream } from './log-stream.js';

// ============================================================================
// TYPES
// ============================================================================

interface PipelineLogState {
  logStream: LogStream;
  workflowId: string;
  phase: string;
  url: string;
}

// ============================================================================
// CONTEXT STORAGE
// ============================================================================

const pipelineLogStorage = new AsyncLocalStorage<PipelineLogState>();

/** Returns the PipelineLogState for the current async context, or null if none. */
function getState(): PipelineLogState | null {
  return pipelineLogStorage.getStore() ?? null;
}

// ============================================================================
// FORMATTING HELPERS
// ============================================================================

/** Fire-and-forget write to the pipeline log. Swallows errors to prevent unhandled rejections. */
function writeToLog(state: PipelineLogState, text: string): void {
  state.logStream.write(text).catch(() => {});
}

/** Wall-clock line prefix for the scan log: "2026-12-02 06:49:42" (UTC, no milliseconds). */
function timestamp(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Format a duration in milliseconds to human-readable form.
 * <60s -> "45.1s", >=60s -> "3m 12s", >=3600s -> "1h 30m 45s"
 */
export function formatDuration(ms: number): string {
  const totalSeconds = ms / 1000;

  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)}s`;
  }

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
}

/**
 * Format attrs as inline key=value pairs (NOT JSON).
 */
function formatAttrs(attrs?: Record<string, unknown>): string {
  if (!attrs || Object.keys(attrs).length === 0) {
    return '';
  }
  const pairs = Object.entries(attrs)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ');
  return ` ${pairs}`;
}

// ============================================================================
// CONTEXT MANAGEMENT
// ============================================================================

/**
 * Initialize a per-workflow pipeline log context and run the given function within it.
 * All pipelineLog calls inside `fn` will route to this workspace's workflow.log.
 *
 * @param workspacePath - Path to the workspace directory (e.g., ./runs/my-run)
 * @param workflowId - Temporal workflow ID
 * @param url - Target URL being scanned
 * @param fn - Function to execute within the logging context
 * @returns The return value of fn
 */
export async function runWithPipelineLogContext<T>(
  workspacePath: string,
  workflowId: string,
  url: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const logStream = new LogStream(join(workspacePath, 'workflow.log'));
  await logStream.open();

  const state: PipelineLogState = {
    logStream,
    workflowId,
    phase: 'unknown',
    url,
  };

  try {
    return await pipelineLogStorage.run(state, fn);
  } finally {
    await logStream.close();
  }
}

/**
 * Set the current pipeline phase. Affects subsequent log line metadata.
 * @param phase - Phase name (e.g., 'recon', 'strategy_loop', 'reporting')
 */
export function setPipelinePhase(phase: string): void {
  const state = getState();
  if (!state) return;
  state.phase = phase;
}

/**
 * Close the pipeline log stream (flushes pending writes).
 * Call this at pipeline completion or failure.
 * Safe to call even if the stream is already closed (e.g., via runWithPipelineLogContext's finally block).
 */
export async function closePipelineLog(): Promise<void> {
  const state = getState();
  if (!state || !state.logStream.isOpen) return;
  await state.logStream.close();
}

// ============================================================================
// PIPELINE LOG SINGLETON
// ============================================================================

/**
 * Singleton logger object for pipeline-level events.
 *
 * Import and call from anywhere — automatically routes to the correct
 * workspace's workflow.log via AsyncLocalStorage context.
 *
 * Methods are synchronous (fire-and-forget). The underlying LogStream
 * handles backpressure internally. Only closePipelineLog() is async.
 */
export const pipelineLog = {
  /**
   * Log an informational message. Goes to file + stdout.
   */
  info(message: string, attrs?: Record<string, unknown>): void {
    const state = getState();
    const attrStr = formatAttrs(attrs);
    const stamped = `[${timestamp()}] [INFO] ${message}${attrStr}`;
    console.log(stamped);
    if (state) {
      writeToLog(state, `${stamped}\n`);
    }
  },

  /**
   * Log a warning. Goes to file + stderr.
   */
  warn(message: string, attrs?: Record<string, unknown>): void {
    const state = getState();
    const attrStr = formatAttrs(attrs);
    const stamped = `[${timestamp()}] [WARN] ${message}${attrStr}`;
    console.error(stamped);
    if (state) {
      writeToLog(state, `${stamped}\n`);
    }
  },

  /**
   * Log an error. Goes to file + stderr.
   */
  error(message: string, attrs?: Record<string, unknown>): void {
    const state = getState();
    const attrStr = formatAttrs(attrs);
    const stamped = `[${timestamp()}] [ERROR] ${message}${attrStr}`;
    console.error(stamped);
    if (state) {
      writeToLog(state, `${stamped}\n`);
    }
  },

  /**
   * Log a debug message. Goes to file ONLY (not console).
   */
  debug(message: string, attrs?: Record<string, unknown>): void {
    const state = getState();
    if (!state) return;
    const attrStr = formatAttrs(attrs);
    const line = `[${timestamp()}] [DEBUG] ${message}${attrStr}\n`;
    writeToLog(state, line);
  },

  /**
   * Log a phase transition event. Goes to file + stdout.
   * Adds a blank line before "start" for visual grouping.
   */
  phase(phase: string, event: 'start' | 'complete'): void {
    const state = getState();
    const action = event === 'start' ? 'Starting' : 'Completed';
    const stamped = `[${timestamp()}] [PHASE] ${action}: ${phase}`;
    const line = event === 'start' ? `\n${stamped}\n` : `${stamped}\n`;

    console.log(stamped);
    if (state) {
      writeToLog(state, line);
    }
  },

  /**
   * Log an agent lifecycle event. Goes to file + stdout.
   *
   * @param agentName - Name of the agent (e.g., 'recon', 'strategy', 'verification')
   * @param event - 'start' or 'end'
   * @param details - Optional duration, cost, success, error info
   */
  agent(
    agentName: string,
    event: 'start' | 'end',
    details?: { duration_ms?: number; cost_usd?: number; success?: boolean; error?: string },
  ): void {
    const state = getState();
    let message: string;

    if (event === 'start') {
      message = `${agentName}: Starting`;
    } else {
      const parts: string[] = [`${agentName}:`];

      if (details?.success === false) {
        parts.push('Failed');
        if (details?.error) {
          parts.push(`- ${details.error}`);
        }
      } else {
        parts.push('Completed');
      }

      if (details?.duration_ms !== undefined) {
        const durationStr = formatDuration(details.duration_ms);
        if (details?.cost_usd !== undefined) {
          parts.push(`(${durationStr}, $${details.cost_usd.toFixed(2)})`);
        } else {
          parts.push(`(${durationStr})`);
        }
      }

      message = parts.join(' ');
    }

    const stamped = `[${timestamp()}] [AGENT] ${message}`;
    console.log(stamped);
    if (state) {
      writeToLog(state, `${stamped}\n`);
    }
  },

  /**
   * Write the opening banner to the pipeline log.
   * @param workflowId - Temporal workflow ID
   * @param url - Target URL being scanned
   */
  header(workflowId: string, url: string, title = 'Shannon Pentest - Scan Log'): void {
    const state = getState();
    if (!state) return;

    const header = `${[
      '================================================================================',
      title,
      '================================================================================',
      `Workflow ID: ${workflowId}`,
      `Target URL:  ${url}`,
      `Started:     ${new Date().toISOString()}`,
      '================================================================================',
    ].join('\n')}\n`;

    writeToLog(state, header);
  },

  /**
   * Write the completion summary banner to the pipeline log.
   * @param summary - Final run summary with metrics and agent breakdown
   */
  complete(summary: {
    status: string;
    durationMs: number;
    totalCostUsd: number;
    vulnCount: number;
    agentBreakdown: Array<{ name: string; durationMs: number; costUsd: number; count: number }>;
    /** Present for a validation-only run: the model under test and its check lines. */
    validation?: { model: string; checks: string[] };
    /** Present for a failed run: the safe message and its reference. */
    error?: [string, string];
  }): void {
    const state = getState();

    const HEADINGS = { completed: 'COMPLETED', failed: 'FAILED', cancelled: 'CANCELLED' } as const;
    const statusLabel = HEADINGS[summary.status as keyof typeof HEADINGS] ?? 'FAILED';
    const validation = summary.validation;

    const lines = [
      '',
      '================================================================================',
      `${validation ? 'Validation' : 'Scan'} ${statusLabel}`,
      '\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500',
      `Workflow ID: ${state?.workflowId ?? 'unknown'}`,
      `Status:      ${summary.status}`,
      `Duration:    ${formatDuration(summary.durationMs)}`,
      `Total Cost:  $${summary.totalCostUsd.toFixed(4)}`,
    ];

    if (validation) {
      lines.push(`Model:       ${validation.model}`);
      if (validation.checks.length > 0) lines.push('', 'Checks:', ...validation.checks);
    } else {
      lines.push(`Vulns Found: ${summary.vulnCount}`);
    }

    if (summary.error) {
      lines.push(`Error:       ${summary.error[0]}`, `             ${summary.error[1]}`);
    }

    if (!validation) {
      lines.push('', 'Agent Breakdown:');
      for (const agent of summary.agentBreakdown) {
        const displayName = agent.count > 1 ? `${agent.name}\u00d7${agent.count}` : agent.name;
        lines.push(`  - ${displayName} (${formatDuration(agent.durationMs)}, $${agent.costUsd.toFixed(4)})`);
      }
    }

    lines.push('================================================================================');

    const block = `${lines.join('\n')}\n`;
    console.log(block);
    if (state) {
      writeToLog(state, block);
    }
  },
};
