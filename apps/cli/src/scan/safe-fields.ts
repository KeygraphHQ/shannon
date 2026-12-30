/**
 * Closed-field projection for Temporal values displayed by the CLI.
 *
 * PipelineState travels through Temporal from a worker container this process does not
 * control, so free-text fields are treated as unvetted: this module either matches a
 * value against a known closed set (safe to print as-is) or collapses it to a fixed,
 * bounded message. A value with no case here should fail closed to something generic,
 * never pass through untouched.
 */

import type { PartialReasonView, PipelineState } from './pipeline.js';

const CLASS_NAMES: Readonly<Record<string, string>> = Object.freeze({
  injection: 'Injection',
  xss: 'Cross-Site Scripting',
  auth: 'Authentication',
  authz: 'Authorization',
  ssrf: 'Server-Side Request Forgery',
  miscellaneous: 'Miscellaneous',
});

const STAGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  architecture: 'architecture mapping',
  'threat-model': 'threat modelling',
  plan: 'review planning',
  research: 'deep code research',
  dedupe: 'duplicate merging',
  review: 'independent review',
  critic: 'viability critique',
  confirm: 'static confirmation',
  calibrate: 'risk calibration',
  export: 'findings export',
  workflow: 'orchestration',
});

const TERMINAL_STAGE_NAMES = new Set([
  'architecture',
  'threat model',
  'planning',
  'audit wave',
  'deduplication',
  'review',
  'critic',
  'confirmation',
  'calibration',
  'export',
  'orchestration',
]);

const CAPELLA_FAILURE_MESSAGES = new Set([
  'Provider authentication failed. Verify the configured credential.',
  'Agentic SAST configuration is invalid.',
  'Agentic SAST received invalid input.',
  'An agentic SAST step returned an unusable result.',
  'An agentic SAST step failed.',
  'Agentic SAST infrastructure failed before producing a usable result.',
  'Agentic SAST had not finished when the scan stopped.',
]);

// Mirrors apps/worker/src/types/errors.ts. The CLI cannot import from the worker package,
// so keep this exact closed set in sync with ProviderFailureCategory.
const PROVIDER_FAILURE_CATEGORIES = new Set([
  'rate_limit',
  'overloaded',
  'transport',
  'context_limit',
  'quota',
  'authentication',
  'configuration',
  'unknown',
]);

function isProviderFailureCategory(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_FAILURE_CATEGORIES.has(value);
}

const OPERATION_LABELS = new Set([
  'Preflight',
  'Cyber access verification',
  'Agentic SAST',
  // Capella stage rows, signalled up from the SAST child workflow. Mirrors
  // CAPELLA_STAGE_LABELS in apps/worker/src/ai/sast/types.ts, minus the deterministic
  // export stage, which never becomes a row.
  'Architecture',
  'Threat model',
  'Plan',
  'Research',
  'Dedupe',
  'Review',
  'Critique',
  'Confirm',
  'Calibrate',
  'Reconcile injection',
  'Reconcile xss',
  'Reconcile auth',
  'Reconcile authz',
  'Reconcile ssrf',
  'Reconcile miscellaneous',
  'Prepare reconciliation',
  'Enrich observations',
  'Form exploit tasks',
  'Materialize exploit tasks',
  'Publish reconciliation',
  'Renumber injection',
  'Renumber xss',
  'Renumber auth',
  'Renumber authz',
  'Renumber ssrf',
  'Renumber miscellaneous',
  'Initialize report state',
  'Assemble report inputs',
  'Compact report findings',
  'Saving report progress',
  'Finalize report outputs',
  'Finalize report without SARIF',
  'Saving final report state',
  'Surface customer report',
]);

function safeClassName(value: string | undefined): string | undefined {
  return value === undefined ? undefined : CLASS_NAMES[value];
}

function safeStageName(value: string | undefined): string | undefined {
  return value === undefined ? undefined : STAGE_NAMES[value];
}

