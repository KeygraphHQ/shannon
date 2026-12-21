#!/usr/bin/env node

/**
 * Combined Temporal worker + client for the Shannon blackbox (DAST) pipeline.
 *
 * Starts a worker on a per-scan task queue, submits the DAST pipeline workflow, waits for the
 * result, surfaces the report, and exits. One ephemeral container per scan. The Shannon CLI owns
 * the queue and workflow ids and talks to a local Temporal server.
 *
 * Usage:
 *   node dist/temporal/worker.js <url> [options]
 *
 * Options:
 *   --task-queue <name>    Task queue name (required, unique per scan)
 *   --workflow-id <id>     Workflow ID selected by the Shannon CLI
 *   --config <path>        YAML configuration file path
 *   --workspace <name>     Workspace directory name (new or resumed)
 *   --output <path>        Stable mounted path for the final report copy
 *   --pipeline-testing     Use minimal prompts for fast testing
 *   --validate-auth        Validate authentication only, then stop
 *
 * Environment:
 *   TEMPORAL_ADDRESS        - Temporal server address (default: localhost:7233)
 *   SHANNON_AI_MODEL        - <provider>:<model-id> (default: anthropic:claude-sonnet-4-6)
 *   MAX_ITERATIONS          - Strategy-loop iteration budget (default: 40)
 *   SHANNON_WORKSPACES_DIR  - Base directory for per-run workspaces (set here to ./workspaces)
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Client,
  Connection,
  WorkflowFailedError,
  type WorkflowHandle,
  WorkflowNotFoundError,
} from '@temporalio/client';
import type { LogEntry } from '@temporalio/worker';
import { bundleWorkflowCode, DefaultLogger, NativeConnection, Runtime, Worker } from '@temporalio/worker';
import { resolveModelSpec } from '../adapters/pi/model-resolver.js';
import { renderReportMarkdown } from '../services/markdown-renderer.js';
import { renderReportPdf } from '../services/pdf-renderer.js';
import {
  buildTypstReportData,
  type ConfirmedExploitsFile,
  type ExploitsReportData,
} from '../services/typst-adapter.js';
import { INTERNAL_DIR, validateWorkspaceName } from '../services/workspace.js';
import * as activities from './activities.js';
import type { DASTPipelineInput, DASTPipelineProgress, PipelineResult } from './shared.js';
import { getProgress } from './shared.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Put the engine's bundled CLI tools first on PATH so agents can invoke them from bash. The image
 * links them into this directory at build time, ahead of the white-box tools of the same name.
 */
function addCliToolsToPath(): void {
  const toolsBinDir = path.resolve(__dirname, '..', '..', '.bin');
  process.env.PATH = `${toolsBinDir}:${process.env.PATH ?? ''}`;
}

/** Where this worker keeps per-run workspaces; the Shannon CLI bind-mounts the host dir here. */
const WORKSPACES_DIR = path.resolve('./workspaces');
/** The customer-facing report filename surfaced at the run root. */
const FINAL_REPORT_MD_FILENAME = 'Security-Assessment-Report.md';
/** The customer-facing PDF report filename surfaced at the run root. */
const FINAL_REPORT_PDF_FILENAME = 'Security-Assessment-Report.pdf';
/** Structured findings the reporter writes; the source the PDF is rendered from. */
const CONFIRMED_EXPLOITS_FILENAME = 'confirmed_exploits.json';
/** Bundled Typst template compiled into the PDF report. Shipped under the blackbox package. */
const TYPST_TEMPLATE = path.join(__dirname, '..', '..', 'templates', 'typst', 'report.typ');
const DEFAULT_MAX_ITERATIONS = 40;

// === Logging ===

