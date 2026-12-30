import type { FailureCode } from '../shared/failure-codes.js';

export type DastErrorType = Extract<
  FailureCode,
  'recon' | 'authentication' | 'auth_login_failed' | 'agent_timeout' | 'agent_output' | 'billing' | 'infrastructure'
>;

export interface AuthLoginFailureContext {
  failurePoint?: string;
  failureDetail?: string;
  loginFlow?: string[];
  successCondition?: string;
  /** What the failed login spent, so the run summary still counts it. */
  spentMetrics?: { cost_usd?: number; duration_ms?: number; num_turns?: number };
}

export class DastError extends Error {
  readonly type: DastErrorType;
  readonly retryable: boolean;
  readonly context?: Record<string, unknown>;

  constructor(type: DastErrorType, message: string, retryable = false, context?: Record<string, unknown>) {
    super(message);
    this.name = 'DastError';
    this.type = type;
    this.retryable = retryable;
    if (context !== undefined) {
      this.context = context;
    }
  }
}

export class ReconError extends DastError {
  constructor(message: string, retryable = false) {
    super('recon', message, retryable);
    this.name = 'ReconError';
  }
}

export class AuthenticationError extends DastError {
  constructor(message: string, retryable = false) {
    super('authentication', message, retryable);
    this.name = 'AuthenticationError';
  }
}

export class InfrastructureError extends DastError {
  constructor(message: string, retryable = true) {
    super('infrastructure', message, retryable);
    this.name = 'InfrastructureError';
  }
}

export class AuthLoginFailedError extends DastError {
  constructor(message: string, context?: AuthLoginFailureContext) {
    super('auth_login_failed', message, false, context as Record<string, unknown>);
    this.name = 'AuthLoginFailedError';
  }
}
