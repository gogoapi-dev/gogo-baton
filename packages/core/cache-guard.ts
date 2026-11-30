import type {
  BillingMode,
  CacheMissCause,
  CacheSnapshot,
  CacheTtlTier,
  ContentBlock,
  Message,
  ModelPricing,
  RelayDecision,
  TokenUsage,
} from './types.ts';

export const TTL_5M_MS = 5 * 60 * 1000;
export const TTL_1H_MS = 60 * 60 * 1000;

/** Build a preset from list prices: 5m write = 1.25x input, 1h write = 2x input. */
function preset(input: number, output: number, cacheRead: number): ModelPricing {
  return {
    inputPerMTok: input,
    cacheWrite5mPerMTok: input * 1.25,
    cacheWrite1hPerMTok: input * 2,
    cacheReadPerMTok: cacheRead,
    outputPerMTok: output,
  };
}

/**
 * Transparent public API pricing presets (USD per 1M tokens), current generation.
 * Used by `--model sonnet|opus|haiku|fable` and as the family fallback for unknown ids.
 * No outdated 1M long-context surcharge is assumed; callers can override freely.
 */
export const MODEL_PRICING_PRESETS: Record<string, ModelPricing> = {
  'claude-sonnet': preset(2.0, 10.0, 0.1), // Sonnet 5.5
  'claude-opus': preset(4.0, 20.0, 0.2), // Opus 5.5
  'claude-haiku': preset(0.1, 0.5, 0.01), // Haiku 5.5 (<=100K prompt tier)
  'claude-fable': preset(8.0, 40.0, 0.2), // Fable 5.2
};

/**
 * Exact list prices by model id (USD per 1M tokens), most specific pattern first.
 * Source: Anthropic public pricing / models overview, checked 2026-11-29.
 */
const MODEL_ID_PRICING: Array<[RegExp, ModelPricing]> = [
  [/fable-5-2|mythos-5-2/, preset(8.0, 40.0, 0.2)],
  [/fable-5-1|mythos-5-1/, preset(10.0, 50.0, 0.25)],
  [/fable-5|mythos-5/, preset(10.0, 50.0, 1.0)],
  [/opus-5-5/, preset(4.0, 20.0, 0.2)],
  [/opus-5|opus-4-[5-9]/, preset(5.0, 25.0, 0.5)],
  [/opus-4|opus-3/, preset(15.0, 75.0, 1.5)],
  [/sonnet-5-5/, preset(2.0, 10.0, 0.1)],
  [/sonnet-5/, preset(2.0, 10.0, 0.2)],
  [/sonnet-4|sonnet-3/, preset(3.0, 15.0, 0.3)],
  [/haiku-5-5/, preset(0.1, 0.5, 0.01)], // cache read assumed 0.1x; >100K prompt tier not modeled
  [/haiku-4/, preset(1.0, 5.0, 0.1)],
  [/haiku-3/, preset(0.8, 4.0, 0.08)],
];

export function resolveModelPricing(model?: string): ModelPricing {
  const normalized = (model ?? '').toLowerCase();
  for (const [pattern, pricing] of MODEL_ID_PRICING) {
    if (pattern.test(normalized)) {
      return pricing;
    }
  }
  if (normalized.includes('fable') || normalized.includes('mythos')) {
    return MODEL_PRICING_PRESETS['claude-fable']!;
  }
  if (normalized.includes('opus')) {
    return MODEL_PRICING_PRESETS['claude-opus']!;
  }
  if (normalized.includes('haiku')) {
    return MODEL_PRICING_PRESETS['claude-haiku']!;
  }
  return MODEL_PRICING_PRESETS['claude-sonnet']!;
}

/**
 * Heuristic token estimator used ONLY as a fallback when real API usage is absent.
 * Uses ~3.5 chars/token for mixed ASCII/code and ~1.6 chars/token for CJK characters.
 */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjkCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f)
    ) {
      cjkCount += 1;
    }
  }
  const nonCjkCount = text.length - cjkCount;
  return Math.ceil(nonCjkCount / 3.5 + cjkCount / 1.6);
}

export function extractBlockText(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : '';
    case 'thinking':
      return typeof block.thinking === 'string' ? block.thinking : '';
    case 'tool_use':
      return `${String(block.name ?? '')} ${JSON.stringify(block.input ?? {})}`;
    case 'tool_result': {
      if (typeof block.content === 'string') {
        return block.content;
      }
      if (Array.isArray(block.content)) {
        return block.content
          .map((item) => (typeof item?.text === 'string' ? item.text : ''))
          .join('\n');
      }
      return '';
    }
    default:
      return '';
  }
}

