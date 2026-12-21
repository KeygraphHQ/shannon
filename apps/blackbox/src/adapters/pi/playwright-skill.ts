import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Skill } from '@earendil-works/pi-coding-agent';

/**
 * Builds the playwright-cli Skill object injected for browser-driving agents.
 * Resolves PLAYWRIGHT_CLI_SKILL_PATH, falling back to the globally-installed
 * skill copied into ~/.claude/skills by the worker image.
 */
export function buildPlaywrightSkill(): Skill {
  const filePath = process.env.PLAYWRIGHT_CLI_SKILL_PATH ?? join(homedir(), '.claude/skills/playwright-cli/SKILL.md');
  const baseDir = dirname(filePath);
  return {
    name: 'playwright-cli',
    description:
      'Drive a real browser via the playwright-cli binary. Use for any task that navigates, clicks, ' +
      'fills forms, takes screenshots, or reads live pages.',
    filePath,
    baseDir,
    sourceInfo: { path: filePath, source: 'custom', scope: 'user', origin: 'top-level', baseDir },
    disableModelInvocation: false,
  };
}
