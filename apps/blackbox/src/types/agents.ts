import type { ModifiedAsset } from './memory.js';

export type AgentName = 'recon' | 'strategy' | 'strategy-init' | 'verification' | 'explore' | 'reporter' | 'unknown';

export interface AgentMetrics {
  cost_usd?: number;
  duration_ms?: number;
  num_turns?: number;
}

export interface RunMetricsEntry extends AgentMetrics {
  agent: string;
}

export interface HypothesisDispatch {
  type: 'verification' | 'explore';
  target: string;
  description: string;
  context?: string;
  category?: string;
}

export interface HypothesisSelection {
  id: string;
  action: 'verify' | 'explore';
  context: string;
  /** Credential label for browser profile routing. Optional on the TS type because
   *  the field is absent when no credentials are configured. */
  credential?: string | undefined;
}

export interface Termination {
  reason: string;
}

// Recon output sub-types

export interface CredentialResult {
  identifier: string;
  status: 'success' | 'failed';
  role_observed?: string;
  failure_reason?: string;
}

export interface DiscoveredCredential {
  email: string;
  password: string;
  role?: string;
  source?: string;
}

export interface FeatureWorkflow {
  name: string;
  path: string;
  steps: string;
  inputs?: string;
  related_entities?: string;
}

export interface UnusualBehavior {
  title: string;
  location: string;
  observation: string;
  why_notable: string;
}

export interface DiscoveredUser {
  username: string;
  role?: string;
}

export interface ReconAssets {
  discovered_users?: DiscoveredUser[];
  discovered_endpoints?: string[];
  tech_stack?: string[];
}

export type ReconStatus = 'completed' | 'app_unreachable';
export type AuthStatus = 'success' | 'partial' | 'all_failed' | 'not_applicable';

export interface ReconOutput {
  status: ReconStatus;
  error_details?: string;
  auth_status: AuthStatus;
  auth_failure_details?: string;
  credential_results?: CredentialResult[];
  discovered_credentials: DiscoveredCredential[];
  application_overview: string;
  authentication_summary: string;
  feature_workflows: FeatureWorkflow[];
  unusual_behaviors: UnusualBehavior[];
  assets: ReconAssets;
  unexplored_areas: string[];
}

export interface ScoutOutput {
  feature_workflows?: FeatureWorkflow[];
  unusual_behaviors?: UnusualBehavior[];
  useful_data?: string[];
  modified_assets?: ModifiedAsset[];
  blockers?: string[];
  additional_findings?: string;
}

export interface ReconData {
  openapi: string;
  reconOutput: ReconOutput;
  whatweb: string;
}

export interface StrategyInitResult {
  selection: HypothesisSelection | null;
  termination: Termination | null;
  metrics: AgentMetrics | null;
}

export interface StrategyUpdateResult {
  selection: HypothesisSelection | null;
  termination: Termination | null;
  metrics: AgentMetrics | null;
}

export interface DispatchResult {
  lastResultSummary: string | null;
  skipped: boolean;
}
