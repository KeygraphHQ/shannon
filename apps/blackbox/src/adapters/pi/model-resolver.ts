/**
 * Model selection and resolution for the pi harness (standalone / direct-provider).
 *
 * One model runs the entire blackbox pipeline. It is named by a single environment variable:
 *
 *   SHANNON_AI_MODEL=<provider>:<model-id>
 *
 * The provider half decides the endpoint, the credential, and the API dialect; the model half is
 * passed to pi's registry as-is. The separator is the *first* colon, because model ids routinely
 * carry colons of their own (Bedrock: `amazon-bedrock:us.anthropic.claude-...-v1:0`).
 *
 * Resolution returns a pi `Model` plus the `ModelRuntime` that owns its auth, built over an
 * in-memory credential store primed from the environment. The catalogue is refreshed over the
 * network at start, so a freshly released model resolves on its own; an optional `--models-config`
 * file mounted at `/app/models.json` overlays the catalogue for self-hosted or router models. The
 * host's pi login (`auth.json`) is used instead of an API key when it is mounted.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Api, Credential, CredentialInfo, CredentialStore, Model } from '@earendil-works/pi-ai';
import { getAgentDir, ModelRuntime } from '@earendil-works/pi-coding-agent';

/** Fixed path a `--models-config` file is mounted at by the CLI; absent when none was supplied. */
const MODELS_CONFIG_PATH = '/app/models.json';

/** Model used when SHANNON_AI_MODEL is unset. */
const DEFAULT_MODEL_SPEC = 'anthropic:claude-sonnet-4-6';

/** Browsable pi model catalogue — the source of valid `<provider>:<model-id>` ids. */
const PI_CATALOG_URL = 'https://pi.dev/models';

/** pi-ai providers Shannon curates with their own credential variables, in precedence order. */
const PROVIDER_API_KEY_ENV: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  xai: ['XAI_API_KEY'],
  'amazon-bedrock': ['AWS_BEARER_TOKEN_BEDROCK'],
};

/** Generic API key, honoured for any provider Shannon does not curate (Bedrock excepted). */
const GENERIC_API_KEY_ENV = 'SHANNON_AI_API_KEY';

export interface ModelSpec {
  providerId: string;
  modelId: string;
}

/**
 * Parse a `<provider>:<model-id>` spec. Splits on the first colon only, so colons inside a model id
 * survive. The provider id is passed through as given — pi's registry validates it later — so this
 * throws only on a malformed spec.
 */
export function parseModelSpec(spec: string): ModelSpec {
  const trimmed = spec.trim();
  const separator = trimmed.indexOf(':');
  if (separator === -1) {
    throw new Error(
      `SHANNON_AI_MODEL must be "<provider>:<model-id>", got "${trimmed}". Example: ${DEFAULT_MODEL_SPEC}`,
    );
  }

  const providerId = trimmed.slice(0, separator).trim();
  const modelId = trimmed.slice(separator + 1).trim();

  if (!providerId || !modelId) {
    throw new Error(
      `SHANNON_AI_MODEL must be "<provider>:<model-id>", got "${trimmed}". Example: ${DEFAULT_MODEL_SPEC}`,
    );
  }

  return { providerId, modelId };
}

/** Resolve the run's model spec from SHANNON_AI_MODEL, falling back to the default. */
export function resolveModelSpec(): ModelSpec {
  return parseModelSpec(process.env.SHANNON_AI_MODEL || DEFAULT_MODEL_SPEC);
}

export interface ProviderCredentials {
  /** Endpoint override, applied whatever the provider (proxies, gateways). */
  baseUrl?: string;
  /** Runtime API key primed into the ModelRuntime's credential store. */
  apiKey?: string;
}

/**
 * Collect the API key and optional endpoint override for a provider. A curated provider's own
 * variables win, then the generic SHANNON_AI_API_KEY. Bedrock is excluded — it authenticates
 * through its AWS_ variables, which pi reads directly.
 */
export function resolveProviderCredentials(providerId: string): ProviderCredentials {
  const credentials: ProviderCredentials = {};

  const namedVars = PROVIDER_API_KEY_ENV[providerId] ?? [];
  for (const name of namedVars) {
    const value = process.env[name];
    if (value) {
      credentials.apiKey = value;
      break;
    }
  }
  if (!credentials.apiKey && providerId !== 'amazon-bedrock' && process.env[GENERIC_API_KEY_ENV]) {
    credentials.apiKey = process.env[GENERIC_API_KEY_ENV];
  }
  if (process.env.SHANNON_AI_BASE_URL) credentials.baseUrl = process.env.SHANNON_AI_BASE_URL;

  return credentials;
}

/**
 * In-memory credential store scoped to one pi runtime. pi ships the `CredentialStore` interface but
 * no in-memory implementation (its own store reads `auth.json` from disk), which a worker running on
 * ephemeral env-var credentials must not depend on.
 */
class RuntimeCredentialStore implements CredentialStore {
  private readonly credentials = new Map<string, Credential>();

