#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditRealTranscript,
  formatBenchmarkMarkdown,
  runOfflineSimulation,
} from '../../bench/analyze.ts';
import {
  TicketStore,
  formatDoctorReport,
  handlePostCompact,
  handlePreCompact,
  handleSessionEnd,
  handleSessionStart,
  handleUserPromptSubmit,
  installClaudeHooks,
  loadBatonConfig,
  runDoctor,
  runStatuslineProbe,
  saveBatonConfig,
  uninstallClaudeHooks,
} from '../adapters/claude-code/index.ts';
import type { ClaudeHookInput, HookMode } from '../adapters/claude-code/index.ts';
import { FileStateStore } from '../core/storage.ts';

const VERSION = '0.1.0';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else if (token === '-v') {
      flags.version = true;
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function getFlagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' ? value : undefined;
}

function readStdinSync(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export interface CliIo {
  stdin?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  batonHome?: string;
  claudeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

const HELP_TEXT = `gogo-baton v${VERSION} — Zero-dependency prompt cache guard & baton relay CLI

Usage:
  gogo-baton init [--global] [--statusline] [--mode block|warn|off]
  gogo-baton uninstall [--global]
  gogo-baton doctor [--transcript <path>] [--json]
  gogo-baton bench [--transcript <path>] [--model sonnet|opus|haiku] [--json]
  gogo-baton status [--json]
  gogo-baton resume [<ticket-id>]
  gogo-baton statusline [--chain "<existing-statusline-cmd>"]
  gogo-baton hook <user-prompt-submit|session-end|session-start|pre-compact|post-compact>

Privacy guarantee:
  0 runtime dependencies · 0 network calls · 0 telemetry · 0 local proxy ports.
  All local artifacts live outside your repo at ~/.gogo-baton/.
`;

export function runCli(argv: string[], io?: CliIo): number {
  const writeOut = io?.stdout ?? ((s: string) => process.stdout.write(s));
  const writeErr = io?.stderr ?? ((s: string) => process.stderr.write(s));
  const { positionals, flags } = parseArgs(argv);

  if (flags.version) {
    writeOut(`gogo-baton ${VERSION}\n`);
    return 0;
  }

  const command = positionals[0];
  if (!command || flags.help || command === 'help') {
    writeOut(HELP_TEXT);
    return 0;
  }

  const cwd = path.resolve(getFlagString(flags, 'cwd') ?? io?.cwd ?? process.cwd());
  const batonHome = io?.batonHome;
  const now = io?.now ?? Date.now();

  if (command === 'init') {
    const modeFlag = getFlagString(flags, 'mode');
    if (modeFlag === 'block' || modeFlag === 'warn' || modeFlag === 'off') {
      saveBatonConfig({ mode: modeFlag as HookMode }, batonHome);
    } else {
      saveBatonConfig({}, batonHome);
    }

    const res = installClaudeHooks({
      cwd,
      global: Boolean(flags.global),
      claudeDir: io?.claudeDir,
      withStatusline: Boolean(flags.statusline),
      binCommand: getFlagString(flags, 'bin'),
    });

    writeOut(`Installed gogo-baton hooks into ${res.settingsPath}\n`);
    writeOut(`Events: ${res.installedEvents.join(', ')}\n`);
    if (res.statuslineChainedFrom) {
      writeOut(`Statusline chained cleanly around existing command: ${res.statuslineChainedFrom}\n`);
    } else if (flags.statusline) {
      writeOut('Statusline cache probe enabled.\n');
    }
    writeOut('Run `gogo-baton doctor` to verify cache TTL & proxy behavior.\n');
    return 0;
  }

  if (command === 'uninstall') {
    const res = uninstallClaudeHooks({
      cwd,
      global: Boolean(flags.global),
      claudeDir: io?.claudeDir,
    });
    writeOut(`Removed gogo-baton hooks from ${res.settingsPath}\n`);
    if (res.removedEvents.length > 0) {
      writeOut(`Removed events: ${res.removedEvents.join(', ')}\n`);
    }
    if (res.restoredStatusline) {
      writeOut(`Restored original statusLine command: ${res.restoredStatusline}\n`);
    }
    return 0;
  }

  if (command === 'doctor') {
    const report = runDoctor({
      cwd,
      batonHome,
      claudeDir: io?.claudeDir,
      transcriptPath: getFlagString(flags, 'transcript'),
      env: io?.env,
      now,
    });
    if (flags.json) {
      writeOut(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      writeOut(formatDoctorReport(report));
    }
    return 0;
  }

  if (command === 'bench' || command === 'benchmark') {
    const transcript = getFlagString(flags, 'transcript');
    // Real transcripts are priced per request by their own model id unless --model is given.
    const model = getFlagString(flags, 'model');
    const report = transcript
      ? auditRealTranscript(transcript, model)
      : runOfflineSimulation(model ?? 'claude-sonnet');
    if (flags.json) {
      writeOut(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      writeOut(`${formatBenchmarkMarkdown(report)}\n`);
    }
    return 0;
  }

  if (command === 'status') {
    const store = new FileStateStore(batonHome);
    const config = loadBatonConfig(batonHome);
    const tickets = new TicketStore(store).listActiveTickets(cwd, now);
    const projectDir = store.getProjectDir(cwd);
    const sessionsDir = path.join(projectDir, 'sessions');
    const sessionIds = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : [];

    const payload = {
      cwd,
      projectHash: store.getProjectHash(cwd),
      batonHome: store.baseDir,
      mode: config.mode,
      sessionsTracked: sessionIds.length,
      activeTickets: tickets.map((t) => ({
        ticketId: t.ticketId,
        sourceSessionId: t.sourceSessionId,
        cleared: Boolean(t.clearedAt),
        quote: t.quote,
        promptPreview: t.originalPrompt.slice(0, 80),
      })),
    };

    if (flags.json) {
      writeOut(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      writeOut(`gogo-baton status (${cwd})\n`);
      writeOut(`Home: ${payload.batonHome} | Mode: ${payload.mode} | Sessions: ${payload.sessionsTracked}\n`);
      if (payload.activeTickets.length === 0) {
        writeOut('Active baton tickets: none\n');
      } else {
        writeOut(`Active baton tickets (${payload.activeTickets.length}):\n`);
        for (const t of payload.activeTickets) {
          writeOut(`  - ${t.ticketId} [${t.cleared ? 'armed' : 'pending'}]: ${t.promptPreview}\n`);
        }
      }
    }
    return 0;
  }

  if (command === 'resume') {
    const store = new FileStateStore(batonHome);
    const ticketStore = new TicketStore(store);
    const targetId = positionals[1];
    const ticket = targetId
      ? ticketStore.getTicketById(cwd, targetId)
      : ticketStore.listActiveTickets(cwd, now)[0] ?? null;

    if (!ticket) {
      writeErr(
        targetId
          ? `No baton ticket found with id "${targetId}" for ${cwd}\n`
          : `No active baton tickets found for ${cwd}\n`,
      );
      return 1;
    }

    writeOut(`${ticket.checkpointMarkdown.trim()}\n\n## Pending User Request\n${ticket.originalPrompt}\n`);
    return 0;
  }

  if (command === 'statusline') {
    const rawStdin = io?.stdin ?? readStdinSync();
    const out = runStatuslineProbe({
      rawStdin,
      chainCommand: getFlagString(flags, 'chain'),
      batonHome,
      now,
    });
    if (out) {
      writeOut(`${out}\n`);
    }
    return 0;
  }

  if (command === 'hook') {
    const event = positionals[1];
    const rawStdin = io?.stdin ?? readStdinSync();
    let payload: ClaudeHookInput = {};
    try {
      payload = rawStdin.trim() ? (JSON.parse(rawStdin) as ClaudeHookInput) : {};
    } catch {
      return 0; // Failsafe: malformed stdin never breaks Claude Code.
    }

    const runtime = { batonHome, now, env: io?.env };
    let res: { exitCode: number; stdout?: string; stderr?: string };

    switch (event) {
      case 'user-prompt-submit':
        res = handleUserPromptSubmit(payload, runtime);
        break;
      case 'session-end':
        res = handleSessionEnd(payload, runtime);
        break;
      case 'session-start':
        res = handleSessionStart(payload, runtime);
        break;
      case 'pre-compact':
        res = handlePreCompact(payload, runtime);
        break;
      case 'post-compact':
        res = handlePostCompact(payload, runtime);
        break;
      default:
        return 0;
    }

    if (res.stdout) {
      writeOut(`${res.stdout}\n`);
    }
    if (res.stderr) {
      writeErr(`${res.stderr}\n`);
    }
    return res.exitCode;
  }

  writeErr(`Unknown command: ${command}\nRun \`gogo-baton --help\` for usage.\n`);
  return 1;
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const code = runCli(process.argv.slice(2));
  process.exitCode = code;
}
