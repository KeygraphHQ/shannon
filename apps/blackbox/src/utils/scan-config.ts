import { existsSync, readFileSync } from 'node:fs';
import {
  type Config,
  type NormalizedRule,
  normalizeAuthentication,
  normalizeRule,
  type SuccessCondition,
} from '@shannon/config';
import { parse as parseYaml } from 'yaml';
import type { Authentication, ContextItem, Credentials, ReportConfig, ScanConfig } from '../types/index.js';

// IMPORTANT: Must match OPENAPI_SPEC_CONTAINER_PATH in apps/cli/src/paths.ts, which mounts the spec here.
export const OPENAPI_SPEC_PATH = '/app/openapi-spec';

const DESCRIPTION_SUMMARY = 'App description from the user';

/** Ignores agentic_sast, exploit, report.sarif, code_path rules, login_type and login_url. */
export function toScanConfig(
  config: Config,
  openapiSpecPath: string = OPENAPI_SPEC_PATH,
): { scanConfig: ScanConfig; warnings: string[] } {
  const warnings: string[] = [];
  const scanConfig: ScanConfig = {};

  if (config.authentication) {
    const auth = normalizeAuthentication(config.authentication);
    scanConfig.credentials = toCredentials(auth.credentials);
    const loginFlow = auth.login_flow ?? [];
    // NOTE: Without login steps the agents get only the account and find the login page themselves.
    if (loginFlow.length > 0) {
      const authentication: Authentication = {
        login_flow: loginFlow,
        success_condition: describeSuccessCondition(auth.success_condition),
      };
      scanConfig.authentication = authentication;
    }
  }

  const focus = renderRules(config.rules?.focus?.map(normalizeRule) ?? []);
  if (focus) scanConfig.focus = focus;
  const avoid = renderRules(config.rules?.avoid?.map(normalizeRule) ?? []);
  if (avoid) scanConfig.avoid = avoid;

  const context: ContextItem[] = [];
  const description = config.description?.trim();
  if (description) {
    context.push({ summary: DESCRIPTION_SUMMARY, details: description });
  }
  for (const item of config.context ?? []) {
    context.push({ summary: item.summary.trim(), details: item.details.trim() });
  }
  if (context.length > 0) scanConfig.context = context;

  if (config.openapi) {
    const problem = openapiProblem(openapiSpecPath);
    if (problem) {
      warnings.push(`openapi: spec dropped because ${problem}`);
    } else {
      scanConfig.openapi = openapiSpecPath;
    }
  }

  const rulesOfEngagement = config.rules_of_engagement?.trim();
  if (rulesOfEngagement) scanConfig.rules_of_engagement = rulesOfEngagement;
  const report = toReportConfig(config);
  if (report) scanConfig.report = report;

  return { scanConfig, warnings };
}

function toCredentials(credentials: NonNullable<Config['authentication']>['credentials']): Credentials {
  return {
    username: credentials.username,
    ...(credentials.role && { role: credentials.role }),
    ...(credentials.password && { password: credentials.password }),
    ...(credentials.totp_secret && { totp_secret: credentials.totp_secret }),
    ...(credentials.email_login && { email_login: credentials.email_login }),
  };
}

export function describeSuccessCondition(condition: SuccessCondition): string {
  switch (condition.type) {
    case 'url_contains':
      return `the URL contains \`${condition.value}\``;
    case 'url_equals_exactly':
      return `the URL is exactly \`${condition.value}\``;
    case 'element_present':
      return `the element \`${condition.value}\` is present on the page`;
    case 'text_contains':
      return `the page contains the text \`${condition.value}\``;
  }
}

/** `code_path` rules are skipped: this scan never reads source. */
export function renderRules(rules: readonly NormalizedRule[]): string {
  return rules
    .filter((rule) => rule.type !== 'code_path')
    .map((rule) => {
      const head = rule.type === 'instruction' ? rule.value : `${rule.type} ${rule.value}`;
      return rule.description ? `- ${head} (${rule.description})` : `- ${head}`;
    })
    .join('\n');
}

/** A bad spec is dropped with a warning and the run continues. The reason never quotes the file. */
function openapiProblem(specPath: string): string | null {
  if (!existsSync(specPath)) return 'the file was not found';
  let spec: unknown;
  try {
    spec = parseYaml(readFileSync(specPath, 'utf-8'));
  } catch {
    return 'the file is not valid YAML';
  }
  const isObject = typeof spec === 'object' && spec !== null && !Array.isArray(spec);
  if (!isObject || !(spec as Record<string, unknown>).paths) return 'the file has no "paths" key';
  return null;
}

function toReportConfig(config: Config): ReportConfig | undefined {
  const report = config.report;
  if (!report) return undefined;
  const guidance = report.guidance?.trim();
  const out: ReportConfig = {
    ...(report.min_severity && { min_severity: report.min_severity }),
    ...(report.min_confidence && { min_confidence: report.min_confidence }),
    ...(guidance && { guidance }),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}
