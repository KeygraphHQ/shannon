// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

/**
 * Browser preflight service.
 *
 * Drives the same playwright-cli browser the pipeline agents use and confirms
 * that the target URL, and the login URL when one is configured, render a page.
 * A target can answer the HTTP preflight yet hang in a real browser, for example
 * when the page blocks on assets the scanner's network cannot reach. Catching that
 * here fails the run in minutes instead of stalling every browser agent after it.
 */

import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { type PiPromptResult, runPiPrompt } from '../ai/pi/pi-executor.js';
import type { CapturedSubmitTool } from '../ai/submit-tool.js';
import type { AuditSession } from '../audit/index.js';
import { safeErrorFromUnknown } from '../audit/safe-fields.js';
import { authStateFile } from '../audit/utils.js';
import type { ActivityLogger } from '../types/activity-logger.js';
import type { AgentEndResult } from '../types/audit.js';
import type { DistributedConfig } from '../types/config.js';
import { ErrorCode } from '../types/errors.js';
import type { AgentMetrics } from '../types/metrics.js';
import { err, ok, type Result } from '../types/result.js';
import { PentestError } from './error-handling.js';
import { loadPrompt } from './prompt-manager.js';

export const BROWSER_PREFLIGHT_AGENT = 'browser-preflight';

interface BrowserPreflightVerdict {
  target_page_loaded: boolean;
  login_page_loaded: boolean | null;
  failure_detail?: string;
}

/**
 * Submit tool capturing the browser preflight verdict (pi has no JSON-schema output format).
 *
 * The cross-field rules the schema cannot express are enforced in `execute`: a rejected call is
 * not captured and does not terminate, so the agent reads the reason and submits again.
 */
