import type { Confidence } from './hypothesis.js';
import type { Attempt, NegativeSignal, Verdict } from './memory.js';

export interface VerificationOutput {
  verdict: Verdict;
  failure_details?: string;
  suggested_leads?: string[];
  negative_signals?: NegativeSignal[];
  summary: string;
  auth_state?: string;
  details: string;
  poc?: string;
  attempts?: Attempt[];
  useful_data?: string[];
  modified_assets?: Array<{ asset?: string; field?: string; new_value?: string }>;
  severity?: 'Critical' | 'High' | 'Medium' | 'Low';
  severity_reasoning?: string;
}

export interface ExploreOutput {
  findings: string;
  summary?: string;
  auth_state?: string;
  business_logic?: string;
  relevant_data?: string[];
  suggested_leads?: string[];
  negative_signals?: NegativeSignal[];
}

export interface StrategyInitOutput {
  hypotheses: Array<{
    target: string;
    category: string;
    description: string;
    confidence: Confidence;
  }>;
  selected_id: string;
  action: 'verify' | 'explore';
  context: string;
}

export interface StrategyUpdateOutput {
  new_hypotheses: Array<{
    target: string;
    category: string;
    description: string;
    confidence: Confidence;
  }>;
  updates: Array<{
    id: string;
    confidence?: Confidence;
    status?: 'active' | 'disproven';
  }>;
  selected_id: string;
  action: 'verify' | 'explore' | 'terminate';
  context?: string;
  terminate_reason?: string;
}
