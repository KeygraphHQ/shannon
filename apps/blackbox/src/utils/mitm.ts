import type { ChildProcess } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import type { ConvertResult } from './har-to-openapi/index.js';
import { convertHarToOpenAPI } from './har-to-openapi/index.js';
import { pipelineLog } from './pipeline-logger.js';

const execFileAsync: (
  file: string,
  args: string[],
  options?: { encoding: string; timeout?: number },
) => Promise<{ stdout: string; stderr: string }> = promisify(execFile) as never;

const mitmProcesses = new Map<string, ChildProcess>();
const MITM_STOP_TIMEOUT_MS = 5000;

interface PortResult {
  success: boolean;
  port: number | null;
  error: string | null;
}

export function getFreePort(): Promise<PortResult> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => {
        pipelineLog.debug(`Kernel assigned free port ${port}`);
        resolve({ success: true, port, error: null });
      });
    });
    server.on('error', (err: Error) => {
      resolve({ success: false, port: null, error: `Failed to allocate port: ${err.message}` });
    });
  });
}

function setupExitHandlers(): void {
  // Last-resort reap of any leftover proxies on normal process exit. Signal
  // handling and uncaughtException policy belong to the worker (worker.ts owns
  // graceful SIGINT/SIGTERM shutdown); a utility must not process.exit or kill
  // sibling scans' proxies mid-flight. Per-activity stopMitmProxy (recon's
  // try/finally) handles the normal cleanup path.
  const cleanup = (): void => {
    for (const [key, proc] of mitmProcesses) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already dead
      }
      mitmProcesses.delete(key);
    }
  };

  process.on('exit', cleanup);
}

let exitHandlersRegistered = false;

interface StartMitmOptions {
  harFilePath?: string;
}

interface StartMitmResult {
  success: boolean;
  pid: number | null;
  port: number | null;
  error: string | null;
}

export async function startMitmProxy({
  harFilePath = './output.har',
}: StartMitmOptions = {}): Promise<StartMitmResult> {
  if (!exitHandlersRegistered) {
    setupExitHandlers();
    exitHandlersRegistered = true;
  }

  const existing = mitmProcesses.get(harFilePath);
  if (existing && (existing.exitCode !== null || existing.signalCode !== null || existing.killed)) {
    mitmProcesses.delete(harFilePath);
  } else if (existing) {
    return {
      success: false,
      pid: null,
      port: null,
      error: `mitmproxy is already running for ${harFilePath}`,
    };
  }

  const portResult: PortResult = await getFreePort();
  if (!portResult.success) {
    return { success: false, pid: null, port: null, error: portResult.error };
  }
  const port: number = portResult.port!;

  return new Promise((resolve) => {
    let resolved = false;
    let stderrOutput = '';

    try {
      const proc: ChildProcess = spawn(
        'mitmdump',
        [
          '-q',
          '--ssl-insecure',
          '--listen-port',
          String(port),
          '--set',
          `hardump=${harFilePath}`,
          '--set',
          'http2=false',
          '--ignore-hosts',
          '^.*\\.googleapis\\.com$',
          '--ignore-hosts',
          '^.*\\.gstatic\\.com$',
          '--ignore-hosts',
          '^.*\\.google\\.com$',
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      const cleanupProcess = (): void => {
        if (mitmProcesses.get(harFilePath) === proc) {
          mitmProcesses.delete(harFilePath);
        }
      };

      proc.on('error', (err: Error) => {
        cleanupProcess();
        if (!resolved) {
          resolved = true;
          resolve({
            success: false,
            pid: null,
            port: null,
            error: `Failed to start mitmdump: ${err.message}`,
          });
        }
      });

      proc.on('exit', (code: number | null) => {
        cleanupProcess();
        if (!resolved) {
          resolved = true;
          resolve({
            success: false,
            pid: null,
            port: null,
            error: `mitmdump exited unexpectedly with code ${code}: ${stderrOutput}`,
          });
        }
      });

      proc.on('close', cleanupProcess);

      proc.stderr!.on('data', (data: Buffer) => {
        stderrOutput += data.toString();
      });

      proc.stdout!.on('data', () => {
        // Proxy stdout contains target traffic; drop on the floor
      });

      mitmProcesses.set(harFilePath, proc);

      setTimeout(() => {
        if (!resolved && proc.pid) {
          resolved = true;
          pipelineLog.info('Proxy started', { port, harFilePath });
          resolve({ success: true, pid: proc.pid, port, error: null });
        }
      }, 1500);
    } catch (err) {
      if (!resolved) {
        resolved = true;
        mitmProcesses.delete(harFilePath);
        resolve({ success: false, pid: null, port: null, error: (err as Error).message });
      }
    }
  });
}

interface StopMitmResult {
  success: boolean;
  error: string | null;
}

export function stopMitmProxy(harFilePath: string): Promise<StopMitmResult> {
  return new Promise((resolve) => {
    const proc = mitmProcesses.get(harFilePath);
    if (!proc) {
      resolve({ success: false, error: `No mitmproxy process running for ${harFilePath}` });
      return;
    }

    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    const finish = (code: number | null, error: string | null = null): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      mitmProcesses.delete(harFilePath);
      pipelineLog.info('Proxy terminated', { exitCode: code });
      resolve({ success: error === null, error });
    };

    if (proc.exitCode !== null || proc.signalCode !== null) {
      finish(proc.exitCode);
      return;
    }

    proc.once('close', (code: number | null) => finish(code));
    proc.once('exit', (code: number | null) => finish(code));
    proc.once('error', (err: Error) => finish(null, err.message));

    timeout = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already dead
      }
      finish(null, 'Timed out waiting for mitmproxy to terminate');
    }, MITM_STOP_TIMEOUT_MS);

    proc.kill('SIGTERM');
  });
}

interface ConvertHarOptions {
  harFilePath: string;
  outputPath: string;
  urlPrefix: string;
}

export async function convertHarToSwagger({
  harFilePath,
  outputPath,
  urlPrefix,
}: ConvertHarOptions): Promise<ConvertResult> {
  pipelineLog.info('Converting HAR to OpenAPI spec', { harFilePath });
  return await convertHarToOpenAPI({ harFilePath, outputPath, urlPrefix });
}

interface WhatWebResult {
  success: boolean;
  output: string | null;
  error: string | null;
}

export async function runWhatWeb(url: string, outputPath: string): Promise<WhatWebResult> {
  const normalizedUrl: string = url.replace(/\/\/localhost([:/])/g, '//127.0.0.1$1');
  let host: string;
  try {
    host = new URL(normalizedUrl).host;
  } catch {
    host = '<unparseable>';
  }
  pipelineLog.info('Running WhatWeb', { host });

  try {
    const { stdout } = await execFileAsync(
      'whatweb',
      ['--color=never', '-a', '3', '-v', '--open-timeout', '30', '--read-timeout', '60', normalizedUrl],
      { encoding: 'utf-8', timeout: 120000 },
    );

    writeFileSync(outputPath, stdout);
    pipelineLog.info('WhatWeb fingerprint saved', { outputPath });

    return { success: true, output: stdout, error: null };
  } catch (err) {
    const errorMsg: string = `Failed to run whatweb: ${(err as Error).message}`;
    pipelineLog.error(errorMsg);
    return { success: false, output: null, error: errorMsg };
  }
}
