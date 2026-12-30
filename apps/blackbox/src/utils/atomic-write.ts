import { renameSync, unlinkSync, writeFileSync } from 'node:fs';

/**
 * Synchronous atomic write using a temp file plus rename, so a crash mid-write never leaves a
 * partial or corrupt file in place.
 */
export function atomicWriteSync(filePath: string, data: object | string): void {
  const tempPath = `${filePath}.tmp`;
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);

  try {
    writeFileSync(tempPath, content, 'utf8');
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}
