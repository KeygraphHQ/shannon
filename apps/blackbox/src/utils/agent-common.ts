import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DastError } from '../types/index.js';

export const AGENT_TIMEOUT_MS: number = 15 * 60 * 1000;
export const AGENT_TIMEOUT_LONG_MS: number = 60 * 60 * 1000;
export const AGENT_TIMEOUT_VERIFICATION_MS: number = 35 * 60 * 1000;

export class AgentTimeoutError extends DastError {
  agentName: string;
  timeoutMs: number;

  constructor(agentName: string, timeoutMs: number) {
    super('agent_timeout', `Agent '${agentName}' timed out after ${timeoutMs / 1000}s`, true);
    this.name = 'AgentTimeoutError';
    this.agentName = agentName;
    this.timeoutMs = timeoutMs;
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number | null, agentName: string): Promise<T> {
  if (timeoutMs === null) return promise;
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new AgentTimeoutError(agentName, timeoutMs));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timeoutId);
  });
}

const __dirname: string = dirname(fileURLToPath(import.meta.url));

let _promptsDir: string | null = null;

function getPromptsDir(): string {
  if (!_promptsDir) {
    throw new Error('Prompts directory not configured. Call setPromptsDir() first.');
  }
  return _promptsDir;
}

export function setPromptsDir(dir: string): void {
  _promptsDir = dir;
}

export function loadPrompt(
  name: string,
  vars: Record<string, string> = {},
  promptsDir: string = getPromptsDir(),
): string {
  const template: string = readFileSync(join(promptsDir, `${name}.txt`), 'utf-8');
  return template.replace(/\{\{(\w+)\}\}/g, (_: string, key: string) => vars[key] ?? '');
}

const MODULES_DIR: string = join(__dirname, '..', '..', 'prompts', 'modules');

export function loadModule(name: string, vars: Record<string, string> = {}): string {
  const filePath: string = join(MODULES_DIR, `${name}.txt`);
  if (!existsSync(filePath)) {
    throw new Error(`Prompt module not found: ${name} (expected at ${filePath})`);
  }
  const template: string = readFileSync(filePath, 'utf-8');
  return template.replace(/\{\{(\w+)\}\}/g, (_: string, key: string) => vars[key] ?? '');
}

/** Bounded, presentation-only label for a scout sub-task: rejects control and separator characters. */
export function scoutAssignmentLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
  const collapsed = value.replace(/[\s/]+/gu, ' ').trim();
  if (collapsed.length === 0 || collapsed.length > 48) return undefined;
  if (/[.\\=:@]/u.test(collapsed)) return undefined;
  if (/[A-Za-z0-9_-]{20,}/u.test(collapsed)) return undefined;
  const words = collapsed.toLowerCase().split(' ');
  if (words.length > 6) return undefined;
  if (!words.every((word) => /^[a-z0-9][a-z0-9'-]{0,19}$/u.test(word))) return undefined;
  if (
    words.some((word) => {
      const alphanumericLength = word.replace(/[^a-z0-9]/gu, '').length;
      return (/[0-9]/u.test(word) && alphanumericLength >= 12) || /^[0-9a-f]{12,}$/u.test(word);
    })
  )
    return undefined;
  const label = words.join(' ');
  return /^scout(?: \d+)?$/u.test(label) ? undefined : label;
}

export class AgentOutputError extends DastError {
  agentName: string;
  errors: string[];
  attempts: number;

  constructor(agentName: string, errors: string[], attempts: number) {
    super(
      'agent_output',
      `${agentName} agent failed to produce valid output after ${attempts} attempts: ${errors.join(', ')}`,
      true,
    );
    this.name = 'AgentOutputError';
    this.agentName = agentName;
    this.errors = errors;
    this.attempts = attempts;
  }
}
