import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isSuccessVerdict } from './memory.js';
import type {
  Hypothesis,
  HypothesisQueue,
  HypothesisUpdate,
  Memory,
  RawHypothesis,
  TestCounts,
} from './types/index.js';
import { readJsonArtifact } from './utils/artifact-io.js';
import { atomicWriteSync } from './utils/atomic-write.js';
import { pipelineLog } from './utils/pipeline-logger.js';

export function createHypothesisQueue(workspacePath: string, memory: Memory): HypothesisQueue {
  const QUEUE_PATH: string = resolve(workspacePath, 'hypothesis-queue.json');

  let hypotheses: Hypothesis[] = [];
  let nextId = 1;

  const CONFIDENCE_ORDER: Record<string, number> = { high: 0, medium: 1, low: 2 };

  function load(): void {
    if (existsSync(QUEUE_PATH)) {
      hypotheses = readJsonArtifact<Hypothesis[]>(QUEUE_PATH, 'hypothesis-queue');
      const ids: number[] = hypotheses
        .map((h) => Number.parseInt(h.id.replace('h', ''), 10))
        .filter((n) => Number.isInteger(n) && n >= 1);
      nextId = ids.length ? Math.max(...ids) + 1 : 1;
    } else {
      hypotheses = [];
      nextId = 1;
    }
  }

  function save(): void {
    atomicWriteSync(QUEUE_PATH, hypotheses);
  }

  function addBatch(rawHypotheses: RawHypothesis[]): string[] {
    const assignedIds: string[] = [];
    for (const raw of rawHypotheses) {
      const id = `h${nextId++}`;
      hypotheses.push({
        id,
        target: raw.target,
        category: raw.category,
        description: raw.description,
        confidence: raw.confidence,
        status: 'active',
      });
      assignedIds.push(id);
    }
    save();
    return assignedIds;
  }

  function applyDeltas(newHypotheses: RawHypothesis[], updates: HypothesisUpdate[]): string[] {
    const assignedIds: string[] = [];

    for (const raw of newHypotheses) {
      const id = `h${nextId++}`;
      hypotheses.push({
        id,
        target: raw.target,
        category: raw.category,
        description: raw.description,
        confidence: raw.confidence,
        status: 'active',
      });
      assignedIds.push(id);
    }

    for (const update of updates) {
      const existing: Hypothesis | undefined = hypotheses.find((h) => h.id === update.id);
      if (!existing) {
        pipelineLog.warn('Hypothesis update references unknown ID', { id: update.id });
        continue;
      }
      if (update.confidence) {
        existing.confidence = update.confidence;
      }
      if (update.status) {
        existing.status = update.status;
      }
    }

    save();
    return assignedIds;
  }

  function markVerified(id: string): void {
    const h: Hypothesis | undefined = hypotheses.find((h) => h.id === id);
    if (h) {
      h.status = 'verified';
      save();
    } else {
      pipelineLog.warn('markVerified called with unknown ID', { id });
    }
  }

  function getById(id: string): Hypothesis | null {
    return hypotheses.find((h) => h.id === id) || null;
  }

  function getActive(): Hypothesis[] {
    return hypotheses
      .filter((h) => h.status === 'active')
      .sort((a, b) => {
        const confDiff = (CONFIDENCE_ORDER[a.confidence] ?? 2) - (CONFIDENCE_ORDER[b.confidence] ?? 2);
        if (confDiff !== 0) return confDiff;
        const aParsed = Number.parseInt(a.id.replace('h', ''), 10);
        const bParsed = Number.parseInt(b.id.replace('h', ''), 10);
        const aNum = Number.isInteger(aParsed) ? aParsed : Number.MAX_SAFE_INTEGER;
        const bNum = Number.isInteger(bParsed) ? bParsed : Number.MAX_SAFE_INTEGER;
        return aNum - bNum;
      });
  }

  function getAll(): Hypothesis[] {
    return hypotheses;
  }

  function getTestCounts(hypothesisId: string): TestCounts {
    const allEntries = memory.getAll();
    const matching = allEntries.filter((e) => e.hypothesis_id === hypothesisId);
    const passed: number = matching.filter((e) => isSuccessVerdict(e.outcome?.verdict ?? '')).length;
    return {
      total: matching.length,
      passed,
      entryIds: matching.map((e) => e.id),
    };
  }

  function truncate(str: string, maxLen: number): string {
    if (!str || str.length <= maxLen) return str || '';
    return `${str.slice(0, maxLen - 3)}...`;
  }

  function renderQueueSection(): string {
    const active: Hypothesis[] = hypotheses.filter((h) => h.status === 'active');
    const verified: Hypothesis[] = hypotheses.filter((h) => h.status === 'verified');
    const disproven: Hypothesis[] = hypotheses.filter((h) => h.status === 'disproven');

    let md = `# Hypothesis Queue (${active.length} active, ${verified.length} verified, ${disproven.length} disproven)\n\n`;

    if (active.length > 0) {
      md += '## Active\n';
      md += '| ID | Confidence | Target | Category | Description | Tests |\n';
      md += '|----|------------|--------|----------|-------------|-------|\n';
      const sorted: Hypothesis[] = getActive();
      for (const h of sorted) {
        const counts: TestCounts = getTestCounts(h.id);
        const testStr: string = counts.total === 0 ? 'untested' : `${counts.passed}/${counts.total} passed`;
        md += `| ${h.id} | ${h.confidence.toUpperCase()} | ${h.target || ''} | ${h.category || ''} | ${truncate(h.description, 60)} | ${testStr} |\n`;
      }
      md += '\n';
    }

    if (verified.length > 0) {
      md += '## Verified\n';
      md += '| ID | Target | Category | Description | Refs |\n';
      md += '|----|--------|----------|-------------|------|\n';
      for (const h of verified) {
        const counts: TestCounts = getTestCounts(h.id);
        const refs: string = counts.entryIds.map((id) => `#${id}`).join(', ');
        md += `| ${h.id} | ${h.target || ''} | ${h.category || ''} | ${truncate(h.description, 60)} | ${refs} |\n`;
      }
      md += '\n';
    }

    if (disproven.length > 0) {
      md += '## Disproven\n';
      md += '| ID | Target | Category | Description | Refs |\n';
      md += '|----|--------|----------|-------------|------|\n';
      for (const h of disproven) {
        const counts: TestCounts = getTestCounts(h.id);
        const refs: string = counts.entryIds.map((id) => `#${id}`).join(', ');
        md += `| ${h.id} | ${h.target || ''} | ${h.category || ''} | ${truncate(h.description, 60)} | ${refs} |\n`;
      }
      md += '\n';
    }

    return md;
  }

  function getQueuePath(): string {
    return QUEUE_PATH;
  }

  function addOne(raw: RawHypothesis): string {
    const id = `h${nextId++}`;
    hypotheses.push({
      id,
      target: raw.target,
      category: raw.category,
      description: raw.description,
      confidence: raw.confidence,
      status: 'active',
    });
    save();
    return id;
  }

  function findDuplicate(target: string, category: string, description: string): Hypothesis | null {
    return (
      hypotheses.find(
        (h) => h.status === 'active' && h.target === target && h.category === category && h.description === description,
      ) || null
    );
  }

  function updateOne(id: string, changes: Partial<Pick<Hypothesis, 'confidence' | 'status'>>): boolean {
    const h: Hypothesis | undefined = hypotheses.find((h) => h.id === id);
    if (!h) return false;
    if (changes.confidence) h.confidence = changes.confidence;
    if (changes.status) h.status = changes.status;
    save();
    return true;
  }

  return {
    load,
    save,
    addBatch,
    applyDeltas,
    markVerified,
    getById,
    getActive,
    getAll,
    renderQueueSection,
    getQueuePath,
    addOne,
    findDuplicate,
    updateOne,
  };
}
