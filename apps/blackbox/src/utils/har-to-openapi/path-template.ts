/**
 * Path templating utilities for converting concrete URLs to OpenAPI path templates.
 */

// Parameter detection patterns
const PATTERNS = {
  // Pure numeric ID: /users/5 or /users/123
  numericId: /^\d+$/,

  // UUID: /items/550e8400-e29b-41d4-a716-446655440000
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,

  // Long hex string (16+ chars): /sessions/a1b2c3d4e5f6g7h8
  longHex: /^[0-9a-f]{16,}$/i,

  // Session ID pattern: alphanumeric with optional _- (16-24 chars)
  sessionId: /^[A-Za-z0-9_-]{16,24}$/,

  // Base64/JWT tokens: long alphanumeric strings with +/=_-
  base64OrJwt: /^[A-Za-z0-9+/=_-]{30,}$/,

  // Short hex (8-15 chars): could be a short ID
  shortHex: /^[0-9a-f]{8,15}$/i,

  // Kebab-case: word-word or word-word-word patterns (e.g., "application-version")
  // These are static path segments, not parameters
  kebabCase: /^[a-z]+-[a-z]+(-[a-z]+)*$/i,
};

// Reserved segments that should never be parameterized
const RESERVED_SEGMENTS = new Set([
  'api',
  'rest',
  'v1',
  'v2',
  'v3',
  'v4',
  'v5',
  'users',
  'user',
  'products',
  'product',
  'orders',
  'order',
  'items',
  'item',
  'admin',
  'assets',
  'static',
  'public',
  'private',
  'socket.io',
  'ws',
  'graphql',
  'health',
  'status',
  'metrics',
  'auth',
  'login',
  'logout',
  'register',
  'signup',
  'signin',
  'search',
  'create',
  'update',
  'delete',
  'list',
  'get',
  'post',
  'put',
  'patch',
]);

// Common resource names for generating parameter names
const RESOURCE_NAMES: Record<string, string> = {
  users: 'userId',
  user: 'userId',
  products: 'productId',
  product: 'productId',
  orders: 'orderId',
  order: 'orderId',
  items: 'itemId',
  item: 'itemId',
  categories: 'categoryId',
  category: 'categoryId',
  posts: 'postId',
  post: 'postId',
  comments: 'commentId',
  comment: 'commentId',
  reviews: 'reviewId',
  review: 'reviewId',
  sessions: 'sessionId',
  session: 'sessionId',
  tokens: 'tokenId',
  token: 'tokenId',
  files: 'fileId',
  file: 'fileId',
  images: 'imageId',
  image: 'imageId',
  documents: 'documentId',
  document: 'documentId',
  accounts: 'accountId',
  account: 'accountId',
  projects: 'projectId',
  project: 'projectId',
  tasks: 'taskId',
  task: 'taskId',
  teams: 'teamId',
  team: 'teamId',
  organizations: 'organizationId',
  organization: 'organizationId',
  orgs: 'orgId',
  org: 'orgId',
};

export type SegmentType = 'static' | 'numericId' | 'uuid' | 'hex' | 'sessionId' | 'token' | 'unknown';

export interface SegmentClassification {
  type: SegmentType;
  isParameter: boolean;
  suggestedName: string;
  originalValue: string;
}

export interface ParameterizationResult {
  template: string;
  parameters: SegmentClassification[];
  originalPath: string;
}

/**
 * Singularize a word (simple heuristic).
 */
function singularize(word: string): string {
  if (word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith('es') && word.length > 3) {
    return word.slice(0, -2);
  }
  if (word.endsWith('s') && word.length > 2) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Generate a parameter name based on context.
 */
function generateParamName(precedingSegment: string | undefined, segmentType: SegmentType, index: number): string {
  // Check if preceding segment maps to a known resource name
  if (precedingSegment) {
    const lowerPreceding = precedingSegment.toLowerCase();
    if (RESOURCE_NAMES[lowerPreceding]) {
      return RESOURCE_NAMES[lowerPreceding];
    }

    // Generate name from singular form of preceding segment
    const singular = singularize(lowerPreceding);
    return `${singular}Id`;
  }

  // Fallback names based on type
  switch (segmentType) {
    case 'uuid':
      return 'id';
    case 'numericId':
      return `id${index > 0 ? index : ''}`;
    case 'hex':
      return 'hexId';
    case 'sessionId':
      return 'sessionId';
    case 'token':
      return 'token';
    default:
      return `param${index}`;
  }
}

/**
 * Classify a path segment.
 */
export function classifySegment(segment: string, index: number, segments: string[]): SegmentClassification {
  const precedingSegment = index > 0 ? segments[index - 1] : undefined;

  // Check if it's a reserved/static segment
  if (RESERVED_SEGMENTS.has(segment.toLowerCase())) {
    return {
      type: 'static',
      isParameter: false,
      suggestedName: segment,
      originalValue: segment,
    };
  }

  // Exclude kebab-case strings (e.g., "application-version", "user-profile")
  // These are static path segments, not dynamic parameters
  if (PATTERNS.kebabCase.test(segment)) {
    return {
      type: 'static',
      isParameter: false,
      suggestedName: segment,
      originalValue: segment,
    };
  }

  // Classify by pattern
  let type: SegmentType = 'static';
  let isParameter = false;

  if (PATTERNS.uuid.test(segment)) {
    type = 'uuid';
    isParameter = true;
  } else if (PATTERNS.numericId.test(segment)) {
    type = 'numericId';
    isParameter = true;
  } else if (PATTERNS.longHex.test(segment)) {
    type = 'hex';
    isParameter = true;
  } else if (PATTERNS.base64OrJwt.test(segment)) {
    type = 'token';
    isParameter = true;
  } else if (PATTERNS.sessionId.test(segment)) {
    type = 'sessionId';
    isParameter = true;
  } else if (PATTERNS.shortHex.test(segment)) {
    type = 'hex';
    isParameter = true;
  }

  const suggestedName = isParameter ? generateParamName(precedingSegment, type, index) : segment;

  return {
    type,
    isParameter,
    suggestedName,
    originalValue: segment,
  };
}

/**
 * Convert a URL path to a parameterized OpenAPI path template.
 */
export function pathToTemplate(urlPath: string): ParameterizationResult {
  // Remove leading/trailing slashes and split
  const cleanPath = urlPath.replace(/^\/+|\/+$/g, '');
  const segments = cleanPath.split('/').filter(Boolean);

  const parameters: SegmentClassification[] = [];
  const templateParts: string[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const classification = classifySegment(segment, i, segments);

    if (classification.isParameter) {
      // Ensure unique parameter names
      let paramName = classification.suggestedName;
      let counter = 1;
      while (usedNames.has(paramName)) {
        paramName = `${classification.suggestedName}${counter}`;
        counter++;
      }
      usedNames.add(paramName);

      classification.suggestedName = paramName;
      templateParts.push(`{${paramName}}`);
      parameters.push(classification);
    } else {
      templateParts.push(segment);
    }
  }

  // Reconstruct path with leading slash
  const template = `/${templateParts.join('/')}`;

  return {
    template,
    parameters,
    originalPath: urlPath,
  };
}
