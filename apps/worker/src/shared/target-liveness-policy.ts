/**
 * The target-liveness check's schedule, shared by the white-box and black-box pentest workflows.
 *
 * One long-running activity probes the target once per interval while it answers. When a probe
 * fails it retries on its own backoff, and only when every attempt fails does it end the run: an
 * application an agent crashed gets its restart window first. The loop lives in the activity so
 * healthy probes add nothing to workflow history.
 *
 * The module has no runtime imports, so a workflow bundle may load it.
 */

/** Probes the target this often while it answers. */
export const TARGET_LIVENESS_INTERVAL_MS = 60_000;

/** Waits between attempts once a probe fails: 1 initial probe and 3 retries. */
export const TARGET_LIVENESS_RETRY_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000];

/** The activity heartbeats every probe and wait, so a silence this long means the worker is gone. */
export const TARGET_LIVENESS_HEARTBEAT_TIMEOUT = '2 minutes';

/** Longer than any pentest's agent phases; a lapse only restarts the watch. */
export const TARGET_LIVENESS_ACTIVITY_TIMEOUT = '24 hours';

/** Restarts the watch after a worker restart; an outage itself is never retried. */
export const TARGET_LIVENESS_ACTIVITY_RETRY = {
  initialInterval: '10 seconds',
  backoffCoefficient: 2,
  maximumInterval: '1 minute',
  maximumAttempts: 5,
} as const;

/** The non-retryable failure type the activity ends with once the target stays down. */
export const TARGET_DOWN_ERROR_TYPE = 'TargetDownError';

/** The failure type a pentest stops with once the target stays down. */
export const TARGET_UNREACHABLE_MID_RUN_ERROR_TYPE = 'TargetUnreachableMidRunError';

/** The run's failure message when the target stays down; the customer reads the class's copy. */
export const TARGET_UNREACHABLE_MID_RUN_MESSAGE = 'The target stopped responding during the pentest.';