  constructor(providerId: string, apiKey: string | undefined) {
    if (apiKey) {
      this.credentials.set(providerId, { type: 'api_key', key: apiKey });
    }
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return this.credentials.get(providerId);
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return [...this.credentials].map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const next = await fn(this.credentials.get(providerId));
    if (next !== undefined) {
      this.credentials.set(providerId, next);
    }
    return this.credentials.get(providerId);
  }

  async delete(providerId: string): Promise<void> {
    this.credentials.delete(providerId);
  }
}

/** The file pi reads credentials from: the agent dir's auth.json. */
function piAuthPath(): string {
  return path.join(getAgentDir(), 'auth.json');
}

/** Whether the host's pi credentials are mounted (auth.json present in the agent dir). */
export function piAuthPresent(): boolean {
  return existsSync(piAuthPath());
}

/** Path of the mounted pi model config, or undefined when the scan supplied none. */
export function modelsConfigPath(): string | undefined {
  return existsSync(MODELS_CONFIG_PATH) ? MODELS_CONFIG_PATH : undefined;
}

/** Where pi persists remote model catalogues; pinned to the writable agent dir. */
function modelsStorePath(): string {
  return path.join(getAgentDir(), 'models-store.json');
}

/**
 * Build a ModelRuntime whose only credential is the one supplied. `allowModelNetwork` refreshes the
 * catalogue at start so a freshly released model resolves; the fetch is bounded and falls back to
 * the static catalogue on timeout. `modelsPath` is explicit (null switches models.json off) so a
 * stray file in the shared agent dir cannot feed definitions to a run that did not ask for one. When
 * the host's pi auth.json is mounted, the disk-backed store resolves the credential instead.
 */
export async function createModelRuntime(providerId: string, apiKey: string | undefined): Promise<ModelRuntime> {
  const modelsPath = modelsConfigPath();
  const modelSources = {
    modelsPath: modelsPath ?? null,
    ...(modelsPath ? { modelsStorePath: modelsStorePath() } : {}),
    allowModelNetwork: true,
    modelRefreshTimeoutMs: 10_000,
  };

  if (piAuthPresent()) {
    return ModelRuntime.create({ ...modelSources, authPath: piAuthPath() });
  }
  return ModelRuntime.create({ ...modelSources, credentials: new RuntimeCredentialStore(providerId, apiKey) });
}

/** A model setup the run cannot use: a broken --models-config file, or a model pi does not know. */
export class ModelResolutionError extends Error {
  readonly code: 'model_config_invalid' | 'model_not_found';

  constructor(code: ModelResolutionError['code'], message: string) {
    super(message);
    this.name = 'ModelResolutionError';
    this.code = code;
  }
}

export interface ModelSelection {
  readonly model: Model<Api>;
  readonly modelRuntime: ModelRuntime;
  readonly modelId: string;
  readonly providerId: string;
  readonly credentialSource: 'api-key' | 'pi-auth' | 'ambient';
}

/**
 * Resolve a model against a runtime, returning undefined when the id is unknown. The model must
 * exist in the runtime's registry whether or not an endpoint override is in play — a base URL
 * changes the address and nothing else.
 */
export function resolveModel(
  modelRuntime: ModelRuntime,
  providerId: string,
  modelId: string,
  baseUrl: string | undefined,
): Model<Api> | undefined {
  const found = modelRuntime.getModel(providerId, modelId);
  if (!found) return undefined;

  return baseUrl ? { ...found, baseUrl } : found;
}

/**
 * Resolve SHANNON_AI_MODEL, build a ModelRuntime primed with the provider's credential, and look the
 * model up in it. One model serves the whole pipeline.
 */
export async function resolveModelSelection(): Promise<ModelSelection> {
  const { providerId, modelId } = resolveModelSpec();
  const credentials = resolveProviderCredentials(providerId);

  const mountedPiAuth = piAuthPresent();
  const modelRuntime = await createModelRuntime(providerId, credentials.apiKey);

  // A models file that fails to parse or compose leaves pi with an empty or fallback provider, which
  // would surface below as "model not found" and blame SHANNON_AI_MODEL for the file's fault.
  const configError = modelRuntime.getError();
  if (configError) {
    throw new ModelResolutionError('model_config_invalid', `Model configuration is invalid:\n${configError}`);
  }

  const model = resolveModel(modelRuntime, providerId, modelId, credentials.baseUrl);
  if (!model) {
    throw new ModelResolutionError(
      'model_not_found',
      `Model not found in pi registry: provider="${providerId}" model="${modelId}". Check SHANNON_AI_MODEL — browse valid providers and models at ${PI_CATALOG_URL}. A model the catalogue does not carry can be defined in a model config passed with --models-config.`,
    );
  }

  let credentialSource: ModelSelection['credentialSource'] = 'ambient';
  if (mountedPiAuth) {
    credentialSource = 'pi-auth';
  } else if (credentials.apiKey) {
    credentialSource = 'api-key';
  }

  return { model, modelRuntime, modelId, providerId, credentialSource };
}
