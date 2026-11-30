import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFileSync } from '../../core/storage.ts';

interface HookCommand {
  type: 'command';
  command: string;
}

interface HookMatcherEntry {
  matcher?: string;
  hooks: HookCommand[];
}

interface ClaudeSettingsFile {
  hooks?: Record<string, HookMatcherEntry[]>;
  statusLine?: {
    type?: string;
    command?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

const BATON_MARKER = 'gogo-baton';

function readSettings(settingsPath: string): ClaudeSettingsFile {
  if (!fs.existsSync(settingsPath)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as ClaudeSettingsFile;
  } catch {
    return {};
  }
}

function isBatonCommand(cmd?: string): boolean {
  return typeof cmd === 'string' && cmd.includes(BATON_MARKER);
}

/**
 * A custom `--bin` (e.g. `node /path/to/repo/dist/.../index.js`) may not contain the marker,
 * which made re-init duplicate entries and uninstall/doctor miss them. Append a POSIX shell
 * comment tag so every installed command stays identifiable.
 */
function tagCommand(cmd: string, binPrefix: string): string {
  return binPrefix.includes(BATON_MARKER) ? cmd : `${cmd} # ${BATON_MARKER}`;
}

/** POSIX single-quote a string: nothing inside is expanded by the outer shell. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Recover the original statusLine command from a baton `--chain` wrapper.
 * Supports the current single-quoted form and the legacy v0.1.0 double-quoted form.
 */
export function parseChainedCommand(wrapper: string): string | undefined {
  const flagIdx = wrapper.indexOf('--chain');
  if (flagIdx < 0) {
    return undefined;
  }
  let i = flagIdx + '--chain'.length;
  while (wrapper[i] === ' ' || wrapper[i] === '=') {
    i += 1;
  }
  if (wrapper[i] === '"') {
    const legacy = wrapper.slice(i).match(/^"((?:\\"|[^"])*)"/);
    return legacy?.[1]?.replace(/\\"/g, '"');
  }
  let out = '';
  let consumed = false;
  while (i < wrapper.length) {
    if (wrapper[i] === "'") {
      const end = wrapper.indexOf("'", i + 1);
      if (end < 0) {
        return undefined;
      }
      out += wrapper.slice(i + 1, end);
      i = end + 1;
      consumed = true;
    } else if (wrapper[i] === '\\' && wrapper[i + 1] === "'") {
      out += "'";
      i += 2;
      consumed = true;
    } else {
      break;
    }
  }
  return consumed ? out : undefined;
}

function buildDesiredHooks(binPrefix: string): Record<string, HookMatcherEntry[]> {
  const cmd = (sub: string): HookCommand => ({
    type: 'command',
    command: tagCommand(`${binPrefix} hook ${sub}`, binPrefix),
  });
  return {
    UserPromptSubmit: [{ hooks: [cmd('user-prompt-submit')] }],
    SessionEnd: [{ matcher: 'clear', hooks: [cmd('session-end')] }],
    SessionStart: [{ matcher: 'clear', hooks: [cmd('session-start')] }],
    PreCompact: [{ hooks: [cmd('pre-compact')] }],
    PostCompact: [{ hooks: [cmd('post-compact')] }],
  };
}

export function resolveClaudeSettingsPath(options?: {
  cwd?: string;
  global?: boolean;
  claudeDir?: string;
}): string {
  if (options?.global) {
    const base = options.claudeDir ?? path.join(os.homedir(), '.claude');
    return path.join(base, 'settings.json');
  }
  return path.join(path.resolve(options?.cwd ?? process.cwd()), '.claude', 'settings.json');
}

export function inspectInstalledHooks(settingsPath: string): {
  events: string[];
  statuslineInstalled: boolean;
} {
  const settings = readSettings(settingsPath);
  const events: string[] = [];

  if (settings.hooks && typeof settings.hooks === 'object') {
    for (const [eventName, entries] of Object.entries(settings.hooks)) {
      if (!Array.isArray(entries)) {
        continue;
      }
      const hasBaton = entries.some(
        (entry) => Array.isArray(entry.hooks) && entry.hooks.some((h) => isBatonCommand(h.command)),
      );
      if (hasBaton) {
        events.push(eventName);
      }
    }
  }

  const statuslineInstalled = isBatonCommand(settings.statusLine?.command);
  return { events, statuslineInstalled };
}

/**
 * Idempotently merge gogo-baton hooks (and optional `--chain` statusLine) into Claude Code settings.
 * Preserves all existing user hooks and statusLine commands.
 */
export function installClaudeHooks(options?: {
  cwd?: string;
  global?: boolean;
  claudeDir?: string;
  withStatusline?: boolean;
  binCommand?: string;
}): {
  settingsPath: string;
  installedEvents: string[];
  statuslineChainedFrom?: string;
} {
  const settingsPath = resolveClaudeSettingsPath(options);
  const settings = readSettings(settingsPath);
  const binPrefix = options?.binCommand ?? 'gogo-baton';
  const desired = buildDesiredHooks(binPrefix);

  if (!settings.hooks || typeof settings.hooks !== 'object') {
    settings.hooks = {};
  }

  const installedEvents: string[] = [];
  for (const [eventName, desiredEntries] of Object.entries(desired)) {
    const current = Array.isArray(settings.hooks[eventName]) ? [...settings.hooks[eventName]!] : [];
    const cleaned = current.filter(
      (entry) => !(Array.isArray(entry.hooks) && entry.hooks.some((h) => isBatonCommand(h.command))),
    );
    settings.hooks[eventName] = [...cleaned, ...desiredEntries];
    installedEvents.push(eventName);
  }

  let statuslineChainedFrom: string | undefined;
  if (options?.withStatusline) {
    const existingCmd = settings.statusLine?.command;
    if (existingCmd && !isBatonCommand(existingCmd)) {
      statuslineChainedFrom = existingCmd;
      // Single quotes: the outer shell must not expand `$(...)`, `$VAR` or backticks
      // inside the user's original command (double quotes corrupted it in v0.1.0).
      // Other statusLine keys (padding, refreshInterval, ...) are preserved.
      settings.statusLine = {
        ...settings.statusLine,
        type: 'command',
        command: tagCommand(
          `${binPrefix} statusline --chain ${shellSingleQuote(existingCmd)}`,
          binPrefix,
        ),
      };
    } else if (!existingCmd) {
      settings.statusLine = {
        ...(settings.statusLine ?? {}),
        type: 'command',
        command: tagCommand(`${binPrefix} statusline`, binPrefix),
      };
    }
  }

  atomicWriteFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return { settingsPath, installedEvents, statuslineChainedFrom };
}

/**
 * Cleanly remove only gogo-baton entries from Claude Code settings and unwrap `--chain` statusLine.
 */
export function uninstallClaudeHooks(options?: {
  cwd?: string;
  global?: boolean;
  claudeDir?: string;
}): {
  settingsPath: string;
  removedEvents: string[];
  restoredStatusline?: string;
} {
  const settingsPath = resolveClaudeSettingsPath(options);
  if (!fs.existsSync(settingsPath)) {
    return { settingsPath, removedEvents: [] };
  }

  const settings = readSettings(settingsPath);
  const removedEvents: string[] = [];

  if (settings.hooks && typeof settings.hooks === 'object') {
    for (const [eventName, entries] of Object.entries(settings.hooks)) {
      if (!Array.isArray(entries)) {
        continue;
      }
      const kept = entries.filter(
        (entry) => !(Array.isArray(entry.hooks) && entry.hooks.some((h) => isBatonCommand(h.command))),
      );
      if (kept.length !== entries.length) {
        removedEvents.push(eventName);
      }
      if (kept.length === 0) {
        delete settings.hooks[eventName];
      } else {
        settings.hooks[eventName] = kept;
      }
    }
    if (Object.keys(settings.hooks).length === 0) {
      delete settings.hooks;
    }
  }

  let restoredStatusline: string | undefined;
  const slCmd = settings.statusLine?.command;
  if (slCmd && isBatonCommand(slCmd)) {
    const original = parseChainedCommand(slCmd);
    if (original) {
      restoredStatusline = original;
      settings.statusLine = { ...settings.statusLine, type: 'command', command: restoredStatusline };
    } else {
      delete settings.statusLine;
    }
  }

  atomicWriteFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return { settingsPath, removedEvents, restoredStatusline };
}
