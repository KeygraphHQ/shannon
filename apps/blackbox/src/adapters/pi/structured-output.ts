import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export const SUBMIT_RESULT_DIRECTIVE =
  '\n\nYou MUST call the submit_result tool exactly once as your final action to return your structured findings. Do not output the JSON as text — always use the submit_result tool.';

type JsonSchema = Record<string, unknown>;

export interface ValidationResult<T> {
  success: boolean;
  value?: T;
  errors: string[];
}

function schemaTypeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return Number.isInteger(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function validateSchema(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  const enumValues = schema.enum as unknown[] | undefined;
  if (enumValues && !enumValues.includes(value)) {
    errors.push(`${path} must be one of: ${enumValues.join(', ')}`);
    return;
  }

  const type = schema.type;
  const types = Array.isArray(type) ? type : type ? [type] : [];
  if (types.length > 0 && !types.some((schemaType) => schemaTypeMatches(String(schemaType), value))) {
    errors.push(`${path} must be ${types.join(' or ')}`);
    return;
  }

  if (schema.anyOf && Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some((candidate) => {
      const candidateErrors: string[] = [];
      validateSchema(candidate as JsonSchema, value, path, candidateErrors);
      return candidateErrors.length === 0;
    });
    if (!matches) {
      errors.push(`${path} does not match any allowed schema`);
    }
    return;
  }

  if (schema.oneOf && Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((candidate) => {
      const candidateErrors: string[] = [];
      validateSchema(candidate as JsonSchema, value, path, candidateErrors);
      return candidateErrors.length === 0;
    });
    if (matches.length !== 1) {
      errors.push(`${path} must match exactly one allowed schema`);
    }
    return;
  }

  if (schema.type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const objectValue = value as Record<string, unknown>;
    const properties = (schema.properties as Record<string, JsonSchema> | undefined) ?? {};
    const required = (schema.required as string[] | undefined) ?? [];

    for (const key of required) {
      if (!(key in objectValue)) {
        errors.push(`${path}.${key} is required`);
      }
    }

    for (const [key, propValue] of Object.entries(objectValue)) {
      const childSchema = properties[key];
      if (!childSchema) {
        if (schema.additionalProperties === false) {
          errors.push(`${path}.${key} is not allowed`);
        }
        continue;
      }
      validateSchema(childSchema, propValue, `${path}.${key}`, errors);
    }
  }

  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    const itemSchema = schema.items as JsonSchema;
    value.forEach((item, index) => {
      validateSchema(itemSchema, item, `${path}[${index}]`, errors);
    });
  }
}

export function validateStructuredOutput<T>(schema: Record<string, unknown>, value: unknown): ValidationResult<T> {
  const errors: string[] = [];
  validateSchema(schema, value, '$', errors);
  return errors.length === 0 ? { success: true, value: value as T, errors } : { success: false, errors };
}

export function buildSubmitResultTool<T>(
  schema: Record<string, unknown>,
  onResult: (result: T) => void,
): ToolDefinition {
  return defineTool({
    name: 'submit_result',
    label: 'Submit Result',
    description: 'Return your final structured answer. Call exactly once as your last action.',
    promptSnippet: 'submit_result - Submit your structured output. Must be called exactly once.',
    promptGuidelines: [
      'You MUST call submit_result exactly once as your final action.',
      'Fill every required parameter. Do not output JSON as text.',
    ],
    parameters: Type.Unsafe(schema),
    async execute(_toolCallId, params) {
      const validation = validateStructuredOutput<T>(schema, params);
      if (!validation.success) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Invalid structured result: ${validation.errors.join('; ')}`,
            },
          ],
          isError: true,
          details: validation.errors,
        };
      }
      onResult(validation.value as T);
      return {
        content: [{ type: 'text' as const, text: 'Result submitted.' }],
        details: params,
        terminate: true,
      };
    },
  });
}