export function estimateMessageTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 8; // per-message framing overhead
    if (typeof msg.content === 'string') {
      total += estimateTextTokens(msg.content);
    } else {
      for (const block of msg.content) {
        total += estimateTextTokens(extractBlockText(block));
      }
    }
  }
  return total;
}

export function totalPromptTokensFromUsage(usage: TokenUsage): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  );
}

/**
 * Infer observed TTL tier directly from API usage cache_creation breakdown when available.
 */
export function inferTtlTierFromUsage(
  usage?: TokenUsage,
  fallback: CacheTtlTier = '5m',
): { ttlTier: CacheTtlTier; ttlMs: number } {
  const oneHourTokens = usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const fiveMinTokens = usage?.cache_creation?.ephemeral_5m_input_tokens ?? 0;

  if (oneHourTokens > 0 && oneHourTokens >= fiveMinTokens) {
    return { ttlTier: '1h', ttlMs: TTL_1H_MS };
  }
  if (fiveMinTokens > 0) {
    return { ttlTier: '5m', ttlMs: TTL_5M_MS };
  }
  if (fallback === '1h') {
    return { ttlTier: '1h', ttlMs: TTL_1H_MS };
  }
  if (fallback === '5m') {
    return { ttlTier: '5m', ttlMs: TTL_5M_MS };
  }
  return { ttlTier: 'unknown', ttlMs: TTL_5M_MS };
}

export function ttlTierToMs(tier: CacheTtlTier): number {
  return tier === '1h' ? TTL_1H_MS : TTL_5M_MS;
}

export function calculateCacheWriteCostUsd(
  tokens: number,
  ttlTier: CacheTtlTier,
  pricing: ModelPricing,
): number {
  const rate = ttlTier === '1h' ? pricing.cacheWrite1hPerMTok : pricing.cacheWrite5mPerMTok;
  return (Math.max(0, tokens) / 1_000_000) * rate;
}

export function calculateCacheReadCostUsd(tokens: number, pricing: ModelPricing): number {
  return (Math.max(0, tokens) / 1_000_000) * pricing.cacheReadPerMTok;
}

export function calculateTurnInputCostUsd(
  usage: TokenUsage,
  ttlTier: CacheTtlTier,
  pricing: ModelPricing,
): number {
  const uncachedInput = Math.max(0, usage.input_tokens ?? 0);
  const cacheRead = Math.max(0, usage.cache_read_input_tokens ?? 0);
  const c5m = usage.cache_creation?.ephemeral_5m_input_tokens;
  const c1h = usage.cache_creation?.ephemeral_1h_input_tokens;

  let writeCost = 0;
  if (c5m !== undefined || c1h !== undefined) {
    writeCost =
      (Math.max(0, c5m ?? 0) / 1_000_000) * pricing.cacheWrite5mPerMTok +
      (Math.max(0, c1h ?? 0) / 1_000_000) * pricing.cacheWrite1hPerMTok;
  } else {
    writeCost = calculateCacheWriteCostUsd(
      usage.cache_creation_input_tokens ?? 0,
      ttlTier,
      pricing,
    );
  }

  return (
    (uncachedInput / 1_000_000) * pricing.inputPerMTok +
    writeCost +
    (cacheRead / 1_000_000) * pricing.cacheReadPerMTok
  );
}

export interface CacheGuardConfig {
  /** Observed or configured default TTL tier (5m for API key, 1h for CC subscription). */
  defaultTtlTier?: CacheTtlTier;
  /** Safety margin before TTL expiry considered cold (default: 15_000ms). */
  expiryBufferMs?: number;
  /** Minimum recache tokens to trigger cold-cache relay (default: 80_000). */
  coldRelayMinTokens?: number;
  /** Minimum cold-write USD cost to trigger cold-cache relay (default: 0.50). */
  coldRelayMinCostUsd?: number;
  /** Soft context limit to avoid huge prefix re-reads and context degradation (default: 160_000). */
  softLimitTokens?: number;
  /**
   * Honest fixed prompt overhead carried into a new epoch/session
   * (e.g. ~35_000 for Claude Code system+tools+CLAUDE.md, or ~4_000 for lean SDK).
   */
  baseOverheadTokens?: number;
  /** Estimated size of the compiled checkpoint + retained tail (default: 3_500). */
  checkpointTargetTokens?: number;
  billingMode?: BillingMode;
  pricing?: ModelPricing;
}