function reasonMessage(reason: PartialReasonView): string | undefined {
  const className = safeClassName(reason.vulnerabilityClass);
  switch (reason.code) {
    case 'agentic_sast_failed': {
      const stageName = safeStageName(reason.stage);
      return stageName === undefined
        ? 'Agentic SAST failed, so the pentest continued without its findings.'
        : `Agentic SAST failed during ${stageName}, so the pentest continued without its findings.`;
    }
    case 'agentic_sast_reduced':
      return 'Agentic SAST completed with reduced coverage.';
    case 'class_pipeline_failed':
      return className === undefined
        ? undefined
        : `${className} could not be fully assessed. The other classes completed. Re-running this workspace retries only the part that failed.`;
    case 'class_reconciliation_failed':
      return className === undefined
        ? undefined
        : `${className} findings could not be grouped into test cases, so that class was not exploited and its findings are not in the report.`;
    case 'report_renumber_failed':
      return className === undefined
        ? undefined
        : `${className} findings kept their working reference numbers, so numbering in the report may have gaps. The findings themselves are complete.`;
    case 'report_compaction_failed':
      return 'Finding reference numbers in the report may have gaps. Every finding is present; only the numbering is affected.';
    case 'report_class_omitted':
      return className === undefined
        ? undefined
        : `${className} was assessed but could not be included in the final report.`;
    case 'report_sarif_failed':
      return 'Report SARIF could not be generated. JSON and Markdown remain available.';
    default:
      return undefined;
  }
}

export function safePartialReasons(reasons: readonly PartialReasonView[]): readonly PartialReasonView[] {
  return reasons.flatMap((reason) => {
    const message = reasonMessage(reason);
    if (message === undefined) return [];
    const vulnerabilityClass =
      safeClassName(reason.vulnerabilityClass) === undefined ? undefined : reason.vulnerabilityClass;
    const stage = safeStageName(reason.stage) === undefined ? undefined : reason.stage;
    return [
      {
        code: reason.code,
        message,
        ...(vulnerabilityClass !== undefined && { vulnerabilityClass }),
        ...(stage !== undefined && { stage }),
      },
    ];
  });
}

/** Upper bounds on the warning array crossing into cli.status.json, so a malformed state cannot bloat it. */
const MAX_AGENTIC_SAST_WARNINGS = 20;
const MAX_AGENTIC_SAST_WARNING_LENGTH = 2_000;

/** Sanitize the worker's usage-accounting warnings: strings only, bounded count and length. */
function safeAgenticSastWarnings(value: PipelineState['agenticSast']): readonly string[] {
  const warnings = value?.warnings;
  if (!Array.isArray(warnings)) return [];
  return warnings
    .filter((warning): warning is string => typeof warning === 'string')
    .slice(0, MAX_AGENTIC_SAST_WARNINGS)
    .map((warning) => warning.slice(0, MAX_AGENTIC_SAST_WARNING_LENGTH));
}

export function safeAgenticSast(value: PipelineState['agenticSast']):
  | {
      readonly status: string;
      readonly failedStageLabel?: string;
      readonly error?: string;
      readonly errorCode?: string;
      readonly warnings: readonly string[];
    }
  | undefined {
  if (value === undefined || !['disabled', 'running', 'succeeded', 'failed'].includes(value.status)) return undefined;
  const failedStageLabel = TERMINAL_STAGE_NAMES.has(value.failedStageLabel ?? '') ? value.failedStageLabel : undefined;
  let error: string | undefined;
  if (value.error !== undefined && CAPELLA_FAILURE_MESSAGES.has(value.error)) {
    error = value.error;
  } else if (value.status === 'failed') {
    error = 'An agentic SAST step failed.';
  }
  const errorCode =
    value.errorCode !== undefined &&
    (/^[A-Z][A-Z0-9_]{0,63}$/u.test(value.errorCode) || isProviderFailureCategory(value.errorCode))
      ? value.errorCode
      : undefined;
  return {
    status: value.status,
    ...(failedStageLabel !== undefined && { failedStageLabel }),
    ...(error !== undefined && { error }),
    ...(errorCode !== undefined && { errorCode }),
    warnings: safeAgenticSastWarnings(value),
  };
}

export function safeOperationLabel(value: string): string {
  return OPERATION_LABELS.has(value) ? value : 'Background task';
}

export function safeOperationKey(value: string): string {
  if (
    /^(?:preflight|cyber-access|agentic-sast|miscellaneous-pipeline|report:(?:initialize|assemble|compact|checkpoint|finalize|finalize-degraded|terminal|surface))$/u.test(
      value,
    ) ||
    /^agentic-sast:(?:architecture|threat-model|plan|research|dedupe|review|critic|confirm|calibrate)$/u.test(value) ||
    /^(?:reconciliation|report:renumber):(?:injection|xss|auth|authz|ssrf|miscellaneous)$/u.test(value) ||
    /^reconciliation:(?:injection|xss|auth|authz|ssrf|miscellaneous):fallback$/u.test(value)
  ) {
    return value;
  }
  return 'background-task';
}

