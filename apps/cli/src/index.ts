/**
 * Shannon CLI — AI Pentester for Web Apps and APIs
 *
 * Unified CLI supporting two modes:
 *   Local mode: Run from cloned repo — builds locally, mounts prompts, uses ./workspaces/
 *   NPX mode:   Run via npx — pulls from Docker Hub, uses ~/.shannon/
 *
 * Mode is auto-detected based on presence of Dockerfile + docker-compose.yml + prompts/
 * in the current working directory.
 */

import { ArgError, parseArgs, YES_FLAGS } from './args.js';
import { build } from './commands/build.js';
import { logs } from './commands/logs.js';
import { reset } from './commands/reset.js';
import { scans } from './commands/scans.js';
import { setup } from './commands/setup.js';
import { start } from './commands/start.js';
import { status } from './commands/status.js';
import { stop } from './commands/stop.js';
import { hasExportedCredentials } from './env.js';
import { crash, enableJsonErrors, fail, failUsage, failWith, jsonErrorsEnabled } from './errors.js';
import { availableCommands, helpTopics, isHelpableCommand, printCommandHelp, START_OPTIONS } from './help.js';
import { configFileExists } from './home.js';
import { commandPrefix, getMode, isLocal, type Mode } from './mode.js';
import { displaySplash } from './splash.js';
import { closestMatch } from './suggest.js';
import { stdoutIsTerminal } from './tty.js';
import { getVersion, getVersionLine } from './version.js';
import { resolveDefaultWorkspace } from './workspaces.js';

/**
 * Refuse to run as root or under sudo. The worker container's Linux UID remapping
 * (docker.ts) stamps bind-mounted files with the invoking user's real uid/gid; under
 * sudo that uid is 0, so the repo, workspace, and report files would come back
 * owned by root instead of the person who ran the scan.
 */
function blockSudo(): void {
  const isSudo = !!process.env.SUDO_USER;
  const isRoot = process.geteuid?.() === 0;
  if (!isSudo && !isRoot) return;

  const linuxHints =
    process.platform === 'linux'
      ? ['Configure Docker to run without sudo first:', 'https://docs.docker.com/engine/install/linux-postinstall']
      : [];

  if (isSudo) {
    failWith(
      'CLI_PRECONDITION_FAILED',
      'Shannon must not be run with sudo.',
      'Re-run this command as your normal user.',
      ...linuxHints,
    );
  }
  failWith(
    'CLI_PRECONDITION_FAILED',
    'Shannon must not be run as the root user.',
    'Switch to a regular user account and re-run this command.',
    ...linuxHints,
  );
}

/** Refuse to run on native Windows. WSL2 reports `linux`, so it is unaffected. */
function blockNativeWindows(): void {
  if (process.platform !== 'win32') return;

  failWith(
    'CLI_PRECONDITION_FAILED',
    'Shannon does not run on native Windows.',
    'Run Shannon inside WSL2. Setup instructions:',
    'https://github.com/KeygraphHQ/shannon/blob/main/docs/platforms.md',
  );
}

/** Commands whose `--json` output contract extends to failures. */
const JSON_CAPABLE_COMMANDS = new Set(['status', 'scans', 'version', '--version', '-v']);

/**
 * Raw-argv sniff for the JSON error latch, decided before any guard or parse so even
 * a pre-dispatch failure honors it. Latches on `--json` or a malformed `--json=<value>`
 * (which still fails as a parse error — inside the envelope). Any other command that
 * receives `--json` keeps its normal unknown-option behavior.
 */
function wantsJsonErrors(argv: readonly string[]): boolean {
  const command = argv[0];
  if (command === undefined || !JSON_CAPABLE_COMMANDS.has(command)) {
    return false;
  }
  return argv.slice(1).some((arg) => arg === '--json' || arg.startsWith('--json='));
}

/** Render `start`'s flags for the global help, from the same source as `start --help`. */
function renderStartOptions(): string {
  const flagWidth = Math.max(...START_OPTIONS.map(([flag]) => flag.length));
  return START_OPTIONS.map(([flag, desc]) => `  ${flag.padEnd(flagWidth)}  ${desc}`).join('\n');
}

/**
 * Render the command list with the description column aligned. Padding is computed from the
 * widest command, so it lines up regardless of the prefix (`npx @keygraph/shannon` vs `./shannon`).
 */
