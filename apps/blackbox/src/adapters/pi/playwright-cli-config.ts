import { execFile, execSync } from 'node:child_process';
import { mkdirSync, readlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pipelineLog } from '../../utils/pipeline-logger.js';

const execFileAsync = promisify(execFile);

export const HEADLESS: boolean = true;
const IS_DOCKER: boolean = process.env.SHANNON_DOCKER === 'true';

const EXECUTABLE_PATH: string | undefined =
  process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH || (IS_DOCKER ? '/usr/bin/chromium-browser' : undefined);

const STEALTH_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const __dirname: string = dirname(fileURLToPath(import.meta.url));

// scripts/ sits at the package root; this file compiles to dist/adapters/pi.
const SCRIPTS_DIR: string = join(__dirname, '..', '..', '..', 'scripts');

const LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'lockfile', '.lock'];

export interface PlaywrightCliOptions {
  agentName: string;
  proxyPort?: number | undefined;
  headless?: boolean | undefined;
  authProfileDir?: string | undefined;
}

/**
 * Kills a stale Chrome process holding a profile lock and removes lock files.
 * Best-effort cleanup — never throws.
 * @param profileDir - Chrome user data directory to clean up
 */
export function killStaleChrome(profileDir: string): void {
  try {
    let pid: number | undefined;

    try {
      const target = readlinkSync(join(profileDir, 'SingletonLock'));
      // Format: {hostname}-{pid}
      const lastDash = target.lastIndexOf('-');
      if (lastDash !== -1) {
        pid = Number.parseInt(target.substring(lastDash + 1), 10);
      }
    } catch (e: unknown) {
      // ENOENT = no lock file, EINVAL = not a symlink — just clean up files
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EINVAL') {
        console.warn(`[CLEANUP] Unexpected error reading SingletonLock: ${e}`);
      }
    }

    if (pid && !Number.isNaN(pid)) {
      try {
        const output = execSync(`ps -p ${pid} -o comm=`, { encoding: 'utf-8' }).trim();
        if (/chrom/i.test(output)) {
          process.kill(pid, 'SIGTERM');
          console.warn(`[CLEANUP] Killed stale Chrome (PID ${pid})`);
        } else {
          console.warn(`[CLEANUP] PID ${pid} is ${output}, not Chrome — skipping kill`);
        }
      } catch {
        // Process doesn't exist — that's fine, just clean up locks
      }
    }

    for (const lockFile of LOCK_FILES) {
      try {
        unlinkSync(join(profileDir, lockFile));
        console.warn(`[CLEANUP] Removed stale ${lockFile}`);
      } catch {
        // ENOENT is expected — ignore
      }
    }
  } catch (e: unknown) {
    console.warn(`[CLEANUP] Failed to clean up stale Chrome in ${profileDir}: ${e}`);
  }
}

/**
 * Builds the playwright-cli config object with blackbox's stealth/proxy/header
 * defaults. Persistent profiles set both userDataDir and isolated:false — the
 * daemon's base config is isolated:true, so omitting isolated:false silently
 * discards the profile and the login won't persist. Ephemeral profiles set
 * isolated:true with no userDataDir.
 * @param cwd - Agent working directory; outputDir is anchored here
 * @param options - Agent name, optional proxy port, headless flag, auth profile
 */
export function buildPlaywrightCliConfigObject(cwd: string, options: PlaywrightCliOptions): Record<string, unknown> {
  const { proxyPort, headless = HEADLESS, authProfileDir } = options;
  const persistent = !!authProfileDir;

  const launchOptions: Record<string, unknown> = {
    headless,
    args: [
      '--disable-blink-features=AutomationControlled',
      `--user-agent=${STEALTH_USER_AGENT}`,
      '--disable-quic',
      '--disable-features=UseDnsHttpsSvcb',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
    ...(EXECUTABLE_PATH && { executablePath: EXECUTABLE_PATH }),
    ...(IS_DOCKER && { chromiumSandbox: false }),
    ...(proxyPort && { proxy: { server: `http://127.0.0.1:${proxyPort}` } }),
  };

  const browser: Record<string, unknown> = {
    isolated: !persistent,
    ...(persistent && { userDataDir: authProfileDir }),
    ...(EXECUTABLE_PATH && { browserName: 'chromium' }),
    launchOptions,
    contextOptions: {
      ignoreHTTPSErrors: true,
      viewport: { width: 1920, height: 1080 },
      locale: 'en-US',
      userAgent: STEALTH_USER_AGENT,
      extraHTTPHeaders: {
        'Accept-Language': 'en-US,en;q=0.9',
      },
    },
    initScript: [join(SCRIPTS_DIR, 'playwright-network-timeout.js'), join(SCRIPTS_DIR, 'playwright-stealth.js')],
  };

  return {
    codegen: 'none',
    console: { level: 'error' },
    imageResponses: 'omit',
    outputDir: join(cwd, '.playwright-cli'),
    browser,
  };
}

/**
 * Writes <cwd>/.playwright/cli.config.json so `playwright-cli open` auto-loads
 * it from the agent's cwd. Cleans stale Chrome locks for persistent profiles.
 * @param cwd - Agent working directory
 * @param options - Agent name, optional proxy port, headless flag, auth profile
 * @returns Absolute path to the written config file
 */
export function writePlaywrightCliConfig(cwd: string, options: PlaywrightCliOptions): string {
  if (options.authProfileDir) {
    killStaleChrome(options.authProfileDir);
  }
  const config = buildPlaywrightCliConfigObject(cwd, options);
  const configDir = join(cwd, '.playwright');
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, 'cli.config.json');
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return configPath;
}

/**
 * Gracefully closes a named playwright-cli session so cookies/storage flush to
 * the persistent profile. Best-effort — never throws (the agent may have failed
 * before opening a session, or the daemon may already be gone).
 * @param session - Session name passed to `playwright-cli -s=<name>`
 * @param cwd - Agent working directory the session was opened from
 */
export async function closePlaywrightSession(session: string, cwd: string): Promise<void> {
  try {
    await execFileAsync('playwright-cli', [`-s=${session}`, 'close'], { cwd });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    pipelineLog.warn(`[PLAYWRIGHT-CLI] close session '${session}' failed (best-effort): ${msg}`);
  }
}
