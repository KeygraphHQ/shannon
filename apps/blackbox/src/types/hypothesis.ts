export type Confidence = 'high' | 'medium' | 'low';
export type HypothesisStatus = 'active' | 'verified' | 'disproven';

export interface Hypothesis {
  id: string;
  target: string;
  category: string;
  description: string;
  confidence: Confidence;
  status: HypothesisStatus;
}

export interface RawHypothesis {
  target: string;
  category: string;
  description: string;
  confidence: Confidence;
}

export interface HypothesisUpdate {
  id: string;
  confidence?: Confidence;
  status?: HypothesisStatus;
}

export interface TestCounts {
  total: number;
  passed: number;
  entryIds: number[];
}

export interface HypothesisQueue {
  load(): void;
  save(): void;
  addBatch(rawHypotheses: RawHypothesis[]): string[];
  applyDeltas(newHypotheses: RawHypothesis[], updates: HypothesisUpdate[]): string[];
  markVerified(id: string): void;
  getById(id: string): Hypothesis | null;
  getActive(): Hypothesis[];
  getAll(): Hypothesis[];
  renderQueueSection(): string;
  getQueuePath(): string;
  addOne(raw: RawHypothesis): string;
  findDuplicate(target: string, category: string, description: string): Hypothesis | null;
  updateOne(id: string, changes: Partial<Pick<Hypothesis, 'confidence' | 'status'>>): boolean;
}
