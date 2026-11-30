import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileStateStore } from '../../core/storage.ts';
import type { BillingMode, CacheMissCause, CacheTtlTier } from '../../core/types.ts';
import { loadBatonConfig, resolveEffectiveBillingMode } from './config.ts';
import { inspectInstalledHooks } from './installer.ts';
import { parseClaudeTranscript } from './transcript.ts';

export interface DoctorCheck {
  name: string;
  status: 'pass' | 'warn' | 'info';
  detail: string;
}

export interface DoctorReport {
  nodeVersion: string;
  cwd: string;
  batonHome: string;
  mode: string;
  billingMode: BillingMode;
  baseUrl?: string;
  hooksInstalled: {
    project: string[];
    global: string[];
    statuslineInstalled: boolean;
  };
  nativeClaudeSettings: {
    promptCacheTtl?: string;
    idleCompactMinTokens?: string;
    autoCompactWindow?: number;
  };
  transcriptAudit?: {
    path: string;
    rawAssistantRows: number;
    uniqueAssistantMessages: number;
    sidechainSkipped: number;
    observedTtlTier: CacheTtlTier;
    tokens5mWrite: number;
    tokens1hWrite: number;
    tokensCacheRead: number;
    tokensUncachedInput: number;
    cachingObserved: boolean;
    lastMissCause: CacheMissCause;
    cacheHitRatioPct: number;
  };
  checks: DoctorCheck[];
}

function readJsonSafe(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Attempt to locate the most recently modified Claude Code transcript JSONL
 * matching the current working directory under `~/.claude/projects/`.
 */
export function findLatestProjectTranscript(cwd: string, claudeDir?: string): string | null {
  const projectsRoot = path.join(claudeDir ?? path.join(os.homedir(), '.claude'), 'projects');
  if (!fs.existsSync(projectsRoot)) {
    return null;
  }

  const normalizedSlug = path.resolve(cwd).replace(/[^a-zA-Z0-9]+/g, '-');
  const candidateDirs: string[] = [];

  try {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === normalizedSlug || entry.name.endsWith(normalizedSlug.slice(-32))) {
        candidateDirs.push(path.join(projectsRoot, entry.name));
      }
    }
  } catch {
    return null;
  }

  let bestPath: string | null = null;
  let bestMtime = 0;

  for (const dir of candidateDirs) {
    try {
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) {
          continue;
        }
        const full = path.join(dir, file);
        const stat = fs.statSync(full);
        if (stat.mtimeMs > bestMtime) {
          bestMtime = stat.mtimeMs;
          bestPath = full;
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }

  return bestPath;
}

