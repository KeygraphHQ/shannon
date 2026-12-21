// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

// The schema is closed (`additionalProperties: false` everywhere), so an unknown field is an error.

import { createRequire } from 'node:module';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import type { FormatsPlugin } from 'ajv-formats';
import configSchema from './config-schema.json' with { type: 'json' };
import { ConfigValidationError } from './errors.js';
import { ruleType } from './normalize.js';
import type { Config, Rule } from './types.js';

// Handle ESM/CJS interop for ajv-formats using require
const require = createRequire(import.meta.url);
const addFormats: FormatsPlugin = require('ajv-formats');

const ajv = new Ajv({ allErrors: true, verbose: true });
addFormats(ajv);

const validateSchema: ValidateFunction = ajv.compile(configSchema);

// Free-text fields are interpolated verbatim into agent prompts. These patterns block markup,
// script URLs, and path traversal.
const DANGEROUS_PATTERNS: RegExp[] = [
  /\.\.\//, // Path traversal
  /[<>]/, // HTML/XML injection
  /javascript:/i, // JavaScript URLs
  /data:/i, // Data URLs
  /file:/i, // File URLs
];

function formatAjvError(error: ErrorObject): string {
  const path = error.instancePath || 'root';
  const params = error.params as Record<string, unknown>;

  switch (error.keyword) {
    case 'required': {
      const missingProperty = params.missingProperty as string;
      return `Missing required field: "${missingProperty}" at ${path || 'root'}`;
    }

    case 'type': {
      const expectedType = params.type as string;
      return `Invalid type at ${path}: expected ${expectedType}`;
    }

    case 'enum': {
      const allowedValues = params.allowedValues as unknown[];
      const formattedValues = allowedValues.map((v) => `"${v}"`).join(', ');
      return `Invalid value at ${path}: must be one of [${formattedValues}]`;
    }

    case 'additionalProperties': {
      const additionalProperty = params.additionalProperty as string;
      return `Unknown field at ${path}: "${additionalProperty}" is not allowed`;
    }

    case 'minLength': {
      const limit = params.limit as number;
      return `Value at ${path} is too short: must have at least ${limit} character(s)`;
    }

    case 'maxLength': {
      const limit = params.limit as number;
      return `Value at ${path} is too long: must have at most ${limit} character(s)`;
    }

    case 'minimum': {
      const limit = params.limit as number;
      return `Value at ${path} is too small: must be >= ${limit}`;
    }

    case 'maximum': {
      const limit = params.limit as number;
      return `Value at ${path} is too large: must be <= ${limit}`;
    }

    case 'minProperties': {
      return `Object at ${path} must not be empty`;
    }

    case 'minItems': {
      const limit = params.limit as number;
      return `Array at ${path} has too few items: must have at least ${limit} item(s)`;
    }

    case 'maxItems': {
      const limit = params.limit as number;
      return `Array at ${path} has too many items: must have at most ${limit} item(s)`;
    }

    case 'pattern': {
      const pattern = params.pattern as string;
      if (pattern === '\\S') {
        return `Value at ${path} must not be blank`;
      }
      if (pattern === '\\.ya?ml$') {
        return `Value at ${path} must be a .yaml or .yml file`;
      }
      return `Value at ${path} does not match required pattern: ${pattern}`;
    }

    case 'format': {
      const format = params.format as string;
      return `Value at ${path} must be a valid ${format}`;
    }

    case 'const': {
      const allowedValue = params.allowedValue as unknown;
      return `Value at ${path} must be exactly "${allowedValue}"`;
    }

    case 'oneOf': {
      return `Value at ${path} must match exactly one schema (matched ${params.passingSchemas ?? 0})`;
    }

    case 'anyOf': {
      return `Value at ${path} must match at least one of the allowed schemas`;
    }

    case 'not': {
      return `Value at ${path} matches a schema it should not match`;
    }

    case 'if': {
      return `Value at ${path} does not satisfy conditional schema requirements`;
    }

    case 'uniqueItems': {
      const i = params.i as number;
      const j = params.j as number;
      return `Array at ${path} contains duplicate items at positions ${j} and ${i}`;
    }

    case 'propertyNames': {
      const propertyName = params.propertyName as string;
      return `Invalid property name at ${path}: "${propertyName}" does not match naming requirements`;
    }

    case 'dependencies':
    case 'dependentRequired': {
      const property = params.property as string;
      const missingProperty = params.missingProperty as string;
      return `Missing dependent field at ${path}: "${missingProperty}" is required when "${property}" is present`;
    }

    default: {
      const message = error.message || `validation failed for keyword "${error.keyword}"`;
      return `${path}: ${message}`;
    }
  }
}

