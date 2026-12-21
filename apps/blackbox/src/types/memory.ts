import type { HypothesisDispatch, ReconOutput } from './agents.js';
import type { ContextItem } from './config.js';

export type Verdict = 'confirmed' | 'inconclusive' | 'not_vulnerable';
export type MemoryEntryType = 'verification' | 'explore' | 'user_context' | 'recon_assets';

export interface NegativeSignal {
  target: string;
  reason: string;
}

export interface Attempt {
  payload: string;
  result: string;
}

export interface ModifiedAsset {
  asset?: string;
  field?: string;
  new_value?: string;
}

export interface MemoryOutcome {
  verdict?: Verdict;
  details?: string;
  summary?: string;
  failure_details?: string;
  suggested_leads?: string[];
  negative_signals?: NegativeSignal[];
  useful_data?: string[];
  relevant_data?: string[];
  modified_assets?: ModifiedAsset[];
  attempts?: Attempt[];
  poc?: string;
  severity?: string;
  severity_reasoning?: string;
  auth_state?: string;
  findings?: string;
  business_logic?: string;
  category?: string;
}

export interface MemoryEntry {
  id: number;
  hypothesis?: string | undefined;
  type: MemoryEntryType;
  target?: string | undefined;
  context?: string | undefined;
  category?: string | undefined;
  hypothesis_id?: string | null | undefined;
  outcome?: MemoryOutcome | undefined;
  summary?: string | undefined;
  details?: string | undefined;
  counts?: { credentials: number; users: number } | undefined;
  timestamp?: string | undefined;
}

export interface Asset {
  category: string;
  key: string;
  value: string;
  history: number[];
}

export interface UnmatchedModification {
  asset: string;
  field: string;
  value: string;
  entryId: number;
}

export interface Memory {
  load(): void;
  seedUserContext(contextArray: ContextItem[] | null | undefined): void;
  seedReconAssets(reconOutput: ReconOutput | null): void;
  add(hypothesis: HypothesisDispatch, outcome: MemoryOutcome, hypothesisId?: string | null): void;
  getAll(): MemoryEntry[];
  getSuccesses(): MemoryEntry[];
  summarize(): string;
  getFullMemoryPath(): string;
  save(): void;
  reset(): void;
  setQueueRenderer(renderFn: () => string): void;
}
