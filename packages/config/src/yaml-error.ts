// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

/**
 * Describes YAML syntax errors by line and key only. Parser messages quote the surrounding lines,
 * and for tag and alias errors the offending value itself, so a password written as `!Secret`
 * would be echoed back. js-yaml stops at the first error; the `yaml` parser keeps going, so it is
 * used to find every unparsable field in one pass, with js-yaml's position as the fallback.
 */

import { isAlias, LineCounter, parseDocument, visit } from 'yaml';

export interface UnparsableField {
  line: number;
  key: string | undefined;
}

export function findUnparsableFields(text: string, jsYamlError: unknown): UnparsableField[] {
  const lines = text.split(/\r?\n/);
  const fields = new Map<number, UnparsableField>();
  const addLine = (index: number): void => {
    const safeIndex = Math.max(index, 0);
    fields.set(safeIndex + 1, { line: safeIndex + 1, key: keyOnLine(lines[safeIndex] ?? '') });
  };

  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  for (const problem of [...doc.errors, ...doc.warnings]) {
    const position = problem.linePos?.[0];
    if (!position) continue;
    const index = position.line - 1;
    addLine(problem.code === 'MISSING_CHAR' ? unclosedQuoteLine(lines, index) : contentLineAtOrBefore(lines, index));
  }

  // An alias to an anchor that was never defined is only detected when the document is converted.
  const anchors = new Set<string>();
  visit(doc, (_key, node) => {
    if (isAlias(node)) {
      if (!anchors.has(node.source) && node.range) {
        addLine(lineCounter.linePos(node.range[0]).line - 1);
      }
      return;
    }
    const anchor = (node as { anchor?: unknown } | null)?.anchor;
    if (typeof anchor === 'string') {
      anchors.add(anchor);
    }
  });

  // NOTE: js-yaml's own position is the fallback only. After an unclosed quote it reads on to the
  // next quote and reports a second, unrelated line, which the `yaml` pass does not.
  if (fields.size === 0) {
    const jsYamlIndex = jsYamlErrorLine(lines, jsYamlError);
    if (jsYamlIndex !== undefined) {
      addLine(jsYamlIndex);
    }
  }

  return [...fields.values()].sort((a, b) => a.line - b.line);
}

export function unparsableFieldsMessage(fields: readonly UnparsableField[]): string {
  const [only] = fields;
  if (!only) {
    return 'The config is not valid YAML';
  }
  if (fields.length === 1) {
    return only.key
      ? `The \`${only.key}\` field on line ${only.line} is not parsable`
      : `Line ${only.line} is not parsable`;
  }
  const labels = fields.map((field) => (field.key ? `\`${field.key}\` on line ${field.line}` : `line ${field.line}`));
  return `These fields are not parsable: ${labels.join(', ')}`;
}

/**
 * js-yaml reports a tag error at the start of the next key, and an unclosed quote at the end of
 * the file. Both step back to the line that holds the value; other errors are reported in place.
 */
function jsYamlErrorLine(lines: readonly string[], error: unknown): number | undefined {
  const mark = (error as { mark?: { line?: unknown; column?: unknown } } | null)?.mark;
  if (typeof mark?.line !== 'number' || typeof mark.column !== 'number') {
    return undefined;
  }
  const reason = String((error as { reason?: unknown }).reason ?? '');
  const index = Math.min(mark.line, lines.length - 1);
  if (reason.includes('quoted scalar')) {
    return unclosedQuoteLine(lines, index);
  }
  const contentStart = (lines[index] ?? '').search(/\S/);
  const tagReportedOnNextKey = reason.startsWith('unknown tag') && mark.column <= contentStart;
  if (tagReportedOnNextKey) {
    return contentLineAtOrBefore(lines, index - 1);
  }
  return contentLineAtOrBefore(lines, index);
}

function contentLineAtOrBefore(lines: readonly string[], from: number): number {
  for (let index = Math.min(from, lines.length - 1); index >= 0; index--) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed && !trimmed.startsWith('#')) {
      return index;
    }
  }
  return 0;
}

function unclosedQuoteLine(lines: readonly string[], from: number): number {
  for (let index = Math.min(from, lines.length - 1); index >= 0; index--) {
    const line = lines[index] ?? '';
    const hasOddQuotes = (quote: string): boolean => (line.split(quote).length - 1) % 2 === 1;
    if (hasOddQuotes('"') || hasOddQuotes("'")) {
      return index;
    }
  }
  return contentLineAtOrBefore(lines, from);
}

function keyOnLine(line: string): string | undefined {
  const content = line.trim().replace(/^-\s*/, '');
  const colon = content.indexOf(': ');
  const end = colon === -1 && content.endsWith(':') ? content.length - 1 : colon;
  if (end <= 0) {
    return undefined;
  }
  return content
    .slice(0, end)
    .trim()
    .replace(/^["']|["']$/g, '');
}
