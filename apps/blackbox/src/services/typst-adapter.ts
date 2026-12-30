/**
 * Programmatic adapter: confirmed_exploits.json -> Typst ReportData JSON.
 *
 * The blackbox reporter writes structured findings to confirmed_exploits.json
 * (report_meta + exploits + reporting ledger). This module converts those
 * findings into the Typst-specific schema the bundled report.typ template
 * consumes (mode: "exploits").
 *
 * All Typst-specific concepts (PascalCase enums, computed aggregations,
 * exploitedByType grouping, code wrapping) are confined to this file.
 */

import type { AddExploitInput } from '../tools-core/exploit-collector-types.js';
import { reportingSummary, reportingWarning } from './reporting-summary.js';

type BlackboxStepItem = AddExploitInput['proof_of_impact_items'][number];
type BlackboxStructuredStep = AddExploitInput['structured_steps'][number];

/** report_meta block written by the reporter / set-report-meta CLI. */
interface BlackboxReportMeta {
  readonly target: string;
  readonly assessment_date: string;
  readonly scope: string;
  readonly executive_summary: string;
}

/** Top-level confirmed_exploits.json structure. */
export interface ConfirmedExploitsFile {
  readonly report_meta?: BlackboxReportMeta;
  readonly exploits?: readonly AddExploitInput[];
  readonly reporting?: unknown;
}

// === Typst output schema (subset consumed by report.typ, mode "exploits") ===

type TypstSeverity = 'Critical' | 'High' | 'Medium' | 'Low';
type TypstStatus = 'Exploited' | 'OutOfScope' | 'BlockedByConstraints' | 'FalsePositive';
type TypstCategory = 'Authentication' | 'Authorization' | 'XSS' | 'Injection' | 'SSRF' | 'Miscellaneous';

interface TypstCodeBlock {
  readonly language: string;
  readonly content: string;
  readonly displayContent: string;
}

type TypstStepItem =
  | { readonly kind: 'prose'; readonly text: string }
  | { readonly kind: 'code'; readonly block: TypstCodeBlock };

interface TypstStep {
  readonly number: number;
  readonly title?: string;
  readonly items: readonly TypstStepItem[];
}

interface TypstFinding {
  readonly id: string;
  readonly title: string;
  readonly category: TypstCategory;
  readonly severity: TypstSeverity;
  readonly owaspCategory: string;
  readonly authState?: string;
  readonly summary: {
    readonly vulnerableLocation: string;
    readonly overview: string;
    readonly impact: string;
  };
  readonly prerequisites: string;
  readonly exploitationSteps: readonly TypstStep[];
  readonly proofOfImpact: readonly TypstStepItem[];
  readonly remediation: string;
  readonly notes?: readonly TypstStepItem[];
}

interface TypstByTypeEntry {
  readonly category: TypstCategory;
  readonly bullets?: readonly { readonly id: string; readonly description: string }[];
  readonly narrative?: string;
}

/** One reason the report is not complete, shown in its Limitations list. */
interface ReportLimitation {
  readonly code: string;
  readonly message: string;
}

interface ReportCoverage {
  readonly status: 'complete' | 'partial';
  readonly limitations: readonly ReportLimitation[];
}

interface TypstCategoryCount {
  readonly category: TypstCategory;
  readonly count: number;
}

export interface ExploitsReportData {
  readonly mode: 'exploits';
  readonly meta: {
    readonly target: string;
    readonly assessmentDate: string;
    readonly classification: string;
  };
  readonly executiveSummary: string;
  readonly scope: string;
  readonly coverage: ReportCoverage;
  readonly exploitedByType: readonly TypstByTypeEntry[];
  readonly summary: {
    readonly totalIdentified: number;
    readonly successfullyExploited: number;
    readonly exploitedBreakdown: readonly TypstCategoryCount[];
    readonly criticalFindings: readonly string[];
  };
  readonly findings: readonly TypstFinding[];
  readonly derivedCounts: {
    readonly bySeverity: Record<TypstSeverity, number>;
    readonly byStatus: Record<TypstStatus, number>;
  };
}

// === Casing / category transforms ===

const SEVERITY_MAP: Record<string, TypstSeverity> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

const CATEGORY_MAP: Record<string, TypstCategory> = {
  authentication: 'Authentication',
  authorization: 'Authorization',
  xss: 'XSS',
  injection: 'Injection',
  ssrf: 'SSRF',
};

function toTypstSeverity(severity: string): TypstSeverity {
  return SEVERITY_MAP[severity.toLowerCase()] ?? 'Low';
}

function normalizeCategory(exploitTypeCat: string | null | undefined): TypstCategory {
  if (!exploitTypeCat) return 'Miscellaneous';
  return CATEGORY_MAP[exploitTypeCat.toLowerCase()] ?? 'Miscellaneous';
}

// === Step / item transforms ===

// Typst raw blocks do not wrap long lines. Keep the exact payload in `content` and derive a
// display-only projection with inserted line breaks so wide code does not overflow the PDF page.
const PDF_CODE_LINE_COLUMNS = 84;

function wrapCodeForPdf(content: string): string {
  return content
    .split('\n')
    .flatMap((line) => {
      const characters = Array.from(line);
      if (characters.length <= PDF_CODE_LINE_COLUMNS) return [line];

      const wrapped: string[] = [];
      for (let offset = 0; offset < characters.length; offset += PDF_CODE_LINE_COLUMNS) {
        wrapped.push(characters.slice(offset, offset + PDF_CODE_LINE_COLUMNS).join(''));
      }
      return wrapped;
    })
    .join('\n');
}

