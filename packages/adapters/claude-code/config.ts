import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, resolveBatonHome } from '../../core/storage.ts';
import type { BillingMode, CacheTtlTier } from '../../core/types.ts';

export type HookMode = 'block' | 'warn' | 'off';

export interface BatonConfig {
  mode: HookMode;
  billingMode: BillingMode | 'auto';
  defaultTtlTier: CacheTtlTier;
  coldRelayMinTokens: number;
  coldRelayMinCostUsd: number;
  baseOverheadTokens: number;
  checkpointTargetTokens: number;
  resendBypassWindowMs: number;
  ticketTtlMs: number;
  gitTimeoutMs: number;
}

export const DEFAULT_BATON_CONFIG: BatonConfig = {
  mode: 'block',
  billingMode: 'auto',
  defaultTtlTier: '5m',
  coldRelayMinTokens: 100_000,
  coldRelayMinCostUsd: 0.5,
  baseOverheadTokens: 35_000,
  checkpointTargetTokens: 3_000,
  resendBypassWindowMs: 120_000,
  ticketTtlMs: 10 * 60 * 1000,
  gitTimeoutMs: 1200,
};

export function loadBatonConfig(batonHome?: string): BatonConfig {
  const root = resolveBatonHome(batonHome);
  const configPath = path.join(root, 'config.json');
  let fileCfg: Partial<BatonConfig> = {};

  if (fs.existsSync(configPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<BatonConfig>;
    } catch {
      fileCfg = {};
    }
  }

  const merged: BatonConfig = {
    ...DEFAULT_BATON_CONFIG,
    ...fileCfg,
  };

  const envMode = process.env.GOGO_BATON_MODE?.toLowerCase();
  if (envMode === 'block' || envMode === 'warn' || envMode === 'off') {
    merged.mode = envMode;
  }

  const envBilling = process.env.GOGO_BATON_BILLING?.toLowerCase();
  if (
    envBilling === 'api_key' ||
    envBilling === 'subscription' ||
    envBilling === 'auto' ||
    envBilling === 'unknown'
  ) {
    merged.billingMode = envBilling;
  }

  const envTtl = process.env.CLAUDE_CODE_PROMPT_CACHE_TTL?.toLowerCase();
  if (envTtl === '1h' || envTtl === '5m') {
    merged.defaultTtlTier = envTtl;
  }

  return merged;
}

export function saveBatonConfig(config: Partial<BatonConfig>, batonHome?: string): string {
  const root = resolveBatonHome(batonHome);
  const configPath = path.join(root, 'config.json');
  const next: BatonConfig = {
    ...loadBatonConfig(batonHome),
    ...config,
  };
  atomicWriteFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
  return configPath;
}

/**
 * Determine whether the active Claude Code session is paying per-token (API key / proxy)
 * or running inside a Claude subscription plan.
 */
/**
 * The Claude desktop app exports `ANTHROPIC_BASE_URL=https://api.anthropic.com` to Claude Code
 * (and therefore to hooks) even for subscription logins, so only a non-Anthropic host means
 * a relay / gateway (per-token billing).
 */
export function isThirdPartyBaseUrl(raw?: string): boolean {
  if (!raw || raw.trim().length === 0) {
    return false;
  }
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return !(host === 'api.anthropic.com' || host.endsWith('.anthropic.com'));
  } catch {
    return true;
  }
}

export function resolveEffectiveBillingMode(
  configured: BillingMode | 'auto',
  observedTtlTier: CacheTtlTier,
  env: NodeJS.ProcessEnv = process.env,
): BillingMode {
  if (configured === 'api_key' || configured === 'subscription') {
    return configured;
  }
  if (
    Boolean(env.ANTHROPIC_API_KEY) ||
    Boolean(env.ANTHROPIC_AUTH_TOKEN) ||
    isThirdPartyBaseUrl(env.ANTHROPIC_BASE_URL) ||
    Boolean(env.CLAUDE_CODE_USE_BEDROCK) ||
    Boolean(env.CLAUDE_CODE_USE_VERTEX)
  ) {
    return 'api_key';
  }
  if (observedTtlTier === '1h') {
    return 'subscription';
  }
  if (observedTtlTier === '5m') {
    return 'api_key';
  }
  return 'unknown';
}
