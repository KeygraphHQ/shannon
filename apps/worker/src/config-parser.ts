// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import {
  type Config,
  ConfigValidationError,
  configTooLargeMessage,
  loadConfigYaml,
  MAX_CONFIG_BYTES,
  normalizeAuthentication,
  normalizeRule,
  validateConfig,
} from '@shannon/config';
import { fs } from 'zx';
import { PentestError } from './services/error-handling.js';
import type { DistributedConfig } from './types/config.js';
import { ErrorCode } from './types/errors.js';

// `openapi` is accepted and not used: this pipeline reads the source.

function toPentestError(error: ConfigValidationError, context: Record<string, unknown>): PentestError {
  const code = error.kind === 'parse' ? ErrorCode.CONFIG_PARSE_ERROR : ErrorCode.CONFIG_VALIDATION_FAILED;
  return new PentestError(error.message, 'config', false, { ...context, ...error.details }, code);
}

function validate(config: unknown, context: Record<string, unknown>): Config {
  try {
    return validateConfig(config);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      throw toPentestError(error, context);
    }
    throw error;
  }
}

function loadYaml(text: string, context: Record<string, unknown>): unknown {
  try {
    return loadConfigYaml(text);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      throw toPentestError(error, context);
    }
    throw error;
  }
}

export const parseConfig = async (configPath: string): Promise<Config> => {
  try {
    // 1. Verify file exists
    if (!(await fs.pathExists(configPath))) {
      throw new PentestError(
        `Configuration file not found: ${configPath}`,
        'config',
        false,
        { configPath },
        ErrorCode.CONFIG_NOT_FOUND,
      );
    }

    // 2. Check file size
    const stats = await fs.stat(configPath);
    if (stats.size > MAX_CONFIG_BYTES) {
      throw new PentestError(
        configTooLargeMessage(stats.size),
        'config',
        false,
        { configPath, fileSize: stats.size, maxFileSize: MAX_CONFIG_BYTES },
        ErrorCode.CONFIG_VALIDATION_FAILED,
      );
    }

    // 3. Read and check for empty content
    const configContent = await fs.readFile(configPath, 'utf8');

    if (!configContent.trim()) {
      throw new PentestError(
        'Configuration file is empty',
        'config',
        false,
        { configPath },
        ErrorCode.CONFIG_VALIDATION_FAILED,
      );
    }

    // 4. Parse YAML with safe schema
    const config = loadYaml(configContent, { configPath });

    // 5. Guard against null/undefined parse result
    if (config === null || config === undefined) {
      throw new PentestError(
        'Configuration file resulted in null/undefined after parsing',
        'config',
        false,
        { configPath },
        ErrorCode.CONFIG_PARSE_ERROR,
      );
    }

    // 6. Validate schema, security rules, and return
    return validate(config, {});
  } catch (error) {
    // PentestError instances are already well-formatted, re-throw as-is
    if (error instanceof PentestError) {
      throw error;
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    throw new PentestError(
      `Failed to parse configuration file '${configPath}': ${errMsg}`,
      'config',
      false,
      { configPath, originalError: errMsg },
      ErrorCode.CONFIG_PARSE_ERROR,
    );
  }
};

/**
 * Parse a raw YAML string into a validated Config object.
 *
 * Same validation as parseConfig but accepts a string instead of a file path.
 * Used when config YAML is passed inline (e.g., from a parent workflow).
 */
export const parseConfigYAML = (yamlContent: string): Config => {
  if (!yamlContent.trim()) {
    throw new PentestError(
      'Configuration YAML string is empty',
      'config',
      false,
      {},
      ErrorCode.CONFIG_VALIDATION_FAILED,
    );
  }

  const config = loadYaml(yamlContent, {});

  if (config === null || config === undefined) {
    throw new PentestError(
      'Configuration YAML resulted in null/undefined after parsing',
      'config',
      false,
      {},
      ErrorCode.CONFIG_PARSE_ERROR,
    );
  }

  return validate(config, {});
};

export const distributeConfig = (config: Config | null): DistributedConfig => {
  const avoid = config?.rules?.avoid || [];
  const focus = config?.rules?.focus || [];
  const authentication = config?.authentication || null;
  const description = config?.description?.trim() || '';
  const context = (config?.context ?? []).map((item) => ({
    summary: item.summary.trim(),
    details: item.details.trim(),
  }));

  // The schema types boolean-shaped fields (exploit, report.sarif, agentic_sast.enabled)
  // as a string enum ("true"/"false") rather than JSON boolean, since YAML's FAILSAFE_SCHEMA
  // parses bareword true/false as strings. The string comparison here is intentional, not
  // a leftover from a looser type.
  const exploit = config?.exploit !== undefined ? config.exploit === 'true' : true;

  const report = {
    // Default on; only an explicit "false" opts out.
    sarif: config?.report?.sarif !== 'false',
    ...(config?.report?.min_severity && { min_severity: config.report.min_severity }),
    ...(config?.report?.min_confidence && { min_confidence: config.report.min_confidence }),
    ...(config?.report?.guidance && { guidance: config.report.guidance.trim() }),
  };

  const rules_of_engagement = config?.rules_of_engagement?.trim() ?? '';

  return {
    avoid: avoid.map(normalizeRule),
    focus: focus.map(normalizeRule),
    authentication: authentication ? normalizeAuthentication(authentication) : null,
    description,
    context,
    ...(config?.agentic_sast?.enabled === 'true' && { agenticSast: true as const }),
    exploit,
    report,
    rules_of_engagement,
  };
};
