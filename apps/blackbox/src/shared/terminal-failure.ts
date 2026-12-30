/**
 * Structured details attached to a terminal ApplicationFailure so the CLI can name the cause.
 *
 * `shannon status` renders a closed scan's failure from `details[0].failureType` against a fixed
 * message table, never from the failure's raw `.message`. This maps each failure type the engine
 * throws to the render key that table knows, and keeps the engine's own type as `failureCheckCode`
 * for the reference line. Pure data, so it is safe to import from workflow-sandbox code.
 */

/** Render keys the CLI status output recognizes (apps/cli/src/scan/safe-fields.ts WORKFLOW_FAILURE_MESSAGES). */
const RENDER_TYPE: Readonly<Record<string, string>> = {
  config_error: 'ConfigurationError',
  model_config_invalid: 'ModelConfigError',
  model_not_found: 'ModelNotFoundError',
  InvalidConfigError: 'ConfigurationError',
  target_page_not_loaded: 'TargetPageNotLoadedError',
  target_unreachable: 'InvalidTargetError',
  AuthLoginFailedError: 'AuthLoginFailedError',
  auth_login_failed: 'AuthLoginFailedError',
  authentication: 'AuthenticationError',
  TargetUnreachableMidRunError: 'TargetUnreachableMidRunError',
  TargetLivenessConfigError: 'InvalidTargetError',
  openai_cyber_access_required: 'OpenAiCyberAccessError',
  anthropic_cyber_access_required: 'AnthropicCyberAccessError',
  xai_cyber_access_required: 'XaiCyberAccessError',
  ProviderCreditsExhausted: 'ProviderCreditsExhausted',
  billing: 'ProviderCreditsExhausted',
  api_unavailable: 'TransientError',
  agent_output: 'OutputValidationError',
  agent_timeout: 'AgentExecutionError',
  recon: 'AgentExecutionError',
  infrastructure: 'TransientError',
  unknown: 'UnknownError',
};

/**
 * The fixed, user-safe sentence for each render key, shown in the run summary's Error line. Mirrors
 * WORKFLOW_FAILURE_MESSAGES in apps/cli/src/scan/safe-fields.ts for the keys this engine produces.
 */
const SAFE_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  AuthenticationError: 'Provider authentication failed.',
  ModelNotFoundError: 'The selected model was not found in the harness catalogue.',
  ModelConfigError: 'The model configuration file could not be used.',
  ConfigurationError: 'The scan configuration is invalid.',
  OutputValidationError: 'A scan step returned an unusable result.',
  AgentExecutionError: 'An agent could not complete its work.',
  InvalidTargetError: 'The target could not be reached.',
  TargetUnreachableMidRunError: 'The target stopped responding during the pentest.',
  TargetPageNotLoadedError: 'The target page did not load in the browser.',
  AuthLoginFailedError: 'The configured login could not be completed.',
  ProviderCreditsExhausted: 'The AI provider reported the account has no remaining credits.',
  OpenAiCyberAccessError: 'OpenAI declined the security workload behind its cyber-access program.',
  AnthropicCyberAccessError: 'Anthropic declined the security workload behind its cyber-access program.',
  XaiCyberAccessError: 'xAI declined the security workload under its usage safeguards.',
  CyberAccessUnverifiedError: 'OpenAI cyber access could not be confirmed for the selected model.',
  TransientError: 'A scan step kept failing on temporary errors and ran out of retries.',
  UnknownError: 'A scan step failed with an unclassified error.',
};

/**
 * The summary's two Error lines for a terminal failure: the safe sentence for its render key, then
 * the key. A check code is appended only when it names a real check, not just this engine's own
 * failure code.
 */
export function failureSummaryLines(details: { failureType: string; failureCheckCode?: string }): [string, string] {
  const message = SAFE_FAILURE_MESSAGES[details.failureType] ?? SAFE_FAILURE_MESSAGES.UnknownError ?? '';
  const checkCode = details.failureCheckCode;
  const isRealCheck = checkCode !== undefined && !Object.hasOwn(RENDER_TYPE, checkCode);
  const reference = isRealCheck ? `${details.failureType} (${checkCode})` : details.failureType;
  return [message, reference];
}

/** The payload carried as `details[0]` on a terminal ApplicationFailure. */
export interface TerminalFailureDetails {
  readonly failureType: string;
  readonly failureCheckCode: string;
  readonly [key: string]: unknown;
}

/**
 * Build the terminal-failure details for an engine failure type. An unmapped type renders as the
 * generic "unknown" cause rather than silently vanishing. Any extra context is preserved, but can
 * never override failureType/failureCheckCode.
 */
export function terminalFailureDetails(type: string, context?: Record<string, unknown>): TerminalFailureDetails {
  return { ...context, failureType: RENDER_TYPE[type] ?? 'UnknownError', failureCheckCode: type };
}
