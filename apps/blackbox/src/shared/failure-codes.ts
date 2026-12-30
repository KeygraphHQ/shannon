/**
 * The failure codes the blackbox engine throws or classifies, with their Temporal retry contract.
 *
 * This is the complete set the engine references; the `retryable` verdict on each code is all its
 * retry classification reads.
 */

/** Every failure code the blackbox engine throws or classifies. */
export const FAILURE_CODES = [
  'ProviderCreditsExhausted',
  'AuthLoginFailedError',
  'target_page_not_loaded',
  'target_unreachable',
  'InvalidConfigError',
  'agent_output',
  'agent_timeout',
  'authentication',
  'auth_login_failed',
  'billing',
  'config_error',
  'infrastructure',
  'openai_cyber_access_required',
  'anthropic_cyber_access_required',
  'xai_cyber_access_required',
  'recon',
  'unknown',
  'api_unavailable',
] as const;

/** A failure code an engine throws as a Temporal `ApplicationFailure.type`. */
export type FailureCode = (typeof FAILURE_CODES)[number];

/** The retry contract for one failure code. */
export interface FailureCodeInfo {
  readonly retryable: boolean;
}

/**
 * Per-code retry contract. `retryable: false` tells Temporal to fail immediately; `retryable: true`
 * lets it retry the activity.
 */
export const FAILURE_CODE_INFO: Readonly<Record<FailureCode, FailureCodeInfo>> = {
  ProviderCreditsExhausted: { retryable: false },
  AuthLoginFailedError: { retryable: false },
  target_page_not_loaded: { retryable: false },
  target_unreachable: { retryable: false },
  InvalidConfigError: { retryable: false },
  agent_output: { retryable: true },
  agent_timeout: { retryable: true },
  authentication: { retryable: false },
  auth_login_failed: { retryable: false },
  billing: { retryable: false },
  config_error: { retryable: false },
  infrastructure: { retryable: true },
  openai_cyber_access_required: { retryable: false },
  anthropic_cyber_access_required: { retryable: false },
  xai_cyber_access_required: { retryable: false },
  recon: { retryable: true },
  unknown: { retryable: true },
  api_unavailable: { retryable: true },
};