function prettyLogFunction(entry: LogEntry): void {
  const { level, message, meta } = entry;
  if (meta?.sdkComponent === 'activity') {
    const prefix = level === 'WARN' ? '    [WARN] ' : level === 'ERROR' ? '    [ERROR] ' : '    ';
    process.stdout.write(`${prefix}${message}\n`);
    return;
  }
  const date = new Date(Number(entry.timestampNanos / 1000000n));
  process.stderr.write(`${date.toISOString()} [${level}] ${message}\n`);
}

Runtime.install({
  logger: new DefaultLogger('INFO', prettyLogFunction),
  telemetryOptions: { logging: { filter: { core: 'WARN', other: 'ERROR' } } },
});

// === CLI argument parsing ===

interface CliArgs {
  url: string;
  taskQueue: string;
  workflowId?: string;
  configPath?: string;
  workspace?: string;
  outputPath?: string;
  pipelineTesting: boolean;
  authOnly: boolean;
  validateModel: boolean;
}

function showUsage(): void {
  console.log('\nShannon Blackbox Worker');
  console.log('Combined worker + client for the DAST pipeline\n');
  console.log('Usage:');
  console.log('  node dist/temporal/worker.js <url> --task-queue <name> [options]\n');
  console.log('Options:');
  console.log('  --task-queue <name>    Task queue name (required)');
  console.log('  --workflow-id <id>     Workflow ID selected by the Shannon CLI');
  console.log('  --config <path>        YAML configuration file path');
  console.log('  --workspace <name>     Workspace directory name (new or resumed)');
  console.log('  --output <path>        Stable mounted path for the final report copy');
  console.log('  --pipeline-testing     Use minimal prompts for fast testing');
  console.log('  --validate-auth        Validate authentication only, then stop');
  console.log('  --validate-model       Verify model/credential access only, then stop\n');
}

function parseCliArgs(argv: string[]): CliArgs {
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
    showUsage();
    process.exit(0);
  }

  let url: string | undefined;
  let taskQueue: string | undefined;
  let workflowId: string | undefined;
  let configPath: string | undefined;
  let workspace: string | undefined;
  let outputPath: string | undefined;
  let pipelineTesting = false;
  let authOnly = false;
  let validateModel = false;

  const takeValue = (i: number): string | undefined => {
    const next = argv[i + 1];
    return next && !next.startsWith('-') ? next : undefined;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--task-queue') {
      const v = takeValue(i);
      if (v) {
        taskQueue = v;
        i++;
      }
    } else if (arg === '--workflow-id') {
      const v = takeValue(i);
      if (v) {
        workflowId = v;
        i++;
      }
    } else if (arg === '--config') {
      const v = takeValue(i);
      if (v) {
        configPath = v;
        i++;
      }
    } else if (arg === '--workspace') {
      const v = takeValue(i);
      if (v) {
        workspace = v;
        i++;
      }
    } else if (arg === '--output') {
      const v = takeValue(i);
      if (v) {
        outputPath = v;
        i++;
      }
    } else if (arg === '--pipeline-testing') {
      pipelineTesting = true;
    } else if (arg === '--validate-auth') {
      authOnly = true;
    } else if (arg === '--validate-model') {
      validateModel = true;
    } else if (arg && !arg.startsWith('-') && !url) {
      url = arg;
    }
  }

  if (!url) {
    console.error('Error: a target URL is required');
    showUsage();
    process.exit(1);
  }
  if (!taskQueue) {
    console.error('Error: --task-queue is required');
    showUsage();
    process.exit(1);
  }
  if (workspace) {
    try {
      validateWorkspaceName(workspace);
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  return {
    url,
    taskQueue,
    pipelineTesting,
    authOnly,
    validateModel,
    ...(workflowId && { workflowId }),
    ...(configPath && { configPath }),
    ...(workspace && { workspace }),
    ...(outputPath && { outputPath }),
  };
}

// === Pipeline input ===

function readConfigYaml(configPath: string | undefined): string {
  if (!configPath) return '';
  if (!existsSync(configPath)) {
    console.error(`Error: config file not found: ${configPath}`);
    process.exit(1);
  }
  return readFileSync(configPath, 'utf-8');
}

function sanitizeHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/[^A-Za-z0-9._-]/g, '_');
  } catch {
    return 'target';
  }
}

