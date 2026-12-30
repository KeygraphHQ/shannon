import type { Authentication, Credentials } from '../types/index.js';
import { loadModule } from './agent-common.js';

export function hasCredentials(credentials: Credentials | Credentials[] | null | undefined): boolean {
  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  return items.length > 0;
}

export function hasTotpCredentials(credentials: Credentials | Credentials[] | null | undefined): boolean {
  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  return items.some((item) => item?.totp_secret);
}

const TOTP_TOOL_LINE: string =
  '- **generate-totp** — Generate 6-digit TOTP codes for 2FA. Usage: `generate-totp --secret <BASE32_SECRET>`. Returns: `{"status":"success","totpCode":"123456","expiresIn":17}`.\n';

/** The prompts' generate-totp tool entry, offered only when an account has a TOTP secret. */
export function totpToolLine(totpEnabled: boolean): string {
  return totpEnabled ? TOTP_TOOL_LINE : '';
}

export function formatCredentials(credentials: Credentials | Credentials[] | null | undefined): string {
  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  if (!items.length) return 'No credentials provided.';

  return items
    .map((item) => {
      const flatKeys: string[] = Object.keys(item).filter((k) => k !== 'email_login' && typeof item[k] === 'string');
      const pad: number = flatKeys.length > 0 ? Math.max(...flatKeys.map((k) => k.length)) : 0;
      const lines: string[] = flatKeys.map((k) => {
        const v = item[k] as string;
        if (k === 'totp_secret') {
          return `${k.padEnd(pad)} : ${v} (run: generate-totp --secret ${v})`;
        }
        return `${k.padEnd(pad)} : ${v}`;
      });
      if (item.totp_secret) {
        lines.push(`${'2FA'.padEnd(pad)} : Enabled - run: generate-totp --secret <totp_secret>`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

function loadCredentialModule(
  moduleName: string,
  credentials: Credentials | Credentials[] | null | undefined,
  vars: Record<string, string> = {},
): string {
  const suffix: string = hasCredentials(credentials) ? 'provided' : 'none';
  const allVars: Record<string, string> = { credentials: formatCredentials(credentials), ...vars };
  return loadModule(`${moduleName}-${suffix}`, allVars);
}

export function buildReconCredentialsSection(credentials: Credentials | Credentials[] | null | undefined): string {
  return loadCredentialModule('recon-credentials', credentials, {
    credentialLabelMapping: buildCredentialLabelsSection(credentials),
  });
}

export function buildReconCredentialsConstraint(credentials: Credentials | Credentials[] | null | undefined): string {
  return hasCredentials(credentials)
    ? '- No Skipping: You must test all provided credentials.'
    : '- Credential Discovery: If you create an account, include the credentials in the discovered_credentials field of your structured output.';
}

export function buildReconCredentialsSelfCheck(credentials: Credentials | Credentials[] | null | undefined): string {
  return hasCredentials(credentials)
    ? '- Did I compare all provided credentials?'
    : '- Did I attempt account registration and include any created credentials in discovered_credentials?';
}

export function buildExploreCredentialsSection(credentials: Credentials | Credentials[] | null | undefined): string {
  return loadCredentialModule('explore-credentials', credentials);
}

export function buildVerificationCredentialsSection(
  credentials: Credentials | Credentials[] | null | undefined,
): string {
  if (!hasCredentials(credentials)) {
    return '- **Credentials:** None provided. Test unauthenticated attack surface. If the context field includes discovered credentials, use those.';
  }
  const formatted: string = formatCredentials(credentials).replace(/\n/g, ' | ');
  return `- **Credentials:** ${formatted}`;
}

const LOGIN_PLACEHOLDER_PATTERN = /\$(\w+)/g;

function totpValue(secret: string | undefined): string | undefined {
  if (!secret) return undefined;
  return `${secret} (run: generate-totp --secret ${secret})`;
}

/** Placeholders: $username, $password, $totp, $email_address, $email_password, $email_totp. */
function resolveLoginPlaceholder(name: string, cred: Credentials): string | undefined {
  const emailLogin = cred.email_login;
  const values: Readonly<Record<string, string | undefined>> = {
    username: typeof cred.username === 'string' ? cred.username : undefined,
    password: typeof cred.password === 'string' ? cred.password : undefined,
    totp: totpValue(typeof cred.totp_secret === 'string' ? cred.totp_secret : undefined),
    email_address: emailLogin?.address,
    email_password: emailLogin?.password,
    email_totp: totpValue(emailLogin?.totp_secret),
  };
  return Object.hasOwn(values, name) ? values[name] : undefined;
}

/** A placeholder with no value stays as written, so the step is kept and the agent can report it. */
export function buildLoginInstructions(
  authentication: Authentication | null | undefined,
  credentials: Credentials | Credentials[] | null | undefined,
): string {
  if (!authentication) return '';

  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  if (!items.length) return '';

  const flow: string[] = authentication.login_flow || [];
  const successCondition: string = authentication.success_condition || '';

  const credentialFlows: string = items
    .map((cred, idx) => {
      const roleLabel: string = cred.role || `credential ${idx + 1}`;
      const identifier: string = cred.email || cred.username || roleLabel;

      const steps: string = flow
        .map((step) =>
          step.replace(
            LOGIN_PLACEHOLDER_PATTERN,
            (match: string, name: string) => resolveLoginPlaceholder(name, cred) ?? match,
          ),
        )
        .map((step, i) => `   ${i + 1}. ${step}`)
        .join('\n');

      return `### Login as: ${identifier} (${roleLabel})\n${steps}`;
    })
    .join('\n\n');

  return loadModule('login-instructions', { credentialFlows, successCondition });
}

/**
 * Find the credential object that matches a dispatched credential label.
 * Uses credentialLabel() to compare, reusing the same label derivation logic.
 */
export function resolveCredentialByLabel(
  credentials: Credentials | Credentials[] | null | undefined,
  label: string,
): Credentials | undefined {
  if (!credentials || !label) return undefined;
  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  const labels = computeCredentialLabels(items);
  return items.find((_, idx) => labels[idx] === label);
}

/**
 * Build a human-readable identity string from a credential, using whatever identifying fields are available.
 * Works universally — uses email, username, role, or whatever the config provides.
 */
export function describeCredentialIdentity(credential: Credentials | undefined, label?: string): string {
  if (!credential) {
    return label === 'unauthenticated' ? 'unauthenticated (no login)' : (label ?? 'unknown');
  }
  const parts: string[] = [];
  if (credential.email) parts.push(credential.email);
  if (credential.username && credential.username !== credential.email) parts.push(credential.username);
  if (credential.role) parts.push(`(role: ${credential.role})`);
  return parts.length > 0 ? parts.join(' ') : (label ?? 'unknown');
}

/** Derive a canonical label from a credential object for use as a session profile key. */
export function credentialLabel(credential: Credentials, index: number): string {
  if (credential.email) {
    return credential.email.toLowerCase().replace(/[@.]/g, '-');
  }
  if (credential.username) {
    return credential.username.toLowerCase().replace(/[^a-z0-9]/g, '-');
  }
  if (credential.role) {
    return credential.role.toLowerCase().replace(/[^a-z0-9]/g, '-');
  }
  return `credential-${index}`;
}

/** Returns an array of unique canonical labels for the given credentials. */
export function computeCredentialLabels(credentials: Credentials | Credentials[] | null | undefined): string[] {
  if (!hasCredentials(credentials)) return [];

  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  const labels: string[] = items.map((cred, i) => credentialLabel(cred, i));

  const used = new Set<string>();
  return labels.map((base) => {
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    let suffix = 2;
    let candidate = `${base}-${suffix}`;
    while (used.has(candidate)) {
      suffix++;
      candidate = `${base}-${suffix}`;
    }
    used.add(candidate);
    return candidate;
  });
}

/** Returns prompt text mapping each credential's display info to its canonical label. */
export function buildCredentialLabelsSection(credentials: Credentials | Credentials[] | null | undefined): string {
  if (!hasCredentials(credentials)) return '';

  const items: Credentials[] = (Array.isArray(credentials) ? credentials : [credentials]).filter(
    (c): c is Credentials => c != null,
  );
  const labels = computeCredentialLabels(credentials);

  const lines = items.map((cred, i) => {
    const display = cred.email || cred.username || cred.role || `credential ${i}`;
    return `- ${display} → credentialLabel: "${labels[i]}"`;
  });

  return `When dispatching login scouts, use these credentialLabel values:\n${lines.join('\n')}`;
}

export function hasCustomAuthentication(authentication: Authentication | null | undefined): boolean {
  return authentication != null;
}

export function buildScopeExceptionStrings(authentication: Authentication | null | undefined): {
  ssoException: string;
  ssoExceptionNote: string;
} {
  if (!hasCustomAuthentication(authentication)) {
    return { ssoException: '', ssoExceptionNote: '' };
  }
  return {
    ssoException:
      "  **EXCEPTION — SSO Login:** When following login instructions that specify an SSO provider, you ARE authorized to interact with the provider's login page during authentication ONLY. After redirect back to the application, this exception ends.\n",
    ssoExceptionNote: ', except the SSO login flow described in your login instructions',
  };
}
