import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { AgentMetrics } from '../../types/index.js';

export class PiMetricsCollector {
  private _inputTokens = 0;
  private _outputTokens = 0;
  private _cacheReadTokens = 0;
  private _cacheWriteTokens = 0;
  private _cost = 0;
  private _turns = 0;
  private startTime = Date.now();

  handleEvent(event: AgentSessionEvent): void {
    if (event.type === 'entry_appended' && event.entry.type === 'usage') {
      this.addUsage(event.entry.usage);
    }
    if (event.type === 'turn_end') {
      this._turns++;
      if (event.message.role === 'assistant' && event.message.usage) {
        this.addUsage(event.message.usage);
      }
    }
  }

  /** `input` excludes cached input; pi reports cache reads and writes separately. */
  private addUsage(usage: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost: { total: number };
  }): void {
    this._inputTokens += usage.input;
    this._outputTokens += usage.output;
    this._cacheReadTokens += usage.cacheRead ?? 0;
    this._cacheWriteTokens += usage.cacheWrite ?? 0;
    this._cost += usage.cost.total;
  }

  applyCostFallback(sessionStatsCost?: number): void {
    if (sessionStatsCost != null && sessionStatsCost > this._cost) {
      this._cost = sessionStatsCost;
    }
  }

  get inputTokens(): number {
    return this._inputTokens;
  }
  get outputTokens(): number {
    return this._outputTokens;
  }
  get cacheReadTokens(): number {
    return this._cacheReadTokens;
  }
  get cacheWriteTokens(): number {
    return this._cacheWriteTokens;
  }
  get cost(): number {
    return this._cost;
  }
  get turns(): number {
    return this._turns;
  }

  toAgentMetrics(): AgentMetrics {
    return {
      cost_usd: this._cost,
      duration_ms: Date.now() - this.startTime,
      num_turns: this._turns,
    };
  }
}