function formatAjvErrors(errors: ErrorObject[]): string[] {
  return errors.map(formatAjvError);
}

// Runs before schema validation, so a renamed field gets a specific "renamed to X" message.
function checkDeprecatedFields(config: Config): void {
  const messages: string[] = [];

  const checkRules = (rules: unknown, where: string): void => {
    if (!Array.isArray(rules)) return;
    rules.forEach((rule, idx) => {
      if (typeof rule !== 'object' || rule === null) return;
      const r = rule as Record<string, unknown>;
      if (r.type === 'path') {
        messages.push(`rules.${where}[${idx}].type: 'path' has been renamed to 'url_path'.`);
      }
      if ('url_path' in r && !('value' in r)) {
        messages.push(`rules.${where}[${idx}]: the rule field 'url_path' has been renamed to 'value'.`);
      }
    });
  };

  const raw = config as Record<string, unknown>;
  const rules = raw.rules as { avoid?: unknown; focus?: unknown } | undefined;
  checkRules(rules?.avoid, 'avoid');
  checkRules(rules?.focus, 'focus');

  if (messages.length > 0) {
    throw new ConfigValidationError(
      `Configuration uses deprecated fields. Please update:\n  - ${messages.join('\n  - ')}`,
      'validation',
      { deprecatedFields: messages },
    );
  }
}

const STEERING_FIELDS: readonly string[] = Array.from(
  new Set((configSchema.anyOf ?? []).flatMap((branch: { required?: string[] }) => branch.required ?? [])),
);

// A config that sets no top-level field fails every root `anyOf` branch, one error each.
// Fold those into one line, and drop them when a real error is present so it isn't buried.
function formatSchemaErrors(errors: ErrorObject[]): string[] {
  const isRootAnyOf = (error: ErrorObject): boolean => error.schemaPath.startsWith('#/anyOf');
  const otherErrors = errors.filter((error) => !isRootAnyOf(error));
  if (otherErrors.length > 0) {
    return formatAjvErrors(otherErrors);
  }
  return [`Configuration must set at least one of: ${STEERING_FIELDS.join(', ')}`];
}

/** Throws on the first category of problem; rule problems are collected and reported together. */
export function validateConfig(raw: unknown): Config {
  const config = raw as Config;

  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError('Configuration must be a valid object', 'validation', {});
  }

  if (Array.isArray(config)) {
    throw new ConfigValidationError('Configuration must be an object, not an array', 'validation', {});
  }

  checkDeprecatedFields(config);

  const isValid = validateSchema(config);
  if (!isValid) {
    const errors = validateSchema.errors || [];
    const errorMessages = formatSchemaErrors(errors);
    throw new ConfigValidationError(
      `Configuration validation failed:\n  - ${errorMessages.join('\n  - ')}`,
      'validation',
      { validationErrors: errorMessages },
    );
  }

  performSecurityValidation(config);

  return config;
}

