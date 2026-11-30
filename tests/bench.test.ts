import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  auditRealTranscript,
  formatBenchmarkMarkdown,
  runOfflineSimulation,
} from '../bench/analyze.ts';
import { sanitizeTranscriptJsonl } from '../bench/sanitize.ts';
import { runCli } from '../packages/cli/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('bench/analyze.ts (<200 LOC transparent auditor & simulator)', () => {
  it('stays strictly under 200 lines of code and zero network calls', () => {
    const analyzePath = path.resolve(import.meta.dirname, '../bench/analyze.ts');
    const src = fs.readFileSync(analyzePath, 'utf8');
    const lineCount = src.split('\n').length;
    assert.ok(lineCount <= 200, `bench/analyze.ts must be <= 200 lines, got ${lineCount}`);
    assert.doesNotMatch(src, /\bfetch\s*\(/);
    assert.doesNotMatch(src, /createServer\s*\(/);
  });

  it('produces consistent 30-turn offline simulation comparing Bare vs Hooks vs SDK', () => {
    const sim = runOfflineSimulation('claude-sonnet');
    assert.equal(sim.rows.length, 6);

    const [bare5m, hooks5m, sdk5m, bare1h, hooks1h, sdk1h] = sim.rows;
    assert.ok(hooks5m!.totalInputCostUsd < bare5m!.totalInputCostUsd);
    assert.ok(sdk5m!.totalInputCostUsd < hooks5m!.totalInputCostUsd);
    assert.ok(hooks1h!.totalInputCostUsd < bare1h!.totalInputCostUsd);
    assert.ok(sdk1h!.totalInputCostUsd < hooks1h!.totalInputCostUsd);

    const md = formatBenchmarkMarkdown(sim);
    assert.match(md, /SIMULATED/);
    assert.match(md, /\+gogo-baton Hooks/);
    assert.match(md, /\+gogo-baton SDK/);
  });

  it('audits real deduplicated transcripts and calculates cold-rewrite savings accurately', () => {
    const dir = makeTempDir('gb-bench-tr-');
    const trPath = path.join(dir, 'live.jsonl');
    const t0 = 1_700_000_000_000;
    const rows = [
      // Turn 1: initial write (split across 2 JSONL rows with same message.id!)
      {
        type: 'assistant',
        timestamp: t0,
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'thinking', thinking: 'secret prompt code' }],
          usage: {
            input_tokens: 200,
            cache_creation_input_tokens: 180_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 180_000 },
          },
        },
      },
      {
        type: 'assistant',
        timestamp: t0 + 1_000,
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Done.' }],
          usage: {
            input_tokens: 200,
            cache_creation_input_tokens: 180_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 180_000 },
          },
        },
      },
      // Turn 2: warm hit
      {
        type: 'assistant',
        timestamp: t0 + 60_000,
        message: {
          id: 'm2',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Step 2' }],
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 180_000,
            cache_creation_input_tokens: 20_000,
            cache_creation: { ephemeral_5m_input_tokens: 20_000 },
          },
        },
      },
      // Turn 3: 6 minutes idle -> 240K cold rewrite!
      {
        type: 'assistant',
        timestamp: t0 + 420_000,
        message: {
          id: 'm3',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Welcome back' }],
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 240_000,
            cache_creation: { ephemeral_5m_input_tokens: 240_000 },
          },
        },
      },
    ];
    fs.writeFileSync(trPath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const audit = auditRealTranscript(trPath);
    assert.equal(audit.rawAssistantRows, 4);
    assert.equal(audit.uniqueAssistantMessages, 3);
    assert.equal(audit.coldMissEventsAbove100K, 1);
    assert.ok(audit.estimatedSavingsUsd > 0.7);

    // CLI bench --transcript integration check
    let out = '';
    const code = runCli(['bench', '--transcript', trPath], {
      stdout: (s) => {
        out += s;
      },
    });
    assert.equal(code, 0);
    assert.match(out, /Real Transcript Audit/);
  });

  it('sanitizes transcripts by stripping ALL code/prompts while keeping usage & requestId', () => {
    const raw = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-11-30T10:00:00Z',
      requestId: 'req_01ABC',
      message: {
        id: 'msg_1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'TOP_SECRET_API_KEY=sk-12345' }],
        usage: { input_tokens: 10, cache_read_input_tokens: 100_000 },
      },
    });

    const sanitized = sanitizeTranscriptJsonl(raw);
    assert.doesNotMatch(sanitized, /TOP_SECRET_API_KEY/);
    assert.doesNotMatch(sanitized, /sk-12345/);
    const parsed = JSON.parse(sanitized.trim()) as {
      requestId: string;
      message: { id: string; usage: { cache_read_input_tokens: number }; content?: unknown };
    };
    assert.equal(parsed.requestId, 'req_01ABC');
    assert.equal(parsed.message.id, 'msg_1');
    assert.equal(parsed.message.usage.cache_read_input_tokens, 100_000);
    assert.equal(parsed.message.content, undefined);
  });
});
