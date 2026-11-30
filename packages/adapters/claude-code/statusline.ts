import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TTL_1H_MS, TTL_5M_MS } from '../../core/cache-guard.ts';
import { FileStateStore, atomicWriteFileSync } from '../../core/storage.ts';
import type { CacheSnapshot, CacheTtlTier } from '../../core/types.ts';

export interface ClaudeStatuslinePayload {
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  model?: { id?: string; display_name?: string } | string;
  context_window?: {
    context_window_size?: number;
    current_usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  prompt_cache?: {
    warm?: boolean;
    ttl?: '5m' | '1h' | string;
    ttl_ms?: number;
    expires_at?: number | string;
    recache_tokens_if_cold?: number;
    caching_observed?: boolean;
  };
}

export interface StoredStatuslineSnapshot {
  sessionId: string;
  cwd: string;
  model?: string;
  transcriptPath?: string;
  snapshot: CacheSnapshot;
}

function parseExpiresAt(raw: number | string | undefined): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function parseTtlTier(ttl?: string, ttlMs?: number): { ttlTier: CacheTtlTier; ttlMs: number } {
  if (ttl === '1h' || (ttlMs !== undefined && ttlMs >= 30 * 60 * 1000)) {
    return { ttlTier: '1h', ttlMs: ttlMs ?? TTL_1H_MS };
  }
  if (ttl === '5m' || (ttlMs !== undefined && ttlMs > 0)) {
    return { ttlTier: '5m', ttlMs: ttlMs ?? TTL_5M_MS };
  }
  return { ttlTier: '5m', ttlMs: TTL_5M_MS };
}

export function extractStatuslineSnapshot(
  payload: ClaudeStatuslinePayload,
  now = Date.now(),
): StoredStatuslineSnapshot | null {
  const cwd = payload.cwd;
  const sessionId = payload.session_id;
  if (!cwd || !sessionId) {
    return null;
  }

  const pc = payload.prompt_cache;
  const usage = payload.context_window?.current_usage;
  const usageTotal =
    (usage?.input_tokens ?? 0) +
    (usage?.cache_read_input_tokens ?? 0) +
    (usage?.cache_creation_input_tokens ?? 0);

  const recacheTokens = pc?.recache_tokens_if_cold ?? usageTotal;
  const contextTokens = Math.max(usageTotal, recacheTokens);
  const { ttlTier, ttlMs } = parseTtlTier(pc?.ttl, pc?.ttl_ms);
  const expiresAt = parseExpiresAt(pc?.expires_at);

  const warm =
    typeof pc?.warm === 'boolean'
      ? pc.warm
      : expiresAt !== undefined
        ? now < expiresAt - 15_000
        : false;

  const cachingObserved =
    pc?.caching_observed ??
    ((usage?.cache_read_input_tokens ?? 0) > 0 || (usage?.cache_creation_input_tokens ?? 0) > 0);

  const model =
    typeof payload.model === 'string'
      ? payload.model
      : payload.model?.id ?? payload.model?.display_name;

  const snapshot: CacheSnapshot = {
    source: 'statusline',
    observedAt: now,
    lastHitAt: expiresAt !== undefined ? expiresAt - ttlMs : undefined,
    ttlMs,
    ttlTier,
    warm,
    expiresAt,
    contextTokens,
    recacheTokensIfCold: recacheTokens,
    cachingObserved,
    lastMissCause: warm ? 'none' : expiresAt !== undefined ? 'ttl_expired' : 'cold_start',
    estimated: contextTokens === 0 && !pc,
  };

  return {
    sessionId,
    cwd,
    model,
    transcriptPath: payload.transcript_path,
    snapshot,
  };
}

export function writeStatuslineSnapshot(
  store: FileStateStore,
  record: StoredStatuslineSnapshot,
): string {
  const filePath = path.join(
    store.getSessionDir(record.cwd, record.sessionId),
    'statusline-snapshot.json',
  );
  atomicWriteFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`);
  return filePath;
}

export function readStatuslineSnapshot(
  store: FileStateStore,
  cwd: string,
  sessionId: string,
  now = Date.now(),
  maxAgeMs = 2 * 60 * 60 * 1000,
): StoredStatuslineSnapshot | null {
  const filePath = path.join(store.getSessionDir(cwd, sessionId), 'statusline-snapshot.json');
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as StoredStatuslineSnapshot;
    if (now - parsed.snapshot.observedAt > maxAgeMs) {
      return null;
    }
    // Re-evaluate warm state against current wall clock `now`!
    const expiresAt = parsed.snapshot.expiresAt;
    const warm =
      expiresAt !== undefined ? now < expiresAt - 15_000 : parsed.snapshot.warm && now - parsed.snapshot.observedAt < 30_000;
    return {
      ...parsed,
      snapshot: {
        ...parsed.snapshot,
        warm,
        lastMissCause: !warm && expiresAt !== undefined ? 'ttl_expired' : parsed.snapshot.lastMissCause,
      },
    };
  } catch {
    return null;
  }
}

export function formatDefaultStatusline(record: StoredStatuslineSnapshot | null, now = Date.now()): string {
  if (!record) {
    return 'baton: ready';
  }
  const snap = record.snapshot;
  const tokK = `${Math.round(snap.contextTokens / 1000)}K`;
  if (snap.warm && snap.expiresAt) {
    const remSec = Math.max(0, Math.floor((snap.expiresAt - now) / 1000));
    const min = Math.floor(remSec / 60);
    const sec = String(remSec % 60).padStart(2, '0');
    return `baton: ${snap.ttlTier} warm ${min}m${sec}s | ${tokK}`;
  }
  return `baton: ${snap.ttlTier} cold | ${tokK}`;
}

/**
 * Handle Claude Code statusLine stdin JSON:
 * 1. Persists per-session cache snapshot atomically under `~/.gogo-baton`.
 * 2. If `--chain <cmd>` is configured, forwards exact raw stdin to the user's original
 *    statusline command and returns its stdout untouched.
 */
export function runStatuslineProbe(params: {
  rawStdin: string;
  chainCommand?: string;
  batonHome?: string;
  now?: number;
}): string {
  const now = params.now ?? Date.now();
  let record: StoredStatuslineSnapshot | null = null;

  try {
    const payload = JSON.parse(params.rawStdin) as ClaudeStatuslinePayload;
    record = extractStatuslineSnapshot(payload, now);
    if (record) {
      const store = new FileStateStore(params.batonHome);
      writeStatuslineSnapshot(store, record);
    }
  } catch {
    // Failsafe: never crash statusLine rendering.
  }

  if (params.chainCommand && params.chainCommand.trim().length > 0) {
    try {
      return execSync(params.chainCommand, {
        input: params.rawStdin,
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['pipe', 'pipe', 'ignore'],
      }).replace(/[\r\n]+$/, '');
    } catch {
      return formatDefaultStatusline(record, now);
    }
  }

  return formatDefaultStatusline(record, now);
}
