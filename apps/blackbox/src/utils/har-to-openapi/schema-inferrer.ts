/**
 * Schema inference utilities for converting JSON values to OpenAPI 3.0 schemas.
 */

export interface OpenAPISchema {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | undefined;
  nullable?: boolean | undefined;
  properties?: Record<string, OpenAPISchema> | undefined;
  items?: OpenAPISchema | undefined;
  format?: string | undefined; // 'date-time', 'date', 'email', 'uri', 'uuid'
  example?: unknown;
}

export interface InferenceOptions {
  includeExamples?: boolean;
  maxArrayItems?: number; // default: 3
  maxDepth?: number; // default: 10
}

const DEFAULT_OPTIONS: Required<InferenceOptions> = {
  includeExamples: false,
  maxArrayItems: 3,
  maxDepth: 10,
};

// Pattern matchers for string format detection
const FORMAT_PATTERNS = {
  // ISO 8601 datetime: 2024-01-15T10:30:00Z or 2024-01-15T10:30:00.000Z or with timezone offset
  dateTime: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/,

  // ISO 8601 date only: 2024-01-15
  date: /^\d{4}-\d{2}-\d{2}$/,

  // UUID v1-5: 550e8400-e29b-41d4-a716-446655440000
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,

  // Email: simple pattern for common emails
  email: /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,

  // URI: http/https URLs
  uri: /^https?:\/\/[^\s/$.?#].[^\s]*$/i,
};

/**
 * Detect string format based on value patterns.
 */
export function detectStringFormat(value: string): string | undefined {
  // Check in order of specificity
  if (FORMAT_PATTERNS.dateTime.test(value)) {
    return 'date-time';
  }
  if (FORMAT_PATTERNS.date.test(value)) {
    return 'date';
  }
  if (FORMAT_PATTERNS.uuid.test(value)) {
    return 'uuid';
  }
  if (FORMAT_PATTERNS.email.test(value)) {
    return 'email';
  }
  if (FORMAT_PATTERNS.uri.test(value)) {
    return 'uri';
  }
  return undefined;
}

/**
 * Check if a number is an integer (no decimal part).
 */
function isInteger(value: number): boolean {
  return Number.isInteger(value) && Number.isSafeInteger(value);
}

/**
 * Infer an OpenAPI schema from a JavaScript value.
 */
export function inferSchema(value: unknown, options: InferenceOptions = {}, depth = 0): OpenAPISchema {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  // Prevent infinite recursion
  if (depth >= opts.maxDepth) {
    return { type: 'object' };
  }

  // Handle null
  if (value === null) {
    return { nullable: true };
  }

  // Handle undefined (treat as nullable object)
  if (value === undefined) {
    return { nullable: true };
  }

  // Handle boolean
  if (typeof value === 'boolean') {
    const schema: OpenAPISchema = { type: 'boolean' };
    if (opts.includeExamples) {
      schema.example = value;
    }
    return schema;
  }

  // Handle number
  if (typeof value === 'number') {
    const schema: OpenAPISchema = {
      type: isInteger(value) ? 'integer' : 'number',
    };
    if (opts.includeExamples) {
      schema.example = value;
    }
    return schema;
  }

  // Handle string
  if (typeof value === 'string') {
    const schema: OpenAPISchema = { type: 'string' };
    const format = detectStringFormat(value);
    if (format) {
      schema.format = format;
    }
    if (opts.includeExamples) {
      schema.example = value;
    }
    return schema;
  }

  // Handle array
  if (Array.isArray(value)) {
    const schema: OpenAPISchema = { type: 'array' };

    if (value.length > 0) {
      // Infer items schema from first few items and merge them
      const itemsToCheck = value.slice(0, opts.maxArrayItems);
      let itemsSchema = inferSchema(itemsToCheck[0], opts, depth + 1);

      for (let i = 1; i < itemsToCheck.length; i++) {
        const nextSchema = inferSchema(itemsToCheck[i], opts, depth + 1);
        itemsSchema = mergeSchemas(itemsSchema, nextSchema);
      }

      schema.items = itemsSchema;
    } else {
      // Empty array - assume object items
      schema.items = { type: 'object' };
    }

    return schema;
  }

  // Handle object
  if (typeof value === 'object') {
    const schema: OpenAPISchema = {
      type: 'object',
      properties: {},
    };

    for (const [key, propValue] of Object.entries(value)) {
      schema.properties![key] = inferSchema(propValue, opts, depth + 1);
    }

    // Remove empty properties object
    if (Object.keys(schema.properties!).length === 0) {
      schema.properties = undefined;
    }

    return schema;
  }

  // Fallback
  return { type: 'object' };
}

/**
 * Merge two OpenAPI schemas together.
 * Used to combine schemas from multiple array items or multiple responses.
 */
export function mergeSchemas(a: OpenAPISchema, b: OpenAPISchema): OpenAPISchema {
  // If types differ, return a generic object
  if (a.type !== b.type) {
    // If one is nullable and the other has a type, use the typed one with nullable
    if (a.type && b.nullable && !b.type) {
      return { ...a, nullable: true };
    }
    if (b.type && a.nullable && !a.type) {
      return { ...b, nullable: true };
    }
    // Different concrete types - return object as fallback
    return { type: 'object' };
  }

  const merged: OpenAPISchema = {};
  if (a.type) {
    merged.type = a.type;
  }

  // Merge nullable flag
  if (a.nullable || b.nullable) {
    merged.nullable = true;
  }

  // Merge format (prefer first if both have format)
  if (a.format || b.format) {
    merged.format = a.format || b.format;
  }

  // Merge object properties
  if (a.type === 'object' && (a.properties || b.properties)) {
    merged.properties = {};

    // Get all unique property keys
    const allKeys = new Set([...Object.keys(a.properties || {}), ...Object.keys(b.properties || {})]);

    for (const key of allKeys) {
      const propA = a.properties?.[key];
      const propB = b.properties?.[key];

      if (propA && propB) {
        // Both have this property - merge them
        merged.properties[key] = mergeSchemas(propA, propB);
      } else if (propA) {
        // Only in a - mark as potentially nullable (optional)
        merged.properties[key] = propA;
      } else if (propB) {
        // Only in b - mark as potentially nullable (optional)
        merged.properties[key] = propB;
      }
    }
  }

  // Merge array items
  if (a.type === 'array' && (a.items || b.items)) {
    if (a.items && b.items) {
      merged.items = mergeSchemas(a.items, b.items);
    } else {
      merged.items = a.items || b.items;
    }
  }

  return merged;
}

/**
 * Infer schema from a text string that may contain JSON.
 */
export function inferSchemaFromText(text: string, options: InferenceOptions = {}): OpenAPISchema {
  // Try to parse as JSON
  try {
    const parsed = JSON.parse(text);
    return inferSchema(parsed, options);
  } catch {
    // Not valid JSON - return string schema
    return { type: 'string' };
  }
}
