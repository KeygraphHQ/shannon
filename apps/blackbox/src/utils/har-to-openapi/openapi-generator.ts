/**
 * OpenAPI 3.0 specification generator from parsed HAR data.
 */

import type { NormalizedHarEntry, ParsedHar } from './har-parser.js';
import { type ParameterizationResult, pathToTemplate } from './path-template.js';
import { inferSchema, inferSchemaFromText, mergeSchemas, type OpenAPISchema } from './schema-inferrer.js';

// OpenAPI 3.0 types
export interface OpenAPIParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  schema: OpenAPISchema;
  description?: string;
}

export interface OpenAPIRequestBody {
  description?: string;
  required?: boolean;
  content: Record<
    string,
    {
      schema: OpenAPISchema;
    }
  >;
}

export interface OpenAPIResponse {
  description: string;
  content?: Record<
    string,
    {
      schema: OpenAPISchema;
    }
  >;
}

export interface OpenAPIOperation {
  summary?: string;
  description?: string;
  operationId?: string;
  parameters?: OpenAPIParameter[];
  requestBody?: OpenAPIRequestBody;
  responses: Record<string, OpenAPIResponse>;
}

export interface OpenAPIPathItem {
  get?: OpenAPIOperation;
  post?: OpenAPIOperation;
  put?: OpenAPIOperation;
  patch?: OpenAPIOperation;
  delete?: OpenAPIOperation;
  options?: OpenAPIOperation;
  head?: OpenAPIOperation;
}

export interface CookieSecurityInfo {
  name: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
}

export interface SecurityMetadata {
  cookies: CookieSecurityInfo[];
  cors: Record<string, string>;
  securityHeaders: Record<string, string>;
}

export interface OpenAPISpec {
  openapi: '3.0.0';
  info: { title: string; version: string };
  servers: Array<{ url: string; description?: string }>;
  paths: Record<string, OpenAPIPathItem>;
  'x-path-templates'?: string[];
  'x-security-metadata'?: SecurityMetadata;
}

export interface GeneratorOptions {
  urlPrefix: string;
  title?: string;
  version?: string;
  includeExamples?: boolean;
  harFilePath?: string;
}

interface GroupedEntry {
  template: string;
  templateResult: ParameterizationResult;
  entries: NormalizedHarEntry[];
}

// HTTP status code descriptions
const STATUS_DESCRIPTIONS: Record<string, string> = {
  '200': 'OK',
  '201': 'Created',
  '204': 'No Content',
  '301': 'Moved Permanently',
  '302': 'Found',
  '304': 'Not Modified',
  '400': 'Bad Request',
  '401': 'Unauthorized',
  '403': 'Forbidden',
  '404': 'Not Found',
  '405': 'Method Not Allowed',
  '409': 'Conflict',
  '422': 'Unprocessable Entity',
  '429': 'Too Many Requests',
  '500': 'Internal Server Error',
  '502': 'Bad Gateway',
  '503': 'Service Unavailable',
};

// Static asset extensions
const STATIC_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.scss',
  '.less',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.mp3',
  '.mp4',
  '.webm',
  '.ogg',
  '.wav',
  '.pdf',
  '.doc',
  '.docx',
  '.json',
  '.xml',
  '.txt',
  '.map',
  '.LICENSE',
]);

// Static asset prefixes (without trailing slash to match both /path and /path/)
const STATIC_PREFIXES = [
  '/static',
  '/assets',
  '/_next',
  '/public',
  '/__webpack_hmr',
  '/socket.io',
  '/ws',
  '/favicon',
  '/robots.txt',
  '/sitemap.xml',
];

/**
 * Check if a path is a static asset that should be ignored.
 */