/**
 * A workspace or workflow id is printed straight into the progress display, so this
 * confines it to a plain identifier charset before that happens: no control or escape
 * characters survive to reach the terminal.
 */
export function safeCliIdentifier(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) ? value : 'unknown';
}

export function safeTemporalStatus(value: string): string {
  return [
    'RUNNING',
    'UNSPECIFIED',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
    'CANCELED',
    'TERMINATED',
    'TIMED_OUT',
    'CONTINUED_AS_NEW',
  ].includes(value)
    ? value
    : 'UNKNOWN';
}

export function safeFailureDetail(hasFailure: true): string;
export function safeFailureDetail(hasFailure: false): undefined;
export function safeFailureDetail(hasFailure: boolean): string | undefined;
export function safeFailureDetail(hasFailure: boolean): string | undefined {
  return hasFailure ? 'This scan step could not be completed.' : undefined;
}

/**
 * Mirrors SAFE_WORKFLOW_FAILURE_MESSAGES in apps/worker/src/types/workflow-failures.ts; a type
 * added there needs the same entry here, or the CLI falls back to the generic sentence for it.
 */
const WORKFLOW_FAILURE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  AuthenticationError: 'Provider authentication failed.',
  ModelNotFoundError: 'The selected model was not found in the harness catalogue.',
  ModelConfigError: 'The model configuration file could not be used.',
  ConfigurationError: 'The scan configuration is invalid.',
  OutputValidationError: 'A scan step returned an unusable result.',
  AgentExecutionError: 'An agent could not complete its work.',
  GitError: 'The scan checkpoint could not be updated.',
  InvalidTargetError: 'The target could not be reached.',
  TargetUnreachableMidRunError: 'The target stopped responding during the pentest.',
  TargetPageNotLoadedError: 'The target page did not load in the browser.',
  LoginPageNotLoadedError: 'The login page did not load in the browser.',
  AuthLoginFailedError: 'The configured login could not be completed.',
  PipelineFailedError: 'The vulnerability analysis phase could not be completed.',
  ReportDraftError: 'The report could not be saved.',
  ReportSarifRenderError: 'The report SARIF output could not be rendered.',
  ReportRenumberError: 'Report finding numbers could not be assigned.',
  ReportAssemblyError: 'The report inputs could not be assembled.',
  ReportCompactionError: 'Report finding numbers could not be compacted.',
  ReportFinalizationError: 'The report outputs could not be finalized.',
  ReportFinalizationIntegrityError: 'The finalized report outputs failed an integrity check.',
  UnmappableSurvivor: 'A report finding could not be matched to its exploitation result.',
  KeySetDivergence: 'The report outputs disagree with their committed records.',
  IncompatibleWorkspaceError: 'This workspace cannot be resumed.',
  CorruptedSessionError: "This workspace's scan state is missing or damaged, so it cannot be resumed.",
  DurableStateConflictError:
    "This workspace's saved progress does not match what the scan is trying to record. Start a new scan with a different -w name.",
  WorkspaceNotFoundError: 'The requested workspace was not found.',
  NoCheckpointsError: 'This workspace has no completed work to resume.',
  URLMismatchError: 'This workspace was created for a different target URL.',
  // Blackbox-only: the DAST engine's provider-billing failure has no whitebox worker counterpart.
  ProviderCreditsExhausted: 'The AI provider reported the account has no remaining credits.',
  OpenAiCyberAccessError: 'OpenAI declined the security workload behind its cyber-access program.',
  AnthropicCyberAccessError: 'Anthropic declined the security workload behind its cyber-access program.',
  XaiCyberAccessError: 'xAI declined the security workload under its usage safeguards.',
  CyberAccessUnverifiedError: 'OpenAI cyber access could not be confirmed for the selected model.',
  TransientError: 'A scan step kept failing on temporary errors and ran out of retries.',
  PermanentError: 'A scan step failed with an error that cannot be retried.',
  UnknownError: 'A scan step failed with an unclassified error.',
});