function adaptStepItem(item: BlackboxStepItem): TypstStepItem {
  if (item.kind === 'prose') {
    return { kind: 'prose', text: item.text };
  }
  return {
    kind: 'code',
    block: {
      language: item.block.language,
      content: item.block.content,
      displayContent: wrapCodeForPdf(item.block.content),
    },
  };
}

function adaptStep(step: BlackboxStructuredStep, index: number): TypstStep {
  return {
    number: index + 1,
    ...(step.title && { title: step.title }),
    items: step.items.map(adaptStepItem),
  };
}

/** Derive a short impact line from the prose of the proof-of-impact items. */
function deriveImpact(items: readonly BlackboxStepItem[]): string {
  const prose = items.filter((item) => item.kind === 'prose').map((item) => (item as { text: string }).text);
  return prose.join(' ');
}

/** Blackbox findings carry no prerequisites field; derive one from the auth state. */
function derivePrerequisites(authState: string): string {
  const lower = authState.toLowerCase();
  if (lower.includes('unauth') || lower.includes('none')) {
    return 'None (unauthenticated black-box assessment)';
  }
  return `Authenticated session required (${authState})`;
}

function adaptFinding(exploit: AddExploitInput): TypstFinding {
  return {
    id: exploit.exploit_ref,
    title: exploit.title,
    category: normalizeCategory(exploit.exploit_type_cat),
    severity: toTypstSeverity(exploit.severity_cat),
    owaspCategory: exploit.owasp_category,
    authState: exploit.auth_state,
    summary: {
      vulnerableLocation: exploit.location,
      overview: exploit.overview,
      impact: deriveImpact(exploit.proof_of_impact_items),
    },
    prerequisites: derivePrerequisites(exploit.auth_state),
    exploitationSteps: exploit.structured_steps.map(adaptStep),
    proofOfImpact: exploit.proof_of_impact_items.map(adaptStepItem),
    remediation: exploit.remediation,
    ...(exploit.evidence_items.length > 0 && { notes: exploit.evidence_items.map(adaptStepItem) }),
  };
}

// === Aggregation ===

/** Every category the by-type section covers; one with no findings says so. */
const REPORT_CATEGORIES: readonly TypstCategory[] = [
  'Authentication',
  'Authorization',
  'XSS',
  'Injection',
  'SSRF',
  'Miscellaneous',
];

interface CategoryGroup {
  readonly category: TypstCategory;
  readonly findings: readonly TypstFinding[];
}

/** Groups by category, ordering the groups by where each category first appears in the findings. */
function groupByFirstAppearance(findings: readonly TypstFinding[]): CategoryGroup[] {
  const groups = new Map<TypstCategory, TypstFinding[]>();
  for (const finding of findings) {
    const group = groups.get(finding.category) ?? [];
    group.push(finding);
    groups.set(finding.category, group);
  }
  return [...groups].map(([category, grouped]) => ({ category, findings: grouped }));
}

function countBySeverity(findings: readonly TypstFinding[]): Record<TypstSeverity, number> {
  const counts: Record<TypstSeverity, number> = { Critical: 0, High: 0, Medium: 0, Low: 0 };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}

/**
 * Transforms the parsed confirmed_exploits.json into the Typst-compatible JSON
 * the report.typ template reads (mode "exploits"). Every blackbox finding is a
 * confirmed exploit, so status is always "Exploited".
 */
export function buildTypstReportData(file: ConfirmedExploitsFile): ExploitsReportData {
  const meta = file.report_meta;
  if (!meta) {
    throw new Error('confirmed_exploits.json is missing report_meta');
  }
  const omissionWarning = reportingWarning(reportingSummary(file));
  const coverage: ReportCoverage =
    omissionWarning === undefined
      ? { status: 'complete', limitations: [] }
      : { status: 'partial', limitations: [{ code: 'reporting_incomplete', message: omissionWarning }] };

  // 1. Adapt findings in the reporter's order (severity first), with categories in order of first appearance.
  const ordered = (file.exploits ?? []).map(adaptFinding);
  const groups = groupByFirstAppearance(ordered);
  const total = ordered.length;

  // 2. Build the by-type narrative and the per-category breakdown.
  const foundCategories = new Set(groups.map((group) => group.category));
  const exploitedByType: TypstByTypeEntry[] = [
    ...groups.map((group) => ({
      category: group.category,
      bullets: group.findings.map((finding) => ({ id: finding.id, description: finding.title })),
    })),
    ...REPORT_CATEGORIES.filter((category) => !foundCategories.has(category)).map((category) => ({
      category,
      narrative: `No ${category.toLowerCase()} vulnerabilities were successfully exploited during this assessment.`,
    })),
  ];
  const exploitedBreakdown: TypstCategoryCount[] = groups.map((group) => ({
    category: group.category,
    count: group.findings.length,
  }));

  // 3. Assemble the report, deriving the summary counts from the ordered findings.
  const criticalFindings = ordered
    .filter((finding) => finding.severity === 'Critical')
    .map((finding) => `${finding.id}: ${finding.title}`);

  return {
    mode: 'exploits',
    meta: {
      target: meta.target,
      assessmentDate: meta.assessment_date,
      classification: 'CONFIDENTIAL',
    },
    executiveSummary: meta.executive_summary,
    scope: meta.scope,
    coverage,
    exploitedByType,
    summary: {
      totalIdentified: total,
      successfullyExploited: total,
      exploitedBreakdown,
      criticalFindings,
    },
    findings: ordered,
    derivedCounts: {
      bySeverity: countBySeverity(ordered),
      byStatus: { Exploited: total, OutOfScope: 0, BlockedByConstraints: 0, FalsePositive: 0 },
    },
  };
}
