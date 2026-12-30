import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  Asset,
  ContextItem,
  HypothesisDispatch,
  Memory,
  MemoryEntry,
  MemoryOutcome,
  ModifiedAsset,
  ReconOutput,
  UnmatchedModification,
} from './types/index.js';
import { readJsonArtifact } from './utils/artifact-io.js';
import { atomicWriteSync } from './utils/atomic-write.js';

const SUCCESS_VERDICTS: string[] = ['confirmed'];

const MEMORY_SOFT_CAPS: { leads: number; deadEnds: number } = { leads: 15, deadEnds: 20 };

function normalizeTarget(t: string): string {
  let result = (t || '').toLowerCase().trim().split('?')[0]!;
  while (result.endsWith('/')) result = result.slice(0, -1);
  return result;
}

interface SoftCapItem {
  entryId: number;
}

function applySoftCap<T extends SoftCapItem>(items: T[], cap: number): T[] {
  if (items.length <= cap) return items;
  return [...items].sort((a, b) => b.entryId - a.entryId).slice(0, cap);
}

export function isSuccessVerdict(verdict: string): boolean {
  return SUCCESS_VERDICTS.includes(verdict);
}

function hashString(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return hash;
}

/**
 * CONTRACT: memory-full.json is a JSON array of entry objects. An entry whose
 * `type` is "verification" or "explore" records one strategy iteration's result.
 * countRestoredIterationEntries reads this shape to count the strategy iterations a resume restores.
 */
