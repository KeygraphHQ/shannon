// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import yaml from 'js-yaml';
import { ConfigValidationError } from './errors.js';
import { findUnparsableFields, unparsableFieldsMessage } from './yaml-error.js';

export const MAX_CONFIG_BYTES = 1024 * 1024;

const BYTES_PER_MB = 1024 * 1024;

// Rounded up, so a file just over the limit never reads as equal to it.
export function configTooLargeMessage(bytes: number): string {
  const sizeMb = Math.ceil((bytes / BYTES_PER_MB) * 100) / 100;
  return `Configuration file too large: ${sizeMb} MB (maximum: ${MAX_CONFIG_BYTES / BYTES_PER_MB} MB)`;
}

/**
 * The failsafe schema parses only strings, sequences and mappings, so boolean-shaped fields
 * arrive as "true"/"false" strings, as the schema expects. A syntax error names every
 * unparsable field and line but never quotes the config, since a value may be a credential.
 */
export function loadConfigYaml(text: string): unknown {
  try {
    return yaml.load(text, { schema: yaml.FAILSAFE_SCHEMA, json: false });
  } catch (yamlError) {
    const fields = findUnparsableFields(text, yamlError);
    throw new ConfigValidationError(unparsableFieldsMessage(fields), 'parse', { fields });
  }
}
