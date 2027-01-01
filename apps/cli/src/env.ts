/**
 * Environment variable loading and credential validation.
 *
 * Local mode: loads ./.env via dotenv.
 * NPX mode: fills gaps from ~/.shannon/config.toml (no .env).
 * A credential is an API key for the selected provider, the host's pi login,
 * or for Anthropic a workload identity federation configuration.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { resolveConfig } from './config/resolver.js';
import { getMode } from './mode.js';
import {
  ANTHROPIC_FEDERATION_ENV,
  ANTHROPIC_IDENTITY_TOKEN_FILE_ENV,
  CURATED_PROVIDERS,
  type CuratedProviderId,
  GENERIC_API_KEY_ENV,
  isCuratedProvider,
  PROVIDER_API_KEY_ENV,
  PROVIDER_CREDENTIAL_HINT,
  PROVIDER_EXTRA_ENV,
  resolveModelSpec,
} from './model-spec.js';
import { AGENT_TIMEOUT_ENV, MAX_CONCURRENCY_ENV } from './run-limits.js';

/**
 * Variables forwarded to every worker container regardless of provider. Each is
 * forwarded only when set, so an unused one never appears in the container.
 * SHANNON_AI_API_KEY rides along because it is provider-neutral.
 */
const COMMON_FORWARD_VARS = [
  'SHANNON_AI_MODEL',
  'SHANNON_AI_BASE_URL',
  // Opt-in debug flag: when set, the worker persists a bounded, sanitized snippet of a failed
  // provider turn's raw error message to error.log. Off by default; provider prose stays out of
  // durable state unless an operator deliberately enables it for a diagnosis.
  'SHANNON_DEBUG_PROVIDER_ERRORS',
  GENERIC_API_KEY_ENV,
  MAX_CONCURRENCY_ENV,
  AGENT_TIMEOUT_ENV,
] as const;

/**
 * Credential variables for one provider. Only the selected provider's entries are
 * forwarded, so a key for an unused provider never enters the scan container. An
 * uncurated provider has none — it relies on the common SHANNON_AI_API_KEY.
 */
function providerForwardVars(providerId: string): readonly string[] {
  if (!isCuratedProvider(providerId)) return [];
  return [...PROVIDER_API_KEY_ENV[providerId], ...PROVIDER_EXTRA_ENV[providerId]];
}

/** Parse a user-facing boolean env var: `1`/`true` (any case) true, `0`/`false`/empty false, else the default. */
export function envBool(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return defaultValue;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return defaultValue;
}

const USE_PI_AUTH_ENV = 'SHANNON_USE_PI_AUTH';

/** Where the host's auth.json is mounted: pi's standard location under the worker's home, read natively. */
export const PI_AUTH_CONTAINER_PATH = '/home/pentest/.pi/agent/auth.json';

/** Host path to pi's credential file. */
export function resolveHostPiAuthPath(): string {
  return path.join(os.homedir(), '.pi', 'agent', 'auth.json');
}

export function piAuthFlagEnabled(): boolean {
  return envBool(USE_PI_AUTH_ENV, false);
}

/** Opted into pi auth via the flag, and the auth file exists to mount. */
export function shouldUsePiAuth(): boolean {
  return piAuthFlagEnabled() && fs.existsSync(resolveHostPiAuthPath());
}

/** Where the host's Anthropic identity token is mounted: a fixed path, since the host's own means nothing in the worker. */
export const IDENTITY_TOKEN_CONTAINER_PATH = '/home/pentest/.shannon/anthropic-identity-token';

/** The three variables a federation configuration cannot do without, as they are named in error messages. */
const FEDERATION_REQUIREMENT =
  'ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_IDENTITY_TOKEN_FILE';

/** Where to read about federation, appended to the errors that send an operator there. */
const FEDERATION_DOC =
  'See https://github.com/KeygraphHQ/shannon/blob/main/docs/ai-providers.md#anthropic-workload-identity-federation';

/** Host path the federation configuration names for the identity token, or undefined when the variable is unset or blank. */
export function resolveHostIdentityTokenPath(): string | undefined {
  const value = process.env[ANTHROPIC_IDENTITY_TOKEN_FILE_ENV]?.trim();
  return value || undefined;
}

/** Every federation variable, required and optional. */
function federationVars(): readonly string[] {
  return [...ANTHROPIC_FEDERATION_ENV.required, ...ANTHROPIC_FEDERATION_ENV.optional];
}

/** Required federation variables that are not set. */
function missingFederationVars(): readonly string[] {
  return ANTHROPIC_FEDERATION_ENV.required.filter((name) => !process.env[name]?.trim());
}

/** Federation variables that are set, or none. */
function setFederationVars(): readonly string[] {
  return federationVars().filter((name) => Boolean(process.env[name]?.trim()));
}

/** Whether every required federation variable is set. The optional two do not decide presence. */
function hasCompleteFederationConfig(): boolean {
  return missingFederationVars().length === 0;
}

/**
 * Whether the scan's Anthropic credential is workload identity federation: the provider is
 * anthropic, no API key would be used for it, and every required federation variable is set.
 * A key wins over federation, as in pi, so a leftover key switches this off.
 */
