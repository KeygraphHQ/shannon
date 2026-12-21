import type { HypothesisQueue, HypothesisSelection, Termination } from '../types/index.js';
import type { ToolResult } from './hypothesis-queue-helpers.js';

function successResult(data: Record<string, unknown>): ToolResult & { details: undefined } {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ status: 'success', ...data }, null, 2) }],
    isError: false,
    details: undefined,
  };
}

function errorResult(
  message: string,
  errorType = 'ValidationError',
  retryable = true,
): ToolResult & { details: undefined } {
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify({ status: 'error', message, errorType, retryable }, null, 2) },
    ],
    isError: true,
    details: undefined,
  };
}

export interface HypothesisQueueState {
  selection: HypothesisSelection | null;
  termination: Termination | null;
}

export function addHypotheses(
  queue: HypothesisQueue,
  input: {
    hypotheses: Array<{ target: string; category: string; description: string; confidence: 'high' | 'medium' | 'low' }>;
  },
): ToolResult {
  const added: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < input.hypotheses.length; i++) {
    const raw = input.hypotheses[i]!;
    const existing = queue.findDuplicate(raw.target, raw.category, raw.description);
    if (existing) {
      errors.push(
        `Hypothesis ${i} is identical to existing ${existing.id} (same target, category, and description). If you want to re-test this area, write a description that reflects the different approach or technique you plan to use.`,
      );
      continue;
    }
    const id = queue.addOne(raw);
    added.push(id);
  }

  const result: Record<string, unknown> = { added };
  if (errors.length > 0) result.errors = errors;
  return successResult(result);
}

export function updateHypotheses(
  queue: HypothesisQueue,
  input: { updates: Array<{ id: string; confidence?: 'high' | 'medium' | 'low'; status?: 'disproven' }> },
): ToolResult {
  const updated: string[] = [];
  const errors: string[] = [];

  for (const upd of input.updates) {
    const h = queue.getById(upd.id);
    if (!h) {
      errors.push(`No hypothesis with ID '${upd.id}'. Use add_hypotheses to create new hypotheses.`);
      continue;
    }
    if (h.status === 'verified') {
      errors.push(
        `Hypothesis ${upd.id} has already been verified as a confirmed vulnerability. It cannot be modified.`,
      );
      continue;
    }
    if (h.status === 'disproven' && upd.status !== 'disproven') {
      errors.push(
        `Hypothesis ${upd.id} is already disproven. If you want to retry this area, use add_hypotheses with a new description reflecting a different approach.`,
      );
      continue;
    }
    if (!upd.confidence && !upd.status) {
      errors.push(`Update for ${upd.id} has no changes. Provide at least one of: confidence, status.`);
      continue;
    }

    const changes: Record<string, unknown> = {};
    if (upd.confidence) changes.confidence = upd.confidence;
    if (upd.status) changes.status = upd.status;
    queue.updateOne(upd.id, changes as any);
    updated.push(upd.id);
  }

  const result: Record<string, unknown> = { updated };
  if (errors.length > 0) result.errors = errors;
  return successResult(result);
}

export function selectHypothesis(
  queue: HypothesisQueue,
  state: HypothesisQueueState,
  input: { id: string; action: 'verify' | 'explore'; context: string; credential?: string },
): ToolResult {
  if (state.selection) {
    return errorResult(
      `You have already selected hypothesis ${state.selection.id} this turn. Only one hypothesis can be dispatched per strategy iteration.`,
    );
  }
  if (state.termination) {
    return errorResult('You have already decided to terminate this turn. Cannot also select a hypothesis.');
  }

  const h = queue.getById(input.id);
  if (!h) {
    return errorResult(
      `No hypothesis with ID '${input.id}'. Check the hypothesis queue for available active hypotheses.`,
    );
  }
  if (h.status === 'verified') {
    return errorResult(
      `Hypothesis ${input.id} has already been verified. Select an active hypothesis that still needs testing.`,
    );
  }
  if (h.status === 'disproven') {
    return errorResult(
      `Hypothesis ${input.id} has been disproven. Select an active hypothesis that still needs testing.`,
    );
  }

  state.selection = {
    id: input.id,
    action: input.action,
    context: input.context,
    credential: input.credential,
  };
  return successResult({ selected: input.id, action: input.action });
}

export function terminateHypothesis(
  queue: HypothesisQueue,
  state: HypothesisQueueState,
  input: { reason: string },
): ToolResult {
  if (state.termination) {
    return errorResult('You have already decided to terminate this turn.');
  }
  if (state.selection) {
    return errorResult(`You have already selected hypothesis ${state.selection.id} this turn. Cannot also terminate.`);
  }

  const active = queue.getActive();
  let warning: string | undefined;
  if (active.length > 0) {
    const ids = active.map((h) => h.id).join(', ');
    warning = `There are still ${active.length} active hypotheses in the queue: ${ids}. Either test them, disprove them with update_hypotheses, or explain in your reason why they should not be pursued.`;
  }

  state.termination = { reason: input.reason };

  const result: Record<string, unknown> = { terminated: true };
  if (warning) result.warning = warning;
  return successResult(result);
}