function renderUsage(prefix: string, mode: Mode): string {
  const rows: ReadonlyArray<readonly [string, string]> = [
    ...(mode === 'local' ? [] : [[`${prefix} setup`, 'Configure credentials'] as const]),
    [`${prefix} start --url <url> --repo <path> [options]`, 'Start a pentest scan'],
    [`${prefix} stop [<workspace>] [--yes]`, 'Stop one scan (default: the single running scan)'],
    [`${prefix} stop --all [--yes]`, 'Stop all scans (Temporal stays up)'],
    [`${prefix} reset`, 'Stop everything and wipe all Temporal data'],
    [`${prefix} logs [<workspace>]`, "Show a scan's live log (default: running or most recent)"],
    [`${prefix} logs [<workspace>] --agent <name>`, "Tail one agent's log; --list-agents to list them"],
    [
      `${prefix} status [<workspace>] [--json]`,
      'Live phase/agent progress of one scan (default: running or most recent)',
    ],
    [`${prefix} scans [--json]`, 'List running and completed scans'],
    ...(mode === 'local' ? [[`${prefix} build [--no-cache]`, 'Build worker image'] as const] : []),
    [`${prefix} version [--json]`, 'Show version'],
    [`${prefix} help`, 'Show this help'],
  ];

  const commandWidth = Math.max(...rows.map(([command]) => command.length));
  return rows.map(([command, desc]) => `  ${command.padEnd(commandWidth)}   ${desc}`).join('\n');
}

/**
 * A boxed "start your first scan" call to action, shown in help when no scans exist
 * yet. Prefix-aware, so local mode renders `./shannon start …`.
 */
function renderFirstScanBox(prefix: string): string {
  const command = `${prefix} start -u <url> -r <path>`;
  const title = 'Start your first scan';
  const padX = 3;
  const inner = Math.max(command.length, title.length) + padX * 2;
  const rule = (left: string, right: string): string => `  ${left}${'─'.repeat(inner)}${right}`;
  const line = (text: string): string => `  │${' '.repeat(padX)}${text}${' '.repeat(inner - padX - text.length)}│`;
  return [rule('╭', '╮'), line(title), line(''), line(command), rule('╰', '╯')].join('\n');
}

function showHelp(withSplash: boolean): void {
  const mode = getMode();
  const prefix = commandPrefix();

  const header = withSplash ? '' : '\nShannon — AI Pentester by Keygraph\n';
  const firstScan = stdoutIsTerminal() ? `\n${renderFirstScanBox(prefix)}\n` : '';

  console.log(`${header}${firstScan}
Usage:
${renderUsage(prefix, mode)}

Options for 'start':
${renderStartOptions()}

Examples:
  ${prefix} start -u https://example.com -r ./my-repo
  ${prefix} start -u https://example.com -r /path/to/repo -c config.yaml -w q1-audit
  ${prefix} logs q1-audit
  ${prefix} stop q1-audit
  ${prefix} reset

Run '${prefix} <command> --help' for help on a specific command.

Docs & source: https://github.com/KeygraphHQ/shannon
`);
}

/**
 * First-run guidance for a bare `npx @keygraph/shannon` invocation when neither a
 * credentials file nor an exported shell credential exists. Walks the user to `setup`.
 */
function showSetupPrompt(): void {
  const prefix = commandPrefix();
  console.log(`
Welcome to Shannon — AI Pentester by Keygraph

No credentials configured yet. To get started, run:

  ${prefix} setup
`);
}

interface ParsedStartArgs {
  url: string;
  repo: string;
  config?: string;
  modelsConfig?: string;
  workspace?: string;
  output?: string;
  pipelineTesting: boolean;
  keepContainer: boolean;
  follow: boolean;
  authOnly: boolean;
  validateModel: boolean;
  php2shell: boolean;
  blackbox: boolean;
  yes: boolean;
}

