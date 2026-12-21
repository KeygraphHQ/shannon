// Credential redaction patterns ordered most-specific to least-specific.
// Replacements use bracket notation that won't re-match any pattern.

type ReplaceFn = (...args: string[]) => string;

interface RedactionPattern {
  regex: RegExp;
  replacement: string | ReplaceFn;
}

const CREDENTIAL_PATTERNS: RedactionPattern[] = [
  // 1. Authorization: Bearer <token>
  {
    regex: /Authorization:\s*Bearer\s+\S+/gi,
    replacement: 'Authorization: [REDACTED:bearer_token]',
  },
  // 2. Authorization: Basic <base64>
  {
    regex: /Authorization:\s*Basic\s+\S+/gi,
    replacement: 'Authorization: [REDACTED:basic_auth]',
  },
  // 3. API key header (x-api-key: ...)
  {
    regex: /x-api-key:\s*\S+/gi,
    replacement: 'x-api-key: [REDACTED:api_key]',
  },
  // 4. API key query param (api_key=...)
  {
    regex: /api_key=[^&\s]+/gi,
    replacement: 'api_key=[REDACTED:api_key]',
  },
  // 5. sk-style API keys (OpenAI, Stripe, etc.)
  {
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:api_key]',
  },
  // 6. Set-Cookie values (preserve attributes after semicolon)
  {
    regex: /Set-Cookie:\s*([^=]+)=([^;]*)/gi,
    replacement: 'Set-Cookie: $1=[REDACTED:cookie_value]',
  },
  // 7. Cookie header values (negative lookbehind excludes Set-Cookie)
  {
    regex: /(?<!Set-)Cookie:\s*(.+)/gi,
    replacement: (_match: string, cookies: string) => {
      const redacted = cookies.replace(/([^=;\s]+)=([^;]*)/g, '$1=[REDACTED:cookie_value]');
      return `Cookie: ${redacted}`;
    },
  },
  // 8. JWT tokens (three base64url segments separated by dots)
  {
    regex: /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    replacement: '[REDACTED:jwt]',
  },
  // 9. Password in JSON ("password": "...")
  {
    regex: /"password"\s*:\s*"[^"]*"/gi,
    replacement: '"password": "[REDACTED:password]"',
  },
  // 10. Password in form data (password=...)
  {
    regex: /password=[^&\s]+/gi,
    replacement: 'password=[REDACTED:password]',
  },
  // 11. Generic secrets: env-style (SECRET=, TOKEN=, _KEY=)
  {
    regex: /\b([A-Z_]*(?:SECRET|TOKEN|_KEY))=([^\s&]+)/g,
    replacement: '$1=[REDACTED:secret]',
  },
];

/**
 * Applies ordered credential patterns to redact sensitive values.
 * Never throws; returns the original text with a warning marker on failure.
 */
export function redactCredentials(text: string): { text: string; count: number } {
  try {
    let result = text;
    let totalCount = 0;

    for (const { regex, replacement } of CREDENTIAL_PATTERNS) {
      // Reset lastIndex for global regexes reused across calls
      regex.lastIndex = 0;

      const matches = Array.from(result.matchAll(regex));
      if (matches.length === 0) continue;

      if (typeof replacement === 'function') {
        result = result.replace(regex, replacement as (...args: string[]) => string);
      } else {
        result = result.replace(regex, replacement);
      }

      totalCount += matches.length;
    }

    return { text: result, count: totalCount };
  } catch {
    return { text: `[REDACTION_ERROR] ${text}`, count: 0 };
  }
}
