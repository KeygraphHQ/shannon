import type { Models, ScanConfig } from './config.js';

export interface RunConfig {
  url: string;
  scanConfig: ScanConfig;
  pipelineTesting: boolean;
  workspaceName: string | null;
  maxIterations: number;
  models: Models;
  promptsDir: string;
}
