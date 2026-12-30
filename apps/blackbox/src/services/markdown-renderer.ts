/**
 * Deterministic markdown renderer: ExploitsReportData -> Security-Assessment-Report.md.
 *
 * Consumes the same normalized structure the Typst PDF reads (produced by
 * buildTypstReportData from confirmed_exploits.json), so the markdown and the PDF
 * always present the same findings in the same order. No model is in the loop.
 */

import type { ExploitsReportData } from './typst-adapter.js';

// Structural aliases via indexed access, so the adapter's internal types stay private to that module.
type Finding = ExploitsReportData['findings'][number];
type Step = Finding['exploitationSteps'][number];
type StepItem = Step['items'][number];
type ByTypeEntry = ExploitsReportData['exploitedByType'][number];

/** Collapse newlines and escape pipes so a value is safe inside a markdown table cell. */
function cell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

/** A backtick run longer than any inside `text`, so `text` can sit inside it as code unchanged. */
function backtickDelimiter(text: string, minimum: number): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = Math.max(0, ...runs.map((run) => run.length));
  return '`'.repeat(Math.max(minimum, longest + 1));
}

/** Inline code that survives backticks in the value; a value that starts or ends with one is padded. */
function inlineCode(value: string): string {
  const delimiter = backtickDelimiter(value, 1);
  const padded = value.startsWith('`') || value.endsWith('`') ? ` ${value} ` : value;
  return `${delimiter}${padded}${delimiter}`;
}

/** Render one prose-or-code item: prose as a paragraph, code as a fenced block with the raw payload. */
function renderItem(item: StepItem): string {
  if (item.kind === 'prose') {
    return item.text.trim();
  }
  const language = item.block.language ?? '';
  const fence = backtickDelimiter(item.block.content, 3);
  return `${fence}${language}\n${item.block.content}\n${fence}`;
}

/** Render a sequence of prose/code items as blocks separated by blank lines. */
function renderItems(items: readonly StepItem[]): string {
  return items.map(renderItem).join('\n\n');
}

/** Render the numbered exploitation steps for a finding. */
function renderSteps(steps: readonly Step[]): string {
  const blocks: string[] = [];
  for (const step of steps) {
    const title = step.title ? ` — ${step.title}` : '';
    const header = `**Step ${step.number}${title}**`;
    const body = renderItems(step.items);
    blocks.push(body ? `${header}\n\n${body}` : header);
  }
  return blocks.join('\n\n');
}

/** Render the by-type section: one sub-list of findings per category present. */
function renderByType(entries: readonly ByTypeEntry[]): string {
  const sections: string[] = [];
  for (const entry of entries) {
    const bullets = (entry.bullets ?? []).map((b) => `- **${b.id}** — ${b.description}`).join('\n');
    const narrative = entry.narrative ? `${entry.narrative}\n\n` : '';
    sections.push(`### ${entry.category}\n\n${narrative}${bullets}`.trimEnd());
  }
  return sections.join('\n\n');
}

/** Render the per-finding detail block, mirroring the PDF's field rows and sections. */
function renderFinding(finding: Finding): string {
  const rows: string[] = [
    `| Severity | ${finding.severity} |`,
    `| Category | ${finding.category} |`,
    `| OWASP | ${cell(finding.owaspCategory)} |`,
  ];
  if (finding.authState) {
    rows.push(`| Auth state | ${cell(finding.authState)} |`);
  }
  rows.push(`| Location | ${inlineCode(cell(finding.summary.vulnerableLocation))} |`);
  rows.push(`| Prerequisites | ${cell(finding.prerequisites)} |`);

  const parts: string[] = [
    `### ${finding.id}: ${finding.title}`,
    `| Field | Value |\n| --- | --- |\n${rows.join('\n')}`,
    `**Overview:** ${finding.summary.overview.trim()}`,
    `**Impact:** ${finding.summary.impact.trim()}`,
  ];

  if (finding.exploitationSteps.length > 0) {
    parts.push(`#### Exploitation Steps\n\n${renderSteps(finding.exploitationSteps)}`);
  }
  if (finding.proofOfImpact.length > 0) {
    parts.push(`#### Proof of Impact\n\n${renderItems(finding.proofOfImpact)}`);
  }
  parts.push(`#### Remediation\n\n${finding.remediation.trim()}`);
  if (finding.notes && finding.notes.length > 0) {
    parts.push(`#### Notes\n\n${renderItems(finding.notes)}`);
  }

  return parts.join('\n\n');
}

/**
 * Render the full markdown report: executive summary, exploited-by-type, then per-category finding
 * detail. Each finding keeps its structured sub-sections (steps, proof of impact, remediation,
 * notes).
 */
export function renderReportMarkdown(data: ExploitsReportData, model?: string): string {
  const assessmentStatus = data.coverage.status === 'complete' ? 'Complete' : 'Completed with limitations';

  // Meta lives as a bullet list at the head of the Executive Summary.
  const executiveSummary: string[] = [
    '## Executive Summary',
    '',
    `- Target: ${data.meta.target}`,
    `- Assessment Date: ${data.meta.assessmentDate}`,
  ];
  if (model) {
    executiveSummary.push(`- Model: ${model}`);
  }
  executiveSummary.push(`- Assessment Status: ${assessmentStatus}`, '', data.executiveSummary.trim());

  const sections: string[] = ['# Security Assessment Report', executiveSummary.join('\n')];

  if (data.coverage.status === 'partial' && data.coverage.limitations.length > 0) {
    const limitations = data.coverage.limitations.map((limitation) => `- ${limitation.message}`);
    sections.push(['## Limitations', '', ...limitations].join('\n'));
  }

  if (data.findings.length === 0) {
    sections.push('No findings are included in this report.');
  }

  if (data.exploitedByType.length > 0) {
    sections.push(`## Successfully Exploited Vulnerabilities by Type\n\n${renderByType(data.exploitedByType)}`);
  }

  if (data.findings.length > 0) {
    // Group findings by category in the order the by-type section already established.
    const categoryOrder = data.exploitedByType.map((entry) => entry.category);
    for (const category of categoryOrder) {
      const inCategory = data.findings.filter((finding) => finding.category === category);
      if (inCategory.length === 0) continue;
      const label = inCategory.length === 1 ? 'finding' : 'findings';
      const body = inCategory.map(renderFinding).join('\n\n---\n\n');
      sections.push(`## ${category} (${inCategory.length} ${label})\n\n${body}`);
    }
  }

  return `${sections.join('\n\n')}\n`;
}
