#!/usr/bin/env node

/**
 * set-report-meta CLI
 *
 * Writes top-level report metadata to confirmed_exploits.json.
 * Called once by the reporter agent before recording individual exploits.
 *
 * Usage:
 *   set-report-meta --target "https://example.com" --assessment-date "2026-05-05" --scope "Full application" --executive-summary "..."
 *
 * Output (JSON to stdout):
 *   { "status": "success" }
 *   { "status": "error", "message": "...", "retryable": true }
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const EXPLOITS_FILENAME = 'confirmed_exploits.json';

interface ReportMeta {
  target: string;
  assessment_date: string;
  scope: string;
  executive_summary: string;
}

interface ExploitsFile {
  report_meta?: ReportMeta;
  exploits: Array<Record<string, unknown>>;
}

const HELP = `set-report-meta — write top-level report metadata to confirmed_exploits.json

Usage:
  set-report-meta --target "https://example.com" --assessment-date "2026-05-05" --scope "Full app" --executive-summary "..."

Required flags: --target, --assessment-date, --scope, --executive-summary

Output: JSON to stdout with status "success" or "error".`;

const KNOWN_FLAGS = new Set<string>(['--target', '--assessment-date', '--scope', '--executive-summary']);

function getFlag(argv: string[], flag: string, knownFlags: Set<string>): string | undefined {
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1] && !knownFlags.has(argv[i + 1]!)) {
      return argv[i + 1]!;
    }
  }
  return undefined;
}

function readExploitsFile(filePath: string): ExploitsFile {
  if (!existsSync(filePath)) {
    return { exploits: [] };
  }
  const raw = readFileSync(filePath, 'utf-8');
  return JSON.parse(raw) as ExploitsFile;
}

function writeExploitsFile(filePath: string, data: ExploitsFile): void {
  const tmpPath = `${filePath}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    writeFileSync(tmpPath, payload, 'utf-8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* best-effort */
    }
    throw err;
  }
}

function main(): void {
  if (process.argv[2] === '--help' || process.argv[2] === '-h') {
    console.log(HELP);
    return;
  }

  const target = getFlag(process.argv, '--target', KNOWN_FLAGS);
  const assessmentDate = getFlag(process.argv, '--assessment-date', KNOWN_FLAGS);
  const scope = getFlag(process.argv, '--scope', KNOWN_FLAGS);
  const executiveSummary = getFlag(process.argv, '--executive-summary', KNOWN_FLAGS);

  if (!target) {
    console.log(
      JSON.stringify({
        status: 'error',
        message: 'Missing required --target flag',
        retryable: true,
      }),
    );
    process.exit(1);
  }
  if (!assessmentDate) {
    console.log(
      JSON.stringify({
        status: 'error',
        message: 'Missing required --assessment-date flag',
        retryable: true,
      }),
    );
    process.exit(1);
  }
  if (!scope) {
    console.log(
      JSON.stringify({
        status: 'error',
        message: 'Missing required --scope flag',
        retryable: true,
      }),
    );
    process.exit(1);
  }
  if (!executiveSummary) {
    console.log(
      JSON.stringify({
        status: 'error',
        message: 'Missing required --executive-summary flag',
        retryable: true,
      }),
    );
    process.exit(1);
  }

  const filePath = resolve(process.cwd(), EXPLOITS_FILENAME);
  const data = readExploitsFile(filePath);
  data.report_meta = {
    target,
    assessment_date: assessmentDate,
    scope,
    executive_summary: executiveSummary,
  };
  writeExploitsFile(filePath, data);

  console.log(JSON.stringify({ status: 'success' }));
}

main();