export class CacheGuard {
  private readonly config: Required<CacheGuardConfig>;
  private lastHitAt?: number;
  private ttlTier: CacheTtlTier;
  private ttlMs: number;
  private cachingObserved = false;
  private lastMissCause: CacheMissCause = 'none';
  private contextTokens = 0;
  private estimated = true;
  private lastObservedAt = 0;

  constructor(config?: CacheGuardConfig) {
    const defaultTtlTier = config?.defaultTtlTier ?? '5m';
    this.ttlTier = defaultTtlTier;
    this.ttlMs = ttlTierToMs(defaultTtlTier);
    this.config = {
      defaultTtlTier,
      expiryBufferMs: config?.expiryBufferMs ?? 15_000,
      coldRelayMinTokens: config?.coldRelayMinTokens ?? 80_000,
      coldRelayMinCostUsd: config?.coldRelayMinCostUsd ?? 0.5,
      softLimitTokens: config?.softLimitTokens ?? 160_000,
      baseOverheadTokens: config?.baseOverheadTokens ?? 4_000,
      checkpointTargetTokens: config?.checkpointTargetTokens ?? 3_500,
      billingMode: config?.billingMode ?? 'api_key',
      pricing: config?.pricing ?? MODEL_PRICING_PRESETS['claude-sonnet']!,
    };
  }

  /**
   * Record real API usage returned by a model turn.
   * Detects real TTL tier, cache observation, and unexpected cold misses (e.g. relay account rotation).
   */
  recordUsage(usage: TokenUsage, now = Date.now()): CacheSnapshot {
    const prevHitAt = this.lastHitAt;
    const prevWarm =
      prevHitAt !== undefined && now - prevHitAt < Math.max(0, this.ttlMs - this.config.expiryBufferMs);

    const inferred = inferTtlTierFromUsage(usage, this.ttlTier);
    this.ttlTier = inferred.ttlTier;
    this.ttlMs = inferred.ttlMs;

    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    const totalTokens = totalPromptTokensFromUsage(usage);

    if (cacheRead > 0 || cacheWrite > 0) {
      this.cachingObserved = true;
      this.lastHitAt = now;
    }

    if (cacheRead > 0) {
      this.lastMissCause = 'none';
    } else if (prevHitAt === undefined) {
      this.lastMissCause = cacheWrite > 0 ? 'cold_start' : 'account_rotated_or_proxy_stripped';
    } else if (!prevWarm) {
      this.lastMissCause = 'ttl_expired';
    } else if (cacheWrite > 0) {
      // Cache should still have been warm, yet cache_read === 0 and full rewrite happened!
      this.lastMissCause = 'account_rotated_or_proxy_stripped';
    } else {
      this.lastMissCause = 'account_rotated_or_proxy_stripped';
    }

    this.contextTokens = totalTokens;
    this.estimated = false;
    this.lastObservedAt = now;
    return this.snapshot(now);
  }

  /**
   * Update fallback token count when no real API usage was supplied yet.
   */
  updateEstimatedTokens(tokens: number, now = Date.now()): void {
    this.contextTokens = Math.max(0, Math.floor(tokens));
    this.estimated = true;
    this.lastObservedAt = now;
  }

  /**
   * Reset active epoch token baseline right after a baton relay occurs.
   */
  resetForNewEpoch(postRelayTokens: number, now = Date.now()): void {
    this.contextTokens = Math.max(0, Math.floor(postRelayTokens));
    this.lastHitAt = undefined;
    this.lastMissCause = 'cold_start';
    this.lastObservedAt = now;
  }

  snapshot(now = Date.now()): CacheSnapshot {
    const expiresAt = this.lastHitAt !== undefined ? this.lastHitAt + this.ttlMs : undefined;
    const warm =
      expiresAt !== undefined && now < expiresAt - this.config.expiryBufferMs;

    const lastMissCause: CacheMissCause =
      !warm && this.lastHitAt !== undefined ? 'ttl_expired' : this.lastMissCause;

    return {
      source: this.estimated ? 'estimated' : 'sdk',
      observedAt: now,
      lastHitAt: this.lastHitAt,
      ttlMs: this.ttlMs,
      ttlTier: this.ttlTier,
      warm,
      expiresAt,
      contextTokens: this.contextTokens,
      recacheTokensIfCold: this.contextTokens,
      cachingObserved: this.cachingObserved,
      lastMissCause,
      estimated: this.estimated,
    };
  }

