#!/usr/bin/env node

/**
 * crack-jwt CLI
 *
 * Attempts to crack a JWT signing secret by trying common secrets from a wordlist.
 * Only works for HMAC-based algorithms (HS256, HS384, HS512).
 *
 * Usage:
 *   crack-jwt --token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.rg2...
 *
 * Output (JSON to stdout):
 *   { "status": "success", "found": true, "secret": "...", "algorithm": "HS256", "attempts": 42, "total": 103979 }
 *   { "status": "success", "found": false, "algorithm": "HS256", "attempts": 103979, "total": 103979 }
 *   { "status": "error", "message": "...", "retryable": false }
 */

import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname: string = dirname(fileURLToPath(import.meta.url));

const ALGORITHM_MAP: Record<string, string> = {
  HS256: 'sha256',
  HS384: 'sha384',
  HS512: 'sha512',
};

let cachedSecrets: string[] | null = null;

function loadSecrets(): string[] {
  if (!cachedSecrets) {
    const wordlistPath = resolve(__dirname, '..', '..', 'resources', 'jwt-secrets.txt');
    const raw = readFileSync(wordlistPath, 'utf-8');
    cachedSecrets = raw
      .split('\n')
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line.length > 0);
  }
  return cachedSecrets;
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const HELP = `crack-jwt — attempt to crack a JWT signing secret using a wordlist

Usage:
  crack-jwt --token <JWT>

Example:
  crack-jwt --token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.rg2...

Only works for HMAC algorithms (HS256, HS384, HS512).
Output: JSON to stdout with status "success" or "error".`;

function parseToken(argv: string[]): string {
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--token' && argv[i + 1]) {
      return argv[i + 1]!;
    }
  }
  return '';
}

function main(): void {
  if (process.argv[2] === '--help' || process.argv[2] === '-h') {
    console.log(HELP);
    return;
  }

  try {
    const token = parseToken(process.argv);

    if (!token) {
      console.log(
        JSON.stringify({
          status: 'error',
          message: 'Missing required --token argument',
          retryable: false,
        }),
      );
      process.exit(1);
    }

    const parts = token.split('.');
    if (parts.length !== 3) {
      console.log(
        JSON.stringify({
          status: 'error',
          message: 'Invalid JWT format — expected 3 dot-separated segments',
          retryable: false,
        }),
      );
      process.exit(1);
    }

    const [headerB64, payloadB64, signatureB64] = parts;

    let header: { alg?: string };
    try {
      const headerJson = Buffer.from(headerB64!, 'base64url').toString('utf-8');
      header = JSON.parse(headerJson);
    } catch {
      console.log(
        JSON.stringify({
          status: 'error',
          message: 'Invalid JWT header — could not parse as JSON',
          retryable: false,
        }),
      );
      process.exit(1);
    }

    const alg = header.alg;
    if (!alg) {
      console.log(
        JSON.stringify({
          status: 'error',
          message: 'JWT header missing "alg" field',
          retryable: false,
        }),
      );
      process.exit(1);
    }

    const hashAlg = ALGORITHM_MAP[alg];
    if (!hashAlg) {
      console.log(
        JSON.stringify({
          status: 'error',
          message: `Algorithm ${alg} is asymmetric — not crackable with a shared secret wordlist`,
          retryable: false,
        }),
      );
      process.exit(1);
    }

    const signingInput = `${headerB64}.${payloadB64}`;
    const secrets = loadSecrets();

    for (let i = 0; i < secrets.length; i++) {
      const secret = secrets[i]!;
      const hmac = createHmac(hashAlg, secret);
      hmac.update(signingInput);
      const computed = base64UrlEncode(hmac.digest());

      if (computed === signatureB64) {
        console.log(
          JSON.stringify({
            status: 'success',
            found: true,
            secret,
            algorithm: alg,
            attempts: i + 1,
            total: secrets.length,
          }),
        );
        return;
      }
    }

    console.log(
      JSON.stringify({
        status: 'success',
        found: false,
        algorithm: alg,
        attempts: secrets.length,
        total: secrets.length,
      }),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({ status: 'error', message: msg, retryable: false }));
    process.exit(1);
  }
}

main();
