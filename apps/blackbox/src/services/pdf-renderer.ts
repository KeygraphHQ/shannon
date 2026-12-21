/**
 * Typst PDF renderer for the blackbox report.
 *
 * Compiles the adapted Typst JSON to a PDF with the bundled report.typ template.
 * Compilation runs in an isolated temp dir: the template is copied in and the
 * data JSON is written beside it so `--root` can scope every file read to that
 * dir, matching how the template resolves `--input data=/data.json`.
 *
 * The `typst` binary is installed in the worker image and resolved from PATH.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ExploitsReportData } from './typst-adapter.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TESTER = 'Shannon';
const DEFAULT_BRAND = 'Shannon | AI Pentester by Keygraph';

const DATA_FILENAME = 'data.json';
const TEMPLATE_FILENAME = 'report.typ';
const OUTPUT_FILENAME = 'report.pdf';

export interface RenderReportPdfOptions {
  /** Adapted Typst report data (report.typ schema, mode "exploits"). */
  readonly reportData: ExploitsReportData;
  /** Absolute path to the bundled report.typ template. */
  readonly templatePath: string;
  /** Absolute path where the compiled PDF should be written. */
  readonly outputPath: string;
  /** Name shown on the cover/footer. Defaults to "Shannon". */
  readonly tester?: string;
  /** Wordmark shown on the cover. Defaults to "Shannon | AI Pentester by Keygraph". */
  readonly brand?: string;
}

/**
 * Compile the report to a PDF at `outputPath`.
 *
 * Throws if `typst compile` fails; callers treat the PDF as a secondary
 * artifact and should not let a failure here fail the run.
 */
export async function renderReportPdf(options: RenderReportPdfOptions): Promise<void> {
  const { reportData, templatePath, outputPath } = options;
  const tester = options.tester ?? DEFAULT_TESTER;
  const brand = options.brand ?? DEFAULT_BRAND;

  const workDir = await mkdtemp(path.join(tmpdir(), 'shannon-bb-typst-'));
  try {
    const templateInWorkDir = path.join(workDir, TEMPLATE_FILENAME);
    const dataInWorkDir = path.join(workDir, DATA_FILENAME);
    const pdfInWorkDir = path.join(workDir, OUTPUT_FILENAME);

    await copyFile(templatePath, templateInWorkDir);

    // Ship the template's assets (e.g. the cover logo) so `--root`-scoped image reads resolve.
    const assetsDir = path.join(path.dirname(templatePath), 'assets');
    if (existsSync(assetsDir)) {
      await cp(assetsDir, path.join(workDir, 'assets'), { recursive: true });
    }

    await writeFile(dataInWorkDir, JSON.stringify(reportData), 'utf-8');

    await execFileAsync('typst', [
      'compile',
      '--root',
      workDir,
      '--input',
      `data=/${DATA_FILENAME}`,
      '--input',
      `tester=${tester}`,
      '--input',
      `brand=${brand}`,
      templateInWorkDir,
      pdfInWorkDir,
    ]);

    await mkdir(path.dirname(outputPath), { recursive: true });
    // Publish the compiled PDF by atomic rename, so a reader never observes a half-written file.
    const outputAttemptPath = `${outputPath}.tmp-${randomUUID()}`;
    try {
      await copyFile(pdfInWorkDir, outputAttemptPath);
      await rename(outputAttemptPath, outputPath);
    } catch (error) {
      await unlink(outputAttemptPath).catch(() => undefined);
      throw error;
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