function performSecurityValidation(config: Config): void {
  if (config.authentication) {
    const auth = config.authentication;

    // Check login_url for dangerous patterns (AJV's "uri" format allows javascript: per RFC 3986)
    if (auth.login_url) {
      for (const pattern of DANGEROUS_PATTERNS) {
        if (pattern.test(auth.login_url)) {
          throw new ConfigValidationError(
            `authentication.login_url contains potentially dangerous pattern: ${pattern.source}`,
            'validation',
            { field: 'login_url', pattern: pattern.source },
          );
        }
      }
    }

    if (auth.credentials) {
      for (const pattern of DANGEROUS_PATTERNS) {
        if (pattern.test(auth.credentials.username)) {
          throw new ConfigValidationError(
            `authentication.credentials.username contains potentially dangerous pattern: ${pattern.source}`,
            'validation',
            { field: 'credentials.username', pattern: pattern.source },
          );
        }
      }

      const role = auth.credentials.role;
      if (role !== undefined) {
        for (const pattern of DANGEROUS_PATTERNS) {
          if (pattern.test(role)) {
            throw new ConfigValidationError(
              `authentication.credentials.role contains potentially dangerous pattern: ${pattern.source}`,
              'validation',
              { field: 'credentials.role', pattern: pattern.source },
            );
          }
        }
      }
    }

    if (auth.login_flow) {
      auth.login_flow.forEach((step, index) => {
        for (const pattern of DANGEROUS_PATTERNS) {
          if (pattern.test(step)) {
            throw new ConfigValidationError(
              `authentication.login_flow[${index}] contains potentially dangerous pattern: ${pattern.source}`,
              'validation',
              { field: `login_flow[${index}]`, pattern: pattern.source },
            );
          }
        }
      });
    }
  }

  if (config.rules) {
    const ruleErrors: string[] = [];
    collectRuleErrors(config.rules.avoid, 'avoid', ruleErrors);
    collectRuleErrors(config.rules.focus, 'focus', ruleErrors);
    if (ruleErrors.length > 0) {
      throw new ConfigValidationError(`Configuration validation failed:\n\n${ruleErrors.join('\n\n')}`, 'validation', {
        validationErrors: ruleErrors,
      });
    }

    checkForDuplicates(config.rules.avoid || [], 'avoid');
    checkForDuplicates(config.rules.focus || [], 'focus');
    checkForConflicts(config.rules.avoid, config.rules.focus);
  }

  if (config.description) {
    for (const pattern of DANGEROUS_PATTERNS) {
      if (pattern.test(config.description)) {
        throw new ConfigValidationError(
          `description contains potentially dangerous pattern: ${pattern.source}`,
          'validation',
          { field: 'description', pattern: pattern.source },
        );
      }
    }
  }

  if (config.context) {
    config.context.forEach((item, index) => {
      for (const field of ['summary', 'details'] as const) {
        for (const pattern of DANGEROUS_PATTERNS) {
          if (pattern.test(item[field])) {
            throw new ConfigValidationError(
              `context[${index}].${field} contains potentially dangerous pattern: ${pattern.source}`,
              'validation',
              { field: `context[${index}].${field}`, pattern: pattern.source },
            );
          }
        }
      }
    });
  }

  if (config.rules_of_engagement) {
    for (const pattern of DANGEROUS_PATTERNS) {
      if (pattern.test(config.rules_of_engagement)) {
        throw new ConfigValidationError(
          `rules_of_engagement contains potentially dangerous pattern: ${pattern.source}`,
          'validation',
          { field: 'rules_of_engagement', pattern: pattern.source },
        );
      }
    }
  }

  if (config.report?.guidance) {
    for (const pattern of DANGEROUS_PATTERNS) {
      if (pattern.test(config.report.guidance)) {
        throw new ConfigValidationError(
          `report.guidance contains potentially dangerous pattern: ${pattern.source}`,
          'validation',
          { field: 'report.guidance', pattern: pattern.source },
        );
      }
    }
  }
}

function ruleLabel(listName: string, index: number): string {
  const capitalized = `${listName.charAt(0).toUpperCase()}${listName.slice(1)}`;
  return `${capitalized} rule ${index + 1}`;
}

function ruleValueMessage(label: string, value: string, problem: string): string {
  return [`${label}:`, `  Value:   ${value}`, `  Problem: ${problem}`].join('\n');
}

