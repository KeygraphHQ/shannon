import { createHmac } from 'node:crypto';

const BASE32_ALPHABET: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(encoded: string): Buffer {
  const normalized: string = encoded.toUpperCase().replace(/[=\s]/g, '');

  for (const char of normalized) {
    if (!BASE32_ALPHABET.includes(char)) {
      throw new Error(`Invalid Base32 character: ${char}`);
    }
  }

  const bits: number[] = [];
  for (const char of normalized) {
    const val: number = BASE32_ALPHABET.indexOf(char);
    bits.push(...val.toString(2).padStart(5, '0').split('').map(Number));
  }

  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(Number.parseInt(bits.slice(i, i + 8).join(''), 2));
  }

  return Buffer.from(bytes);
}

export function generateTOTP(
  secret: string,
  timestampMs: number = Date.now(),
): { totpCode: string; timestamp: number; expiresIn: number } {
  const secretBuffer: Buffer = base32Decode(secret);
  const timeStep: number = 30;
  const timestampSec: number = Math.floor(timestampMs / 1000);
  const counter: number = Math.floor(timestampSec / timeStep);

  const counterBuffer: Buffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const hmac = createHmac('sha1', secretBuffer);
  hmac.update(counterBuffer);
  const hash: Buffer = hmac.digest();

  const offset: number = hash[hash.length - 1]! & 0x0f;
  const code: number =
    (((hash[offset]! & 0x7f) << 24) |
      ((hash[offset + 1]! & 0xff) << 16) |
      ((hash[offset + 2]! & 0xff) << 8) |
      (hash[offset + 3]! & 0xff)) %
    1000000;

  const totpCode: string = code.toString().padStart(6, '0');
  const expiresIn: number = timeStep - (timestampSec % timeStep);

  return { totpCode, timestamp: timestampSec, expiresIn };
}
