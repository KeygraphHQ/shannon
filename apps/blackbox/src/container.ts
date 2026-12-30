import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReconService } from './services/recon.js';
import { WorkspaceService } from './services/workspace.js';
import type { RunConfig } from './types/index.js';
import { setPromptsDir } from './utils/agent-common.js';

const __dirname: string = dirname(fileURLToPath(import.meta.url));

/**
 * Constructs all services and manages dependency wiring.
 * One container per run.
 */
export class Container {
  readonly runConfig: RunConfig;
  readonly workspace: WorkspaceService;
  readonly recon: ReconService;

  constructor(runConfig: RunConfig) {
    this.runConfig = {
      ...runConfig,
      promptsDir: runConfig.promptsDir ?? resolvePromptsDir(runConfig.pipelineTesting),
    };

    setPromptsDir(this.runConfig.promptsDir);

    // Create workspace
    this.workspace = new WorkspaceService(this.runConfig.workspaceName);
    this.recon = new ReconService(this.runConfig);
  }
}

// ======================================================================
// Per-workflow Container lifecycle management
// ======================================================================

const containerMap = new Map<string, Container>();

/**
 * Returns an existing Container for the given workflow, or creates and caches a new one.
 * @param workflowId - Unique identifier for the Temporal workflow execution
 * @param runConfig - Configuration used to construct a new Container if one does not already exist
 * @returns The Container instance associated with the workflowId
 */
export function getOrCreateContainer(workflowId: string, runConfig: RunConfig): Container {
  const existing = containerMap.get(workflowId);
  if (existing) {
    return existing;
  }
  const container = new Container(runConfig);
  containerMap.set(workflowId, container);
  return container;
}

/**
 * Removes the Container for a completed or cancelled workflow, allowing its resources to be GC'd.
 * @param workflowId - The workflow whose Container should be removed
 */
export function removeContainer(workflowId: string): void {
  containerMap.delete(workflowId);
}

export function resolvePromptsDir(pipelineTesting: boolean): string {
  return pipelineTesting ? join(__dirname, '..', 'prompts', 'pipeline-testing') : join(__dirname, '..', 'prompts');
}