function parseStartArgs(argv: string[]): ParsedStartArgs {
  const { flags, values } = parseArgs(argv, {
    values: {
      url: ['-u', '--url'],
      repo: ['-r', '--repo'],
      config: ['-c', '--config'],
      modelsConfig: ['--models-config'],
      output: ['-o', '--output'],
      workspace: ['-w', '--workspace'],
    },
    booleans: {
      pipelineTesting: ['--pipeline-testing'],
      keepContainer: ['--keep-container'],
      follow: ['-f', '--follow'],
      authOnly: ['--validate-auth'],
      validateModel: ['--validate-model'],
      php2shell: ['--exp-php2shell'],
      blackbox: ['--blackbox'],
      yes: ['-y', '--yes'],
    },
  });

  const url = values.url ?? '';
  const repo = values.repo ?? '';
  if (!url) {
    failUsage('--url is required', `Usage: ${commandPrefix()} start -u <url> -r <path>`);
  }
  // --exp-php2shell is a network probe and --blackbox scans from the URL alone, so neither reads a
  // repository and -r is optional for them.
  if (!repo && !flags.php2shell && !flags.blackbox) {
    failUsage('--repo is required', `Usage: ${commandPrefix()} start -u <url> -r <path>`);
  }

  const invalidUrlMessage = `Invalid --url ${JSON.stringify(url)}. Expected an HTTP or HTTPS URL.`;
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    failUsage(invalidUrlMessage);
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    failUsage(invalidUrlMessage);
  }

  if (flags.authOnly && flags.validateModel) {
    failUsage('--validate-auth and --validate-model cannot be combined; run one validation at a time');
  }

  if (flags.php2shell && (flags.authOnly || flags.validateModel)) {
    failUsage('--exp-php2shell cannot be combined with --validate-auth or --validate-model');
  }

  if (flags.blackbox && flags.php2shell) {
    failUsage('--blackbox cannot be combined with --exp-php2shell');
  }

  if (flags.authOnly && !values.config) {
    const usage = flags.blackbox
      ? `${commandPrefix()} start --blackbox -u <url> -c <config.yaml> --validate-auth`
      : `${commandPrefix()} start -u <url> -r <path> -c <config.yaml> --validate-auth`;
    failUsage('--validate-auth needs a config file with an authentication block', `Usage: ${usage}`);
  }

  return {
    url,
    repo,
    pipelineTesting: !!flags.pipelineTesting,
    keepContainer: !!flags.keepContainer,
    follow: !!flags.follow,
    authOnly: !!flags.authOnly,
    validateModel: !!flags.validateModel,
    php2shell: !!flags.php2shell,
    blackbox: !!flags.blackbox,
    yes: !!flags.yes,
    ...(values.config && { config: values.config }),
    ...(values.modelsConfig && { modelsConfig: values.modelsConfig }),
    ...(values.workspace && { workspace: values.workspace }),
    ...(values.output && { output: values.output }),
  };
}

/**
 * Resolve the workspace a viewing command (`logs`, `status`) acts on: the name the user
 * gave, or an inferred default. An inferred choice is announced on stderr so it is never a
 * silent guess; when nothing can be inferred, exit with usage guidance.
 */
function resolveViewingWorkspace(positional: string | undefined, usage: string): string {
  if (positional) {
    return positional;
  }

  const target = resolveDefaultWorkspace({ allowFinished: true });
  if (target.kind === 'ok') {
    // In JSON mode stderr is reserved for the single error envelope, so a successful
    // inference stays silent — the JSON payload itself names the chosen workspace.
    if (!jsonErrorsEnabled()) {
      const which = target.running ? 'running scan' : 'most recent scan';
      console.error(`No workspace given; using ${which} "${target.workspace}".`);
    }
    return target.workspace;
  }
  if (target.kind === 'ambiguous') {
    failUsage('Multiple scans are running — specify which one:', `  ${target.running.join(', ')}`, '', usage);
  }
  failUsage('Workspace is required', usage);
}

// === Main Dispatch ===