function buildPipelineInput(args: CliArgs): { input: DASTPipelineInput; workflowId: string; workspaceName: string } {
  const workspaceName = args.workspace ?? `${sanitizeHostname(args.url)}-${Date.now()}`;
  const workflowId = args.workflowId ?? `dast-${workspaceName}`;
  const parsedMax = Number.parseInt(process.env.MAX_ITERATIONS ?? '', 10);
  const maxIterations = Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : DEFAULT_MAX_ITERATIONS;

  const input: DASTPipelineInput = {
    url: args.url,
    configYaml: readConfigYaml(args.configPath),
    pipelineTesting: args.pipelineTesting,
    maxIterations,
    sessionID: workflowId,
    workspaceName,
    ...(args.authOnly && { authTestMode: true }),
    ...(args.validateModel && { validateModel: true }),
  };
  return { input, workflowId, workspaceName };
}

// === Result handling ===

interface SessionJson {
  engine: 'blackbox';
  session: {
    id: string;
    webUrl: string;
    status: 'in-progress' | 'completed' | 'failed' | 'cancelled';
    // ISO timestamps the CLI's `scans` reads for its date and duration columns. createdAt is the
    // original launch time, preserved across resumes; completedAt is stamped once the run finishes.
    createdAt: string;
    completedAt?: string;
    // The CLI reverse-maps a workspace to its Temporal execution through these fields, so `shannon
    // status` and `shannon stop` can address the run: the latest resume attempt, else the original.
    originalWorkflowId: string;
    resumeAttempts?: ResumeAttempt[];
  };
  metrics: {
    total_cost_usd: number;
  };
  reportPath?: string;
}

/** One resume of the workspace, recorded so a later resume can still find and stop it. */
interface ResumeAttempt {
  workflowId: string;
  timestamp: string;
  terminatedPrevious?: string;
}

/** Every workflow id a workspace has used, in launch order; this run's id is the last. */
interface WorkflowIdentity {
  originalWorkflowId: string;
  resumeAttempts: ResumeAttempt[];
}

/** Writes session.json into the run's hidden internals dir, creating it if needed. */
function writeSessionJson(workspaceName: string, session: SessionJson): void {
  const internalDir = path.join(WORKSPACES_DIR, workspaceName, INTERNAL_DIR);
  try {
    mkdirSync(internalDir, { recursive: true });
    writeFileSync(path.join(internalDir, 'session.json'), JSON.stringify(session, null, 2), 'utf8');
  } catch (err) {
    // A broken mount must not mask the scan; status visibility is best-effort.
    console.error(`Warning: could not write session.json: ${(err as Error).message}`);
  }
}

/**
 * The run's creation time: the original launch time carried over from a prior session.json on
 * resume, or the current time for a fresh run. Stable across resumes so the CLI's duration column
 * measures from the first launch rather than the latest.
 */
function resolveCreatedAt(workspaceName: string): string {
  const sessionPath = path.join(WORKSPACES_DIR, workspaceName, INTERNAL_DIR, 'session.json');
  try {
    const existing = JSON.parse(readFileSync(sessionPath, 'utf8'));
    const prior = existing?.session?.createdAt;
    if (typeof prior === 'string' && prior) return prior;
  } catch {
    // No readable prior record (fresh run); stamp the current time below.
  }
  return new Date().toISOString();
}

