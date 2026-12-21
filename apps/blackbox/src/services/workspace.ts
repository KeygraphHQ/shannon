import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipelineLog } from '../utils/pipeline-logger.js';

const SAFE_WORKSPACE_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * Where per-run workspaces live. The Shannon CLI bind-mounts a host directory into the worker
 * container and names it with SHANNON_WORKSPACES_DIR (e.g. /app/workspaces), so a resumed scan
 * reuses the same on-disk run. Absent that (standalone/dev), it falls back to a `runs/` directory
 * resolved relative to the tool directory, not cwd, so the location is stable however the worker
 * is launched.
 *
 * Resolved on each call rather than once at import, because the worker sets SHANNON_WORKSPACES_DIR
 * during startup, which can run after this module is first imported. Reading it eagerly would
 * freeze the fallback path and send every run to an unmounted directory.
 */
function runsDir(): string {
  const configured = process.env.SHANNON_WORKSPACES_DIR;
  if (configured) {
    return resolve(configured);
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../runs');
}

/**
 * Hidden internals dir inside a run. All working artifacts (logs, deliverables, browser state,
 * session.json) live here; only the final report is surfaced to the run root, matching the
 * Shannon pentest layout so a customer browsing a run sees only the report.
 */
export const INTERNAL_DIR = '.shannon';

export interface WorkspacePaths {
  openapi: string;
  reconOutput: string;
  whatweb: string;
  har: string;
  report: string;
}

export function validateWorkspaceName(workspaceName: string): void {
  if (!SAFE_WORKSPACE_NAME.test(workspaceName) || workspaceName === '.' || workspaceName === '..') {
    throw new Error('Workspace name may only contain letters, numbers, dots, underscores, and dashes.');
  }
}

function resolveWorkspacePath(workspaceName: string): string {
  validateWorkspaceName(workspaceName);
  const base = runsDir();
  const workspacePath = resolve(base, workspaceName);
  const relativePath = relative(base, workspacePath);
  if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new Error('Workspace path must stay inside the blackbox runs directory.');
  }
  return workspacePath;
}

/** Manages per-run workspace creation, resolution, and path constants. */
export class WorkspaceService {
  readonly runId: string;
  /** Customer-facing run directory. Only the final report is surfaced here. */
  readonly runRoot: string;
  /** Hidden internals dir (runRoot/.shannon) holding every working artifact. */
  readonly workspacePath: string;
  readonly paths: WorkspacePaths;

  /**
   * Creates or resolves a run directory under ./runs/ and its hidden internals dir.
   * @param workspaceName - Named workspace to create/resume, or null for auto-generated timestamp ID
   */
  constructor(workspaceName: string | null) {
    if (workspaceName) {
      // Use specified workspace name (create if doesn't exist, resume if exists)
      this.runId = workspaceName;
      this.runRoot = resolveWorkspacePath(workspaceName);
      this.workspacePath = resolve(this.runRoot, INTERNAL_DIR);
      if (!existsSync(this.workspacePath)) {
        mkdirSync(this.workspacePath, { recursive: true });
        pipelineLog.info('Created workspace', { path: this.workspacePath });
      } else {
        pipelineLog.info('Resuming existing workspace', { path: this.workspacePath });
      }
    } else {
      // Create new workspace with timestamp-based ID
      this.runId = WorkspaceService.generateRunId();
      this.runRoot = resolve(runsDir(), this.runId);
      this.workspacePath = resolve(this.runRoot, INTERNAL_DIR);
      try {
        mkdirSync(this.workspacePath, { recursive: true });
      } catch (err) {
        throw new Error(`Failed to create run workspace at ${this.workspacePath}: ${(err as Error).message}`);
      }
    }
    this.paths = this.buildPaths();
  }

  /**
   * Checks if all required recon deliverables exist in the workspace.
   * Note: whatweb.txt is excluded since WhatWeb can legitimately fail.
   * @returns True if all required deliverables (openapi.yaml, recon-output.json) exist
   */
  reconDeliverablesExist(): boolean {
    const required: string[] = ['openapi.yaml', 'recon-output.json'];
    return required.every((file) => existsSync(resolve(this.workspacePath, file)));
  }

  /**
   * Builds resolved paths for all workspace-relative output files.
   * @returns Object containing absolute paths for each workspace artifact
   */
  private buildPaths(): WorkspacePaths {
    return {
      openapi: resolve(this.workspacePath, 'openapi.yaml'),
      reconOutput: resolve(this.workspacePath, 'recon-output.json'),
      whatweb: resolve(this.workspacePath, 'whatweb.txt'),
      har: resolve(this.workspacePath, 'output.har'),
      report: resolve(this.workspacePath, 'report.md'),
    };
  }

  /**
   * Returns the absolute path for a credential's Chrome profile directory.
   * @param label - Credential label used to namespace the profile
   * @returns Absolute path to the credential-specific Chromium profile
   */
  profilePathForCredential(label: string): string {
    return resolve(this.workspacePath, `chromium-profile-${label}`);
  }

  /**
   * Returns the absolute path for the unauthenticated Chrome profile directory.
   * @returns Absolute path to the unauthenticated Chromium profile
   */
  profilePathUnauthenticated(): string {
    return resolve(this.workspacePath, 'chromium-profile-unauthenticated');
  }

  /**
   * Deletes every Chromium profile in the workspace. They hold signed-in sessions for the target and
   * are only needed during a run; a resume signs in again.
   * @returns Number of profiles removed
   */
  removeBrowserProfiles(): number {
    let removed = 0;
    for (const entry of readdirSync(this.workspacePath, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('chromium-profile-')) {
        rmSync(resolve(this.workspacePath, entry.name), { recursive: true, force: true });
        removed++;
      }
    }
    return removed;
  }

  /**
   * Generates a unique run ID based on current timestamp.
   * @returns Run ID in format YYYY-MM-DDTHH-MM-SS
   */
  private static generateRunId(): string {
    return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  }
}
