import { z } from 'zod';
import { isSuccessVerdict } from '../memory.js';
import { AddExploitInputSchema } from '../tools-core/exploit-collector-types.js';
import type { MemoryEntry, ReportConfig } from '../types/index.js';
import { DastError } from '../types/index.js';

export const ReportedExploitSchema = AddExploitInputSchema.extend({
  source_ids: z.array(z.string().min(1)).min(1),
});
export type ReportedExploit = z.infer<typeof ReportedExploitSchema>;
export type ExclusionRule = 'min_confidence' | 'guidance';

export interface ReportingLedger {
  status: 'complete' | 'incomplete';
  missing_count: number;
  correction_prompt_count: number;
  required_source_ids: string[];
  source_map: Array<{ exploit_ref: string; source_ids: string[] }>;
  exclusions: Array<{ source_id: string; rule: 'min_severity'; threshold: string }>;
  missing_source_ids: string[];
  unresolved_exclusions: Array<{ source_id: string; rule: ExclusionRule; reason: string }>;
  omitted_evidence: MemoryEntry[];
}

const severityRank: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/** Accounts for original confirmations independently of the reporter's prose. */
export function createReportingAccounting(entries: MemoryEntry[], config?: ReportConfig) {
  const confirmed = entries.filter(
    (entry) => entry.type === 'verification' && isSuccessVerdict(entry.outcome?.verdict ?? ''),
  );
  const sources = new Map(confirmed.map((entry) => [`V${entry.id}`, entry]));
  if (sources.size !== confirmed.length || confirmed.some((entry) => !Number.isSafeInteger(entry.id) || entry.id < 1)) {
    throw new DastError('agent_output', 'Confirmed verification source IDs are invalid', false);
  }
  const exclusions: ReportingLedger['exclusions'] = [];
  const required = new Map(sources);
  const threshold = config?.min_severity;
  if (threshold) {
    for (const [id, entry] of sources) {
      const rank = severityRank[entry.outcome?.severity?.toLowerCase() ?? ''];
      if (rank !== undefined && rank < severityRank[threshold]!) {
        required.delete(id);
        exclusions.push({ source_id: id, rule: 'min_severity', threshold });
      }
    }
  }
  const claims = new Map<string, ReportingLedger['unresolved_exclusions'][number]>();

  function validateSources(ids: string[]): string | undefined {
    if (!ids.length || ids.some((id) => !required.has(id)))
      return 'Use only known, eligible source_ids from the confirmed inputs.';
    if (new Set(ids).size !== ids.length) return 'Each source_id may occur only once in an entry.';
    return undefined;
  }

  return {
    eligibleEntries: [...required.values()],
    validateEntry(input: ReportedExploit, recorded: ReportedExploit[]): string | undefined {
      const sourceError = validateSources(input.source_ids);
      if (sourceError) return sourceError;
      const used = new Set(recorded.flatMap((entry) => entry.source_ids));
      if (input.source_ids.some((id) => used.has(id)))
        return 'A source_id is already represented. Preserve existing entries and record only missing sources.';
      // Keep the original verification severity and ensure the downstream filter
      // cannot remove an entry credited by this accounting check.
      const ranks = input.source_ids.map(
        (id) => severityRank[required.get(id)?.outcome?.severity?.toLowerCase() ?? ''],
      );
      const knownRanks = ranks.filter((rank): rank is number => rank !== undefined);
      if (knownRanks.length && severityRank[input.severity_cat] !== Math.max(...knownRanks)) {
        return 'Use the original verification severity (the highest source severity for a group).';
      }
      if (threshold && severityRank[input.severity_cat]! < severityRank[threshold]!) {
        return 'This report entry would be removed by the configured minimum severity. Record it at an eligible severity or note an unresolved exclusion.';
      }
      return undefined;
    },
    noteExclusion(ids: string[], rule: ExclusionRule, reason: string, recorded: ReportedExploit[]): string | undefined {
      const sourceError = validateSources(ids);
      if (sourceError) return sourceError;
      if (rule === 'guidance' && !config?.guidance?.trim()) return 'No report guidance is configured.';
      if (rule === 'min_confidence' && !config?.min_confidence) return 'No minimum confidence is configured.';
      if (ids.some((id) => recorded.some((entry) => entry.source_ids.includes(id))))
        return 'These sources are already represented.';
      for (const id of ids) claims.set(id, { source_id: id, rule, reason });
      return undefined;
    },
    ledger(recorded: ReportedExploit[], correctionCount: number): ReportingLedger {
      const represented = new Set(recorded.flatMap((entry) => entry.source_ids));
      const missing = [...required.keys()].filter((id) => !represented.has(id));
      return {
        status: missing.length ? 'incomplete' : 'complete',
        missing_count: missing.length,
        correction_prompt_count: correctionCount,
        required_source_ids: [...required.keys()],
        source_map: recorded.map((entry) => ({ exploit_ref: entry.exploit_ref, source_ids: [...entry.source_ids] })),
        exclusions,
        missing_source_ids: missing,
        unresolved_exclusions: missing.flatMap((id) => (claims.has(id) ? [claims.get(id)!] : [])),
        omitted_evidence: missing.map((id) => structuredClone(required.get(id)!)),
      };
    },
  };
}

export type ReportingAccounting = ReturnType<typeof createReportingAccounting>;