export function createMemory(workspacePath: string): Memory {
  const MEMORY_FULL_PATH: string = resolve(workspacePath, 'memory-full.json');
  const MEMORY_MD_PATH: string = resolve(workspacePath, 'memory.md');

  let entries: MemoryEntry[] = [];
  let assets: Map<string, Asset> = new Map();
  let unmatchedModifications: UnmatchedModification[] = [];
  let queueRenderer: (() => string) | null = null;

  function resetIndexes(): void {
    assets = new Map();
    unmatchedModifications = [];
  }

  function rebuildIndexes(): void {
    resetIndexes();
    for (const entry of entries) {
      categorizeAssets(entry.id, entry.outcome?.useful_data);
      if (entry.outcome?.relevant_data && entry.outcome.relevant_data !== entry.outcome.useful_data) {
        categorizeAssets(entry.id, entry.outcome?.relevant_data);
      }
      trackModifications(entry.id, entry.outcome?.modified_assets);
    }
  }

  function load(): void {
    if (existsSync(MEMORY_FULL_PATH)) {
      entries = readJsonArtifact<MemoryEntry[]>(MEMORY_FULL_PATH, 'memory');
      rebuildIndexes();
    } else {
      entries = [];
      resetIndexes();
    }
  }

  function seedUserContext(contextArray: ContextItem[] | null | undefined): void {
    if (!contextArray || !Array.isArray(contextArray) || contextArray.length === 0) {
      return;
    }

    if (entries.some((e) => e.type === 'user_context')) {
      return;
    }

    const validContextEntries: MemoryEntry[] = contextArray
      .filter((ctx: ContextItem) => ctx.summary && ctx.details)
      .map(
        (ctx: ContextItem, i: number): MemoryEntry => ({
          id: entries.length + 1 + i,
          type: 'user_context',
          summary: ctx.summary,
          details: ctx.details,
        }),
      );
    entries.push(...validContextEntries);

    save();
  }

  function seedReconAssets(reconOutput: ReconOutput | null): void {
    if (!reconOutput) return;

    if (entries.some((e) => e.type === 'recon_assets')) {
      return;
    }

    let credCount = 0;
    let userCount = 0;

    const markerId: number = entries.length + 1;
    entries.push({
      id: markerId,
      type: 'recon_assets',
      summary: 'Recon asset seeding',
      counts: { credentials: 0, users: 0 },
    });

    if (reconOutput.discovered_credentials && Array.isArray(reconOutput.discovered_credentials)) {
      for (const cred of reconOutput.discovered_credentials) {
        if (cred.email && cred.password) {
          trackAsset('credentials', cred.email.toLowerCase(), `${cred.email}:${cred.password}`, markerId);
          credCount++;
        }
      }
    }

    if (reconOutput.assets?.discovered_users && Array.isArray(reconOutput.assets.discovered_users)) {
      for (const user of reconOutput.assets.discovered_users) {
        if (user.username) {
          trackAsset('user_ids', user.username.toLowerCase(), user.username, markerId);
          userCount++;
        }
      }
    }

    const lastEntry = entries[entries.length - 1];
    if (lastEntry) {
      lastEntry.counts = { credentials: credCount, users: userCount };
    }

    save();
  }

  function extractAssetKey(item: string, category: string): string | null {
    if (category === 'credentials') {
      const emailMatch = item.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
      return emailMatch ? emailMatch[1]!.toLowerCase() : null;
    }
    if (category === 'user_ids') {
      const idMatch = item.match(/user\s*id[:\s]*(\d+)/i);
      return idMatch ? `user_${idMatch[1]!}` : null;
    }
    if (category === 'resource_ids') {
      const match = item.match(/\b(basket|card|product|address|order|item)\s*id[:\s]*(\d+)/i);
      return match ? `${match[1]!.toLowerCase()}_${match[2]!}` : null;
    }
    return null;
  }

  function categorizeItem(item: string): string | null {
    if (item.includes('@') && (item.includes(':') || /password/i.test(item))) {
      return 'credentials';
    }
    if (/user\s*id/i.test(item)) {
      return 'user_ids';
    }
    if (/\b(basket|card|product|address|order|item)\s*id/i.test(item)) {
      return 'resource_ids';
    }
    if (/no authorization|bypass|without.*password|without.*auth|no.*check/i.test(item)) {
      return 'auth_insights';
    }
    if (/database|sqlite|column|table|query/i.test(item)) {
      return 'db_structure';
    }
    return null;
  }

  function trackAsset(category: string, key: string, value: string, entryId: number): void {
    const assetId = `${category}::${key}`;
    if (assets.has(assetId)) {
      const existing = assets.get(assetId)!;
      existing.value = value;
      if (!existing.history.includes(entryId)) {
        existing.history.push(entryId);
      }
    } else {
      assets.set(assetId, {
        category,
        key,
        value,
        history: [entryId],
      });
    }
  }

  function categorizeAssets(entryId: number, useful_data: string[] | undefined): void {
    if (!useful_data || !Array.isArray(useful_data)) return;

    for (const item of useful_data) {
      if (typeof item !== 'string') continue;

      const category = categorizeItem(item);
      if (!category) continue;

      const key = extractAssetKey(item, category);
      if (key) {
        trackAsset(category, key, item, entryId);
      } else if (category === 'credentials' || category === 'user_ids' || category === 'resource_ids') {
        const fallbackKey = `item_${entryId}_${Math.abs(hashString(item)) % 10000}`;
        trackAsset(category, fallbackKey, item, entryId);
      }
    }
  }

  function inferModificationCategory(mod: ModifiedAsset): string | null {
    const asset = mod.asset?.toLowerCase() || '';
    const field = mod.field?.toLowerCase() || '';

    if (/password|credential|token/i.test(field)) return 'credentials';
    if (/@/.test(asset) && /created|account|role/i.test(field)) return 'credentials';
    if (/user[_\s]*id|user[_\s]*\d+/i.test(asset)) return 'user_ids';
    if (/basket|card|address|order|product|item/i.test(asset)) return 'resource_ids';
    return null;
  }

  function extractModificationKey(mod: ModifiedAsset, category: string): string | null {
    const asset = mod.asset || '';

    if (category === 'credentials') {
      const emailMatch = asset.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
      return emailMatch ? emailMatch[1]!.toLowerCase() : null;
    }
    if (category === 'user_ids') {
      const idMatch = asset.match(/user[_\s]*(\d+)/i);
      return idMatch ? `user_${idMatch[1]!}` : null;
    }
    if (category === 'resource_ids') {
      const match = asset.match(/\b(basket|card|product|address|order|item)[_\s]*(\d+)/i);
      return match ? `${match[1]!.toLowerCase()}_${match[2]!}` : null;
    }
    return null;
  }

  function trackModifications(entryId: number, modified_assets: ModifiedAsset[] | undefined): void {
    if (!modified_assets || !Array.isArray(modified_assets)) return;

    for (const mod of modified_assets) {
      const category = inferModificationCategory(mod);
      const key = category ? extractModificationKey(mod, category) : null;

      if (category && key) {
        const assetId = `${category}::${key}`;
        const field = mod.field || 'value';
        const newValue = `${field}: ${mod.new_value || '(see entry)'}`;

        if (assets.has(assetId)) {
          const existing = assets.get(assetId)!;
          existing.value = newValue;
          if (!existing.history.includes(entryId)) {
            existing.history.push(entryId);
          }
        } else {
          trackAsset(category, key, newValue, entryId);
        }
      } else {
        unmatchedModifications.push({
          asset: mod.asset || '',
          field: mod.field || 'changed',
          value: mod.new_value || '(see entry)',
          entryId,
        });
      }
    }
  }

  function rebuildMarkdownMemory(): void {
    let md = '';

    if (queueRenderer) {
      md += queueRenderer();
      md += '---\n\n';
    }

    if (entries.length === 0) {
      md += '# Memory Index\n\nNo actions taken yet.\n';
      writeFileSync(MEMORY_MD_PATH, md);
      return;
    }

    const userContextEntries: MemoryEntry[] = entries.filter((e) => e.type === 'user_context');
    const testEntries: MemoryEntry[] = entries.filter((e) => e.type !== 'user_context' && e.type !== 'recon_assets');

    md += `# Memory Index (${entries.length} entries)\n\n`;

    if (userContextEntries.length > 0) {
      md += '## User-Provided Context\n';
      md += `${userContextEntries.map((e) => `#${e.id}: ${e.summary}`).join('\n')}\n\n`;
    }

    const leadMap = new Map<string, { text: string; entryId: number }>();
    for (const entry of testEntries) {
      for (const lead of entry.outcome?.suggested_leads || []) {
        const text = typeof lead === 'string' ? lead : (lead as { observation?: string }).observation || '';
        if (!text) continue;
        const key = text.toLowerCase().trim();
        if (!leadMap.has(key)) {
          leadMap.set(key, { text, entryId: entry.id });
        }
      }
    }
    const dedupedLeads: { text: string; entryId: number }[] = applySoftCap(
      [...leadMap.values()],
      MEMORY_SOFT_CAPS.leads,
    );
    if (dedupedLeads.length > 0) {
      md += '## Leads (untested observations from other tests)\n';
      md += `${dedupedLeads
        .map((lead) => {
          return `- [from #${lead.entryId}] ${lead.text}`;
        })
        .join('\n')}\n\n`;
    }

    const deadEndMap = new Map<string, { target: string; reason: string; entryId: number }>();
    for (const entry of testEntries) {
      for (const signal of entry.outcome?.negative_signals || []) {
        const key = normalizeTarget(signal.target);
        if (key && !deadEndMap.has(key)) {
          deadEndMap.set(key, { ...signal, entryId: entry.id });
        }
      }
    }
    const dedupedDeadEnds: { target: string; reason: string; entryId: number }[] = applySoftCap(
      [...deadEndMap.values()],
      MEMORY_SOFT_CAPS.deadEnds,
    );
    if (dedupedDeadEnds.length > 0) {
      md += '## Dead Ends (do not test)\n';
      md += `${dedupedDeadEnds.map((d) => `- ${d.target}: ${d.reason} [#${d.entryId}]`).join('\n')}\n\n`;
    }

    if (testEntries.length > 0) {
      md += '## Tested Targets\n';
      for (const e of testEntries) {
        const status = isSuccessVerdict(e.outcome!.verdict!) ? 'SUCCESS' : 'FAILED';
        const cat = e.category ? ` (${e.category})` : '';
        const hTag = e.hypothesis_id ? ` [${e.hypothesis_id}]` : '';
        const summary = e.outcome!.summary ? ` — ${e.outcome!.summary}` : '';
        md += `${e.target}: ${status}${cat} #${e.id}${hTag}${summary}\n`;
      }
      md += '\n';
    } else if (userContextEntries.length > 0) {
      md += '## Tested Targets\n';
      md += 'No tests run yet.\n\n';
    }

    const categoryNames: Record<string, string> = {
      credentials: 'Credentials',
      user_ids: 'User IDs',
      resource_ids: 'Resource IDs',
      auth_insights: 'Auth Insights',
      db_structure: 'Database Structure',
    };

    const byCategory = new Map<string, Asset[]>();
    for (const asset of assets.values()) {
      const list = byCategory.get(asset.category) ?? [];
      list.push(asset);
      byCategory.set(asset.category, list);
    }

    if (byCategory.size > 0) {
      md += '## Assets\n';
      md += '_Current values shown. History chain shows which entries touched each asset._\n\n';

      for (const [category, categoryAssets] of byCategory) {
        const name = categoryNames[category] || category;
        md += `**${name}:**\n`;
        for (const asset of categoryAssets) {
          const history = asset.history.map((id) => `#${id}`).join(' → ');
          md += `- ${asset.key}: ${asset.value} [${history}]\n`;
        }
        md += '\n';
      }
    }

    if (unmatchedModifications.length > 0) {
      md += '## Other Modifications\n';
      md += '_State changes that could not be matched to assets above. Check if related._\n\n';
      for (const mod of unmatchedModifications) {
        md += `- ${mod.asset} ${mod.field}: ${mod.value} [#${mod.entryId}]\n`;
      }
      md += '\n';
    }

    writeFileSync(MEMORY_MD_PATH, md);
  }

  function add(hypothesis: HypothesisDispatch, outcome: MemoryOutcome, hypothesisId: string | null = null): void {
    if (hypothesisId) {
      const existing = entries.find((entry) => entry.hypothesis_id === hypothesisId);
      if (existing) {
        existing.hypothesis = hypothesis.description;
        existing.type = hypothesis.type;
        existing.target = hypothesis.target;
        existing.context = hypothesis.context || '';
        existing.category = hypothesis.category || outcome.category || undefined;
        existing.outcome = outcome;
        existing.timestamp = new Date().toISOString();
        rebuildIndexes();
        save();
        return;
      }
    }

    const entry: MemoryEntry = {
      id: entries.length + 1,
      hypothesis: hypothesis.description,
      type: hypothesis.type,
      target: hypothesis.target,
      context: hypothesis.context || '',
      category: hypothesis.category || outcome.category || undefined,
      hypothesis_id: hypothesisId,
      outcome,
      timestamp: new Date().toISOString(),
    };
    entries.push(entry);

    categorizeAssets(entry.id, outcome.useful_data);
    if (outcome.relevant_data && outcome.relevant_data !== outcome.useful_data) {
      categorizeAssets(entry.id, outcome.relevant_data);
    }
    trackModifications(entry.id, outcome.modified_assets);

    save();
  }

  function getAll(): MemoryEntry[] {
    return entries;
  }

  function getSuccesses(): MemoryEntry[] {
    return entries.filter((e) => e.type === 'verification' && isSuccessVerdict(e.outcome!.verdict!));
  }

  function summarize(): string {
    rebuildMarkdownMemory();
    if (existsSync(MEMORY_MD_PATH)) {
      return readFileSync(MEMORY_MD_PATH, 'utf-8');
    }
    return 'No previous actions taken.';
  }

  function getFullMemoryPath(): string {
    return MEMORY_FULL_PATH;
  }

  function save(): void {
    atomicWriteSync(MEMORY_FULL_PATH, entries);
    rebuildMarkdownMemory();
  }

  function reset(): void {
    entries = [];
    resetIndexes();
    save();
  }

  function setQueueRenderer(renderFn: () => string): void {
    queueRenderer = renderFn;
  }

  return {
    load,
    seedUserContext,
    seedReconAssets,
    add,
    getAll,
    getSuccesses,
    summarize,
    getFullMemoryPath,
    save,
    reset,
    setQueueRenderer,
  };
}
