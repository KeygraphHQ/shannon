import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  addHypotheses,
  type HypothesisQueueState,
  selectHypothesis,
  terminateHypothesis,
  updateHypotheses,
} from '../../../tools-core/hypothesis-queue-logic.js';
import type { HypothesisQueue, HypothesisSelection, Termination } from '../../../types/index.js';

export interface HypothesisQueueToolSet {
  tools: ToolDefinition[];
  getSelection(): HypothesisSelection | null;
  getTermination(): Termination | null;
}

export function buildHypothesisQueueTools(queue: HypothesisQueue, credentialLabels?: string[]): HypothesisQueueToolSet {
  const state: HypothesisQueueState = { selection: null, termination: null };

  const addTool = defineTool({
    name: 'add_hypotheses',
    label: 'Add Hypotheses',
    description:
      'Add one or more new hypotheses to the queue. Each hypothesis needs a target, category, description, and confidence level. Returns assigned IDs. Duplicates of existing active hypotheses are rejected.',
    promptSnippet: 'add_hypotheses - Add new vulnerability hypotheses to the testing queue.',
    parameters: Type.Object({
      hypotheses: Type.Array(
        Type.Object({
          target: Type.String({ description: 'Target endpoint or component' }),
          category: Type.String({ description: 'Vulnerability category' }),
          description: Type.String({ description: 'What to test and how' }),
          confidence: Type.Union([Type.Literal('high'), Type.Literal('medium'), Type.Literal('low')]),
        }),
      ),
    }),
    async execute(_id, params) {
      return { ...addHypotheses(queue, params as any), details: undefined };
    },
  });

  const updateTool = defineTool({
    name: 'update_hypotheses',
    label: 'Update Hypotheses',
    description:
      'Update confidence and/or mark disproven on one or more existing hypotheses. Valid updates apply even if others in the batch fail.',
    promptSnippet: 'update_hypotheses - Update confidence or disprove existing hypotheses.',
    parameters: Type.Object({
      updates: Type.Array(
        Type.Object({
          id: Type.String({ description: 'Hypothesis ID (e.g., "h4")' }),
          confidence: Type.Optional(Type.Union([Type.Literal('high'), Type.Literal('medium'), Type.Literal('low')])),
          status: Type.Optional(Type.Literal('disproven')),
        }),
      ),
    }),
    async execute(_id, params) {
      return { ...updateHypotheses(queue, params as any), details: undefined };
    },
  });

  const selectParams: Record<string, unknown> = {
    id: Type.String({ description: 'ID of the active hypothesis to dispatch' }),
    action: Type.Union([Type.Literal('verify'), Type.Literal('explore')]),
    context: Type.String({ description: 'Self-contained briefing for the child agent' }),
  };

  if (credentialLabels && credentialLabels.length > 0) {
    const options = [...credentialLabels, 'unauthenticated'];
    selectParams.credential = Type.Union(
      options.map((l) => Type.Literal(l)),
      { description: 'Credential label for browser profile routing' },
    );
  }

  const selectTool = defineTool({
    name: 'select_hypothesis',
    label: 'Select Hypothesis',
    description:
      'Select the next hypothesis to dispatch for verification or exploration. Can only be called once per turn. Mutually exclusive with terminate.',
    promptSnippet: 'select_hypothesis - Select one hypothesis for dispatch.',
    parameters: Type.Object(selectParams as any),
    async execute(_id, params) {
      return { ...selectHypothesis(queue, state, params as any), details: undefined };
    },
  });

  const terminateTool = defineTool({
    name: 'terminate',
    label: 'Terminate',
    description: 'Signal end of testing. Can only be called once per turn. Mutually exclusive with select_hypothesis.',
    promptSnippet: 'terminate - Signal that testing is complete.',
    parameters: Type.Object({
      reason: Type.String({ description: 'Explanation of why testing is complete' }),
    }),
    async execute(_id, params) {
      return { ...terminateHypothesis(queue, state, params as any), details: undefined };
    },
  });

  return {
    tools: [addTool, updateTool, selectTool, terminateTool],
    getSelection: () => state.selection,
    getTermination: () => state.termination,
  };
}
