import {
  ConfigValidationError,
  configTooLargeMessage,
  loadConfigYaml,
  MAX_CONFIG_BYTES,
  validateConfig,
} from '@shannon/config';
import { ApplicationFailure } from '@temporalio/common';
import { resolvePromptsDir } from '../container.js';
import { terminalFailureDetails } from '../shared/terminal-failure.js';
import type { RunConfig, ScanConfig, ValidationResult } from '../types/index.js';
import { toScanConfig } from '../utils/scan-config.js';
import type { DASTPipelineInput } from './shared.js';

/** The engine's config-validation failure type; the CLI renders it as an invalid-configuration cause. */
export const CONFIG_ERROR_TYPE = 'config_error';

const FAILURE_MESSAGE_LIMIT = 500;

export function parseScanConfig(configYaml: string): ValidationResult {
  if (!configYaml.trim()) {
    return { valid: true, config: {}, errors: [], warnings: [] };
  }
  const bytes = Buffer.byteLength(configYaml, 'utf8');
  if (bytes > MAX_CONFIG_BYTES) {
    return { valid: false, errors: [configTooLargeMessage(bytes)], warnings: [] };
  }
  try {
    const raw = loadConfigYaml(configYaml);
    if (raw === null || raw === undefined) {
      return { valid: true, config: {}, errors: [], warnings: [] };
    }
    const { scanConfig, warnings } = toScanConfig(validateConfig(raw));
    return { valid: true, config: scanConfig, errors: [], warnings };
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      return { valid: false, errors: configErrorReasons(error), warnings: [] };
    }
    throw error;
  }
}

// A rule block keeps its label and problem; its Value line is dropped.
function configErrorReasons(error: ConfigValidationError): string[] {
  if (error.kind === 'parse') {
    return [error.message];
  }
  const listed = error.details.validationErrors ?? error.details.deprecatedFields;
  if (!Array.isArray(listed)) {
    return [firstLine(error.message)];
  }
  return listed.map((entry) => foldRuleBlock(String(entry)));
}

function firstLine(text: string): string {
  return text.split('\n')[0] ?? text;
}

function foldRuleBlock(entry: string): string {
  const problem = entry.match(/^\s*Problem:\s*(.*)$/m)?.[1];
  return problem ? `${firstLine(entry)} ${problem}` : firstLine(entry);
}

/** One-line summary of config errors for a failure message or log, cut on a code point so no surrogate pair is split. */
export function summarizeConfigErrors(errors: string[]): string {
  const reasons = errors.map((e) => e.split('\n')[0]).join('; ');
  return Array.from(`Config validation failed: ${reasons}`).slice(0, FAILURE_MESSAGE_LIMIT).join('');
}

/** Default model spec when SHANNON_AI_MODEL is unset; mirrors the model resolver's own default. */
const DEFAULT_MODEL_SPEC = 'anthropic:claude-sonnet-4-6';

/** Builds the Container's RunConfig from the pipeline input and a validated scan config. */
export function buildRunConfig(input: DASTPipelineInput, scanConfig: ScanConfig): RunConfig {
  // One direct-provider model runs every DAST agent, named by SHANNON_AI_MODEL. The per-agent map
  // below records that one spec against each agent for display and metrics; the resolver reads the
  // environment variable itself at session creation.
  const effectiveModel = process.env.SHANNON_AI_MODEL || DEFAULT_MODEL_SPEC;
  const defaultModels = {
    default: effectiveModel,
    recon: effectiveModel,
    strategy: effectiveModel,
    verification: effectiveModel,
    explore: effectiveModel,
    reporter: effectiveModel,
  };

  return {
    url: input.url,
    scanConfig,
    pipelineTesting: input.pipelineTesting,
    workspaceName: input.workspaceName,
    maxIterations: input.maxIterations,
    models: defaultModels,
    promptsDir: resolvePromptsDir(input.pipelineTesting),
  };
}

/**
 * Loads the RunConfig for an activity. The result depends only on
 * `input.configYaml`, so every activity of a run, including one retried on
 * another worker, sees the same config.
 *
 * IMPORTANT: An invalid config throws a non-retryable `config_error`. The
 * first activity of the workflow calls this before any agent runs, so a run
 * never proceeds without the credentials or rules it was given.
 */
export function loadRunConfig(input: DASTPipelineInput): {
  runConfig: RunConfig;
  warnings: string[];
} {
  const result = parseScanConfig(input.configYaml);
  if (!result.valid) {
    throw ApplicationFailure.nonRetryable(
      summarizeConfigErrors(result.errors),
      CONFIG_ERROR_TYPE,
      terminalFailureDetails(CONFIG_ERROR_TYPE),
    );
  }
  return { runConfig: buildRunConfig(input, result.config), warnings: result.warnings };
}
