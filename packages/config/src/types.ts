// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

/** Scan config types, mirroring config-schema.json. */

// `code_path` is enforced as a permission-system deny rule, so an avoided path is blocked
// from every tool and child session.
export type RuleType =
  | 'instruction'
  | 'url_path'
  | 'subdomain'
  | 'domain'
  | 'method'
  | 'header'
  | 'parameter'
  | 'code_path';

export interface Rule {
  description?: string;
  type?: RuleType;
  value: string;
}

export interface NormalizedRule {
  description?: string;
  type: RuleType;
  value: string;
}

export interface Rules {
  avoid?: Rule[];
  focus?: Rule[];
}

export type Severity = 'low' | 'medium' | 'high' | 'critical';
export type Confidence = 'low' | 'medium' | 'high';

export interface ReportConfig {
  min_severity?: Severity;
  min_confidence?: Confidence;
  guidance?: string;
  sarif?: 'true' | 'false';
}

export type LoginType = 'form' | 'sso' | 'api' | 'basic';

export interface SuccessCondition {
  type: 'url_contains' | 'element_present' | 'url_equals_exactly' | 'text_contains';
  value: string;
}

export interface EmailLogin {
  address: string;
  password: string;
  totp_secret?: string;
}

export interface Credentials {
  username: string;
  role?: string;
  password?: string;
  totp_secret?: string;
  email_login?: EmailLogin;
}

export interface Authentication {
  login_type: LoginType;
  login_url: string;
  credentials: Credentials;
  login_flow?: string[];
  success_condition: SuccessCondition;
}

export interface AgenticSastConfig {
  enabled: 'true' | 'false';
}

export interface ContextItem {
  summary: string;
  details: string;
}

export interface Config {
  rules?: Rules;
  authentication?: Authentication;
  description?: string;
  agentic_sast?: AgenticSastConfig;
  exploit?: 'true' | 'false';
  report?: ReportConfig;
  rules_of_engagement?: string;
  openapi?: string;
  context?: ContextItem[];
}
