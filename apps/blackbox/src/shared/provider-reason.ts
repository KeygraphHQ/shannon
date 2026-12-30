/**
 * AI provider causes a customer can act on, read from a provider's error: a
 * safety filter that declined the request, and a rate limit. Callers either
 * compose the exported rules themselves or call `providerCause`.
 *
 * WARNING: this module is imported inside Temporal workflow bundles. It must
 * stay free of every import (node builtins, @temporalio/*, anything); one
 * value import here fails bundleWorkflowCode at worker boot.
 *
 * A rule matches only text that proves its cause: statuses are anchored at the
 * start of the provider's message or named as a status, never matched as bare
 * digits. Call sites may only feed this module messages that crossed a
 * provider boundary, never model output or repository text, and classify the
 * provider's message before prefixing or joining it.
 */

/** The sentence pi-ai reports for an Anthropic refusal stop when the provider gives no explanation. */
export const REFUSAL_SENTENCE = 'The model refused to complete the request';

/**
 * The error a run that stopped on a provider refusal reports. pi-ai replaces
 * its fixed refusal sentence with the provider's explanation when one is
 * given, which leaves nothing in the text to say it was a refusal; the
 * harness that saw the refusal stop puts the sentence back in front, so the
 * error is classified as a safety refusal and never retried.
 */
export function refusalErrorText(error: string): string {
  return error.startsWith(REFUSAL_SENTENCE) ? error : `${REFUSAL_SENTENCE}: ${error}`;
}

/**
 * Refusals the provider substitutes for an answer: pi-ai's refusal sentence,
 * with or without the explanation `refusalErrorText` adds, a safety-filter
 * stop, which pi-ai reports as "Provider stopped with: sensitive", an OpenAI
 * Responses answer cut off by its content filter, and a content-guardrail
 * block report.
 */
export const REFUSAL_PATTERNS: readonly RegExp[] = [
  new RegExp(`^${REFUSAL_SENTENCE}`),
  /^Provider stopped with: sensitive\b/,
  /^Response incomplete: content_filter\b/,
  /content-guardrail blocked this prompt/,
];

/** Finish reasons a client reports for an answer the provider's safety filter withheld. */
export const REFUSAL_FINISH_REASONS: ReadonlySet<string> = new Set(['refusal', 'content_filter', 'safety']);

/** The rate-limit error type in an Anthropic-shaped body, which carries no path or title. */
export const RATE_LIMIT_ERROR_TYPE = /"type"\s*:\s*"rate_limit_error"/;

/** HTTP 429 at the start of a provider's message. */
export const RATE_LIMIT_STATUS_PREFIX = /^429\b/;

/** HTTP 429, the status a provider throttles with. */
export const RATE_LIMIT_STATUS = 429;

/** A provider HTTP status, wherever the client put it, near the start of the message. */
export const STATUS_PHRASE = /\bstatus(?: code)?:? ?(\d{3})\b/i;

/**
 * The status pi-ai's prefixed clients put after their name, e.g. the OpenAI
 * Responses client's `OpenAI API error (429): {…}`. Only pi-ai's own client
 * names are read, so a finding title of the same shape is not.
 */
export const CLIENT_STATUS = /^(?:OpenAI|Azure OpenAI|Mistral) API error \((\d{3})\): /;

/** A provider cause the customer acts on: approval for the provider's safety filter, or a higher rate limit. */
export type ProviderCause = 'safety_refusal' | 'provider_rate_limited';

/** How deep a cause chain is followed; deeper is a wrapper loop, not a cause. */
const MAX_CAUSE_DEPTH = 8;

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return '';
}

/** The error and its causes, innermost first: the provider's own error is the deepest one. */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current) && chain.length < MAX_CAUSE_DEPTH) {
    chain.push(current);
    seen.add(current);
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain.reverse();
}

/** What a client's structured error fields prove: a refusal finish reason or a 429 status. */
function structuredCause(error: unknown): ProviderCause | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const fields = error as { status_code?: unknown; status?: unknown; finish_reason?: unknown };
  if (typeof fields.finish_reason === 'string' && REFUSAL_FINISH_REASONS.has(fields.finish_reason.toLowerCase())) {
    return 'safety_refusal';
  }
  const status = [fields.status_code, fields.status].find(
    (value): value is number => typeof value === 'number' && value >= 100 && value <= 599,
  );
  return status === RATE_LIMIT_STATUS ? 'provider_rate_limited' : undefined;
}

/** What one message's text proves: a refusal first, then a rate limit by error type or status. */
function textCause(message: string): ProviderCause | undefined {
  const text = message.trim();
  if (!text) return undefined;
  if (REFUSAL_PATTERNS.some((pattern) => pattern.test(text))) return 'safety_refusal';
  if (RATE_LIMIT_ERROR_TYPE.test(text) || RATE_LIMIT_STATUS_PREFIX.test(text)) return 'provider_rate_limited';
  const named = CLIENT_STATUS.exec(text) ?? STATUS_PHRASE.exec(text);
  if (named && Number(named[1]) === RATE_LIMIT_STATUS) return 'provider_rate_limited';
  return undefined;
}

/**
 * The provider cause `error` proves, or undefined when it proves neither. The
 * innermost cause is read first, structured fields before text.
 */
export function providerCause(error: unknown): ProviderCause | undefined {
  for (const candidate of causeChain(error)) {
    const cause = structuredCause(candidate) ?? textCause(messageOf(candidate));
    if (cause) return cause;
  }
  return undefined;
}