export function usesAnthropicFederation(): boolean {
  if (shouldUsePiAuth()) return false;
  const spec = resolveModelSpec();
  if (typeof spec === 'string' || spec.providerId !== 'anthropic') return false;
  if (hasNamedCredential('anthropic') || process.env[GENERIC_API_KEY_ENV]) return false;
  return hasCompleteFederationConfig();
}

/**
 * Why the federation configuration cannot be used, or undefined when it can: every required
 * variable set, and an identity token file where the last one points.
 */
function describeFederationProblem(): string | undefined {
  const missing = missingFederationVars();
  if (missing.length > 0) {
    const is = missing.length === 1 ? 'is' : 'are';
    return [
      `Anthropic workload identity federation is only partly configured: ${missing.join(', ')} ${is} not set.`,
      `Set all three of ${FEDERATION_REQUIREMENT}, or unset them and set an API key instead.`,
      FEDERATION_DOC,
    ].join('\n');
  }

  const tokenPath = resolveHostIdentityTokenPath();
  if (tokenPath === undefined || !fs.existsSync(tokenPath)) {
    const where = tokenPath === undefined ? '' : ` ("${tokenPath}")`;
    return [
      `${ANTHROPIC_IDENTITY_TOKEN_FILE_ENV} names no file that exists${where}.`,
      'It must point at the identity token your IdP issues for this workload.',
      FEDERATION_DOC,
    ].join('\n');
  }

  return undefined;
}

/**
 * Load credentials into process.env.
 * Local mode: loads ./.env via dotenv.
 * NPX mode: fills gaps from ~/.shannon/config.toml.
 * Exported env vars always take precedence in both modes.
 */
export function loadEnv(): void {
  if (getMode() === 'local') {
    dotenv.config({ path: '.env', quiet: true });
  } else {
    resolveConfig();
  }
}

/**
 * Build `-e` flags for docker run. Forwards the common vars plus only the
 * selected provider's credentials, passed by name (`-e KEY`) so secret values
 * stay out of the `docker run` argv; docker inherits them from this process's env.
 * A federation configuration goes the same way, except for the token file: its
 * host path is replaced by the path the file is mounted at in the worker.
 */
export function buildEnvFlags(): string[] {
  const flags: string[] = ['-e', 'TEMPORAL_ADDRESS=shannon-temporal:7233'];

  const spec = resolveModelSpec();
  const providerVars = typeof spec === 'string' ? [] : providerForwardVars(spec.providerId);

  for (const key of [...COMMON_FORWARD_VARS, ...providerVars]) {
    if (process.env[key]) {
      flags.push('-e', key);
    }
  }

  // The ids are not secrets and go by name; the token file's value is a path, and is the
  // one value written out explicitly, since the host's path is not the worker's.
  if (usesAnthropicFederation()) {
    for (const key of federationVars()) {
      if (key !== ANTHROPIC_IDENTITY_TOKEN_FILE_ENV && process.env[key]) {
        flags.push('-e', key);
      }
    }
    flags.push('-e', `${ANTHROPIC_IDENTITY_TOKEN_FILE_ENV}=${IDENTITY_TOKEN_CONTAINER_PATH}`);
  }

  return flags;
}

interface CredentialValidation {
  valid: boolean;
  error?: string;
  /** A configuration that works but is probably not what was meant, for the caller to surface. */
  warning?: string;
}

/**
 * Whether the shell environment already carries a usable credential — the host's
 * pi login, an API key for the selected provider, or a complete Anthropic federation
 * configuration. Reads process.env only.
 */
export function hasExportedCredentials(): boolean {
  if (shouldUsePiAuth()) return true;
  const spec = resolveModelSpec();
  if (typeof spec === 'string') return false;
  return hasCredential(spec.providerId);
}

/** Whether a curated provider has its own named credential set (API key plus any extra var). */
function hasNamedCredential(providerId: CuratedProviderId): boolean {
  const apiKeys = PROVIDER_API_KEY_ENV[providerId];
  if (!apiKeys.some((name) => Boolean(process.env[name]))) return false;
  return PROVIDER_EXTRA_ENV[providerId].every((name) => Boolean(process.env[name]));
}

/** Whether the selected provider has a credential. Bedrock needs its AWS_ vars, Anthropic may authenticate by federation, and the generic key never stands in for Bedrock. */
function hasCredential(providerId: string): boolean {
  if (providerId === 'amazon-bedrock') return hasNamedCredential('amazon-bedrock');
  if (isCuratedProvider(providerId) && hasNamedCredential(providerId)) return true;
  if (providerId === 'anthropic' && hasCompleteFederationConfig()) return true;
  return Boolean(process.env[GENERIC_API_KEY_ENV]);
}

/** Curated providers with a named credential. The generic key is neutral, so it never counts toward ambiguity. */
function configuredProviders(): CuratedProviderId[] {
  return CURATED_PROVIDERS.filter((providerId) => hasNamedCredential(providerId));
}

/** Whether SHANNON_AI_MODEL was set by the user, rather than falling back to the default. */
function modelExplicitlySelected(): boolean {
  return Boolean(process.env.SHANNON_AI_MODEL?.trim());
}