/** The workflow ids a prior session.json recorded for the workspace, or undefined for a fresh run. */
function readPriorIdentity(workspaceName: string): WorkflowIdentity | undefined {
  const sessionPath = path.join(WORKSPACES_DIR, workspaceName, INTERNAL_DIR, 'session.json');
  try {
    const existing = JSON.parse(readFileSync(sessionPath, 'utf8'));
    const originalWorkflowId = existing?.session?.originalWorkflowId;
    if (typeof originalWorkflowId !== 'string' || !originalWorkflowId) return undefined;
    const attempts: unknown = existing.session.resumeAttempts;
    const resumeAttempts = Array.isArray(attempts)
      ? attempts.filter((attempt): attempt is ResumeAttempt => typeof attempt?.workflowId === 'string')
      : [];
    return { originalWorkflowId, resumeAttempts };
  } catch {
    return undefined;
  }
}

function allWorkflowIds(identity: WorkflowIdentity): string[] {
  return [identity.originalWorkflowId, ...identity.resumeAttempts.map((attempt) => attempt.workflowId)];
}

function latestWorkflowId(identity: WorkflowIdentity): string {
  return identity.resumeAttempts.at(-1)?.workflowId ?? identity.originalWorkflowId;
}

/**
 * Terminates every scan the workspace recorded that is still running, so a resume is the only
 * workflow working on the workspace's files. Returns the ids it terminated.
 */
async function terminateExistingWorkflows(client: Client, identity: WorkflowIdentity): Promise<string[]> {
  const terminated: string[] = [];
  for (const workflowId of allWorkflowIds(identity)) {
    try {
      const handle = client.workflow.getHandle(workflowId);
      const description = await handle.describe();
      if (description.status.name !== 'RUNNING') {
        console.log(`Scan already ${description.status.name}: ${workflowId}`);
        continue;
      }
      console.log(`Terminating running scan: ${workflowId}`);
      await handle.terminate('Superseded by resume workflow');
      terminated.push(workflowId);
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) {
        console.log(`Scan not found (already cleaned up): ${workflowId}`);
      } else {
        console.log(`Failed to terminate ${workflowId}: ${(error as Error).message}`);
      }
    }
  }
  return terminated;
}

/**
 * Records an in-progress session.json the moment the workflow is submitted, so `shannon status`
 * can resolve the workspace to its workflow id and query live progress mid-run, rather than only
 * after the run finishes.
 */
function recordRunStarted(workspaceName: string, url: string, identity: WorkflowIdentity, createdAt: string): void {
  writeSessionJson(workspaceName, {
    engine: 'blackbox',
    session: { id: workspaceName, webUrl: url, status: 'in-progress', createdAt, ...identity },
    metrics: { total_cost_usd: 0 },
  });
}

/** How a run ended: the result the workflow returned, or the failure it closed with. */
export type RunOutcome =
  | { readonly kind: 'result'; readonly result: PipelineResult }
  | { readonly kind: 'failed'; readonly failureCheckCode: string | undefined; readonly costUsd: number };

function sessionStatusFor(outcome: RunOutcome): SessionJson['session']['status'] {
  if (outcome.kind === 'failed') return 'failed';
  if (outcome.result.cancelled) return 'cancelled';
  if (outcome.result.phase === 'completed') return 'completed';
  return 'in-progress';
}

/**
 * Whether this run's reporter recorded its findings, so confirmed_exploits.json holds a complete
 * report. A failed or cancelled run, or one that never reached reporting, can leave the file with
 * report metadata and no findings, which would render as a clean report.
 */
export function reportIsRenderable(outcome: RunOutcome): boolean {
  if (sessionStatusFor(outcome) !== 'completed' || outcome.kind !== 'result') return false;
  return (outcome.result.agentCounts.reporter ?? 0) > 0;
}

function runCostUsd(outcome: RunOutcome): number {
  if (outcome.kind === 'failed') return outcome.costUsd;
  return outcome.result.summary?.totalCostUsd ?? 0;
}

/** The model id shown in the report, resolved from SHANNON_AI_MODEL; undefined if it cannot resolve. */
function reportModelName(): string | undefined {
  try {
    return resolveModelSpec().modelId;
  } catch {
    return undefined;
  }
}

