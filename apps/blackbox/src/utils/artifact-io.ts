import { readFileSync } from 'node:fs';
import { DastError } from '../types/errors.js';

/**
 * Reads and JSON-parses a workspace artifact, converting a corrupt/truncated
 * file into a non-retryable, file-identifying error.
 *
 * A truncated artifact (recon output, memory, hypothesis queue) throws a bare
 * `SyntaxError` that would otherwise be classified retryable, so every retry
 * reloads the same corrupt file until the activity times out. A corrupt
 * artifact never self-heals on retry, so we fail terminally and name the file.
 */
export function readJsonArtifact<T>(path: string, label: string): T {
  const raw: string = readFileSync(path, 'utf-8');
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const msg: string = err instanceof Error ? err.message : String(err);
    throw new DastError('infrastructure', `Corrupt ${label} artifact at ${path}: ${msg}`, false);
  }
}
