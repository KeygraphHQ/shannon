/**
 * Renders a black-box (DAST) scan's Temporal state into the terminal progress tree.
 *
 * The black-box engine is a linear pipeline whose core is a single iterative strategy
 * loop, so this renders an ordered phase list with an `iteration k/N` budget on the loop
 * and one child row for the dispatch in flight, rather than the white-box tree's parallel
 * per-class tallies. It shares the CLI palette and the glyph vocabulary with render.ts but
 * stays independent of it, since the two engines' state shapes and phase models differ.
 */

import { BOLD, DIM, GOLD, paint, RED, YELLOW } from '../colors.js';
import { commandPrefix } from '../mode.js';
import type { BlackboxInput, DerivedBlackboxPhase } from './blackbox-pipeline.js';
import { blackboxElapsedMs, deriveBlackboxPhases } from './blackbox-pipeline.js';
import type { RunState } from './derive.js';
import { isTerminal } from './derive.js';
import { safeCliIdentifier, safeTerminalFailure, type TerminalFailureEvidence } from './safe-fields.js';

export interface BlackboxRenderOptions {
  readonly now: number;
  readonly color: boolean;
  readonly unicode: boolean;
  /** True for the live view (adds a watch footer); false for the final/one-shot frame. */
  readonly live: boolean;
  /** Animation tick — advances the running spinner. Ignored for static frames. */
  readonly frame: number;
}

const COLORS = { red: RED, gold: GOLD, yellow: YELLOW, dim: DIM, bold: BOLD } as const;

// === Formatting ===

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Temporal Web UI, published by compose on 8233; deep-links to the workflow when its id is known. */
function temporalDashboardUrl(workflowId: string | undefined): string {
  const base = 'http://localhost:8233';
  return workflowId ? `${base}/namespaces/default/workflows/${safeCliIdentifier(workflowId)}` : base;
}

// === Glyphs & status ===

const GLYPH_UNICODE: Record<RunState, string> = {
  pending: '○',
  running: '⟳',
  completed: '●',
  failed: '✗',
  skipped: '·',
};
const GLYPH_ASCII: Record<RunState, string> = {
  pending: '.',
  running: '>',
  completed: '+',
  failed: 'x',
  skipped: '-',
};
const STATE_COLOR: Record<RunState, string> = {
  pending: COLORS.dim,
  running: COLORS.gold,
  completed: COLORS.gold,
  failed: COLORS.red,
  skipped: COLORS.dim,
};

/** Column width for the phase label. */
const PHASE_LABEL_WIDTH = 26;
/** Column width for the strategy-loop child (dispatch) label. */
const CHILD_LABEL_WIDTH = 18;
/** Inline budget for a failure sentence. */
const FAILURE_DETAIL_WIDTH = 120;

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

function glyph(state: RunState, opts: BlackboxRenderOptions): string {
  if (state === 'running' && opts.unicode) {
    const spin = SPINNER_FRAMES[opts.frame % SPINNER_FRAMES.length] ?? SPINNER_FRAMES[0];
    return paint(spin, STATE_COLOR.running, opts.color);
  }
  const symbol = opts.unicode ? GLYPH_UNICODE[state] : GLYPH_ASCII[state];
  return paint(symbol, STATE_COLOR[state], opts.color);
}

/** Badge text + color for the scan as a whole, preferring the workflow's own status when known. */
function statusBadge(input: BlackboxInput, opts: BlackboxRenderOptions): string {
  if (!isTerminal(input.temporalStatus)) return paint('running', COLORS.gold, opts.color);
  if (input.progress?.status === 'cancelled') return paint('cancelled', COLORS.yellow, opts.color);
  if (input.temporalStatus === 'COMPLETED') return paint('completed', COLORS.gold, opts.color);
  if (input.temporalStatus === 'TERMINATED') return paint('stopped', COLORS.yellow, opts.color);
  if (input.temporalStatus === 'CANCELLED' || input.temporalStatus === 'CANCELED') {
    return paint('cancelled', COLORS.yellow, opts.color);
  }
  if (input.temporalStatus === 'TIMED_OUT') return paint('timed out', COLORS.red, opts.color);
  return paint('failed', COLORS.red, opts.color);
}

/** The closed failure facts for a terminal scan: from its progress when readable, else from the failure. */
function terminalFailureEvidence(input: BlackboxInput): TerminalFailureEvidence {
  return { failureType: input.failureType, failureCheckCode: input.failureCheckCode };
}

// === Line builders ===

