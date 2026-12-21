export interface EmailLogin {
  address: string;
  password: string;
  /** Base32 TOTP secret; a current code is generated with the generate-totp CLI tool. */
  totp_secret?: string;
}

/** From the config's `authentication.credentials`, or discovered during recon when it has none. */
export interface Credentials {
  username?: string;
  email?: string;
  password?: string;
  role?: string;
  /** Base32 TOTP secret; a current code is generated with the generate-totp CLI tool. */
  totp_secret?: string;
  email_login?: EmailLogin;
  [key: string]: string | EmailLogin | undefined;
}

export interface Authentication {
  login_flow: string[];
  success_condition: string;
}

export interface ContextItem {
  summary: string;
  details: string;
}

export interface ReportConfig {
  min_severity?: 'low' | 'medium' | 'high' | 'critical' | undefined;
  min_confidence?: 'low' | 'medium' | 'high' | undefined;
  guidance?: string | undefined;
}

/** Derived from the validated config file. Rules arrive as rendered bullet text. */
export interface ScanConfig {
  credentials?: Credentials | null | undefined;
  authentication?: Authentication | undefined;
  focus?: string | undefined;
  avoid?: string | undefined;
  context?: ContextItem[] | undefined;
  openapi?: string | undefined;
  rules_of_engagement?: string | undefined;
  report?: ReportConfig | undefined;
}

/** An invalid result carries no config, so nothing runs on a partial one. */
export type ValidationResult =
  | { valid: true; config: ScanConfig; errors: []; warnings: string[] }
  | { valid: false; errors: string[]; warnings: string[] };

export interface Models {
  default: string;
  recon: string;
  strategy: string;
  verification: string;
  explore: string;
  reporter: string;
}
