/**
 * The target-liveness probe and the long-running activity that repeats it while agents work.
 *
 * It runs in the scan's worker container, so it reaches the target over the same network path as
 * the agents. A target that answers is up whatever its status, unless it answers with a
 * server error: an auth wall, a WAF block or a rate limit all mean the application is serving.
 */

import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';

import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import {
  TARGET_DOWN_ERROR_TYPE,
  TARGET_LIVENESS_INTERVAL_MS,
  TARGET_LIVENESS_RETRY_DELAYS_MS,
} from './target-liveness-policy.js';
import { terminalFailureDetails } from './terminal-failure.js';

const PROBE_REQUEST_TIMEOUT_MS = 7_000;
const SERVER_ERROR_STATUS = 500;

export type TargetProbeResult =
  | { readonly up: true; readonly status: number }
  | { readonly up: false; readonly reason: string };

/** TLS verification is off: this checks that the target answers, not its certificate. */
function requestStatus(url: URL, method: 'HEAD' | 'GET', timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      url,
      {
        method,
        timeout: timeoutMs,
        ...(isHttps && { rejectUnauthorized: false }),
      },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`no response within ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Whether the target answers: HEAD first, then GET when HEAD gets a server error, since some
 * servers fail only on HEAD.
 */
export async function probeTarget(targetUrl: string, timeoutMs = PROBE_REQUEST_TIMEOUT_MS): Promise<TargetProbeResult> {
  const url = new URL(targetUrl);
  try {
    await withTimeout(lookup(url.hostname), timeoutMs);
  } catch (error) {
    return { up: false, reason: `DNS lookup failed: ${describe(error)}` };
  }

  try {
    let status = await requestStatus(url, 'HEAD', timeoutMs);
    if (status >= SERVER_ERROR_STATUS) {
      status = await requestStatus(url, 'GET', timeoutMs);
    }
    if (status >= SERVER_ERROR_STATUS) {
      return { up: false, reason: `HTTP ${status}` };
    }
    return { up: true, status };
  } catch (error) {
    return { up: false, reason: describe(error) };
  }
}

/** What the watch loop needs from its host; the activity passes Temporal's context. */
export interface TargetWatchDeps {
  readonly probe: (targetUrl: string) => Promise<TargetProbeResult>;
  /** Resolves after `ms`, or rejects when the activity is cancelled. */
  readonly sleep: (ms: number) => Promise<void>;
  readonly heartbeat: () => void;
  readonly intervalMs: number;
  readonly retryDelaysMs: readonly number[];
}

/**
 * Probes the target once per interval until it stays down through every retry, then throws a
 * non-retryable `TargetDownError`. It never returns: the caller cancels it when the agents finish.
 */
export async function watchTarget(targetUrl: string, deps: TargetWatchDeps): Promise<never> {
  for (;;) {
    deps.heartbeat();
    await deps.sleep(deps.intervalMs);
    deps.heartbeat();
    let result = await deps.probe(targetUrl);
    for (const delay of deps.retryDelaysMs) {
      if (result.up) break;
      deps.heartbeat();
      await deps.sleep(delay);
      deps.heartbeat();
      result = await deps.probe(targetUrl);
    }
    if (!result.up) {
      const attempts = deps.retryDelaysMs.length + 1;
      throw ApplicationFailure.nonRetryable(
        `Target did not answer after ${attempts} attempts: ${result.reason}`,
        TARGET_DOWN_ERROR_TYPE,
      );
    }
  }
}

/**
 * Activity: watches the target for as long as the agents run. A URL that does not parse is a
 * non-retryable failure of its own type, which the workflow reads as "stop watching", not as an
 * outage.
 */
export async function watchTargetLiveness(targetUrl: string): Promise<void> {
  try {
    new URL(targetUrl);
  } catch {
    throw ApplicationFailure.nonRetryable(
      'Target URL does not parse',
      'TargetLivenessConfigError',
      terminalFailureDetails('TargetLivenessConfigError'),
    );
  }
  const context = Context.current();
  await watchTarget(targetUrl, {
    probe: (url) => probeTarget(url),
    sleep: (ms) => context.sleep(ms),
    heartbeat: () => context.heartbeat(),
    intervalMs: TARGET_LIVENESS_INTERVAL_MS,
    retryDelaysMs: TARGET_LIVENESS_RETRY_DELAYS_MS,
  });
}

/** A lookup that never settles would otherwise outlast the activity's heartbeat timeout. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
