import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { buildExploitCollectorTool } from '../adapters/pi/tools/exploit-collector.js';
import type { AddExploitInput } from '../tools-core/exploit-collector-types.js';
import type { AgentMetrics, Memory, MemoryEntry, ReportConfig } from '../types/index.js';
import { DastError } from '../types/index.js';
import { loadModule, loadPrompt } from '../utils/agent-common.js';
import { runAgentPi } from '../utils/agent-pi.js';
import { pipelineLog } from '../utils/pipeline-logger.js';
import { createReportingAccounting, type ReportingLedger } from './reporting-accounting.js';

const CONFIRMED_EXPLOITS_FILENAME = 'confirmed_exploits.json';

interface ReportMeta {
  target: string;
  assessment_date: string;
  scope: string;
  executive_summary: string;
}

function writeConfirmedExploitsJson(
  workspaceDir: string,
  exploits: AddExploitInput[],
  fallbackMeta: ReportMeta,
  reporting: ReportingLedger,
): string {
  const finalPath: string = join(workspaceDir, CONFIRMED_EXPLOITS_FILENAME);
  const tmpPath: string = `${finalPath}.tmp`;

  // Preserve report_meta written by set-report-meta CLI
  let existing: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(finalPath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a report object');
    }
    existing = parsed as Record<string, unknown>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new Error(`Cannot preserve existing ${CONFIRMED_EXPLOITS_FILENAME}: ${(err as Error).message}`);
    }
  }

  // Guarantee report_meta — use agent-written values if present, otherwise fallback
  if (!existing.report_meta) {
    existing.report_meta = fallbackMeta;
  }

  const payload: string = JSON.stringify({ ...existing, exploits, reporting }, null, 2);
  try {
    writeFileSync(tmpPath, payload, 'utf-8');
    renameSync(tmpPath, finalPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
  return finalPath;
}

function formatSuccessEntry(entry: MemoryEntry): string {
  const finding = {
    source_id: `V${entry.id}`,
    hypothesis: entry.hypothesis,
    target: entry.target,
    category: entry.category || 'Unknown',
    severity: entry.outcome?.severity || 'Not assessed',
    severity_reasoning: entry.outcome?.severity_reasoning || null,
    auth_state: entry.outcome?.auth_state || 'Not specified',
    poc: entry.outcome?.poc || null,
    details: entry.outcome?.details,
    summary: entry.outcome?.summary || null,
  };
  return `<finding source_id="V${entry.id}">\n${JSON.stringify(finding, null, 2)}\n</finding>`;
}

interface ReporterBuildPromptOptions {
  memory?: Memory | undefined;
  whatwebPath?: string | undefined;
  focus?: string | undefined;
  avoid?: string | undefined;
  rulesOfEngagement?: string | undefined;
  reportConfig?: ReportConfig | undefined;
  promptsDir?: string | undefined;
}

interface ReporterRunOptions extends ReporterBuildPromptOptions {
  cwd?: string | undefined;
  model?: string | undefined;
  abortController?: AbortController | undefined;
}

export function buildPrompt(url: string, options: ReporterBuildPromptOptions = {}): string {
  const { memory, focus, avoid, rulesOfEngagement, reportConfig } = options;

  const allEntries: MemoryEntry[] = memory!.getAll();

  const verificationEntries: MemoryEntry[] = allEntries.filter((e) => e.type === 'verification');
  const userContextEntries: MemoryEntry[] = allEntries.filter((e) => e.type === 'user_context');

  const successVerification = createReportingAccounting(verificationEntries, reportConfig).eligibleEntries;

  const successVerificationText: string =
    successVerification.length > 0
      ? successVerification.map(formatSuccessEntry).join('\n\n')
      : 'No findings are eligible for this report.';

  const contextText: string | null =
    userContextEntries.length > 0
      ? userContextEntries.map((e, i) => `${i + 1}. ${e.summary}\n   Details: ${e.details}`).join('\n\n')
      : null;

  let focusSection = '';
  if (focus) {
    focusSection = `### Testing Focus — Endpoints & Paths

The following endpoints, paths, domains, or methods were prioritized. Highlight findings related to these and note any gaps.

${focus}

`;
  }

  let avoidSection = '';
  if (avoid) {
    avoidSection = `### Excluded Endpoints & Paths

The following endpoints, paths, domains, or methods were excluded from testing. If findings were still discovered in these areas, note that they fall within the excluded scope.

${avoid}

`;
  }

  let contextSection = '';
  if (contextText) {
    contextSection = `### Domain Context

User-provided background information about the application. Use this to frame findings in business terms:

- **Description**: Frame vulnerabilities in terms of the application's intended behavior and business logic
- **Impact**: Reference business-specific consequences when context provides them (e.g., "exposes patient records" vs generic "data exposure")
- **Remediation**: Tailor guidance to the application's architecture, stack, or constraints if mentioned

${contextText}

`;
  }

  const rulesOfEngagementSection: string = rulesOfEngagement
    ? loadModule('rules-of-engagement', { rulesOfEngagement })
    : '';

  let reportFiltersSection = '';
  if (reportConfig) {
    const lines: string[] = [];
    if (reportConfig.min_severity) {
      lines.push(
        `- Minimum severity: ${reportConfig.min_severity} — keep only findings rated this severity or higher (scale: low < medium < high < critical).`,
      );
    }
    if (reportConfig.min_confidence) {
      lines.push(
        `- Minimum confidence: ${reportConfig.min_confidence} — keep only findings rated this confidence or higher (scale: low < medium < high).`,
      );
    }
    if (reportConfig.guidance?.trim()) {
      lines.push('');
      lines.push('User guidance — apply as binding directives for finding selection:');
      lines.push(reportConfig.guidance.trim());
    }
    if (lines.length > 0) {
      reportFiltersSection = loadModule('report-filters', { reportFilters: lines.join('\n') });
    }
  }

  const today = new Date().toISOString().split('T')[0]!;

  const prompt: string = loadPrompt(
    'reporter',
    {
      url,
      assessmentDate: today,
      successVerification: successVerificationText,
      focusSection,
      avoidSection,
      rulesOfEngagementSection,
      reportFiltersSection,
      scopeSection: loadModule('scope-enforcement', { url }),
      contextSection,
    },
    options.promptsDir,
  );

  return prompt;
}

export async function runWithAgent(
  url: string,
  options: ReporterRunOptions,
  agentRunner: typeof runAgentPi,
): Promise<{ metrics: AgentMetrics | null }> {
  const entries = structuredClone(options.memory!.getAll());
  const accounting = createReportingAccounting(entries, options.reportConfig);
  const prompt = buildPrompt(url, { ...options, memory: { ...options.memory!, getAll: () => entries } });
  const ec = buildExploitCollectorTool(accounting);
  const toolNames = ['bash', 'read', 'grep', 'find', ec.tool.name, ec.exclusionTool.name];
  let correctionCount = 0;

  function checkCancellation() {
    options.abortController?.signal.throwIfAborted();
  }

  checkCancellation();
  const { metrics } = await agentRunner(prompt, {
    agentName: 'reporter',
    cwd: options.cwd,
    timeoutMs: null,
    customTools: [ec.tool, ec.exclusionTool],
    toolAllowlist: toolNames,
    noExtensions: true,
    abortController: options.abortController,
    stopOnSessionError: true,
    maxRetryPrompts: 3,
    retryCheck: () => {
      checkCancellation();
      const ledger = accounting.ledger(ec.getAll(), correctionCount);
      if (!ledger.missing_count || correctionCount >= 3) return null;
      correctionCount++;
      return `Confirmed findings ${ledger.missing_source_ids.join(', ')} are still missing. Record them before finishing. Preserve the entries already recorded. For a binding configured exclusion, use note_report_exclusion and explain the rule; do not include a finding against that rule. Unvalidated exclusions remain unresolved gaps. Current exclusion claims: ${JSON.stringify(ledger.unresolved_exclusions)}.`;
    },
  });

  checkCancellation();
  const exploits: AddExploitInput[] = ec.getAll();
  const reporting = accounting.ledger(ec.getAll(), correctionCount);
  if (reporting.missing_count)
    pipelineLog.warn('Reporter omitted confirmed sources', {
      missing_source_ids: reporting.missing_source_ids,
      correction_prompt_count: reporting.correction_prompt_count,
      unresolved_exclusions: reporting.unresolved_exclusions,
    });
  if (reporting.missing_count && !exploits.length) {
    throw new DastError('agent_output', 'Reporter recorded none of the required confirmed findings', false);
  }
  const today = new Date().toISOString().split('T')[0]!;
  const exploitsJsonPath: string = writeConfirmedExploitsJson(
    options.cwd!,
    exploits,
    {
      target: url,
      assessment_date: today,
      scope: url,
      executive_summary:
        exploits.length > 0
          ? `Automated security assessment of ${url} identified ${exploits.length} finding(s).`
          : `Automated security assessment of ${url} has no findings eligible for this report.`,
    },
    reporting,
  );
  pipelineLog.info('Confirmed exploits written', { exploitsJsonPath, count: exploits.length });

  return { metrics };
}

export async function run(url: string, options: ReporterRunOptions = {}): Promise<{ metrics: AgentMetrics | null }> {
  pipelineLog.info('Reporter Agent: Recording structured findings');
  return runWithAgent(url, options, runAgentPi);
}
