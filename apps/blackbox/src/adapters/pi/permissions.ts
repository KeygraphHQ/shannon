export type PiPermissionProfile = 'base' | 'strategyAgent' | 'reconAgent' | 'scoutAgent';

const PROFILES: Record<PiPermissionProfile, string[]> = {
  base: ['bash', 'read', 'edit', 'write', 'grep', 'find'],
  strategyAgent: ['bash'],
  reconAgent: ['bash', 'read'],
  scoutAgent: ['bash'],
};

export function getToolAllowlist(profile: PiPermissionProfile, customToolNames: string[]): string[] {
  return [...PROFILES[profile], ...customToolNames];
}
