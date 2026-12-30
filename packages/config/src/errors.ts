// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

export type ConfigErrorKind = 'parse' | 'validation';

/** NOTE: Messages may quote a rule value, but never a credential or other free-text value. */
export class ConfigValidationError extends Error {
  override readonly name = 'ConfigValidationError';
  readonly kind: ConfigErrorKind;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, kind: ConfigErrorKind, details: Record<string, unknown> = {}) {
    super(message);
    this.kind = kind;
    this.details = details;
  }
}