  /**
   * Evaluate whether the next turn should stay in the current epoch (preserving hot cache)
   * or pass the baton cleanly.
   */
  evaluate(externalSnapshot?: CacheSnapshot, now = Date.now()): RelayDecision {
    const snap = externalSnapshot ?? this.snapshot(now);
    const projectedPostRelayTokens =
      this.config.baseOverheadTokens + this.config.checkpointTargetTokens;

    const coldWriteCostUsd = calculateCacheWriteCostUsd(
      snap.recacheTokensIfCold,
      snap.ttlTier,
      this.config.pricing,
    );
    const relayCostUsd = calculateCacheWriteCostUsd(
      projectedPostRelayTokens,
      snap.ttlTier,
      this.config.pricing,
    );
    const estimatedSavingsUsd = Math.max(0, coldWriteCostUsd - relayCostUsd);
    const estimatedSavingsPct =
      coldWriteCostUsd > 0 ? Math.round((estimatedSavingsUsd / coldWriteCostUsd) * 1000) / 10 : 0;

    // Opportunity 1: Cold-cache golden window (zero wasted cache!)
    const coldHitThreshold =
      snap.recacheTokensIfCold >= this.config.coldRelayMinTokens ||
      coldWriteCostUsd >= this.config.coldRelayMinCostUsd;

    if (!snap.warm && coldHitThreshold && snap.recacheTokensIfCold > projectedPostRelayTokens) {
      return {
        action: 'relay_cold_cache',
        reason: `Prompt cache is cold (${snap.ttlTier} TTL expired or missed) with ${snap.recacheTokensIfCold.toLocaleString()} tokens pending re-cache.`,
        coldWriteCostUsd,
        relayCostUsd,
        estimatedSavingsUsd,
        estimatedSavingsPct,
        contextTokens: snap.contextTokens,
        projectedPostRelayTokens,
        snapshot: snap,
      };
    }

    // Opportunity 2: Soft limit protection (avoid huge prefix re-reads & context quality drop)
    if (snap.contextTokens >= this.config.softLimitTokens) {
      return {
        action: 'relay_soft_limit',
        reason: `Active epoch reached ${snap.contextTokens.toLocaleString()} tokens (soft limit ${this.config.softLimitTokens.toLocaleString()}).`,
        coldWriteCostUsd,
        relayCostUsd,
        estimatedSavingsUsd,
        estimatedSavingsPct,
        contextTokens: snap.contextTokens,
        projectedPostRelayTokens,
        snapshot: snap,
      };
    }

    return {
      action: 'keep',
      reason: snap.warm
        ? 'Prompt cache is warm; keep existing prefix untouched.'
        : 'Context size is below relay threshold.',
      coldWriteCostUsd,
      relayCostUsd,
      estimatedSavingsUsd,
      estimatedSavingsPct,
      contextTokens: snap.contextTokens,
      projectedPostRelayTokens,
      snapshot: snap,
    };
  }
}

/** `$1.50`, `$0.005` for sub-cent amounts (cheap models), `<$0.001` below that — never a bare `$0.00`. */
export function formatUsd(amount: number): string {
  if (amount >= 0.01) {
    return `$${amount.toFixed(2)}`;
  }
  if (amount >= 0.001) {
    return `$${amount.toFixed(3)}`;
  }
  return amount > 0 ? '<$0.001' : '$0';
}

export function formatCostQuote(decision: RelayDecision): string {
  const cold = formatUsd(decision.coldWriteCostUsd);
  const relay = formatUsd(decision.relayCostUsd);
  const saved = formatUsd(decision.estimatedSavingsUsd);
  const pct = `${Math.round(decision.estimatedSavingsPct)}%`;
  const estTag = decision.snapshot.estimated ? ' (est.)' : '';
  return `Cold re-cache ≈ ${cold}${estTag} (${Math.round(decision.contextTokens / 1000)}K tok) → /clear baton relay ≈ ${relay} (~${Math.round(decision.projectedPostRelayTokens / 1000)}K tok), saves ≈ ${saved} (${pct})`;
}
