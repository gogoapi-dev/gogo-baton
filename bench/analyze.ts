#!/usr/bin/env node
/**
 * gogo-baton transparent benchmark & real-transcript billing auditor (<200 LOC).
 * Zero dependencies, zero network calls — audit every formula line-by-line.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateTurnInputCostUsd, resolveModelPricing } from '../packages/core/cache-guard.ts';
import type { CacheTtlTier, ModelPricing } from '../packages/core/types.ts';
import { parseClaudeTranscript } from '../packages/adapters/claude-code/transcript.ts';

export interface ScenarioRow {
  name: string;
  ttl: CacheTtlTier;
  turns: number;
  relays: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedTokens: number;
  cacheHitRatioPct: number;
  totalInputCostUsd: number;
  savingsVsBarePct: number;
}

export interface SimulationReport {
  kind: 'offline_simulation';
  model: string;
  pricing: ModelPricing;
  rows: ScenarioRow[];
}

export interface TranscriptAuditReport {
  kind: 'real_transcript';
  transcriptPath: string;
  model: string;
  rawAssistantRows: number;
  uniqueAssistantMessages: number;
  sidechainSkipped: number;
  observedTtlTier: CacheTtlTier;
  coldMissEventsAbove100K: number;
  actualInputCostUsd: number;
  projectedWithBatonUsd: number;
  estimatedSavingsUsd: number;
  estimatedSavingsPct: number;
  cacheHitRatioPct: number;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const pct = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

function simulateMode(p: {
  name: string;
  ttl: CacheTtlTier;
  pricing: ModelPricing;
  baseOverhead: number;
  turnDelta: number;
  relayOnCold: boolean;
  coldMinTokens: number;
  spillRatio: number;
}): ScenarioRow {
  const turns = 30;
  let context = p.baseOverhead;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalCost = 0;
  let relays = 0;

  for (let t = 1; t <= turns; t += 1) {
    const heavy = t === 4 || t === 8 || t === 12 || t === 16 || t === 24;
    const added = heavy ? Math.round(28_000 * p.spillRatio) : p.turnDelta;
    const isColdTurn = t === 1 || t === 21; // Turn 21: real idle > TTL (6m for 5m / 65m for 1h)

    if (isColdTurn) {
      if (t === 21 && p.relayOnCold && context >= p.coldMinTokens) {
        relays += 1;
        context = p.baseOverhead + 3_000; // Honest base overhead + 3K baton checkpoint
      }
      const write = context + added;
      cacheWrite += write;
      totalCost += calculateTurnInputCostUsd({ input_tokens: 0, cache_creation_input_tokens: write, cache_read_input_tokens: 0 }, p.ttl, p.pricing);
      context = write;
    } else {
      cacheRead += context;
      cacheWrite += added;
      totalCost += calculateTurnInputCostUsd({ input_tokens: 0, cache_read_input_tokens: context, cache_creation_input_tokens: added }, p.ttl, p.pricing);
      context += added;
    }
  }

  return {
    name: p.name,
    ttl: p.ttl,
    turns,
    relays,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    uncachedTokens: 0,
    cacheHitRatioPct: pct(cacheRead, cacheRead + cacheWrite),
    totalInputCostUsd: r2(totalCost),
    savingsVsBarePct: 0,
  };
}

export function runOfflineSimulation(model = 'claude-sonnet'): SimulationReport {
  const pricing = resolveModelPricing(model);
  const rows: ScenarioRow[] = [
    simulateMode({ name: 'Bare CC (5m TTL, 6m idle)', ttl: '5m', pricing, baseOverhead: 35_000, turnDelta: 4_500, relayOnCold: false, coldMinTokens: 100_000, spillRatio: 1 }),
    simulateMode({ name: '+gogo-baton Hooks (5m, /clear relay)', ttl: '5m', pricing, baseOverhead: 35_000, turnDelta: 4_500, relayOnCold: true, coldMinTokens: 100_000, spillRatio: 1 }),
    simulateMode({ name: '+gogo-baton SDK (5m, Spill + Relay)', ttl: '5m', pricing, baseOverhead: 4_000, turnDelta: 4_500, relayOnCold: true, coldMinTokens: 80_000, spillRatio: 0.12 }),
    simulateMode({ name: 'Bare CC (1h TTL, 65m idle)', ttl: '1h', pricing, baseOverhead: 35_000, turnDelta: 4_500, relayOnCold: false, coldMinTokens: 100_000, spillRatio: 1 }),
    simulateMode({ name: '+gogo-baton Hooks (1h, /clear relay)', ttl: '1h', pricing, baseOverhead: 35_000, turnDelta: 4_500, relayOnCold: true, coldMinTokens: 100_000, spillRatio: 1 }),
    simulateMode({ name: '+gogo-baton SDK (1h, Spill + Relay)', ttl: '1h', pricing, baseOverhead: 4_000, turnDelta: 4_500, relayOnCold: true, coldMinTokens: 80_000, spillRatio: 0.12 }),
  ];

  const [bare5m, bare1h] = [rows[0]!.totalInputCostUsd, rows[3]!.totalInputCostUsd];
  for (const r of rows) {
    const base = r.ttl === '5m' ? bare5m : bare1h;
    r.savingsVsBarePct = pct(base - r.totalInputCostUsd, base);
  }
  return { kind: 'offline_simulation', model, pricing, rows };
}

export function auditRealTranscript(transcriptPath: string, modelOverride?: string): TranscriptAuditReport {
  const parsed = parseClaudeTranscript(transcriptPath);
  if (!parsed) throw new Error(`Unable to read transcript: ${transcriptPath}`);
  // Price every deduplicated request by ITS OWN model id (sessions can mix Opus/Sonnet);
  // `--model` only overrides when explicitly given.
  const seenModels = new Set<string>();
  let actual = 0;
  let projected = 0;
  let coldEvents = 0;

  for (let i = 0; i < parsed.usageEntries.length; i += 1) {
    const e = parsed.usageEntries[i]!;
    const entryModel = modelOverride ?? e.model ?? parsed.latestModel ?? 'claude-sonnet';
    seenModels.add(entryModel);
    const pricing = resolveModelPricing(entryModel);
    const turnCost = calculateTurnInputCostUsd(e.usage, e.ttlTier, pricing);
    actual += turnCost;
    const isColdRewrite = i > 0 && (e.usage.cache_read_input_tokens ?? 0) === 0 && (e.usage.cache_creation_input_tokens ?? 0) >= 100_000;
    if (isColdRewrite) {
      coldEvents += 1;
      projected += calculateTurnInputCostUsd({ input_tokens: e.usage.input_tokens, cache_creation_input_tokens: 38_000, cache_read_input_tokens: 0 }, e.ttlTier, pricing);
    } else {
      projected += turnCost;
    }
  }

  const totalIn = parsed.totalUncachedInputTokens + parsed.total5mWriteTokens + parsed.total1hWriteTokens + parsed.totalCacheReadTokens;
  const saved = Math.max(0, actual - projected);
  return {
    kind: 'real_transcript',
    transcriptPath: parsed.path,
    model: [...seenModels].join('+') || (modelOverride ?? 'unknown'),
    rawAssistantRows: parsed.rawAssistantRows,
    uniqueAssistantMessages: parsed.uniqueAssistantMessages,
    sidechainSkipped: parsed.sidechainSkipped,
    observedTtlTier: parsed.observedTtlTier,
    coldMissEventsAbove100K: coldEvents,
    actualInputCostUsd: r2(actual),
    projectedWithBatonUsd: r2(projected),
    estimatedSavingsUsd: r2(saved),
    estimatedSavingsPct: pct(saved, actual),
    cacheHitRatioPct: pct(parsed.totalCacheReadTokens, totalIn),
  };
}

export function formatBenchmarkMarkdown(report: SimulationReport | TranscriptAuditReport): string {
  if (report.kind === 'real_transcript') {
    return [
      `### Real Transcript Audit (${report.model}, dedup ${report.rawAssistantRows} -> ${report.uniqueAssistantMessages} unique msgs)`,
      `- Observed TTL: \`${report.observedTtlTier}\` | Cache Hit Ratio: **${report.cacheHitRatioPct}%** | Cold Rewrites (>=100K): **${report.coldMissEventsAbove100K}**`,
      `- Actual Input Cost: **$${report.actualInputCostUsd.toFixed(2)}** -> With gogo-baton cold relay (~38K base): **$${report.projectedWithBatonUsd.toFixed(2)}** (Est. savings: **$${report.estimatedSavingsUsd.toFixed(2)} / ${report.estimatedSavingsPct}%**)`,
    ].join('\n');
  }
  const lines = [
    `### Offline 30-Turn + Cold-Cache Replay (${report.model}, SIMULATED — use --transcript for real API billing)`,
    '| Scenario | TTL | Relays | Cache Read | Cache Write | Hit Ratio | Input Cost | vs Bare |',
    '| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const r of report.rows) {
    lines.push(`| ${r.name} | ${r.ttl} | ${r.relays} | ${(r.cacheReadTokens / 1e6).toFixed(2)}M | ${(r.cacheWriteTokens / 1e6).toFixed(2)}M | ${r.cacheHitRatioPct}% | $${r.totalInputCostUsd.toFixed(2)} | ${r.savingsVsBarePct > 0 ? `-${r.savingsVsBarePct}%` : 'baseline'} |`);
  }
  return lines.join('\n');
}

const isDirect = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  const args = process.argv.slice(2);
  const trIdx = args.indexOf('--transcript');
  const modelIdx = args.indexOf('--model');
  const model = modelIdx >= 0 ? args[modelIdx + 1] : undefined;
  const report = trIdx >= 0 && args[trIdx + 1] ? auditRealTranscript(args[trIdx + 1]!, model) : runOfflineSimulation(model);
  console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatBenchmarkMarkdown(report));
}
