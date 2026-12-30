#!/usr/bin/env node

/**
 * generate-totp CLI
 *
 * Generates 6-digit TOTP codes for 2FA authentication during pentesting.
 *
 * Usage:
 *   generate-totp --secret JBSWY3DPEHPK3PXP
 *
 * Output (JSON to stdout):
 *   { "status": "success", "totpCode": "123456", "expiresIn": 17 }
 *   { "status": "error", "message": "...", "retryable": false }
 */

import { createHmac } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(encoded: string): Buffer {
  const cleanInput = encoded.toUpperCase().replace(/[=\s]/g, '');

  if (cleanInput.length === 0) {
    throw new Error('TOTP secret is empty after cleaning');
  }

  for (const char of cleanInput) {
    if (!BASE32_ALPHABET.includes(char)) {
      throw new Error(`Invalid base32 character: ${char}`);
    }
  }

  const output: number[] = [];
  let bits = 0;
  let value = 0;

  for (const char of cleanInput) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      throw new Error(`Invalid base32 character: ${char}`);
    }
    value = (value << 5) | index;
    bits += 5;

    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(output);
}

function generateTOTP(secret: string): { totpCode: string; expiresIn: number } {
  const key = base32Decode(secret);
  const timeStep = 30;
  const counter = Math.floor(Date.now() / 1000 / timeStep);

  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const hmac = createHmac('sha1', key);
  hmac.update(counterBuffer);
  const hash = hmac.digest();

  const offset = hash[hash.length - 1]! & 0x0f;
  const code =
    ((hash[offset]! & 0x7f) << 24) |
    ((hash[offset + 1]! & 0xff) << 16) |
    ((hash[offset + 2]! & 0xff) << 8) |
    (hash[offset + 3]! & 0xff);

  const totpCode = (code % 1000000).toString().padStart(6, '0');
  const expiresIn = timeStep - (Math.floor(Date.now() / 1000) % timeStep);

  return { totpCode, expiresIn };
}

function parseSecret(argv: string[]): string {
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--secret' && argv[i + 1]) {
      return argv[i + 1]!;
    }
  }
  return '';
}

const HELP = `generate-totp — generate a 6-digit TOTP code from a Base32 secret

Usage:
  generate-totp --secret <BASE32_SECRET>

Example:
  generate-totp --secret JBSWY3DPEHPK3PXP

Output: JSON to stdout, e.g. {"status":"success","totpCode":"123456","expiresIn":17}`;

function main(): void {
  if (process.argv[2] === '--help' || process.argv[2] === '-h') {
    console.log(HELP);
    return;
  }

  const secret = parseSecret(process.argv);

  if (!secret) {
    console.log(
      JSON.stringify({
        status: 'error',
        message: 'Missing required --secret argument',
        retryable: false,
      }),
    );
    process.exit(1);
  }

  if (!/^[A-Z2-7]+$/i.test(secret)) {
    console.log(
      JSON.stringify({
        status: 'error',
        message: 'Secret must be base32-encoded (characters A-Z and 2-7)',
        retryable: false,
      }),
    );
    process.exit(1);
  }

  try {
    const { totpCode, expiresIn } = generateTOTP(secret);
    console.log(JSON.stringify({ status: 'success', totpCode, expiresIn }));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.log(
      JSON.stringify({
        status: 'error',
        message: `TOTP generation failed: ${msg}`,
        retryable: false,
      }),
    );
    process.exit(1);
  }
}

main();