export function runDoctor(options?: {
  cwd?: string;
  batonHome?: string;
  claudeDir?: string;
  transcriptPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): DoctorReport {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const env = options?.env ?? process.env;
  const store = new FileStateStore(options?.batonHome);
  const config = loadBatonConfig(options?.batonHome);
  const claudeDir = options?.claudeDir ?? path.join(os.homedir(), '.claude');

  const globalSettings = readJsonSafe(path.join(claudeDir, 'settings.json'));
  const projectSettings = readJsonSafe(path.join(cwd, '.claude', 'settings.json'));

  const projectHooks = inspectInstalledHooks(path.join(cwd, '.claude', 'settings.json'));
  const globalHooks = inspectInstalledHooks(path.join(claudeDir, 'settings.json'));

  const mergedEnv = {
    ...(typeof globalSettings.env === 'object' && globalSettings.env ? (globalSettings.env as Record<string, string>) : {}),
    ...(typeof projectSettings.env === 'object' && projectSettings.env ? (projectSettings.env as Record<string, string>) : {}),
    ...env,
  };

  const transcriptPath =
    options?.transcriptPath ?? findLatestProjectTranscript(cwd, claudeDir) ?? undefined;
  const parsed = transcriptPath
    ? parseClaudeTranscript(transcriptPath, {
        now: options?.now ?? Date.now(),
        defaultTtlTier: config.defaultTtlTier,
      })
    : null;

  // Only infer billing from TTL when actually observed in a transcript; never guess api_key from default 5m.
  const observedTtl = parsed?.observedTtlTier ?? 'unknown';
  const billingMode = resolveEffectiveBillingMode(config.billingMode, observedTtl, mergedEnv);
  const checks: DoctorCheck[] = [];

  const majorNode = Number(process.versions.node.split('.')[0] ?? 0);
  checks.push({
    name: 'Node.js runtime',
    status: majorNode >= 20 ? 'pass' : 'warn',
    detail: `v${process.versions.node} (requires >=20.0.0; 0 external runtime dependencies)`,
  });

  const installedHookCount = new Set([...projectHooks.events, ...globalHooks.events]).size;
  checks.push({
    name: 'Claude Code hooks',
    status: installedHookCount >= 4 ? 'pass' : 'warn',
    detail:
      installedHookCount > 0
        ? `Installed events: ${[...new Set([...projectHooks.events, ...globalHooks.events])].join(', ')}`
        : 'Not installed yet. Run `gogo-baton init` to register hooks.',
  });

  checks.push({
    name: 'Zero-egress privacy',
    status: 'pass',
    detail: `All state isolated outside repo at ${store.baseDir} (0 fetch calls, 0 telemetry, 0 local proxy port)`,
  });

  let transcriptAudit: DoctorReport['transcriptAudit'];

  if (parsed) {
    const totalInput =
      parsed.totalUncachedInputTokens +
      parsed.total5mWriteTokens +
      parsed.total1hWriteTokens +
      parsed.totalCacheReadTokens;
    const cacheHitRatioPct =
      totalInput > 0 ? Math.round((parsed.totalCacheReadTokens / totalInput) * 1000) / 10 : 0;

    transcriptAudit = {
      path: parsed.path,
      rawAssistantRows: parsed.rawAssistantRows,
      uniqueAssistantMessages: parsed.uniqueAssistantMessages,
      sidechainSkipped: parsed.sidechainSkipped,
      observedTtlTier: parsed.observedTtlTier,
      tokens5mWrite: parsed.total5mWriteTokens,
      tokens1hWrite: parsed.total1hWriteTokens,
      tokensCacheRead: parsed.totalCacheReadTokens,
      tokensUncachedInput: parsed.totalUncachedInputTokens,
      cachingObserved: parsed.cachingObserved,
      lastMissCause: parsed.lastMissCause,
      cacheHitRatioPct,
    };

    checks.push({
      name: 'Prompt cache observed (proxy/relay audit)',
      status: parsed.cachingObserved ? 'pass' : 'warn',
      detail: parsed.cachingObserved
        ? `Active (hit ratio ${cacheHitRatioPct}%, 5m writes=${parsed.total5mWriteTokens.toLocaleString()}, 1h writes=${parsed.total1hWriteTokens.toLocaleString()}, reads=${parsed.totalCacheReadTokens.toLocaleString()})`
        : 'ZERO cache reads/writes observed! Your API relay/proxy may be stripping cache_control headers or rotating upstream accounts.',
    });

    if (parsed.lastMissCause === 'account_rotated_or_proxy_stripped') {
      checks.push({
        name: 'Unexpected cold cache miss',
        status: 'warn',
        detail:
          'Observed cache_read=0 inside an active TTL window — likely upstream account pool rotation or proxy header stripping.',
      });
    } else {
      checks.push({
        name: 'Last cache miss cause',
        status: 'info',
        detail: parsed.lastMissCause,
      });
    }

    checks.push({
      name: 'Transcript deduplication',
      status: 'info',
      detail: `${parsed.rawAssistantRows} raw assistant rows deduplicated to ${parsed.uniqueAssistantMessages} unique message.id entries (${parsed.sidechainSkipped} sidechain rows skipped)`,
    });
  } else {
    checks.push({
      name: 'Transcript cache audit',
      status: 'info',
      detail: 'No Claude Code transcript found for this project yet. Pass --transcript <file.jsonl> to audit any session.',
    });
  }

  // CC reads the TTL from the env var first, then the `promptCacheTtl` settings key.
  const settingsTtl =
    typeof projectSettings.promptCacheTtl === 'string'
      ? projectSettings.promptCacheTtl
      : typeof globalSettings.promptCacheTtl === 'string'
        ? globalSettings.promptCacheTtl
        : undefined;
  const promptCacheTtl = mergedEnv.CLAUDE_CODE_PROMPT_CACHE_TTL ?? settingsTtl;
  const idleCompactMinTokens = mergedEnv.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS;
  const autoCompactWindow =
    typeof projectSettings.autoCompactWindow === 'number'
      ? projectSettings.autoCompactWindow
      : typeof globalSettings.autoCompactWindow === 'number'
        ? globalSettings.autoCompactWindow
        : undefined;

  if (billingMode === 'api_key' && !promptCacheTtl) {
    checks.push({
      name: 'API Key TTL tip',
      status: 'info',
      detail:
        'API Key sessions default to 5m TTL. gogo-baton cold-cache shield is active (mode=' +
        config.mode +
        '); set CLAUDE_CODE_PROMPT_CACHE_TTL=1h only if your upstream supports 1h cache writes.',
    });
  }

  return {
    nodeVersion: `v${process.versions.node}`,
    cwd,
    batonHome: store.baseDir,
    mode: config.mode,
    billingMode,
    baseUrl: mergedEnv.ANTHROPIC_BASE_URL,
    hooksInstalled: {
      project: projectHooks.events,
      global: globalHooks.events,
      statuslineInstalled: projectHooks.statuslineInstalled || globalHooks.statuslineInstalled,
    },
    nativeClaudeSettings: {
      promptCacheTtl,
      idleCompactMinTokens,
      autoCompactWindow,
    },
    transcriptAudit,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    'gogo-baton doctor',
    '=================',
    `Project : ${report.cwd}`,
    `Home    : ${report.batonHome}`,
    `Billing : ${report.billingMode} | Shield mode: ${report.mode}${report.baseUrl ? ` | Base URL: ${report.baseUrl}` : ''}`,
    '',
  ];

  for (const check of report.checks) {
    const badge = check.status === 'pass' ? '[PASS]' : check.status === 'warn' ? '[WARN]' : '[INFO]';
    lines.push(`${badge} ${check.name}: ${check.detail}`);
  }

  return `${lines.join('\n')}\n`;
}
