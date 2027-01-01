import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasExportedCredentials, validateCredentials } from './env.ts';

test('blank credentials are treated as unset', () => {
  process.env.ANTHROPIC_API_KEY = '   ';
  delete process.env.SHANNON_AI_API_KEY;
  delete process.env.SHANNON_AI_MODEL;
  assert.equal(hasExportedCredentials(), false);
  assert.equal(validateCredentials().valid, false);
});