/** Mirrors WORKFLOW_FAILURE_HINTS in apps/worker/src/types/workflow-failures.ts. */
const WORKFLOW_FAILURE_HINTS: Readonly<Record<string, string>> = Object.freeze({
  AuthenticationError: "Verify the selected provider's API key is valid and not expired.",
  ModelNotFoundError: 'Check SHANNON_AI_MODEL against pi.dev/models, or supply the model with --models-config.',
  ModelConfigError: 'Check the --models-config file parses and matches pi’s models.json schema.',
  ConfigurationError: 'Check your CONFIG file path and contents.',
  GitError: 'Check repository path and git state.',
  InvalidTargetError: 'Verify the target URL is correct and accessible.',
  TargetUnreachableMidRunError:
    'Confirm the target is reachable again, then re-run the same -w to resume from the last checkpoint.',
  TargetPageNotLoadedError: 'Verify the target URL renders in a browser from the scanner network.',
  LoginPageNotLoadedError: 'Verify the configured login URL renders in a browser from the scanner network.',
  PipelineFailedError: 're-run the same -w to retry from the last checkpoint.',
  ReportAssemblyError: 're-run the same -w to retry the report from the last checkpoint.',
  ReportFinalizationError: 're-run the same -w to retry the report from the last checkpoint.',
  ReportFinalizationIntegrityError: 'start a new scan with a different -w name.',
  IncompatibleWorkspaceError: 'start a new scan with a different -w name.',
  CorruptedSessionError: "start a new scan with a different -w name. This workspace's files are left untouched.",
  DurableStateConflictError: 'start a new scan with a different -w name.',
  WorkspaceNotFoundError: 'check the -w name against: shannon scans',
  NoCheckpointsError: 'start a new scan with a different -w name.',
  URLMismatchError: 'check -u, or start a new scan with a different -w name.',
  OpenAiCyberAccessError:
    'Your OpenAI organization must be approved for cyber use. Apply for cyber access at https://chatgpt.com/cyber, then retry. Or use the gpt-5.4 model instead.',
  AnthropicCyberAccessError:
    'Your Anthropic organization must complete cyber verification. See https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude-opus-and-sonnet, then retry. Or use the claude-sonnet-4-6 model instead.',
  XaiCyberAccessError:
    'xAI does not currently offer a cyber verification program like Anthropic and OpenAI, so there is no access to apply for. Select another model with SHANNON_AI_MODEL.',
  CyberAccessUnverifiedError:
    'Check the OpenAI credential and endpoint, then retry. If SHANNON_AI_BASE_URL is set, that endpoint must forward the access_programs request field to OpenAI.',
  TransientError: 're-run the same -w to retry from the last checkpoint.',
});

export interface TerminalFailureEvidence {
  readonly failureType?: string | undefined;
  readonly failureCheckCode?: string | undefined;
}

/**
 * A black-box scan's failure in the `|`-delimited shape the white-box worker writes: context, the
 * fixed message for its type, a hint when there is one, and the reference code. Built from the
 * failure's structured type, so the engine's own text is never shown; it stays in workflow.log.
 */
export function blackboxFailureMessage(evidence: TerminalFailureEvidence): string {
  const { failureType } = evidence;
  if (failureType === undefined || !Object.hasOwn(WORKFLOW_FAILURE_MESSAGES, failureType)) {
    return 'Pipeline failed|The scan could not be completed.';
  }
  const segments = ['Pipeline failed', WORKFLOW_FAILURE_MESSAGES[failureType]];
  const hint = WORKFLOW_FAILURE_HINTS[failureType];
  if (hint) segments.push(`Hint: ${hint}`);
  segments.push(`Reference code: ${failureType}`);
  return segments.join('|');
}

/**
 * The scan-level failure, rendered from a closed set: a known type prints its fixed message and
 * reference, anything else collapses to one generic sentence. Worker text is never echoed.
 */
export function safeTerminalFailure(hasFailure: boolean, evidence: TerminalFailureEvidence = {}): string | undefined {
  if (!hasFailure) return undefined;
  const { failureType, failureCheckCode } = evidence;
  if (failureType === undefined || !Object.hasOwn(WORKFLOW_FAILURE_MESSAGES, failureType)) {
    return 'The scan could not be completed.';
  }
  // A check code equal to the type adds nothing, so only a distinct one is shown in brackets.
  const showCheck =
    failureCheckCode !== undefined &&
    failureCheckCode !== failureType &&
    safeCliIdentifier(failureCheckCode) === failureCheckCode;
  return `${WORKFLOW_FAILURE_MESSAGES[failureType]} Reference: ${failureType}${showCheck ? ` (${failureCheckCode})` : ''}`;
}
