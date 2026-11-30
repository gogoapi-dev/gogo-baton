import fs from 'node:fs';
import {
  estimateMessageTokens,
  inferTtlTierFromUsage,
  totalPromptTokensFromUsage,
} from '../../core/cache-guard.ts';
import type {
  CacheMissCause,
  CacheSnapshot,
  CacheTtlTier,
  ContentBlock,
  Message,
  TokenUsage,
} from '../../core/types.ts';

export interface DeduplicatedUsageEntry {
  messageId: string;
  timestamp: number;
  model?: string;
  usage: TokenUsage;
  totalPromptTokens: number;
  ttlTier: CacheTtlTier;
}

export interface ParsedTranscript {
  path: string;
  rawLineCount: number;
  sidechainSkipped: number;
  rawAssistantRows: number;
  uniqueAssistantMessages: number;
  messages: Message[];
  usageEntries: DeduplicatedUsageEntry[];
  latestModel?: string;
  total5mWriteTokens: number;
  total1hWriteTokens: number;
  totalCacheReadTokens: number;
  totalUncachedInputTokens: number;
  cachingObserved: boolean;
  observedTtlTier: CacheTtlTier;
  lastMissCause: CacheMissCause;
  snapshot: CacheSnapshot;
}

interface RawTranscriptLine {
  type?: string;
  isSidechain?: boolean;
  timestamp?: string | number;
  uuid?: string;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    content?: string | ContentBlock[];
    usage?: TokenUsage;
  };
}

function parseTimestamp(value: string | number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function normalizeUsage(raw?: TokenUsage): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const input = typeof raw.input_tokens === 'number' ? raw.input_tokens : 0;
  const output = typeof raw.output_tokens === 'number' ? raw.output_tokens : undefined;
  const cacheRead =
    typeof raw.cache_read_input_tokens === 'number' ? raw.cache_read_input_tokens : 0;
  const cacheWrite =
    typeof raw.cache_creation_input_tokens === 'number' ? raw.cache_creation_input_tokens : 0;

  // No prompt tokens at all means no real API request (synthetic/local row): not usage.
  if (input === 0 && cacheRead === 0 && cacheWrite === 0) {
    return undefined;
  }

  return {
    input_tokens: input,
    ...(output !== undefined ? { output_tokens: output } : {}),
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    ...(raw.cache_creation ? { cache_creation: raw.cache_creation } : {}),
  };
}

function usageRichness(u: TokenUsage): number {
  return (
    totalPromptTokensFromUsage(u) +
    (u.output_tokens ?? 0) +
    (u.cache_creation?.ephemeral_1h_input_tokens ?? 0) +
    (u.cache_creation?.ephemeral_5m_input_tokens ?? 0)
  );
}

/**
 * Parse a Claude Code transcript JSONL file accurately:
 * - Excludes `isSidechain: true` subagent records.
 * - Deduplicates assistant `usage` by `message.id` (CC splits assistant content blocks
 *   across multiple JSONL lines that repeat identical `usage`).
 */