/**
 * Explain why the selected provider has no usable credential. With no model chosen
 * the provider is only the default (anthropic), so the real state is "nothing
 * configured" — or, if another provider's key is set, an unselected model.
 */
function describeMissingCredential(providerId: string): string {
  if (modelExplicitlySelected()) {
    const requirement = isCuratedProvider(providerId) ? PROVIDER_CREDENTIAL_HINT[providerId] : GENERIC_API_KEY_ENV;
    const hint =
      getMode() === 'local'
        ? `Set ${requirement} in .env or export it.`
        : `Export the variables or run 'npx @keygraph/shannon setup'.`;
    const byFederation =
      providerId === 'anthropic'
        ? ` Or set ${FEDERATION_REQUIREMENT} to authenticate by workload identity federation.`
        : '';
    return `No credentials found for provider "${providerId}". ${hint}${byFederation}`;
  }

  const [provider] = configuredProviders();
  if (provider) {
    return `A credential for "${provider}" is set, but no model is selected. Set SHANNON_AI_MODEL=${provider}:<model-id> to use it.`;
  }

  const hint =
    getMode() === 'local'
      ? 'Set a provider API key in .env (for example ANTHROPIC_API_KEY).'
      : "Run 'npx @keygraph/shannon setup' to get started.";
  return `No credentials configured. ${hint}`;
}

/**
 * Validate that the model selection parses and its provider has a credential.
 * Runs before any Docker work so mistakes fail immediately.
 */
export function validateCredentials(): CredentialValidation {
  // 1. Model selection must parse into a provider and model id
  const spec = resolveModelSpec();
  if (typeof spec === 'string') {
    return { valid: false, error: spec };
  }

  // Pi-auth: skip the API-key checks, but the host auth file must exist to mount.
  if (piAuthFlagEnabled()) {
    const authPath = resolveHostPiAuthPath();
    if (!fs.existsSync(authPath)) {
      return {
        valid: false,
        error: `${USE_PI_AUTH_ENV} is set but no pi credentials were found at ${authPath}. Authenticate with pi first.`,
      };
    }
    return { valid: true };
  }

  // 2. The selected provider must have a credential: an API key, or for Anthropic a complete
  //    federation configuration whose identity token file is where it says. A key wins over
  //    federation, as in pi, so the federation variables are only examined once no key is set.
  const apiKeyConfigured =
    (isCuratedProvider(spec.providerId) && hasNamedCredential(spec.providerId)) ||
    Boolean(process.env[GENERIC_API_KEY_ENV]);
  const federationAttempted = spec.providerId === 'anthropic' && setFederationVars().length > 0;

  if (!apiKeyConfigured && federationAttempted) {
    const problem = describeFederationProblem();
    if (problem !== undefined) {
      return { valid: false, error: problem };
    }
  } else if (!hasCredential(spec.providerId)) {
    return { valid: false, error: describeMissingCredential(spec.providerId) };
  }

  // A complete federation configuration beside an API key is not an error: the key is used and
  // the federation variables never reach the worker. It does look like an operator meant both,
  // so the run says which one it went with.
  let warning: string | undefined;
  if (apiKeyConfigured && spec.providerId === 'anthropic' && hasCompleteFederationConfig()) {
    const setKeyNames = [
      ...PROVIDER_API_KEY_ENV.anthropic.filter((name) => Boolean(process.env[name])),
      ...(process.env[GENERIC_API_KEY_ENV] ? [GENERIC_API_KEY_ENV] : []),
    ];
    warning = [
      'An Anthropic API key is set, so it is used and the workload identity federation variables are ignored.',
      `To authenticate by federation instead, unset ${setKeyNames.join(' and ')}.`,
    ].join('\n');
  }

  // 3. Exactly one provider may be configured. Several complete credentials make
  //    the scan's provider depend on SHANNON_AI_MODEL alone, which is too easy to
  //    misread as "both are in play" and too easy to redirect by editing one line.
  const configured = configuredProviders();
  if (configured.length > 1) {
    const setKeys = (id: CuratedProviderId): string[] =>
      PROVIDER_API_KEY_ENV[id].filter((name) => Boolean(process.env[name]));
    const list = configured.map((id) => `${id} (${setKeys(id).join(', ')})`).join(' and ');
    const others = configured.filter((id) => id !== spec.providerId);
    const extraVars = others.flatMap(setKeys);

    const dropHint =
      getMode() === 'local'
        ? 'remove them from .env or unset them in your shell:'
        : "unset them in your shell, or reconfigure with 'npx @keygraph/shannon setup':";

    const lines = [`Credentials for more than one provider are set: ${list}.`];
    if (extraVars.length > 0) {
      lines.push(
        `Shannon runs one provider per scan, selected by SHANNON_AI_MODEL ("${spec.providerId}:...").`,
        `Keep ${spec.providerId} and drop the rest — ${dropHint}`,
        `  unset ${extraVars.join(' ')}`,
      );
    }
    return { valid: false, error: lines.join('\n') };
  }

  return { valid: true, ...(warning !== undefined && { warning }) };
}
