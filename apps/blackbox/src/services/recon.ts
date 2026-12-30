import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import * as reconAgent from '../agents/recon.js';
import type {
  Authentication,
  Credentials,
  ReconData,
  ReconOutput,
  RunConfig,
  RunMetricsEntry,
} from '../types/index.js';
import { AuthenticationError, InfrastructureError, ReconError } from '../types/index.js';
import { readJsonArtifact } from '../utils/artifact-io.js';
import { computeCredentialLabels, hasCredentials, hasTotpCredentials } from '../utils/credentials.js';
import { logAgentMetrics } from '../utils/logging.js';
import { convertHarToSwagger, runWhatWeb, startMitmProxy, stopMitmProxy } from '../utils/mitm.js';
import { mergeOpenAPISpecs } from '../utils/openapi.js';
import { pipelineLog } from '../utils/pipeline-logger.js';
import type { WorkspacePaths } from './workspace.js';

export interface ReconResult {
  reconData: ReconData;
  metrics: RunMetricsEntry[];
}

/**
 * Encapsulates all Phase 1 (Reconnaissance) logic:
 * WhatWeb fingerprinting, MITM proxy, recon agent execution,
 * HAR-to-OpenAPI conversion, and optional spec merging.
 */
export class ReconService {
  private readonly runConfig: RunConfig;

  constructor(runConfig: RunConfig) {
    this.runConfig = runConfig;
  }

