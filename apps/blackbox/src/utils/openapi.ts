import { createHash } from 'node:crypto';
import { parse, stringify } from 'yaml';

export function normalizePathParams(path: string): string {
  return path
    .split('?')[0]! // Strip query strings (malformed specs)
    .split('#')[0]! // Strip fragments
    .replace(/:(\w+)/g, '{$1}') // Express style :id
    .replace(/<(\w+)>/g, '{$1}'); // Angle bracket style <id>
}

interface PathItem {
  [method: string]: Record<string, unknown> | undefined;
}

interface MergeStats {
  discovered: number;
  user: number;
  both: number;
}

interface MergedSpec {
  openapi: string;
  info: Record<string, unknown>;
  servers: unknown[];
  paths: Record<string, PathItem>;
  'x-path-templates': string[];
  /**
   * SHA-256 (hex) of the user spec text merged into this document. A retry that restores
   * recon finds the merged document already stamped with its own spec and skips the merge,
   * which would otherwise duplicate parameters and relabel user-only operations.
   */
  'x-user-spec-merged'?: string;
}

interface MergeResult {
  spec: MergedSpec;
  yaml: string;
  stats: MergeStats;
  /** True when the discovered document already holds this user spec and was returned unchanged. */
  skipped: boolean;
}

const USER_SPEC_MERGED_KEY = 'x-user-spec-merged';

function userSpecHash(userYaml: string): string {
  return createHash('sha256').update(userYaml, 'utf8').digest('hex');
}

const HTTP_METHODS: string[] = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];

function addSourceToOperations(pathItem: PathItem, source: string, unverified = false): PathItem {
  const result: PathItem = { ...pathItem };

  for (const method of HTTP_METHODS) {
    if (result[method]) {
      result[method] = {
        ...result[method],
        'x-source': source,
        ...(unverified && { 'x-unverified': true }),
      };
    }
  }

  return result;
}

function mergeOperation(
  discoveredOperation: Record<string, unknown> | undefined,
  userOperation: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!discoveredOperation) return userOperation;
  if (!userOperation) return discoveredOperation;

  const merged: Record<string, unknown> = {
    ...discoveredOperation,
    ...userOperation,
  };

  if (discoveredOperation.responses || userOperation.responses) {
    merged.responses = {
      ...(discoveredOperation.responses as Record<string, unknown> | undefined),
      ...(userOperation.responses as Record<string, unknown> | undefined),
    };
  }

  if (discoveredOperation.parameters || userOperation.parameters) {
    merged.parameters = [
      ...((discoveredOperation.parameters as unknown[] | undefined) ?? []),
      ...((userOperation.parameters as unknown[] | undefined) ?? []),
    ];
  }

  return merged;
}

function mergePathItems(discoveredPathItem: PathItem, userPathItem: PathItem): PathItem {
  const merged: PathItem = {
    ...discoveredPathItem,
    ...userPathItem,
  };

  for (const method of HTTP_METHODS) {
    merged[method] = mergeOperation(discoveredPathItem[method], userPathItem[method]);
  }

  return merged;
}

export function mergeOpenAPISpecs(discoveredYaml: string, userYaml: string): MergeResult {
  const discovered: Record<string, unknown> = parse(discoveredYaml) || {};
  const userHash: string = userSpecHash(userYaml);

  if (discovered[USER_SPEC_MERGED_KEY] === userHash) {
    return {
      spec: discovered as unknown as MergedSpec,
      yaml: discoveredYaml,
      stats: { discovered: 0, user: 0, both: 0 },
      skipped: true,
    };
  }

  const user: Record<string, unknown> = parse(userYaml) || {};

  const merged: MergedSpec = {
    openapi: (discovered.openapi as string) || (user.openapi as string) || '3.0.0',
    info: (discovered.info as Record<string, unknown>) ||
      (user.info as Record<string, unknown>) || { title: 'Merged API', version: '1.0.0' },
    servers: (discovered.servers as unknown[]) || (user.servers as unknown[]) || [],
    paths: {},
    'x-path-templates': ((discovered['x-path-templates'] as string[]) || []).slice(),
  };

  const stats: MergeStats = { discovered: 0, user: 0, both: 0 };

  const userPathMap: Map<string, { originalPath: string; pathItem: PathItem }> = new Map();
  if ((user as Record<string, unknown>)?.paths) {
    for (const [path, pathItem] of Object.entries(
      (user as Record<string, unknown>).paths as Record<string, PathItem>,
    )) {
      const normalizedPath: string = normalizePathParams(path);
      userPathMap.set(normalizedPath, { originalPath: path, pathItem });
    }
  }

  const processedPaths: Set<string> = new Set();
  if ((discovered as Record<string, unknown>)?.paths) {
    for (const [path, pathItem] of Object.entries(
      (discovered as Record<string, unknown>).paths as Record<string, PathItem>,
    )) {
      const normalizedPath: string = normalizePathParams(path);
      processedPaths.add(normalizedPath);

      const inUserSpec: boolean = userPathMap.has(normalizedPath);
      const source: string = inUserSpec ? 'both' : 'discovered';
      const userPathItem = userPathMap.get(normalizedPath)?.pathItem;

      if (inUserSpec) stats.both++;
      else stats.discovered++;

      merged.paths[path] = addSourceToOperations(
        userPathItem ? mergePathItems(pathItem, userPathItem) : pathItem,
        source,
      );
    }
  }

  for (const [normalizedPath, { originalPath, pathItem }] of userPathMap) {
    if (!processedPaths.has(normalizedPath)) {
      stats.user++;
      merged.paths[originalPath] = addSourceToOperations(pathItem, 'user', true);

      const alreadyInTemplates: boolean = merged['x-path-templates'].some(
        (p: string) => normalizePathParams(p) === normalizedPath,
      );
      if (!alreadyInTemplates) {
        merged['x-path-templates'].push(originalPath);
      }
    }
  }

  merged['x-path-templates'].sort();
  merged[USER_SPEC_MERGED_KEY] = userHash;

  return { spec: merged, yaml: stringify(merged), stats, skipped: false };
}

export function summarizeOpenAPI(yamlContent: string): string {
  try {
    const spec: Record<string, unknown> = parse(yamlContent);

    if (!(spec as Record<string, unknown>)?.paths) {
      return 'No endpoints found in OpenAPI spec';
    }

    const lines: string[] = [];
    const httpMethods: string[] = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

    for (const [path, methods] of Object.entries((spec as Record<string, unknown>).paths as Record<string, unknown>)) {
      if (!methods || typeof methods !== 'object') continue;

      for (const method of Object.keys(methods as Record<string, unknown>)) {
        if (!httpMethods.includes(method.toLowerCase())) continue;

        const operation: Record<string, unknown> = (methods as Record<string, Record<string, unknown>>)[method]!;
        const suffix: string = operation?.['x-unverified'] === true ? ' (unverified)' : '';
        lines.push(`${method.toUpperCase()} ${path}${suffix}`);
      }
    }

    if (lines.length === 0) {
      return 'No endpoints found in OpenAPI spec';
    }

    return lines.sort().join('\n');
  } catch (err) {
    return `Failed to parse OpenAPI spec: ${(err as Error).message}`;
  }
}