export function parseClaudeTranscript(
  transcriptPath: string,
  options?: {
    now?: number;
    defaultTtlTier?: CacheTtlTier;
    expiryBufferMs?: number;
  },
): ParsedTranscript | null {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return null;
  }

  let rawContent: string;
  try {
    rawContent = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }

  const now = options?.now ?? Date.now();
  const defaultTtlTier = options?.defaultTtlTier ?? '5m';
  const expiryBufferMs = options?.expiryBufferMs ?? 15_000;

  const lines = rawContent.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let sidechainSkipped = 0;
  let rawAssistantRows = 0;

  const messages: Message[] = [];
  const assistantById = new Map<
    string,
    {
      index: number;
      entry: DeduplicatedUsageEntry | null;
      blocks: ContentBlock[];
      textParts: string[];
      timestamp: number;
      model?: string;
    }
  >();

  for (let i = 0; i < lines.length; i += 1) {
    let row: RawTranscriptLine;
    try {
      row = JSON.parse(lines[i]!) as RawTranscriptLine;
    } catch {
      continue;
    }

    if (row.isSidechain === true) {
      sidechainSkipped += 1;
      continue;
    }

    // CC 2.1.3xx also writes `api-request-blob` / `api-request` rows that embed a
    // `message` with role user/assistant/system (request replays, no usage, no id).
    // Only real conversation rows count; rows without `type` are accepted for older formats.
    if (row.type !== undefined && row.type !== 'user' && row.type !== 'assistant') {
      continue;
    }

    const msg = row.message;
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) {
      continue;
    }

    // `<synthetic>` assistant rows (e.g. "No response requested.", local errors) never hit
    // the API: zero usage, must not become the "latest context size".
    if (msg.role === 'assistant' && msg.model === '<synthetic>') {
      continue;
    }

    const ts = parseTimestamp(row.timestamp, now);

    if (msg.role === 'user') {
      const id = row.uuid ?? msg.id ?? `user_${i}`;
      if (typeof msg.content === 'string' || Array.isArray(msg.content)) {
        messages.push({
          id,
          role: 'user',
          content: msg.content,
          timestamp: ts,
        });
      }
      continue;
    }

    // Assistant row — deduplicate by message.id!
    rawAssistantRows += 1;
    const msgId = msg.id ?? row.uuid ?? `asst_${i}`;
    const normalizedUsage = normalizeUsage(msg.usage);
    const inferred = normalizedUsage
      ? inferTtlTierFromUsage(normalizedUsage, defaultTtlTier)
      : undefined;

    const existing = assistantById.get(msgId);
    if (!existing) {
      const blocks: ContentBlock[] = Array.isArray(msg.content) ? [...msg.content] : [];
      const textParts: string[] = typeof msg.content === 'string' ? [msg.content] : [];
      const entry: DeduplicatedUsageEntry | null = normalizedUsage
        ? {
            messageId: msgId,
            timestamp: ts,
            model: msg.model,
            usage: normalizedUsage,
            totalPromptTokens: totalPromptTokensFromUsage(normalizedUsage),
            ttlTier: inferred!.ttlTier,
          }
        : null;

      const messageObj: Message = {
        id: msgId,
        role: 'assistant',
        content: blocks.length > 0 ? blocks : textParts.join('\n'),
        timestamp: ts,
        ...(normalizedUsage ? { usage: normalizedUsage } : {}),
      };
      const index = messages.push(messageObj) - 1;
      assistantById.set(msgId, {
        index,
        entry,
        blocks,
        textParts,
        timestamp: ts,
        model: msg.model,
      });
    } else {
      // Merge content blocks across split JSONL lines for the same message.id
      if (Array.isArray(msg.content)) {
        existing.blocks.push(...msg.content);
        messages[existing.index]!.content = [...existing.blocks];
      } else if (typeof msg.content === 'string' && msg.content.length > 0) {
        existing.textParts.push(msg.content);
        if (existing.blocks.length === 0) {
          messages[existing.index]!.content = existing.textParts.join('\n');
        }
      }

      if (normalizedUsage) {
        if (!existing.entry || usageRichness(normalizedUsage) >= usageRichness(existing.entry.usage)) {
          existing.entry = {
            messageId: msgId,
            timestamp: ts,
            model: msg.model ?? existing.model,
            usage: normalizedUsage,
            totalPromptTokens: totalPromptTokensFromUsage(normalizedUsage),
            ttlTier: inferred!.ttlTier,
          };
          messages[existing.index]!.usage = normalizedUsage;
        }
      }
      if (ts > existing.timestamp) {
        existing.timestamp = ts;
        messages[existing.index]!.timestamp = ts;
      }
    }
  }

  const usageEntries: DeduplicatedUsageEntry[] = [];
  let total5mWriteTokens = 0;
  let total1hWriteTokens = 0;
  let totalCacheReadTokens = 0;
  let totalUncachedInputTokens = 0;
  let cachingObserved = false;
  let latestModel: string | undefined;
  let observedTtlTier: CacheTtlTier = defaultTtlTier;
  let lastMissCause: CacheMissCause = 'none';
  let lastHitAt: number | undefined;

  for (const item of assistantById.values()) {
    if (item.model) {
      latestModel = item.model;
    }
    if (!item.entry) {
      continue;
    }
    const { usage, timestamp, ttlTier } = item.entry;
    usageEntries.push(item.entry);

    const c5m = usage.cache_creation?.ephemeral_5m_input_tokens;
    const c1h = usage.cache_creation?.ephemeral_1h_input_tokens;
    if (c1h && c1h > 0) {
      total1hWriteTokens += c1h;
      observedTtlTier = '1h';
    }
    if (c5m && c5m > 0) {
      total5mWriteTokens += c5m;
      if (total1hWriteTokens === 0) {
        observedTtlTier = '5m';
      }
    } else if (c1h === undefined && (usage.cache_creation_input_tokens ?? 0) > 0) {
      if (ttlTier === '1h') {
        total1hWriteTokens += usage.cache_creation_input_tokens ?? 0;
      } else {
        total5mWriteTokens += usage.cache_creation_input_tokens ?? 0;
      }
    }

    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    totalCacheReadTokens += cacheRead;
    totalUncachedInputTokens += usage.input_tokens ?? 0;

    const currentTtlMs = inferTtlTierFromUsage(usage, observedTtlTier).ttlMs;
    const prevWarm =
      lastHitAt !== undefined && timestamp - lastHitAt < Math.max(0, currentTtlMs - expiryBufferMs);

    if (cacheRead > 0 || cacheWrite > 0) {
      cachingObserved = true;
    }

    if (cacheRead > 0) {
      lastMissCause = 'none';
      lastHitAt = timestamp;
    } else if (lastHitAt === undefined) {
      lastMissCause = cacheWrite > 0 ? 'cold_start' : 'account_rotated_or_proxy_stripped';
      if (cacheWrite > 0) {
        lastHitAt = timestamp;
      }
    } else if (!prevWarm) {
      lastMissCause = 'ttl_expired';
      if (cacheWrite > 0) {
        lastHitAt = timestamp;
      }
    } else {
      // Previous hit was still inside TTL window, yet cache_read === 0!
      lastMissCause = 'account_rotated_or_proxy_stripped';
      if (cacheWrite > 0) {
        lastHitAt = timestamp;
      }
    }
  }

  const latestEntry = usageEntries.at(-1);
  const ttlInfo = inferTtlTierFromUsage(latestEntry?.usage, observedTtlTier);
  const expiresAt = lastHitAt !== undefined ? lastHitAt + ttlInfo.ttlMs : undefined;
  const warm = expiresAt !== undefined && now < expiresAt - expiryBufferMs;
  const effectiveMissCause: CacheMissCause =
    !warm && lastHitAt !== undefined ? 'ttl_expired' : lastMissCause;

  const estimated = latestEntry === undefined;
  const contextTokens = latestEntry
    ? latestEntry.totalPromptTokens
    : estimateMessageTokens(messages);

  const snapshot: CacheSnapshot = {
    source: estimated ? 'estimated' : 'transcript',
    observedAt: now,
    lastHitAt,
    ttlMs: ttlInfo.ttlMs,
    ttlTier: ttlInfo.ttlTier,
    warm,
    expiresAt,
    contextTokens,
    recacheTokensIfCold: contextTokens,
    cachingObserved,
    lastMissCause: effectiveMissCause,
    estimated,
  };

  return {
    path: transcriptPath,
    rawLineCount: lines.length,
    sidechainSkipped,
    rawAssistantRows,
    uniqueAssistantMessages: assistantById.size,
    messages,
    usageEntries,
    latestModel,
    total5mWriteTokens,
    total1hWriteTokens,
    totalCacheReadTokens,
    totalUncachedInputTokens,
    cachingObserved,
    observedTtlTier: ttlInfo.ttlTier,
    lastMissCause: effectiveMissCause,
    snapshot,
  };
}
