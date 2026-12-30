/**
 * Jittered retry delays for activity failures.
 *
 * A Temporal retry policy has no jitter: activities that failed at the same
 * moment retry at the same moment, so runs that one overloaded dependency
 * failed together keep hitting it together. An activity that throws a
 * retryable failure names its own next delay instead, spread around the delay
 * its policy would have waited. The policy's schedule holds on average and its
 * attempt budget is unchanged, since Temporal still counts every attempt.
 *
 * The module has no runtime imports, so a workflow bundle may load it; callers
 * pass the attempt and retry policy from the activity's own context.
 */

import type { RetryPolicy } from '@temporalio/common';

/** The smallest share of the policy's delay a jittered delay waits. */
export const RETRY_JITTER_MIN_FACTOR = 0.5;

/** The largest share of the policy's delay a jittered delay waits (exclusive). */
export const RETRY_JITTER_MAX_FACTOR = 1.5;

// Temporal's own defaults for fields a policy leaves unset.
const DEFAULT_BACKOFF_COEFFICIENT = 2;
const DEFAULT_MAXIMUM_INTERVAL_FACTOR = 100;

/** The part of an activity's context a retry delay is computed from. */
export interface ActivityRetryInfo {
  /** The 1-based attempt that is failing. */
  readonly attempt: number;
  /** The policy the server applies, with intervals in milliseconds; absent when the server sent none. */
  readonly retryPolicy?: RetryPolicy | undefined;
}

/**
 * The delay in milliseconds the policy itself waits after attempt `attempt`
 * fails: the initial interval multiplied by the backoff coefficient once per
 * earlier retry, capped at the maximum interval. Undefined when no retry
 * follows because the attempts are spent, or when the policy's intervals are
 * not known in milliseconds.
 */
export function policyRetryDelayMs(policy: RetryPolicy | undefined, attempt: number): number | undefined {
  const initial = policy?.initialInterval;
  if (typeof initial !== 'number' || !(initial > 0) || !Number.isInteger(attempt) || attempt < 1) {
    return undefined;
  }
  const maximumAttempts = policy?.maximumAttempts ?? 0;
  if (maximumAttempts > 0 && attempt >= maximumAttempts) {
    return undefined;
  }
  const coefficient = policy?.backoffCoefficient ?? DEFAULT_BACKOFF_COEFFICIENT;
  const configuredMaximum = policy?.maximumInterval;
  const maximum =
    typeof configuredMaximum === 'number' && configuredMaximum > 0
      ? configuredMaximum
      : initial * DEFAULT_MAXIMUM_INTERVAL_FACTOR;
  return Math.min(initial * coefficient ** (attempt - 1), maximum);
}

/**
 * The jittered delay after attempt `attempt` fails: the policy's own delay
 * times a factor drawn uniformly from [0.5, 1.5). Undefined wherever
 * `policyRetryDelayMs` is.
 */
export function jitteredRetryDelayMs(
  policy: RetryPolicy | undefined,
  attempt: number,
  random: () => number = Math.random,
): number | undefined {
  const base = policyRetryDelayMs(policy, attempt);
  if (base === undefined) {
    return undefined;
  }
  const factor = RETRY_JITTER_MIN_FACTOR + (RETRY_JITTER_MAX_FACTOR - RETRY_JITTER_MIN_FACTOR) * random();
  return Math.floor(base * factor);
}

/**
 * The `nextRetryDelay` option for a retryable `ApplicationFailure` the current
 * activity throws, to spread into its options. Empty when no jittered delay
 * applies, which leaves Temporal's own backoff in place.
 */
export function jitteredNextRetryDelay(
  info: ActivityRetryInfo | undefined,
  random: () => number = Math.random,
): { nextRetryDelay?: number } {
  if (info === undefined) {
    return {};
  }
  const delay = jitteredRetryDelayMs(info.retryPolicy, info.attempt, random);
  return delay === undefined ? {} : { nextRetryDelay: delay };
}
