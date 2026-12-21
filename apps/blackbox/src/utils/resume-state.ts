import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Counts the strategy-iteration entries (type "verification" or "explore") in
 * the workspace's memory-full.json. Never throws: a missing or unreadable file,
 * invalid JSON or a non-array counts as 0, and non-object elements are skipped.
 * Validating the file is left to the memory reader.
 */
export function countRestoredIterationEntries(workspacePath: string): number {
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(resolve(workspacePath, 'memory-full.json'), 'utf-8'));
  } catch {
    return 0;
  }
  if (!Array.isArray(entries)) {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const type = (entry as { type?: unknown }).type;
    if (type === 'verification' || type === 'explore') {
      count++;
    }
  }
  return count;
}
