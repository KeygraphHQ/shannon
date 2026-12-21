/**
 * Provider-billing failure classifier.
 *
 * WARNING: this module is imported inside Temporal workflow bundles. It must stay free of every
 * import (node builtins, @temporalio/*, anything): one value import here fails bundleWorkflowCode at
 * worker boot.
 *
 * Detection matches hard evidence only: structured provider tokens and a status-anchored HTTP 402.
 * Weaker prose ("plans & billing", "quota exceeded") is deliberately excluded from detection, since
 * it appears in auth errors, provider remediation URLs and scanned repository text. Call sites may
 * only feed this function messages that crossed a provider boundary (a thrown SDK/HTTP error, pi's
 * session error message, the preflight probe body), never model output or repository text.
 */

/** Temporal ApplicationFailure.type for a provider billing/credit failure. */
export const PROVIDER_CREDITS_EXHAUSTED = 'ProviderCreditsExhausted';

// Structured provider tokens / trusted provider sentences. Each entry is hard evidence on its own.
const HARD_BILLING_TOKENS = [
  'credit balance is too low', // Anthropic account out of credits (400)
  'insufficient_quota', // OpenAI account quota (429), distinct from rate_limit_error
  'billing_error', // Anthropic error-type token
];

// HTTP 402 Payment Required, anchored to a status-code position, never a prose digit. Input is
// lowercased first.
const STATUS_402 = [
  /^\s*402\b/, // "402 {json}" (pi/SDK prefix)
  /:\s*402\s*\{/, // wrapped: "Agent 'recon' session error: 402 {json}"
  /\bstatus[_ ]?code["' ]?[:=]\s*402\b/,
  /\bhttp\s+402\b/,
  /\bcode:\s*402\b/,
  /\(402\)/,
  /\b402\s+payment\s+required\b/,
];

/**
 * True when the message is a provider billing/credit failure: Anthropic out-of-credits (400) or
 * OpenAI insufficient_quota (429). Rate limits (429 rate_limit_error) and unknown-provider quota
 * vocabulary stay false.
 */
export function isProviderBilling(raw: string): boolean {
  const msg = raw.toLowerCase();
  return HARD_BILLING_TOKENS.some((token) => msg.includes(token)) || STATUS_402.some((re) => re.test(msg));
}
