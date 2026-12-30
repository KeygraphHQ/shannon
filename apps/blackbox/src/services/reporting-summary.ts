/**
 * Checks the reporter's ledger in confirmed_exploits.json against the findings written beside it,
 * and words the report's warning when confirmed findings were omitted.
 */

/** Whether the report covers every confirmed finding it had to include. */
export interface ReportingSummary {
  readonly status: 'complete' | 'incomplete';
  readonly missingCount: number;
}

const MIN_SEVERITY_THRESHOLDS = ['low', 'medium', 'high', 'critical'];
const CLAIM_RULES = ['guidance', 'min_confidence'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A source ID names one confirmed verification: "V" followed by its positive entry id. */
function isSourceId(id: string): boolean {
  const match = /^V([1-9][0-9]*)$/.exec(id);
  return match !== null && Number.isSafeInteger(Number(match[1]));
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

class InvalidLedgerError extends Error {
  constructor() {
    super('confirmed_exploits.json has an invalid reporting ledger');
  }
}

/** Map each written finding's exploit_ref to its source IDs, rejecting malformed or duplicate entries. */
function sourcesByExploitRef(exploits: unknown): Map<string, string[]> {
  if (exploits !== undefined && !Array.isArray(exploits)) throw new InvalidLedgerError();
  const entries = new Map<string, string[]>();
  for (const exploit of exploits ?? []) {
    if (!isRecord(exploit)) throw new InvalidLedgerError();
    const ref = exploit.exploit_ref;
    const sourceIds = exploit.source_ids;
    if (typeof ref !== 'string' || ref === '' || entries.has(ref)) throw new InvalidLedgerError();
    if (!isStringArray(sourceIds) || sourceIds.length === 0) throw new InvalidLedgerError();
    entries.set(ref, sourceIds);
  }
  return entries;
}

/** Undefined when the file has no ledger; throws when the ledger does not match the findings. */
export function reportingSummary(file: {
  readonly reporting?: unknown;
  readonly exploits?: unknown;
}): ReportingSummary | undefined {
  const ledger = file.reporting;
  if (ledger === undefined || ledger === null) return undefined;
  if (!isRecord(ledger)) throw new InvalidLedgerError();

  // 1. Status and counts agree with each other.
  const { status, missing_count: missingCount, correction_prompt_count: corrections } = ledger;
  const missingIds = ledger.missing_source_ids;
  const requiredIds = ledger.required_source_ids;
  if (status !== 'complete' && status !== 'incomplete') throw new InvalidLedgerError();
  if (!isCount(missingCount) || !isCount(corrections) || corrections > 3) throw new InvalidLedgerError();
  if (!isStringArray(missingIds) || !isStringArray(requiredIds)) throw new InvalidLedgerError();
  if (missingIds.length !== missingCount || (status === 'complete') !== (missingCount === 0)) {
    throw new InvalidLedgerError();
  }

  // 2. Required source IDs are well formed and unique.
  const required = new Set<string>();
  for (const id of requiredIds) {
    if (!isSourceId(id) || required.has(id)) throw new InvalidLedgerError();
    required.add(id);
  }

  // 3. The source map matches the written findings one to one.
  const entries = sourcesByExploitRef(file.exploits);
  const sourceMap = ledger.source_map;
  if (!Array.isArray(sourceMap) || sourceMap.length !== entries.size) throw new InvalidLedgerError();
  if (missingCount > 0 && entries.size === 0) throw new InvalidLedgerError();
  const accounted = new Set<string>();
  const mapped = new Set<string>();
  for (const mapping of sourceMap) {
    if (!isRecord(mapping) || typeof mapping.exploit_ref !== 'string' || !isStringArray(mapping.source_ids)) {
      throw new InvalidLedgerError();
    }
    const written = entries.get(mapping.exploit_ref);
    if (mapped.has(mapping.exploit_ref) || written === undefined || mapping.source_ids.length === 0) {
      throw new InvalidLedgerError();
    }
    if (!sameIds(written, mapping.source_ids)) throw new InvalidLedgerError();
    mapped.add(mapping.exploit_ref);
    for (const id of mapping.source_ids) {
      if (!required.has(id) || accounted.has(id)) throw new InvalidLedgerError();
      accounted.add(id);
    }
  }

  // 4. Every required finding is either written or listed as missing, exactly once.
  for (const id of missingIds) {
    if (!required.has(id) || accounted.has(id)) throw new InvalidLedgerError();
    accounted.add(id);
  }
  if (accounted.size !== required.size) throw new InvalidLedgerError();
  const missing = new Set(missingIds);

  // 5. Each missing finding carries its original confirmed verification as evidence.
  const evidence = ledger.omitted_evidence;
  if (!Array.isArray(evidence)) throw new InvalidLedgerError();
  const evidenced = new Set<string>();
  for (const entry of evidence) {
    if (!isRecord(entry) || !isCount(entry.id)) throw new InvalidLedgerError();
    const id = `V${entry.id}`;
    const verdict = isRecord(entry.outcome) ? entry.outcome.verdict : undefined;
    if (!missing.has(id) || evidenced.has(id) || entry.type !== 'verification' || verdict !== 'confirmed') {
      throw new InvalidLedgerError();
    }
    evidenced.add(id);
  }
  if (evidenced.size !== missing.size) throw new InvalidLedgerError();

  // 6. Exclusion claims name a missing finding and a rule the reporter may cite.
  const claims = ledger.unresolved_exclusions;
  if (!Array.isArray(claims)) throw new InvalidLedgerError();
  const claimed = new Set<string>();
  for (const claim of claims) {
    if (!isRecord(claim) || typeof claim.source_id !== 'string' || typeof claim.reason !== 'string') {
      throw new InvalidLedgerError();
    }
    if (!missing.has(claim.source_id) || claimed.has(claim.source_id)) throw new InvalidLedgerError();
    if (typeof claim.rule !== 'string' || !CLAIM_RULES.includes(claim.rule) || claim.reason.trim() === '') {
      throw new InvalidLedgerError();
    }
    claimed.add(claim.source_id);
  }

  // 7. Findings below min_severity were excluded by code and are not among the required ones.
  const exclusions = ledger.exclusions;
  if (!Array.isArray(exclusions)) throw new InvalidLedgerError();
  const excluded = new Set<string>();
  for (const exclusion of exclusions) {
    if (!isRecord(exclusion) || typeof exclusion.source_id !== 'string') throw new InvalidLedgerError();
    const id = exclusion.source_id;
    if (!isSourceId(id) || required.has(id) || excluded.has(id) || exclusion.rule !== 'min_severity') {
      throw new InvalidLedgerError();
    }
    if (typeof exclusion.threshold !== 'string' || !MIN_SEVERITY_THRESHOLDS.includes(exclusion.threshold)) {
      throw new InvalidLedgerError();
    }
    excluded.add(id);
  }

  return { status, missingCount };
}

/** The warning a report shows when confirmed findings were omitted from it; undefined when none were. */
export function reportingWarning(summary: ReportingSummary | undefined): string | undefined {
  if (summary === undefined || summary.status !== 'incomplete') return undefined;
  if (summary.missingCount === 1) {
    return 'One confirmed finding was omitted from the report. The remaining findings are available.';
  }
  return `${summary.missingCount} confirmed findings were omitted from the report. The remaining findings are available.`;
}
