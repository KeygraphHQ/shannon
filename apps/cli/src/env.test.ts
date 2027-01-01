/**
 * Credential validation and env forwarding for Anthropic workload identity federation.
 *
 * Each test sets the environment it needs and restores the real one afterwards, so the
 * process's own credentials never leak into a result and one test never colours the next.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  buildEnvFlags,
  hasExportedCredentials,
  IDENTITY_TOKEN_CONTAINER_PATH,
  usesAnthropicFederation,
  validateCredentials,
} from './env.js';
import { setMode } from './mode.js';

/** Every variable the functions under test read, saved once and put back after each test. */
const MANAGED_VARS = [
  'SHANNON_AI_MODEL',
  'SHANNON_AI_API_KEY',
  'SHANNON_AI_BASE_URL',
  'SHANNON_DEBUG_PROVIDER_ERRORS',
  'SHANNON_MAX_CONCURRENCY',
  'SHANNON_AGENT_TIMEOUT_HOURS',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'ANTHROPIC_SERVICE_ACCOUNT_ID',
  'ANTHROPIC_WORKSPACE_ID',
  'SHANNON_USE_PI_AUTH',
] as const;

const saved = new Map<string, string | undefined>(MANAGED_VARS.map((name) => [name, process.env[name]]));

/** Run `body` with exactly the environment `env` describes: managed variables cleared, then these set. */
function withEnv(env: Record<string, string | undefined>, body: () => void): void {
  for (const name of MANAGED_VARS) delete process.env[name];
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) process.env[name] = value;
  }
  try {
    body();
  } finally {
    for (const name of MANAGED_VARS) {
      const original = saved.get(name);
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
  }
}

/** A directory holding a real identity token file, so the mount source exists as it would on a host. */
const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shannon-wif-'));
const tokenFile = path.join(tokenDir, 'identity.jwt');
fs.writeFileSync(tokenFile, 'eyJhbGciOiJSUzI1NiJ9.test');

after(() => {
  fs.rmSync(tokenDir, { recursive: true, force: true });
});

const COMPLETE = {
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
  ANTHROPIC_ORGANIZATION_ID: 'org-test',
  ANTHROPIC_IDENTITY_TOKEN_FILE: tokenFile,
};

test('a complete federation configuration is a credential on its own', () => {
  withEnv(COMPLETE, () => {
    const result = validateCredentials();
    assert.equal(result.valid, true);
    assert.equal(result.error, undefined);
    assert.equal(result.warning, undefined);
    assert.equal(hasExportedCredentials(), true);
    assert.equal(usesAnthropicFederation(), true);
  });
});

test('the optional federation variables are not required', () => {
  withEnv({ ...COMPLETE, ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test', ANTHROPIC_WORKSPACE_ID: 'wrkspc_test' }, () => {
    assert.equal(validateCredentials().valid, true);
  });
  withEnv(COMPLETE, () => {
    assert.equal(validateCredentials().valid, true);
  });
});

test('a federation configuration works for an explicitly selected Anthropic model', () => {
  withEnv({ ...COMPLETE, SHANNON_AI_MODEL: 'anthropic:claude-opus-5' }, () => {
    assert.equal(validateCredentials().valid, true);
  });
});

test('a blank required variable counts as unset', () => {
  withEnv({ ...COMPLETE, ANTHROPIC_ORGANIZATION_ID: '   ' }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /ANTHROPIC_ORGANIZATION_ID is not set/);
  });
});

test('a partly configured federation is rejected, and the missing variables are named', () => {
  withEnv({ ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test', ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test' }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /only partly configured/);
    assert.match(result.error ?? '', /ANTHROPIC_ORGANIZATION_ID, ANTHROPIC_IDENTITY_TOKEN_FILE are not set/);
    assert.match(
      result.error ?? '',
      /Set all three of ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_IDENTITY_TOKEN_FILE/,
    );
    assert.doesNotMatch(result.error ?? '', /ANTHROPIC_SERVICE_ACCOUNT_ID/);
  });
});

test('a complete configuration whose token file is missing is rejected', () => {
  withEnv({ ...COMPLETE, ANTHROPIC_IDENTITY_TOKEN_FILE: path.join(tokenDir, 'absent.jwt') }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, false);
    assert.match(result.error ?? '', /ANTHROPIC_IDENTITY_TOKEN_FILE names no file that exists \(".*absent\.jwt"\)/);
  });
});

