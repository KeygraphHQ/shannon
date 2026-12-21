// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import type { Authentication, NormalizedRule, Rule, RuleType } from './types.js';

export function ruleType(rule: Rule): RuleType {
  return rule.type ?? 'instruction';
}

export function normalizeRule(rule: Rule): NormalizedRule {
  const normalized: NormalizedRule = {
    type: ruleType(rule).toLowerCase().trim() as RuleType,
    value: rule.value.trim(),
  };
  const description = rule.description?.trim();
  if (description) {
    normalized.description = description;
  }
  return normalized;
}

export function normalizeAuthentication(auth: Authentication): Authentication {
  return {
    login_type: auth.login_type.toLowerCase().trim() as Authentication['login_type'],
    login_url: auth.login_url.trim(),
    credentials: {
      username: auth.credentials.username.trim(),
      ...(auth.credentials.role?.trim() && { role: auth.credentials.role.trim() }),
      ...(auth.credentials.password && { password: auth.credentials.password }),
      ...(auth.credentials.totp_secret && {
        totp_secret: auth.credentials.totp_secret.replace(/\s/g, ''),
      }),
      ...(auth.credentials.email_login && {
        email_login: {
          address: auth.credentials.email_login.address.trim(),
          password: auth.credentials.email_login.password,
          ...(auth.credentials.email_login.totp_secret && {
            totp_secret: auth.credentials.email_login.totp_secret.replace(/\s/g, ''),
          }),
        },
      }),
    },
    ...(auth.login_flow && { login_flow: auth.login_flow.map((step) => step.trim()) }),
    success_condition: {
      type: auth.success_condition.type.toLowerCase().trim() as Authentication['success_condition']['type'],
      value: auth.success_condition.value.trim(),
    },
  };
}