/**
 * Render the markdown and PDF reports from confirmed_exploits.json and surface both to the run root
 * (and the optional customer output dir). Returns the surfaced markdown path when one was written.
 * Both derive from the same structured findings, so they always agree. Best-effort throughout: a
 * missing findings file, a markdown failure, or a typst failure is logged, not thrown.
 */
async function surfaceReports(runRoot: string, outputPath: string | undefined): Promise<string | undefined> {
  const exploitsJsonPath = path.join(runRoot, INTERNAL_DIR, CONFIRMED_EXPLOITS_FILENAME);
  if (!existsSync(exploitsJsonPath)) return undefined;

  let reportData: ExploitsReportData;
  try {
    const file = JSON.parse(readFileSync(exploitsJsonPath, 'utf8')) as ConfirmedExploitsFile;
    reportData = buildTypstReportData(file);
  } catch (err) {
    console.error(`Warning: could not read confirmed exploits for reporting: ${(err as Error).message}`);
    return undefined;
  }

  // Markdown (primary, deterministic — no model in the loop).
  let surfacedMarkdown: string | undefined;
  try {
    const primaryMd = path.join(runRoot, FINAL_REPORT_MD_FILENAME);
    writeFileSync(primaryMd, renderReportMarkdown(reportData, reportModelName()), 'utf8');
    surfacedMarkdown = primaryMd;
    if (outputPath) {
      const dest = path.join(outputPath, FINAL_REPORT_MD_FILENAME);
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(primaryMd, dest);
    }
  } catch (err) {
    console.error(`Warning: could not render markdown report: ${(err as Error).message}`);
  }

  // PDF (secondary).
  try {
    const primaryPdf = path.join(runRoot, FINAL_REPORT_PDF_FILENAME);
    await renderReportPdf({ reportData, templatePath: TYPST_TEMPLATE, outputPath: primaryPdf });
    if (outputPath) {
      const dest = path.join(outputPath, FINAL_REPORT_PDF_FILENAME);
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(primaryPdf, dest);
    }
  } catch (err) {
    console.error(`Warning: could not render PDF report: ${(err as Error).message}`);
  }

  return surfacedMarkdown;
}

/** Surface the markdown report to the run root and overwrite session.json with the terminal outcome. */
async function finalizeRunArtifacts(
  workspaceName: string,
  url: string,
  outputPath: string | undefined,
  identity: WorkflowIdentity,
  outcome: RunOutcome,
  createdAt: string,
): Promise<void> {
  const runRoot = path.join(WORKSPACES_DIR, workspaceName);

  // A later resume terminated this run and now owns the workspace; leave its record and files alone.
  const recorded = readPriorIdentity(workspaceName);
  if (recorded && latestWorkflowId(recorded) !== latestWorkflowId(identity)) {
    console.log('This scan was superseded by a resume; leaving the workspace to it.');
    return;
  }

  // 1. Render the markdown and PDF reports from the structured findings and surface both to the run
  //    root (and the optional customer output dir), only when this run's reporter finished. Both are
  //    best-effort; the run still completes if either render fails.
  const surfacedReport = reportIsRenderable(outcome) ? await surfaceReports(runRoot, outputPath) : undefined;

  // 2. Replace the in-progress record with the terminal status, keeping the workflow id mapping and
  //    the original creation time, and stamping the completion time for the CLI's duration column.
  writeSessionJson(workspaceName, {
    engine: 'blackbox',
    session: {
      id: workspaceName,
      webUrl: url,
      status: sessionStatusFor(outcome),
      createdAt,
      completedAt: new Date().toISOString(),
      ...identity,
    },
    metrics: { total_cost_usd: runCostUsd(outcome) },
    ...(surfacedReport && { reportPath: surfacedReport }),
  });
}

