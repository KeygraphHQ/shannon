/**
 * Main entry point for HAR to OpenAPI conversion.
 */

import { writeFile } from 'node:fs/promises';
import * as yaml from 'yaml';
import { pipelineLog } from '../pipeline-logger.js';
import { parseHarFile } from './har-parser.js';
import { filterEntriesByPrefix, generateOpenAPI } from './openapi-generator.js';

export interface ConvertOptions {
  harFilePath: string;
  outputPath: string;
  urlPrefix: string;
}

export interface ConvertStats {
  entriesProcessed: number;
  entriesFiltered: number;
  endpointsGenerated: number;
  pathTemplatesIgnored: number;
}

export interface ConvertResult {
  success: boolean;
  error: string | null;
  stats?: ConvertStats;
}

/**
 * Convert a HAR file to OpenAPI specification.
 */
export async function convertHarToOpenAPI(options: ConvertOptions): Promise<ConvertResult> {
  const { harFilePath, outputPath, urlPrefix } = options;

  try {
    // Parse HAR file
    const parseResult = await parseHarFile(harFilePath);

    if (!parseResult.success) {
      return {
        success: false,
        error: parseResult.error,
      };
    }

    const har = parseResult.data;

    // Generate OpenAPI spec
    const spec = generateOpenAPI(har, {
      urlPrefix,
      harFilePath,
    });

    // Calculate stats
    const entriesProcessed = har.entries.length;
    const filteredEntries = filterEntriesByPrefix(har.entries, urlPrefix);
    const entriesFiltered = entriesProcessed - filteredEntries.length;

    const endpointsGenerated = Object.keys(spec.paths).length;

    const pathTemplatesIgnored = (spec['x-path-templates'] || []).filter((t) => t.startsWith('ignore:')).length;

    // Write YAML output
    const yamlContent = yaml.stringify(spec, {
      lineWidth: 0, // Disable line wrapping
      nullStr: '~', // Use ~ for null values
    });

    await writeFile(outputPath, yamlContent, 'utf-8');

    pipelineLog.info('OpenAPI spec written', { outputPath });

    return {
      success: true,
      error: null,
      stats: {
        entriesProcessed,
        entriesFiltered,
        endpointsGenerated,
        pathTemplatesIgnored,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: `Failed to convert HAR to OpenAPI: ${message}`,
    };
  }
}

export type { OpenAPISpec } from './openapi-generator.js';
// Re-export types and functions that may be needed externally
export { filterEntriesByPrefix, generateOpenAPI, isStaticAsset } from './openapi-generator.js';