/** The meta text to the right of a phase label: a duration, a running clock, or a failure sentence. */
function phaseMeta(row: DerivedBlackboxPhase, opts: BlackboxRenderOptions): string {
  if (row.state === 'completed') {
    const base = row.durationMs != null ? formatDuration(row.durationMs) : 'done';
    const meta = row.isLoop && row.iterationMeta !== undefined ? `${row.iterationMeta} · ${base}` : base;
    return paint(meta, COLORS.dim, opts.color);
  }
  if (row.state === 'running') {
    // The loop row shows its iteration budget; the running clock lives on the dispatch child row
    // below it, so it is not repeated here. Every other phase shows its own running clock.
    if (row.isLoop && row.iterationMeta !== undefined) {
      return paint(row.iterationMeta, COLORS.gold, opts.color);
    }
    const parts = ['running'];
    if (row.runningElapsedMs !== null) parts.push(formatDuration(row.runningElapsedMs));
    if (row.attempt > 1) parts.push(`retry ${row.attempt}`);
    return paint(parts.join(' · '), COLORS.gold, opts.color);
  }
  if (row.state === 'failed') {
    const detail = row.error ? ` · ${truncate(row.error, FAILURE_DETAIL_WIDTH)}` : '';
    return paint(`failed${detail}`, COLORS.red, opts.color);
  }
  return paint('pending', COLORS.dim, opts.color);
}

/** The strategy-loop child row: the dispatch agent currently in flight. */
function childLine(child: NonNullable<DerivedBlackboxPhase['child']>, opts: BlackboxRenderOptions): string {
  const parts = ['running'];
  if (child.runningElapsedMs !== null) parts.push(formatDuration(child.runningElapsedMs));
  if (child.attempt > 1) parts.push(`retry ${child.attempt}`);
  const meta = paint(parts.join(' · '), COLORS.gold, opts.color);
  return `       ${glyph('running', opts)} ${`${child.label}  `.padEnd(CHILD_LABEL_WIDTH)}${meta}`;
}

/** Render the full black-box progress frame as one string (no trailing newline). */
export function renderBlackboxScan(input: BlackboxInput, opts: BlackboxRenderOptions): string {
  const phases = deriveBlackboxPhases(input, opts.now);
  const lines: string[] = ['', ...headerLines(input, opts), ''];

  for (const row of phases) {
    lines.push(`  ${glyph(row.state, opts)}  ${row.label.padEnd(PHASE_LABEL_WIDTH)}${phaseMeta(row, opts)}`);
    if (row.child !== undefined) lines.push(childLine(row.child, opts));
  }

  lines.push(...footerLines(input, opts));
  return lines.join('\n');
}

function headerLines(input: BlackboxInput, opts: BlackboxRenderOptions): string[] {
  const elapsedMs = blackboxElapsedMs(input, opts.now);
  const meta = [statusBadge(input, opts), elapsedMs !== undefined ? formatDuration(elapsedMs) : '—'].join(' · ');
  return [`  ${paint('Scan:', COLORS.bold, opts.color)} ${safeCliIdentifier(input.workspace).padEnd(22)} ${meta}`];
}

const FOOTER_LABEL_WIDTH = 12;

function footerDivider(opts: BlackboxRenderOptions): string {
  return paint(`  ${(opts.unicode ? '─' : '-').repeat(60)}`, COLORS.dim, opts.color);
}

function footerRow(label: string, value: string, opts: BlackboxRenderOptions): string {
  return `  ${paint(label.padEnd(FOOTER_LABEL_WIDTH), COLORS.gold, opts.color)}${value}`;
}

function footerLines(input: BlackboxInput, opts: BlackboxRenderOptions): string[] {
  const prefix = commandPrefix();
  const elapsedMs = blackboxElapsedMs(input, opts.now);

  // A cleanly completed scan closes with its total wall time.
  if (isTerminal(input.temporalStatus) && input.progress?.status === 'completed') {
    return ['', `  Time Taken   ${elapsedMs !== undefined ? formatDuration(elapsedMs) : '—'}`];
  }

  const logsValue = `${prefix} logs ${safeCliIdentifier(input.workspace)}`;
  const temporalValue = temporalDashboardUrl(input.workflowId);

  if (isTerminal(input.temporalStatus)) {
    const hasRecordedFailure = input.failureMessage !== undefined || (input.progress?.error ?? null) !== null;
    const reason = safeTerminalFailure(hasRecordedFailure, terminalFailureEvidence(input)) ?? 'no result recorded';
    return [
      footerDivider(opts),
      paint(
        `  ${input.temporalStatus === 'TERMINATED' ? 'Stopped' : 'Ended'} — ${truncate(reason, 240)}`,
        COLORS.dim,
        opts.color,
      ),
      footerRow('Logs', logsValue, opts),
      footerRow('Temporal', temporalValue, opts),
    ];
  }

  const lines = [footerDivider(opts), footerRow('Logs', logsValue, opts), footerRow('Temporal', temporalValue, opts)];
  if (opts.live) lines.push('', paint('  Ctrl-C stops watching — the scan keeps running.', COLORS.dim, opts.color));
  return lines;
}