/** The check code a failed workflow carries in its terminal failure details. */
function failureCheckCodeOf(error: WorkflowFailedError): string | undefined {
  let cause: unknown = error.cause;
  while (cause instanceof Error) {
    const details = (cause as { details?: unknown }).details;
    const first: unknown = Array.isArray(details) ? details[0] : undefined;
    if (first !== null && typeof first === 'object') {
      const checkCode = (first as { failureCheckCode?: unknown }).failureCheckCode;
      if (typeof checkCode === 'string') return checkCode;
    }
    cause = (cause as { cause?: unknown }).cause;
  }
  return undefined;
}

/** The spend recorded before a failure, read from the closed workflow's progress query. */
async function failedRunCostUsd(
  handle: WorkflowHandle<(input: DASTPipelineInput) => Promise<PipelineResult>>,
): Promise<number> {
  try {
    const progress = await handle.query<DASTPipelineProgress>(getProgress);
    return progress.summary?.totalCostUsd ?? 0;
  } catch {
    return 0;
  }
}

async function waitForOutcome(
  handle: WorkflowHandle<(input: DASTPipelineInput) => Promise<PipelineResult>>,
): Promise<RunOutcome> {
  const progressInterval = setInterval(async () => {
    try {
      const progress = await handle.query<DASTPipelineProgress>(getProgress);
      const elapsed = Math.floor(progress.elapsedMs / 1000);
      console.log(
        `[${elapsed}s] Phase: ${progress.currentPhase ?? 'unknown'} | Agent: ${progress.currentAgent ?? 'none'} | Iteration: ${progress.currentIteration}/${progress.maxIterations}`,
      );
    } catch {
      // Workflow may have completed between queries.
    }
  }, 30000);

  try {
    return { kind: 'result', result: await handle.result() };
  } catch (error) {
    if (!(error instanceof WorkflowFailedError)) throw error;
    return {
      kind: 'failed',
      failureCheckCode: failureCheckCodeOf(error),
      costUsd: await failedRunCostUsd(handle),
    };
  } finally {
    clearInterval(progressInterval);
  }
}

function reportOutcome(outcome: RunOutcome, args: CliArgs): void {
  if (outcome.kind === 'failed') {
    console.error(`\nScan failed. Reference code: ${outcome.failureCheckCode ?? 'WORKFLOW_FAILED'}`);
    console.log(`Run cost: $${outcome.costUsd.toFixed(4)}`);
    return;
  }
  const { result } = outcome;
  if (result.cancelled) {
    console.log('\nScan cancelled before it finished.');
  } else if (args.authOnly) {
    console.log('\nAuthentication validated. No pentest was run (--validate-auth).');
  } else if (args.validateModel) {
    console.log('\nModel validated. No pentest was run (--validate-model).');
  } else {
    console.log('\nScan completed.');
  }
  if (result.summary) {
    console.log(`Duration: ${Math.floor(result.summary.totalDurationMs / 1000)}s`);
    console.log(`Iterations: ${result.summary.iterationsCompleted}`);
    console.log(`Run cost: $${result.summary.totalCostUsd.toFixed(4)}`);
  }
}

// === Entry point ===

// === Startup Failure Persistence ===

/** Must match STARTUP_ERROR_FILENAME in the CLI, which reads it while waiting for the scan to start. */
const STARTUP_ERROR_FILENAME = 'startup-error.json';

/**
 * Persist a failure from before the workflow exists, so the CLI can show it: Temporal has no record
 * of the run and `--rm` removes the container. Best-effort, so it never masks the original error.
 */
function persistStartupError(workspaceName: string | undefined, error: unknown): void {
  if (!workspaceName) return;
  const record = { phase: 'startup', message: error instanceof Error ? error.message : String(error) };
  try {
    const internalDir = path.join(WORKSPACES_DIR, workspaceName, INTERNAL_DIR);
    mkdirSync(internalDir, { recursive: true });
    writeFileSync(path.join(internalDir, STARTUP_ERROR_FILENAME), JSON.stringify(record, null, 2), 'utf8');
  } catch {
    // The caller's console.error still reports the failure.
  }
}