export function isStaticAsset(path: string): boolean {
  const lowerPath = path.toLowerCase();

  // Check prefixes
  for (const prefix of STATIC_PREFIXES) {
    if (lowerPath === prefix || lowerPath.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  // Check extensions
  const lastDot = lowerPath.lastIndexOf('.');
  if (lastDot !== -1) {
    const ext = lowerPath.slice(lastDot);
    if (STATIC_EXTENSIONS.has(ext)) {
      return true;
    }
  }

  // Check for hash-based asset filenames (e.g., main.abc123.js)
  if (/\.[a-f0-9]{8,}\.(js|css|woff2?)$/i.test(lowerPath)) {
    return true;
  }

  return false;
}

/**
 * Filter HAR entries by URL prefix.
 */
export function filterEntriesByPrefix(entries: NormalizedHarEntry[], urlPrefix: string): NormalizedHarEntry[] {
  return entries.filter((entry) => entry.request.url.startsWith(urlPrefix));
}

/**
 * Extract path from URL.
 */
function getPathFromUrl(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    // If URL parsing fails, try to extract path manually
    const match = url.match(/^https?:\/\/[^/]+(\/[^?#]*)?/);
    return match?.[1] || '/';
  }
}

/**
 * Group HAR entries by their path template.
 */
export function groupEntriesByTemplate(entries: NormalizedHarEntry[]): Map<string, GroupedEntry> {
  const groups = new Map<string, GroupedEntry>();

  for (const entry of entries) {
    const path = getPathFromUrl(entry.request.url);
    const templateResult = pathToTemplate(path);
    const template = templateResult.template;

    if (groups.has(template)) {
      groups.get(template)!.entries.push(entry);
    } else {
      groups.set(template, {
        template,
        templateResult,
        entries: [entry],
      });
    }
  }

  return groups;
}

/**
 * Generate path parameters from a template result.
 */
export function generatePathParameters(templateResult: ParameterizationResult): OpenAPIParameter[] {
  return templateResult.parameters.map((param) => ({
    name: param.suggestedName,
    in: 'path' as const,
    required: true,
    schema: getSchemaForParamType(param.type),
    description: `Path parameter: ${param.type}`,
  }));
}

/**
 * Get appropriate schema for a parameter type.
 */
function getSchemaForParamType(type: string): OpenAPISchema {
  switch (type) {
    case 'numericId':
      return { type: 'integer' };
    case 'uuid':
      return { type: 'string', format: 'uuid' };
    default:
      return { type: 'string' };
  }
}

/**
 * Generate query parameters from multiple entries.
 * Parameters are marked required only if present in ALL entries.
 */
export function generateQueryParameters(entries: NormalizedHarEntry[]): OpenAPIParameter[] {
  // Collect all query params and their values
  const paramValues = new Map<string, string[]>();
  const paramPresence = new Map<string, number>();

  for (const entry of entries) {
    const seenInEntry = new Set<string>();

    for (const [name, value] of Object.entries(entry.request.queryParams)) {
      if (!paramValues.has(name)) {
        paramValues.set(name, []);
      }
      paramValues.get(name)!.push(value);

      if (!seenInEntry.has(name)) {
        seenInEntry.add(name);
        paramPresence.set(name, (paramPresence.get(name) || 0) + 1);
      }
    }
  }

  // Generate parameters
  const params: OpenAPIParameter[] = [];

  for (const [name, values] of paramValues) {
    // Infer schema from values
    let schema: OpenAPISchema = inferSchema(values[0]);
    for (let i = 1; i < values.length; i++) {
      schema = mergeSchemas(schema, inferSchema(values[i]));
    }

    // Required only if present in all entries
    const required = paramPresence.get(name) === entries.length;

    params.push({
      name,
      in: 'query',
      required,
      schema,
    });
  }

  return params;
}

/**
 * Generate request body schema from entries with bodies.
 */
export function generateRequestBody(entries: NormalizedHarEntry[]): OpenAPIRequestBody | undefined {
  // Filter to entries with request bodies
  const entriesWithBody = entries.filter(
    (e) => e.request.body && ['POST', 'PUT', 'PATCH'].includes(e.request.method.toUpperCase()),
  );

  if (entriesWithBody.length === 0) {
    return undefined;
  }

  // Group by content type
  const byContentType = new Map<string, string[]>();

  for (const entry of entriesWithBody) {
    const contentType = normalizeContentType(entry.request.contentType || 'application/json');
    if (!byContentType.has(contentType)) {
      byContentType.set(contentType, []);
    }
    byContentType.get(contentType)!.push(entry.request.body!);
  }

  // Generate content for each content type
  const content: Record<string, { schema: OpenAPISchema }> = {};

  for (const [contentType, bodies] of byContentType) {
    let schema = inferSchemaFromText(bodies[0]!);
    for (let i = 1; i < bodies.length; i++) {
      schema = mergeSchemas(schema, inferSchemaFromText(bodies[i]!));
    }
    content[contentType] = { schema };
  }

  return {
    required: true,
    content,
  };
}

/**
 * Normalize content type to base media type.
 */
function normalizeContentType(contentType: string): string {
  // Extract base type (e.g., "application/json; charset=utf-8" -> "application/json")
  const base = contentType.split(';')[0]!.trim().toLowerCase();

  // Map common variations
  if (base.includes('json')) return 'application/json';
  if (base.includes('xml')) return 'application/xml';
  if (base.includes('form-urlencoded')) return 'application/x-www-form-urlencoded';
  if (base.includes('multipart')) return 'multipart/form-data';
  if (base.includes('text')) return 'text/plain';

  return base || 'application/json';
}

/**
 * Generate responses from entries, grouped by status code.
 */
export function generateResponses(entries: NormalizedHarEntry[]): Record<string, OpenAPIResponse> {
  // Group by status code
  const byStatus = new Map<number, NormalizedHarEntry[]>();

  for (const entry of entries) {
    const status = entry.response.status;
    if (!byStatus.has(status)) {
      byStatus.set(status, []);
    }
    byStatus.get(status)!.push(entry);
  }

  const responses: Record<string, OpenAPIResponse> = {};

  for (const [status, statusEntries] of byStatus) {
    const statusStr = String(status);
    const description = STATUS_DESCRIPTIONS[statusStr] || `HTTP ${status}`;

    // Get entries with response bodies
    const entriesWithBody = statusEntries.filter((e) => e.response.body);

    if (entriesWithBody.length > 0) {
      // Group by content type
      const byContentType = new Map<string, string[]>();

      for (const entry of entriesWithBody) {
        const contentType = normalizeContentType(entry.response.contentType || 'application/json');
        if (!byContentType.has(contentType)) {
          byContentType.set(contentType, []);
        }
        byContentType.get(contentType)!.push(entry.response.body!);
      }

      // Generate content schemas
      const content: Record<string, { schema: OpenAPISchema }> = {};

      for (const [contentType, bodies] of byContentType) {
        let schema = inferSchemaFromText(bodies[0]!);
        for (let i = 1; i < bodies.length; i++) {
          schema = mergeSchemas(schema, inferSchemaFromText(bodies[i]!));
        }
        content[contentType] = { schema };
      }

      responses[statusStr] = { description, content };
    } else {
      responses[statusStr] = { description };
    }
  }

  // Ensure at least one response
  if (Object.keys(responses).length === 0) {
    responses['200'] = { description: 'OK' };
  }

  return responses;
}

/**
 * Generate the x-path-templates section.
 * API paths have no prefix, static/ignored paths have 'ignore:' prefix.
 */
export function generatePathTemplatesSection(allPaths: string[], apiPaths: Set<string>): string[] {
  const templates: string[] = [];

  // Sort paths for consistent output
  const sortedPaths = [...allPaths].sort();

  for (const path of sortedPaths) {
    if (apiPaths.has(path)) {
      // API endpoint - no prefix
      templates.push(path);
    } else {
      // Static/ignored path
      templates.push(`ignore:${path}`);
    }
  }

  return templates;
}

/**
 * Generate operation ID from method and path.
 */
function generateOperationId(method: string, path: string): string {
  // Convert path to camelCase identifier
  const pathParts = path
    .replace(/^\//, '')
    .replace(/\{[^}]+\}/g, 'ById')
    .split('/')
    .filter(Boolean);

  const methodLower = method.toLowerCase();
  const pathCamel = pathParts
    .map((part, i) => (i === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('');

  return `${methodLower}${pathCamel.charAt(0).toUpperCase() + pathCamel.slice(1)}`;
}

/**
 * Generate a summary from method and path.
 */
function generateSummary(method: string, path: string): string {
  const lastSegment = path.split('/').filter(Boolean).pop() || path;
  const cleanSegment = lastSegment.replace(/\{[^}]+\}/g, '').replace(/-/g, ' ');
  return `${method.toUpperCase()} ${cleanSegment}`.trim();
}

// Security-relevant response headers to extract
const SECURITY_HEADERS = [
  'content-security-policy',
  'x-frame-options',
  'strict-transport-security',
  'x-content-type-options',
  'x-xss-protection',
  'referrer-policy',
] as const;

const CORS_HEADERS = [
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
] as const;

/**
 * Parse a Set-Cookie header string to extract security flags.
 */
function parseCookieFlags(setCookieValue: string): CookieSecurityInfo {
  const parts = setCookieValue.split(';').map((p) => p.trim());
  const nameValue = parts[0] || '';
  const name = nameValue.split('=')[0] || 'unknown';
  const lower = setCookieValue.toLowerCase();

  return {
    name,
    httpOnly: lower.includes('httponly'),
    secure: lower.includes('secure'),
    sameSite: lower.match(/samesite\s*=\s*(\w+)/i)?.[1] || 'not set',
  };
}

/**
 * Extract security-relevant metadata from response headers across all entries.
 */
export function extractSecurityMetadata(entries: NormalizedHarEntry[]): SecurityMetadata {
  const cookieMap = new Map<string, CookieSecurityInfo>();
  const corsValues = new Map<string, string>();
  const headerValues = new Map<string, string>();

  for (const entry of entries) {
    const respHeaders = entry.response.headers;

    // Collect Set-Cookie headers
    for (const cookieStr of entry.response.setCookies ?? []) {
      const info = parseCookieFlags(cookieStr);
      if (!cookieMap.has(info.name)) {
        cookieMap.set(info.name, info);
      }
    }

    // Collect CORS headers (keep first seen value)
    for (const header of CORS_HEADERS) {
      if (respHeaders[header] && !corsValues.has(header)) {
        corsValues.set(header, respHeaders[header]);
      }
    }

    // Collect security headers (keep first seen value)
    for (const header of SECURITY_HEADERS) {
      if (respHeaders[header] && !headerValues.has(header)) {
        headerValues.set(header, respHeaders[header]);
      }
    }
  }

  // Mark missing security headers explicitly
  const securityHeaders: Record<string, string> = {};
  for (const header of SECURITY_HEADERS) {
    securityHeaders[header] = headerValues.get(header) || 'not set';
  }

  return {
    cookies: [...cookieMap.values()],
    cors: Object.fromEntries(corsValues),
    securityHeaders,
  };
}

/**
 * Main function: Generate OpenAPI spec from parsed HAR data.
 */
export function generateOpenAPI(har: ParsedHar, options: GeneratorOptions): OpenAPISpec {
  const { urlPrefix, title = `${options.harFilePath || 'HAR'} OpenAPI Spec`, version = '1.0.0' } = options;

  // Extract base URL for servers
  let serverUrl = urlPrefix;
  try {
    const parsed = new URL(urlPrefix);
    serverUrl = `${parsed.protocol}//${parsed.host}`;
  } catch {
    // Use urlPrefix as-is
  }

  const spec: OpenAPISpec = {
    openapi: '3.0.0',
    info: { title, version },
    servers: [{ url: serverUrl, description: 'The default server' }],
    paths: {},
  };

  // Filter entries by URL prefix
  const filteredEntries = filterEntriesByPrefix(har.entries, urlPrefix);

  // Track all paths for x-path-templates
  const allPaths = new Set<string>();
  const apiPaths = new Set<string>();

  // Group entries by path template
  const grouped = groupEntriesByTemplate(filteredEntries);

  // Process each group
  for (const [template, group] of grouped) {
    allPaths.add(template);

    // Check if this is a static asset
    if (isStaticAsset(template)) {
      continue; // Skip, will be added to x-path-templates with ignore:
    }

    apiPaths.add(template);

    // Initialize path item if needed
    if (!spec.paths[template]) {
      spec.paths[template] = {};
    }

    // Group entries by HTTP method
    const byMethod = new Map<string, NormalizedHarEntry[]>();
    for (const entry of group.entries) {
      const method = entry.request.method.toLowerCase();
      if (!byMethod.has(method)) {
        byMethod.set(method, []);
      }
      byMethod.get(method)!.push(entry);
    }

    // Generate operation for each method
    for (const [method, methodEntries] of byMethod) {
      const operation: OpenAPIOperation = {
        operationId: generateOperationId(method, template),
        summary: generateSummary(method, template),
        responses: generateResponses(methodEntries),
      };

      // Add path parameters
      const pathParams = generatePathParameters(group.templateResult);
      if (pathParams.length > 0) {
        operation.parameters = [...pathParams];
      }

      // Add query parameters
      const queryParams = generateQueryParameters(methodEntries);
      if (queryParams.length > 0) {
        operation.parameters = [...(operation.parameters || []), ...queryParams];
      }

      // Add request body for appropriate methods
      if (['post', 'put', 'patch'].includes(method)) {
        const requestBody = generateRequestBody(methodEntries);
        if (requestBody) {
          operation.requestBody = requestBody;
        }
      }

      // Set operation on path item
      const pathItem = spec.paths[template] as Record<string, OpenAPIOperation>;
      pathItem[method] = operation;
    }
  }

  // Generate x-path-templates section
  spec['x-path-templates'] = generatePathTemplatesSection([...allPaths], apiPaths);

  // Extract security metadata from response headers
  spec['x-security-metadata'] = extractSecurityMetadata(filteredEntries);

  return spec;
}