// Returns rather than throws, so every bad rule is reported together.
function ruleTypeProblem(rule: Rule): string | undefined {
  switch (rule.type) {
    case 'url_path':
      if (!rule.value.startsWith('/')) {
        return "a 'url_path' rule matches the request path only, so it must begin with '/' (e.g. '/api/users')";
      }
      return undefined;

    case 'code_path':
      if (rule.value.includes('://')) {
        return "a 'code_path' rule points at source files, so it must not contain a URL protocol like 'http://' (e.g. 'src/api/users.ts' or 'src/**/*.ts')";
      }
      return undefined;

    case 'subdomain':
    case 'domain':
      if (rule.value.includes('/')) {
        return `a '${rule.type}' rule is a host name, so it cannot contain '/' (e.g. 'api.example.com')`;
      }
      if (rule.type === 'domain' && !rule.value.includes('.')) {
        return "a 'domain' rule must be a full domain name, including the top-level domain (e.g. 'example.com')";
      }
      return undefined;

    case 'method': {
      const allowedMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
      if (!allowedMethods.includes(rule.value.toUpperCase())) {
        return `'${rule.value}' is not a recognized HTTP method — use one of: ${allowedMethods.join(', ')}`;
      }
      return undefined;
    }

    case 'header':
      if (!rule.value.match(/^[a-zA-Z0-9\-_]+$/)) {
        return "a header name may contain only letters, digits, hyphens, and underscores (e.g. 'Authorization' or 'X-Api-Key')";
      }
      return undefined;

    case 'parameter':
      if (!rule.value.match(/^[a-zA-Z0-9\-_]+$/)) {
        return "a parameter name may contain only letters, digits, hyphens, and underscores (e.g. 'user_id' or 'redirect-url')";
      }
      return undefined;

    default:
      return undefined;
  }
}

function collectRuleErrors(rules: Rule[] | undefined, listName: string, blocks: string[]): void {
  if (!rules) return;

  rules.forEach((rule, index) => {
    const label = ruleLabel(listName, index);
    const dangerousInValue = DANGEROUS_PATTERNS.find((pattern) => pattern.test(rule.value));
    if (dangerousInValue) {
      blocks.push(
        ruleValueMessage(label, rule.value, `contains a potentially dangerous pattern (${dangerousInValue.source})`),
      );
    } else {
      const problem = ruleTypeProblem(rule);
      if (problem) {
        blocks.push(ruleValueMessage(label, rule.value, problem));
      }
    }

    const description = rule.description;
    if (description !== undefined) {
      const dangerousInDescription = DANGEROUS_PATTERNS.find((pattern) => pattern.test(description));
      if (dangerousInDescription) {
        blocks.push(
          ruleValueMessage(
            `${label} (description)`,
            description,
            `contains a potentially dangerous pattern (${dangerousInDescription.source})`,
          ),
        );
      }
    }
  });
}

function checkForDuplicates(rules: Rule[], listName: string): void {
  const seen = new Set<string>();
  rules.forEach((rule, index) => {
    const key = `${ruleType(rule)}:${rule.value}`;
    if (seen.has(key)) {
      throw new ConfigValidationError(
        `Duplicate rule found in rules.${listName}[${index}]: ${ruleType(rule)} '${rule.value}'`,
        'validation',
        { field: `rules.${listName}[${index}]`, ruleType: ruleType(rule), value: rule.value },
      );
    }
    seen.add(key);
  });
}

function checkForConflicts(avoidRules: Rule[] = [], focusRules: Rule[] = []): void {
  const avoidSet = new Set(avoidRules.map((rule) => `${ruleType(rule)}:${rule.value}`));

  focusRules.forEach((rule, index) => {
    const key = `${ruleType(rule)}:${rule.value}`;
    if (avoidSet.has(key)) {
      throw new ConfigValidationError(
        `Conflicting rule found: rules.focus[${index}] '${rule.value}' also exists in rules.avoid`,
        'validation',
        { field: `rules.focus[${index}]`, value: rule.value },
      );
    }
  });
}