  /**
   * Runs the full Phase 1 reconnaissance pipeline.
   * Throws ReconError if app is unreachable, AuthenticationError if credentials fail.
   * @param paths - Workspace file paths
   * @param skipRecon - Whether to skip recon and load existing deliverables
   * @returns Recon data and collected metrics
   */
  async run(paths: WorkspacePaths, skipRecon: boolean, abortController?: AbortController): Promise<ReconResult> {
    const metrics: RunMetricsEntry[] = [];
    const { url, scanConfig: config } = this.runConfig;
    const credentials: Credentials | Credentials[] | null = config.credentials ?? null;
    const authentication: Authentication | null | undefined = config.authentication ?? null;

    if (skipRecon) {
      pipelineLog.info('Skipping recon (using existing deliverables)');
      pipelineLog.info('Using existing recon-output.json and openapi.yaml');

      const reconData: ReconData = {
        openapi: paths.openapi,
        reconOutput: readJsonArtifact<ReconOutput>(paths.reconOutput, 'recon-output'),
        whatweb: paths.whatweb,
      };
      return { reconData, metrics };
    }

    pipelineLog.phase('recon', 'start');

    // Phase 1A: WhatWeb Fingerprinting (runs in parallel with recon)
    pipelineLog.info('WhatWeb fingerprinting (background)');
    const whatwebPromise = runWhatWeb(url, paths.whatweb);

    // Phase 1B: Recon Agent - Explore and document (parallel with WhatWeb)
    pipelineLog.info('Starting MITM proxy');
    const proxyResult = await startMitmProxy({ harFilePath: paths.har });
    if (!proxyResult.success) {
      throw new InfrastructureError(`Failed to start proxy: ${proxyResult.error}`);
    }
    pipelineLog.info('Proxy started', { port: proxyResult.port });

    // Compute TOTP flag for conditional loading
    const hasTotpEnabled: boolean = hasTotpCredentials(credentials);

    const credentialLabels = computeCredentialLabels(credentials);
    const workspacePath = dirname(paths.reconOutput);

    pipelineLog.agent('recon', 'start');
    let reconOutput: ReconOutput | null = null;
    try {
      const reconResult = await reconAgent.run(url, {
        proxyPort: proxyResult.port ?? undefined,
        credentials: credentials,
        focus: config.focus,
        avoid: config.avoid,
        rulesOfEngagement: config.rules_of_engagement,
        cwd: workspacePath,
        hasTotpEnabled,
        authentication,
        model: this.runConfig.models.recon,
        abortController,
        credentialLabels,
        workspacePath,
        promptsDir: this.runConfig.promptsDir,
      });

      if (reconResult.metrics) {
        metrics.push({ agent: 'recon', ...reconResult.metrics });
        logAgentMetrics('recon', reconResult.metrics);
      }
      if (reconResult.scoutMetrics) {
        metrics.push({ agent: 'scout', ...reconResult.scoutMetrics });
        logAgentMetrics('scout', reconResult.scoutMetrics);
      }

      // Extract and persist structured recon output
      reconOutput = reconResult.reconOutput;
      writeFileSync(paths.reconOutput, JSON.stringify(reconOutput, null, 2));

      // Early termination: app unreachable
      if (reconOutput.status === 'app_unreachable') {
        pipelineLog.error('Recon failed: application unreachable');
        pipelineLog.error(reconOutput.error_details || 'Could not reach the target application.');
        throw new ReconError(reconOutput.error_details || 'Could not reach the target application.');
      }

      // Early termination: credential failures (only when user provided credentials)
      if (
        hasCredentials(credentials) &&
        (reconOutput.auth_status === 'all_failed' || reconOutput.auth_status === 'partial')
      ) {
        pipelineLog.error('Recon failed: credential authentication failed');
        if (reconOutput.auth_failure_details) {
          pipelineLog.error(reconOutput.auth_failure_details);
        }
        if (reconOutput.credential_results && reconOutput.credential_results.length > 0) {
          pipelineLog.error('Credential results:');
          for (const cred of reconOutput.credential_results) {
            const status: string = cred.status === 'success' ? 'SUCCESS' : 'FAILED';
            const reason: string = cred.failure_reason ? ` — ${cred.failure_reason}` : '';
            pipelineLog.error(`  ${cred.identifier}: ${status}${reason}`);
          }
        }
        pipelineLog.error(
          'Please fix the failing credentials in your config file, or remove them to run an assessment without those accounts.',
        );
        throw new AuthenticationError(
          'Credential authentication failed. Fix the failing credentials in your config file, or remove them.',
        );
      }
    } finally {
      pipelineLog.info('Stopping MITM proxy');
      await stopMitmProxy(paths.har);
      await whatwebPromise;
    }

    // Ensure WhatWeb completed (should be done by now since recon takes longer)
    const whatwebResult = await whatwebPromise;
    if (!whatwebResult.success) {
      pipelineLog.warn('WhatWeb failed, continuing without fingerprinting');
    }
    if (!reconOutput) {
      throw new ReconError('Recon agent did not produce output');
    }

    // Phase 1C: HAR-to-OpenAPI Processing
    pipelineLog.info('Processing HAR to OpenAPI');
    if (existsSync(paths.openapi)) {
      unlinkSync(paths.openapi);
    }
    const convertResult = await convertHarToSwagger({
      harFilePath: paths.har,
      outputPath: paths.openapi,
      urlPrefix: url,
    });
    if (!convertResult.success) {
      throw new ReconError(convertResult.error || 'Failed to convert HAR to OpenAPI');
    }

    // Set reconData for strategy phase
    const reconData: ReconData = {
      openapi: paths.openapi,
      reconOutput,
      whatweb: paths.whatweb,
    };

    return { reconData, metrics };
  }

  /**
   * Merges user-provided OpenAPI spec with discovered spec if both exist.
   * @param openapiOutputPath - Path to the discovered OpenAPI spec file
   */
  mergeUserOpenAPI(openapiOutputPath: string): void {
    const { scanConfig: config } = this.runConfig;

    if (config.openapi && existsSync(config.openapi) && existsSync(openapiOutputPath)) {
      pipelineLog.info('Merging with user-provided OpenAPI spec');

      const discoveredYaml: string = readFileSync(openapiOutputPath, 'utf-8');
      const userYaml: string = readFileSync(config.openapi, 'utf-8');

      try {
        const mergeResult = mergeOpenAPISpecs(discoveredYaml, userYaml);
        if (mergeResult.skipped) {
          pipelineLog.info('User OpenAPI spec already merged; skipping');
          return;
        }
        writeFileSync(openapiOutputPath, mergeResult.yaml);

        pipelineLog.info('OpenAPI merge complete', {
          discovered: mergeResult.stats.discovered,
          user: mergeResult.stats.user,
          both: mergeResult.stats.both,
        });
      } catch (err) {
        pipelineLog.error(`Failed to merge specs: ${(err as Error).message}`);
        pipelineLog.error('Using discovered spec only');
      }
    }
  }
}
