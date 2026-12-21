/** Validates `-c` before launch, so a bad config fails before a container starts. */

import fs from 'node:fs';
import path from 'node:path';
import {
  type Config,
  ConfigValidationError,
  configTooLargeMessage,
  loadConfigYaml,
  MAX_CONFIG_BYTES,
  type Rule,
  validateConfig,
} from '@shannon/config';
import { fail } from './errors.js';

export type ScanMode = 'white-box' | 'black-box';

export interface CheckedConfig {
  config: Config;
  ignoredFieldsNotice: string | undefined;
}

const EMPTY_CONFIG_MESSAGE = 'Configuration file is empty';

/** The ignored-fields notice is returned, not printed, so the caller can show it after the banner. */
export function checkConfigFile(hostPath: string, mode: ScanMode): CheckedConfig {
  const size = fs.statSync(hostPath).size;
  if (size > MAX_CONFIG_BYTES) {
    fail(`Invalid config file ${hostPath}`, configTooLargeMessage(size));
  }

  const text = fs.readFileSync(hostPath, 'utf8');
  if (!text.trim()) {
    fail(`Invalid config file ${hostPath}`, EMPTY_CONFIG_MESSAGE);
  }

  let config: Config;
  try {
    const raw = loadConfigYaml(text);
    if (raw === null || raw === undefined) {
      fail(`Invalid config file ${hostPath}`, EMPTY_CONFIG_MESSAGE);
    }
    config = validateConfig(raw);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      fail(`Invalid config file ${hostPath}`, error.message);
    }
    throw error;
  }

  return {
    config,
    ignoredFieldsNotice: ignoredFieldsNotice(config, mode, path.basename(hostPath)),
  };
}

// NOTE: login_type and login_url are not listed for black-box scans. The schema requires them
// in every authentication block, so the warning would fire with nothing the user could change.
function ignoredFieldsNotice(config: Config, mode: ScanMode, configFileName: string): string | undefined {
  const ignored = mode === 'black-box' ? whiteBoxOnlyFields(config) : blackBoxOnlyFields(config);
  if (ignored.length === 0) {
    return undefined;
  }
  const otherMode: ScanMode = mode === 'black-box' ? 'white-box' : 'black-box';
  return `Ignoring ${otherMode}-only settings in ${configFileName} for this ${mode} scan: ${ignored.join(', ')}`;
}

function whiteBoxOnlyFields(config: Config): string[] {
  const fields: string[] = [];
  if (config.agentic_sast !== undefined) fields.push('agentic_sast');
  if (config.exploit !== undefined) fields.push('exploit');
  if (config.report?.sarif !== undefined) fields.push('report.sarif');
  const rules = [...(config.rules?.avoid ?? []), ...(config.rules?.focus ?? [])];
  if (hasCodePathRule(rules)) fields.push('code_path rules');
  return fields;
}

function blackBoxOnlyFields(config: Config): string[] {
  const fields: string[] = [];
  if (config.openapi !== undefined) fields.push('openapi');
  return fields;
}

function hasCodePathRule(rules: readonly Rule[]): boolean {
  return rules.some((rule) => rule.type === 'code_path');
}