function createBrowserPreflightSubmitTool(hasLoginUrl: boolean): CapturedSubmitTool {
  let captured: BrowserPreflightVerdict | undefined;
  return {
    tool: defineTool({
      name: 'submit_browser_preflight',
      label: 'Submit Browser Preflight',
      description:
        'Report whether the target and login pages loaded. Call exactly once when every check has concluded.',
      promptSnippet: 'submit_browser_preflight: record the browser preflight verdict',
      promptGuidelines: [
        'You MUST call submit_browser_preflight exactly once as your final action.',
        hasLoginUrl
          ? 'Set login_page_loaded to true or false; a login URL is configured for this run.'
          : 'Set login_page_loaded to null; no login URL is configured for this run.',
      ],
      parameters: Type.Object({
        target_page_loaded: Type.Boolean(),
        login_page_loaded: Type.Union([Type.Boolean(), Type.Null()]),
        failure_detail: Type.Optional(
          Type.String({
            maxLength: 250,
            description:
              'Free-form 1-2 sentence diagnostic of what the browser showed (timeout, network error, blank page) for the page that did not load. Required when either page did not load.',
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        const verdict = params as BrowserPreflightVerdict;
        const rejection = rejectVerdict(verdict, hasLoginUrl);
        if (rejection) {
          return {
            content: [{ type: 'text' as const, text: `Result rejected: ${rejection} Submit again.` }],
            details: undefined,
          };
        }
        captured = verdict;
        return {
          content: [{ type: 'text' as const, text: 'Browser preflight result recorded.' }],
          details: params,
          terminate: true,
        };
      },
    }),
    getCaptured: () => captured,
    directive:
      '\n\nYou MUST call the submit_browser_preflight tool exactly once as your final action ' +
      'to deliver the browser preflight verdict. Do not output JSON as text.',
  };
}

/** Returns why a verdict is inconsistent with the run's configuration, or null when it is valid. */
function rejectVerdict(verdict: BrowserPreflightVerdict, hasLoginUrl: boolean): string | null {
  if (hasLoginUrl && verdict.login_page_loaded === null) {
    return 'a login URL is configured, so login_page_loaded must be true or false.';
  }
  if (!hasLoginUrl && verdict.login_page_loaded !== null) {
    return 'no login URL is configured, so login_page_loaded must be null.';
  }
  const anyFailed = !verdict.target_page_loaded || verdict.login_page_loaded === false;
  if (anyFailed && !verdict.failure_detail?.trim()) {
    return 'failure_detail is required when a page did not load.';
  }
  return null;
}

const AGENT_NAME = BROWSER_PREFLIGHT_AGENT;

export interface BrowserPreflightInput {
  readonly distributedConfig: DistributedConfig | null;
  readonly repoPath: string;
  readonly webUrl: string;
  readonly logger: ActivityLogger;
  readonly auditSession: AuditSession;
  readonly attemptNumber: number;
  readonly deliverablesSubdir?: string;
  readonly promptDir?: string;
  readonly pipelineTestingMode?: boolean;
  readonly cancellationSignal?: AbortSignal;
}

export async function runBrowserPreflight(input: BrowserPreflightInput): Promise<Result<AgentMetrics, PentestError>> {
  const {
    distributedConfig,
    repoPath,
    webUrl,
    logger,
    auditSession,
    attemptNumber,
    deliverablesSubdir,
    promptDir,
    pipelineTestingMode,
    cancellationSignal,
  } = input;

  const loginUrl = distributedConfig?.authentication?.login_url;
  logger.info('Checking target pages load in the browser...', { webUrl, loginUrl });

  const prompt = await loadPrompt(
    AGENT_NAME,
    { webUrl, repoPath, AUTH_STATE_FILE: authStateFile(auditSession.sessionMetadata) },
    distributedConfig,
    pipelineTestingMode ?? false,
    logger,
    promptDir,
  );

  await auditSession.startAgent(AGENT_NAME, attemptNumber);
  const startTime = Date.now();

  const submitTool = createBrowserPreflightSubmitTool(loginUrl !== undefined);
  const result = await runPiPrompt(
    prompt,
    repoPath,
    '',
    'Browser preflight',
    AGENT_NAME,
    auditSession,
    logger,
    undefined, // callerTools
    deliverablesSubdir,
    cancellationSignal,
    submitTool,
    attemptNumber,
  );

  const classification = classifyResult(result, webUrl, loginUrl);

  const durationMs = Date.now() - startTime;
  const safeError = classification.ok ? undefined : safeErrorFromUnknown(classification.error);
  const endResult: AgentEndResult = {
    attemptNumber,
    duration_ms: durationMs,
    cost_usd: result.cost || 0,
    ...(result.inputTokens !== undefined && { input_tokens: result.inputTokens }),
    ...(result.outputTokens !== undefined && { output_tokens: result.outputTokens }),
    ...(result.cacheReadTokens !== undefined && { cache_read_tokens: result.cacheReadTokens }),
    ...(result.cacheWriteTokens !== undefined && { cache_write_tokens: result.cacheWriteTokens }),
    ...(result.turns !== undefined && { turns: result.turns }),
    success: classification.ok,
    ...(result.model !== undefined && { model: result.model }),
    ...(safeError !== undefined && { error: safeError.message, errorCode: safeError.code }),
  };
  await auditSession.endAgent(AGENT_NAME, endResult);

  if (!classification.ok) {
    return err(classification.error);
  }

  logger.info('Browser preflight passed');
  const metrics: AgentMetrics = {
    durationMs,
    inputTokens: result.inputTokens ?? null,
    outputTokens: result.outputTokens ?? null,
    cacheReadTokens: result.cacheReadTokens ?? null,
    cacheWriteTokens: result.cacheWriteTokens ?? null,
    costUsd: result.cost ?? null,
    numTurns: result.turns ?? null,
    ...(result.model !== undefined && { model: result.model }),
  };
  return ok(metrics);
}

function classifyResult(
  result: PiPromptResult,
  webUrl: string,
  loginUrl: string | undefined,
): Result<void, PentestError> {
  // 1. The agent itself failed (provider error, crash): retryable, and never reported as an
  //    unreachable target, since nothing was learned about the target.
  if (!result.success) {
    const detail = result.error ?? 'Browser preflight agent terminated unexpectedly.';
    return err(
      new PentestError(
        `Browser preflight failed to run: ${detail}`,
        'validation',
        result.retryable ?? true,
        { originalError: detail, errorType: result.errorType, cost: result.cost },
        ErrorCode.AGENT_EXECUTION_FAILED,
      ),
    );
  }

  if (!result.structuredOutput || typeof result.structuredOutput !== 'object') {
    return err(
      new PentestError(
        'Browser preflight agent did not return a structured verdict.',
        'validation',
        true,
        { cost: result.cost },
        ErrorCode.AGENT_EXECUTION_FAILED,
      ),
    );
  }

  const verdict = result.structuredOutput as BrowserPreflightVerdict;
  const failureDetail = verdict.failure_detail?.trim() || 'No diagnostic was reported.';

  // 2. A page that did not load blocks the run: every browser agent after this would stall on it.
  if (!verdict.target_page_loaded) {
    return err(
      unreachablePageError('Target URL', webUrl, failureDetail, result.cost, ErrorCode.TARGET_PAGE_NOT_LOADED),
    );
  }
  if (loginUrl !== undefined && verdict.login_page_loaded === false) {
    return err(
      unreachablePageError('Login URL', loginUrl, failureDetail, result.cost, ErrorCode.LOGIN_PAGE_NOT_LOADED),
    );
  }

  return ok(undefined);
}

/**
 * The page-load failure. The message carries the agent's diagnostic for logs only; the error code
 * is what tells the caller which page failed, so user-facing copy never depends on model text.
 */
function unreachablePageError(
  label: string,
  url: string,
  failureDetail: string,
  cost: number,
  code: ErrorCode.TARGET_PAGE_NOT_LOADED | ErrorCode.LOGIN_PAGE_NOT_LOADED,
): PentestError {
  return new PentestError(
    `${label} ${url} did not load in the scanner's browser. Details: ${failureDetail}`,
    'network',
    false,
    { url, failureDetail, cost },
    code,
  );
}