interface StartedScan {
  readonly connection: NativeConnection;
  readonly clientConnection: Connection;
  readonly worker: Worker;
  readonly workerDone: Promise<void>;
  readonly handle: WorkflowHandle<(input: DASTPipelineInput) => Promise<PipelineResult>>;
  readonly workflowId: string;
  readonly workspaceName: string;
  readonly identity: WorkflowIdentity;
}

/** Connect, bundle, start polling and submit the workflow; a failure here is persisted for the CLI. */
async function startScan(args: CliArgs): Promise<StartedScan> {
  try {
    const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
    console.log(`Connecting to Temporal at ${address}...`);
    const connection = await NativeConnection.connect({ address });
    const clientConnection = await Connection.connect({ address });
    const client = new Client({ connection: clientConnection });

    const { input, workflowId, workspaceName } = buildPipelineInput(args);

    // A resume takes over the workspace: any earlier scan still running on it is terminated first.
    const prior = readPriorIdentity(workspaceName);
    let identity: WorkflowIdentity = { originalWorkflowId: workflowId, resumeAttempts: [] };
    if (prior) {
      const terminated = await terminateExistingWorkflows(client, prior);
      if (terminated.length > 0) {
        console.log(`Terminated ${terminated.length} previous scan(s)`);
      }
      const attempt: ResumeAttempt = {
        workflowId,
        timestamp: new Date().toISOString(),
        ...(terminated.length > 0 && { terminatedPrevious: terminated.join(',') }),
      };
      identity = { originalWorkflowId: prior.originalWorkflowId, resumeAttempts: [...prior.resumeAttempts, attempt] };
    }

    console.log('Bundling workflows...');
    const workflowBundle = await bundleWorkflowCode({
      workflowsPath: path.join(__dirname, 'workflows.js'),
    });

    const worker = await Worker.create({
      connection,
      namespace: 'default',
      taskQueue: args.taskQueue,
      workflowBundle,
      activities,
      maxConcurrentActivityTaskExecutions: 10,
    });

    const workerDone = worker.run();

    console.log(`Submitting workflow: ${workflowId} (task queue: ${args.taskQueue})`);
    const handle = await client.workflow.start<(input: DASTPipelineInput) => Promise<PipelineResult>>(
      'dastPipelineWorkflow',
      {
        taskQueue: args.taskQueue,
        workflowId,
        args: [input],
        workflowExecutionTimeout: '24 hours',
      },
    );

    return { connection, clientConnection, worker, workerDone, handle, workflowId, workspaceName, identity };
  } catch (error) {
    persistStartupError(args.workspace, error);
    throw error;
  }
}

async function run(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  // Per-run workspace base before pi resolves the model. A value the CLI already set (the mounted
  // host dir) wins; standalone/dev launches fall back to this worker's own ./workspaces.
  process.env.SHANNON_WORKSPACES_DIR ??= WORKSPACES_DIR;
  addCliToolsToPath();

  const { connection, clientConnection, worker, workerDone, handle, workspaceName, identity } = await startScan(args);

  try {
    // Record the run as in-progress now, so `shannon status` can resolve and query it live.
    const createdAt = resolveCreatedAt(workspaceName);
    recordRunStarted(workspaceName, args.url, identity, createdAt);

    const outcome = await waitForOutcome(handle);
    await finalizeRunArtifacts(workspaceName, args.url, args.outputPath, identity, outcome, createdAt);
    reportOutcome(outcome, args);

    worker.shutdown();
    await workerDone;
    if (outcome.kind === 'failed' || outcome.result.cancelled) process.exitCode = 1;
  } finally {
    await connection.close();
    await clientConnection.close();
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
  run().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Worker failed: ${message}`);
    process.exit(1);
  });
}