test('an API key wins over federation: valid, with a warning that names the key', () => {
  withEnv({ ...COMPLETE, ANTHROPIC_API_KEY: 'sk-ant-test' }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, true);
    assert.equal(result.error, undefined);
    assert.match(result.warning ?? '', /An Anthropic API key is set, so it is used/);
    assert.match(result.warning ?? '', /unset ANTHROPIC_API_KEY/);
    assert.equal(usesAnthropicFederation(), false);
    assert.equal(hasExportedCredentials(), true);
  });
});

test('the warning names the generic key when that is the one set', () => {
  withEnv({ ...COMPLETE, SHANNON_AI_API_KEY: 'sk-generic' }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, true);
    assert.match(result.warning ?? '', /unset SHANNON_AI_API_KEY/);
  });
});

test('a partly configured federation beside an API key is neither an error nor a warning', () => {
  withEnv({ ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test', ANTHROPIC_API_KEY: 'sk-ant-test' }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, true);
    assert.equal(result.warning, undefined);
  });
});

test('federation for Anthropic and a key for another provider is not an ambiguity', () => {
  withEnv({ ...COMPLETE, OPENAI_API_KEY: 'sk-test' }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, true);
    assert.equal(result.error, undefined);
  });
});

test('with no credential at all, the error for Anthropic names federation as an option', () => {
  setMode('local');
  try {
    withEnv({ SHANNON_AI_MODEL: 'anthropic:claude-opus-5' }, () => {
      const result = validateCredentials();
      assert.equal(result.valid, false);
      assert.match(result.error ?? '', /No credentials found for provider "anthropic"/);
      assert.match(
        result.error ?? '',
        /Or set ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_IDENTITY_TOKEN_FILE/,
      );
      assert.equal(hasExportedCredentials(), false);
    });
  } finally {
    setMode('npx');
  }
});

test('federation variables never stand in for another provider', () => {
  withEnv({ ...COMPLETE, SHANNON_AI_MODEL: 'openai:gpt-6-sol' }, () => {
    const result = validateCredentials();
    assert.equal(result.valid, false);
    assert.equal(usesAnthropicFederation(), false);
  });
});

test('env flags forward the federation ids by name and the token file by its container path', () => {
  withEnv(
    {
      ...COMPLETE,
      ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test',
      ANTHROPIC_WORKSPACE_ID: 'wrkspc_test',
    },
    () => {
      const flags = buildEnvFlags();
      const pairs = new Map<string, string>();
      for (let i = 0; i < flags.length; i += 2) {
        assert.equal(flags[i], '-e', 'every flag is an -e pair');
        const [name, ...rest] = (flags[i + 1] as string).split('=');
        pairs.set(name as string, rest.join('='));
      }

      assert.deepEqual(
        Object.fromEntries(pairs),
        {
          TEMPORAL_ADDRESS: 'shannon-temporal:7233',
          ANTHROPIC_FEDERATION_RULE_ID: '',
          ANTHROPIC_ORGANIZATION_ID: '',
          ANTHROPIC_SERVICE_ACCOUNT_ID: '',
          ANTHROPIC_WORKSPACE_ID: '',
          ANTHROPIC_IDENTITY_TOKEN_FILE: IDENTITY_TOKEN_CONTAINER_PATH,
        },
        'ids are passed by name (empty value) and only the token path is written out',
      );
      assert.equal(flags.includes(tokenFile), false, 'the host path is never on the docker argv');
    },
  );
});

test('env flags carry no federation variables once an API key is set', () => {
  withEnv({ ...COMPLETE, ANTHROPIC_API_KEY: 'sk-ant-test' }, () => {
    const flags = buildEnvFlags();
    assert.equal(flags.includes('ANTHROPIC_API_KEY'), true);
    for (const name of ['ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID']) {
      assert.equal(flags.includes(name), false, `${name} is not forwarded beside a key`);
    }
    assert.equal(
      flags.some((flag) => flag.startsWith('ANTHROPIC_IDENTITY_TOKEN_FILE=')),
      false,
    );
  });
});

test('env flags carry no federation variables for another provider', () => {
  withEnv({ ...COMPLETE, SHANNON_AI_MODEL: 'openai:gpt-6-sol', OPENAI_API_KEY: 'sk-test' }, () => {
    const flags = buildEnvFlags();
    assert.equal(flags.includes('OPENAI_API_KEY'), true);
    assert.equal(
      flags.some((flag) => flag.startsWith('ANTHROPIC_')),
      false,
    );
  });
});