async function main(): Promise<void> {
  // A reader that closes early (e.g. `shannon logs my-scan | head`) makes writes
  // to stdout raise EPIPE. That's normal for a piped CLI, not a crash — exit quietly
  // instead of letting Node dump an unhandled-error stack trace.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });

  if (wantsJsonErrors(process.argv.slice(2))) {
    enableJsonErrors();
  }

  blockNativeWindows();
  blockSudo();

  const args = process.argv.slice(2);
  const command = args[0];
  const rest = args.slice(1);

  if (command === undefined || command === '--help' || command === '-h') {
    const topic = rest[0];
    if (topic && isHelpableCommand(topic)) {
      printCommandHelp(topic);
    } else {
      const bare = command === undefined;
      if (bare && stdoutIsTerminal()) displaySplash(isLocal() ? undefined : getVersion());
      const needsSetup = bare && !isLocal() && !configFileExists() && !hasExportedCredentials();
      if (needsSetup) {
        showSetupPrompt();
      } else {
        showHelp(bare);
      }
    }
    return;
  }

  // An explicit `help <topic>` names a topic on purpose, so an unknown one is a usage
  // error — unlike `--help <junk>`, where the junk is ignored and global help wins.
  if (command === 'help') {
    const topic = rest[0];
    // A flag (`help --help`) is a help request, not a topic name.
    if (topic === undefined || topic === 'help' || topic.startsWith('-')) {
      showHelp(false);
      return;
    }
    if (isHelpableCommand(topic)) {
      printCommandHelp(topic);
      return;
    }
    const suggestion = closestMatch(topic, helpTopics());
    failUsage(
      `Unknown help topic: ${topic}`,
      ...(suggestion ? [`Did you mean '${suggestion}'?`] : []),
      `Run '${commandPrefix()} help' to see available commands.`,
    );
  }

  // Reachable from any invocation: `-h`/`--help` anywhere wins over the rest of the line.
  if (isHelpableCommand(command) && (rest.includes('-h') || rest.includes('--help'))) {
    printCommandHelp(command);
    return;
  }

  switch (command) {
    case 'start': {
      const parsed = parseStartArgs(rest);
      await start({ ...parsed, version: getVersion() });
      break;
    }
    case 'stop': {
      const { flags, positionals } = parseArgs(rest, {
        booleans: { all: ['--all'], yes: YES_FLAGS },
        maxPositionals: 1,
      });
      await stop({ all: !!flags.all, yes: !!flags.yes, ...(positionals[0] && { workspace: positionals[0] }) });
      break;
    }
    case 'reset': {
      // reset is all-or-nothing; a stray name likely means the user wanted `stop <name>`.
      parseArgs(rest, {
        positionalHint: 'reset takes no workspace argument. To stop one scan, use: stop <name>',
      });
      await reset();
      break;
    }
    case 'logs': {
      const { flags, values, positionals } = parseArgs(rest, {
        booleans: { listAgents: ['--list-agents'] },
        values: { agent: ['--agent'] },
        maxPositionals: 1,
      });
      const workspaceId = resolveViewingWorkspace(
        positionals[0],
        `Usage: ${commandPrefix()} logs [<workspace>] [--agent <name>] [--list-agents]`,
      );
      logs(workspaceId, {
        ...(values.agent !== undefined && { agent: values.agent }),
        ...(flags.listAgents && { listAgents: true }),
      });
      break;
    }
    case 'status': {
      const { flags, positionals } = parseArgs(rest, { booleans: { json: ['--json'] }, maxPositionals: 1 });
      const usage = `Usage: ${commandPrefix()} status [<workspace>] [--json]`;
      const workspaceId = resolveViewingWorkspace(positionals[0], usage);
      await status(workspaceId, { json: !!flags.json });
      break;
    }
    case 'scans': {
      const { flags } = parseArgs(rest, { booleans: { json: ['--json'] } });
      scans({ json: !!flags.json });
      break;
    }
    case 'setup':
      if (getMode() === 'local') {
        fail('setup is only available in npx mode. In local mode, use .env');
      }
      parseArgs(rest, {});
      await setup();
      break;
    case 'build': {
      const { flags } = parseArgs(rest, { booleans: { noCache: ['--no-cache'] } });
      build(!!flags.noCache, getVersion());
      break;
    }
    case 'version':
    case '--version':
    case '-v': {
      const { flags } = parseArgs(rest, { booleans: { json: ['--json'] } });
      if (flags.json) {
        console.log(JSON.stringify({ version: getVersion(), mode: getMode() }, null, 2));
      } else {
        console.log(getVersionLine());
      }
      break;
    }
    default: {
      const prefix = commandPrefix();
      const suggestion = closestMatch(command, availableCommands());
      const hints = [
        ...(suggestion ? [`Did you mean '${suggestion}'?`] : []),
        `Run '${prefix} help' to see available commands.`,
      ];
      failUsage(`Unknown command: ${command}`, ...hints);
    }
  }
}

main().catch((err) => {
  if (err instanceof ArgError) {
    failUsage(err.message, `Run "${commandPrefix()} help" for usage`);
  }
  crash(err);
});
