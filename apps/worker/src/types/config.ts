// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

/**
 * Configuration type definitions
 */

import type { Authentication, ContextItem, NormalizedRule, ReportConfig } from '@shannon/config';

export type VulnClass = 'injection' | 'xss' | 'auth' | 'authz' | 'ssrf';

export const ALL_VULN_CLASSES: readonly VulnClass[] = ['injection', 'xss', 'auth', 'authz', 'ssrf'];

/** Report config after coercion: `sarif` is a "true"/"false" string in YAML and a boolean here. */
export type DistributedReportConfig = Omit<ReportConfig, 'sarif'> & { sarif: boolean };

export interface DistributedConfig {
  avoid: NormalizedRule[];
  focus: NormalizedRule[];
  authentication: Authentication | null;
  description: string;
  context: ContextItem[];
  /** Present only when Capella is enabled. */
  agenticSast?: true;
  exploit: boolean;
  report: DistributedReportConfig;
  rules_of_engagement: string;
}

/**
 * Runtime configuration for the DI container.
 *
 * Abstracts path conventions so consumers can override OSS defaults
 * without modifying source files.
 */
export interface ContainerConfig {
  /** Subdirectory for deliverables relative to repoPath. Default: '.shannon/deliverables' */
  readonly deliverablesSubdir: string;
  /** Directory for audit logs. Default: './workspaces' */
  readonly auditDir: string;
  /** Prompt directory override — when set, prompt manager loads from this path */
  readonly promptDir?: string;
}
