import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CacheGuard,
  FileStateStore,
  InfiniteThread,
  MODEL_PRICING_PRESETS,
  SpillStore,
  TTL_1H_MS,
  TTL_5M_MS,
  compileLocalCheckpoint,
  findSafeSplit,
  formatCostQuote,
  sanitizeSegment,
  stripThinkingBlocks,
  validateToolPairing,
  verifyPrefixImmutability,
} from '../packages/core/index.ts';
import type { Message } from '../packages/core/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('FileStateStore (sharded atomic storage outside repo)', () => {
  it('stores all session files under baton home and never inside project cwd', () => {
    const projectDir = makeTempDir('gb-proj-');
    const batonHome = makeTempDir('gb-home-');
    const store = new FileStateStore(batonHome);

    const spilledPath = store.writeSpillOutput(projectDir, 'sess-1', 1, 'Bash', 'secret_token=xyz');
    const cpPath = store.writeCheckpoint(projectDir, 'sess-1', 2, '# Epoch 2\n');

    assert.ok(spilledPath.startsWith(batonHome), 'spill output must live under baton home');
    assert.ok(cpPath.startsWith(batonHome), 'checkpoint must live under baton home');
    assert.deepEqual(fs.readdirSync(projectDir), [], 'project directory must remain untouched');

    // No shared mutable state.json at project root
    const projectStoreDir = store.getProjectDir(projectDir);
    assert.equal(fs.existsSync(path.join(projectStoreDir, 'state.json')), false);
  });

  it('sanitizes path traversal segments safely', () => {
    assert.equal(sanitizeSegment('../../etc/passwd'), 'etc_passwd');
    assert.equal(sanitizeSegment('...'), 'default');
  });
});

describe('SpillStore (write-time truncation)', () => {
  it('leaves small outputs inline without spilling', () => {
    const projectDir = makeTempDir('gb-proj-');
    const store = new FileStateStore(makeTempDir('gb-home-'));
    const spill = new SpillStore({ store, cwd: projectDir, sessionId: 's1' });

    const res = spill.spillText('Bash', 'line1\nline2\nPASS');
    assert.equal(res.spilled, false);
    assert.equal(res.text, 'line1\nline2\nPASS');
    assert.equal(res.filePath, undefined);
  });

  it('spills large multi-line output keeping head 30 + tail 30 + exact disk path', () => {
    const projectDir = makeTempDir('gb-proj-');
    const store = new FileStateStore(makeTempDir('gb-home-'));
    const spill = new SpillStore({ store, cwd: projectDir, sessionId: 's2' });

    const rawLines = Array.from({ length: 200 }, (_, i) => `log line ${i + 1}`);
    const raw = rawLines.join('\n');
    const res = spill.spillText('Bash', raw);

    assert.equal(res.spilled, true);
    assert.ok(res.filePath && fs.existsSync(res.filePath));
    assert.equal(fs.readFileSync(res.filePath, 'utf8'), raw);
    assert.match(res.text, /log line 1/);
    assert.match(res.text, /log line 30/);
    assert.doesNotMatch(res.text, /\blog line 100\b/);
    assert.match(res.text, /log line 171/);
    assert.match(res.text, /log line 200/);
    assert.ok(res.text.includes(res.filePath));
  });

  it('spills dense single-line giant payloads (e.g. minified JSON)', () => {
    const projectDir = makeTempDir('gb-proj-');
    const store = new FileStateStore(makeTempDir('gb-home-'));
    const spill = new SpillStore({ store, cwd: projectDir, sessionId: 's3' });

    const giantOneLine = `START_${'x'.repeat(20_000)}_END`;
    const res = spill.spillText('Read', giantOneLine);

    assert.equal(res.spilled, true);
    assert.ok(res.text.length < 4000, 'inline summary must be compact even for 1-line 20KB payload');
    assert.ok(res.text.startsWith('START_'));
    assert.ok(res.text.endsWith('_END'));
    assert.ok(res.filePath && fs.readFileSync(res.filePath, 'utf8') === giantOneLine);
  });
});

describe('CacheGuard (dynamic 5m/1h TTL & cold-cache quoting)', () => {
  it('infers 5m vs 1h TTL directly from API cache_creation breakdown and keeps warm cache untouched', () => {
    const guard = new CacheGuard({
      defaultTtlTier: '5m',
      coldRelayMinTokens: 100_000,
      coldRelayMinCostUsd: 0.5,
      baseOverheadTokens: 35_000,
      checkpointTargetTokens: 3_000,
      pricing: MODEL_PRICING_PRESETS['claude-sonnet'],
    });

    const t0 = 1_700_000_000_000;
    const snap1 = guard.recordUsage(
      {
        input_tokens: 500,
        cache_creation_input_tokens: 150_000,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 150_000 },
      },
      t0,
    );
    assert.equal(snap1.ttlTier, '1h');
    assert.equal(snap1.ttlMs, TTL_1H_MS);
    assert.equal(snap1.cachingObserved, true);

    // 30 minutes later: cache is still warm -> MUST keep untouched
    const warmDecision = guard.evaluate(undefined, t0 + 30 * 60 * 1000);
    assert.equal(warmDecision.action, 'keep');

    // 65 minutes later: 1h cache is cold -> MUST trigger cold-cache relay with honest quote
    const coldDecision = guard.evaluate(undefined, t0 + 65 * 60 * 1000);
    assert.equal(coldDecision.action, 'relay_cold_cache');
    assert.equal(coldDecision.projectedPostRelayTokens, 38_000);
    assert.ok(coldDecision.estimatedSavingsPct > 70);
    const quote = formatCostQuote(coldDecision);
    assert.match(quote, /Cold re-cache/);
    assert.match(quote, /saves ≈/);
  });

  it('detects 5m API-key cold cache after 6 minutes idle and triggers soft limit above threshold', () => {
    const guard = new CacheGuard({
      defaultTtlTier: '5m',
      coldRelayMinTokens: 100_000,
      softLimitTokens: 160_000,
      baseOverheadTokens: 35_000,
      checkpointTargetTokens: 3_000,
      pricing: MODEL_PRICING_PRESETS['claude-sonnet'],
    });

    const t0 = 1_700_000_000_000;
    const snap = guard.recordUsage(
      {
        input_tokens: 1_000,
        cache_read_input_tokens: 120_000,
        cache_creation_input_tokens: 5_000,
        cache_creation: { ephemeral_5m_input_tokens: 5_000 },
      },
      t0,
    );
    assert.equal(snap.ttlTier, '5m');
    assert.equal(snap.ttlMs, TTL_5M_MS);

    // Still warm at 3 minutes and below soft limit -> keep untouched
    assert.equal(guard.evaluate(undefined, t0 + 3 * 60 * 1000).action, 'keep');
    // Cold at 6 minutes -> trigger cold-cache relay
    const cold = guard.evaluate(undefined, t0 + 6 * 60 * 1000);
    assert.equal(cold.action, 'relay_cold_cache');
    assert.ok(cold.coldWriteCostUsd > cold.relayCostUsd);

    // Warm but exceeding softLimitTokens (180K >= 160K) -> trigger soft limit
    guard.recordUsage(
      {
        input_tokens: 1_000,
        cache_read_input_tokens: 175_000,
        cache_creation_input_tokens: 4_000,
      },
      t0 + 10_000,
    );
    assert.equal(guard.evaluate(undefined, t0 + 20_000).action, 'relay_soft_limit');
  });

  it('flags account rotation / proxy cache stripping when cache_read=0 inside warm TTL', () => {
    const guard = new CacheGuard({ defaultTtlTier: '5m' });
    const t0 = 1_700_000_000_000;

    guard.recordUsage(
      { input_tokens: 100, cache_creation_input_tokens: 120_000, cache_read_input_tokens: 0 },
      t0,
    );
    // Only 30 seconds later, yet cache_read is 0 and full rewrite occurred!
    const snap = guard.recordUsage(
      { input_tokens: 100, cache_creation_input_tokens: 121_000, cache_read_input_tokens: 0 },
      t0 + 30_000,
    );
    assert.equal(snap.lastMissCause, 'account_rotated_or_proxy_stripped');
  });
});

describe('BoundaryGuard (tool pairing + thinking block stripping)', () => {
  it('never splits tool_use/tool_result pairs and strips thinking blocks from retained turns', () => {
    const messages: Message[] = [
      { id: 'm1', role: 'user', content: 'Fix auth bug', timestamp: 1 },
      {
        id: 'm2',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'old thought', signature: 'sig_old' },
          { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'auth.ts' } },
        ],
        timestamp: 2,
      },
      {
        id: 'm3',
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'code...' }],
        timestamp: 3,
      },
      { id: 'm4', role: 'assistant', content: 'Found the issue in auth.ts.', timestamp: 4 },
      { id: 'm5', role: 'user', content: 'Apply the fix and run tests', timestamp: 5 },
      {
        id: 'm6',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'recent thought', signature: 'sig_recent' },
          { type: 'redacted_thinking', data: 'encrypted_blob' },
          { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { cmd: 'npm test' } },
        ],
        timestamp: 6,
      },
      {
        id: 'm7',
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'All 12 tests passed' }],
        timestamp: 7,
      },
      {
        id: 'm8',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'final thought', signature: 'sig_final' },
          { type: 'text', text: 'Fix applied and all 12 tests pass.' },
        ],
        timestamp: 8,
      },
    ];

    const split = findSafeSplit(messages, { keepRecentTurns: 1 });
    assert.equal(split.splitIndex, 4, 'must split at m5 (clean user turn), never between tu_2 and m7');
    assert.equal(validateToolPairing(split.archived).valid, true);
    assert.equal(validateToolPairing(split.retained).valid, true);
    assert.equal(split.strippedThinkingBlocks, 3, 'must strip all thinking & redacted_thinking blocks');

    // Original messages must NOT be mutated
    assert.equal(Array.isArray(messages[5]!.content) && messages[5]!.content.length, 3);

    // Retained messages must contain zero thinking blocks
    for (const msg of split.retained) {
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          assert.notEqual(block.type, 'thinking');
          assert.notEqual(block.type, 'redacted_thinking');
        }
      }
    }
  });

  it('handles thinking-only assistant message without leaving empty content array', () => {
    const { message, strippedCount } = stripThinkingBlocks({
      id: 'only_think',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'secret', signature: 'sig' }],
      timestamp: 1,
    });
    assert.equal(strippedCount, 1);
    assert.ok(Array.isArray(message.content) && message.content.length === 1);
    assert.equal(message.content[0]!.type, 'text');
  });
});

describe('EpochCompiler (pure local deterministic checkpoint)', () => {
  it('captures git diff, modified files, failed commands, and writes 5-section checkpoint', () => {
    const repoDir = makeTempDir('gb-git-');
    const store = new FileStateStore(makeTempDir('gb-home-'));

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'hi@gogoapi.dev'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'GogoAPI'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\n');

    const cp = compileLocalCheckpoint({
      store,
      cwd: repoDir,
      sessionId: 'git-s1',
      epoch: 2,
      reason: 'cold_cache',
      messages: [
        { id: '1', role: 'user', content: 'Refactor token parser in app.ts', timestamp: 1 },
        {
          id: '2',
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: 'TypeError: Cannot read properties of undefined',
              is_error: true,
              spilled_path: '/tmp/fake.log',
            },
          ],
          timestamp: 2,
        },
        { id: '3', role: 'assistant', content: 'Updated app.ts; TODO: add edge case tests', timestamp: 3 },
      ],
    });

    assert.ok(cp.filePath && fs.existsSync(cp.filePath));
    assert.ok(cp.fileAnchors.includes('app.ts'));
    assert.equal(cp.failedCommands.length, 1);
    assert.match(cp.markdown, /## 1\. Goal/);
    assert.match(cp.markdown, /## 2\. Decided/);
    assert.match(cp.markdown, /## 3\. Pitfalls & Do-Not-Touch/);
    assert.match(cp.markdown, /## 4\. File Anchors/);
    assert.match(cp.markdown, /## 5\. Next Step/);
    assert.match(cp.markdown, /app\.ts/);
  });
});

describe('InfiniteThread SDK (UI stream vs Epoch frame decoupling)', () => {
  it('preserves hot cache prefix immutability, spills giant logs, and invisibly relays on cold cache', () => {
    const projectDir = makeTempDir('gb-sdk-proj-');
    const batonHome = makeTempDir('gb-sdk-home-');
    const store = new FileStateStore(batonHome);

    const thread = new InfiniteThread({
      cwd: projectDir,
      sessionId: 'sdk-session-1',
      store,
      keepRecentTurns: 1,
      cacheGuard: {
        defaultTtlTier: '5m',
        coldRelayMinTokens: 100_000,
        coldRelayMinCostUsd: 0.4,
        baseOverheadTokens: 4_000,
        checkpointTargetTokens: 2_500,
        pricing: MODEL_PRICING_PRESETS['claude-sonnet'],
      },
    });

    const t0 = 1_700_000_000_000;

    // Turn 1: user + assistant tool_use + giant tool output spilled at write time
    thread.appendUserMessage('Run test suite and fix failing auth test', t0);
    thread.appendAssistantMessage(
      [
        { type: 'thinking', thinking: 'Running tests first', signature: 'sig_1' },
        { type: 'tool_use', id: 'tu_run', name: 'Bash', input: { cmd: 'npm test' } },
      ],
      {
        input_tokens: 500,
        cache_creation_input_tokens: 120_000,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 120_000 },
      },
      t0 + 1_000,
    );

    const giantTestLog = Array.from({ length: 300 }, (_, i) => `test case ${i + 1} ok`).join('\n');
    const { spill } = thread.appendToolResult({
      toolUseId: 'tu_run',
      toolName: 'Bash',
      output: giantTestLog,
      now: t0 + 2_000,
    });
    assert.equal(spill.spilled, true);

    thread.appendAssistantMessage(
      [{ type: 'text', text: 'All tests analyzed.' }],
      { input_tokens: 200, cache_read_input_tokens: 125_000, cache_creation_input_tokens: 1_000 },
      t0 + 3_000,
    );

    const reqWarm1 = thread.prepareModelRequest({ now: t0 + 10_000 });
    assert.equal(reqWarm1.relayed, false);
    assert.equal(reqWarm1.epoch, 1);

    // Turn 2 while cache is STILL WARM (+60s): prefix MUST remain byte-identical!
    thread.appendUserMessage('Now tighten validation in login.ts', t0 + 60_000);
    thread.appendAssistantMessage(
      [
        { type: 'thinking', thinking: 'Editing login.ts', signature: 'sig_2' },
        { type: 'text', text: 'Validation tightened.' },
      ],
      { input_tokens: 200, cache_read_input_tokens: 126_000, cache_creation_input_tokens: 800 },
      t0 + 65_000,
    );

    const reqWarm2 = thread.prepareModelRequest({ now: t0 + 70_000 });
    assert.equal(reqWarm2.relayed, false);
    assert.equal(
      verifyPrefixImmutability(reqWarm1.messages, reqWarm2.messages),
      true,
      'Redline #1 violated: warm epoch prefix was mutated!',
    );

    // User leaves for 6 minutes (5m TTL expired!) and returns -> invisible epoch relay!
    const tCold = t0 + 65_000 + 6 * 60 * 1000;
    const reqCold = thread.prepareModelRequest({
      now: tCold,
      pendingPrompt: 'Also add rate limiting to login.ts',
    });

    assert.equal(reqCold.relayed, true);
    assert.equal(reqCold.epoch, 2);
    assert.equal(reqCold.decision.action, 'relay_cold_cache');
    assert.equal(reqCold.strippedThinkingBlocks, 1, 'thinking block in carried turn must be stripped');
    assert.ok(reqCold.checkpoint?.filePath && fs.existsSync(reqCold.checkpoint.filePath));
    assert.equal(validateToolPairing(reqCold.messages).valid, true);

    // UI stream must NEVER lose history or mutate original thinking blocks
    assert.equal(thread.getUiMessages().length, 6);
    assert.ok(reqCold.messages.length < thread.getUiMessages().length);
    assert.equal(reqCold.messages[0]!.role, 'user');
    assert.equal(reqCold.messages[1]!.role, 'assistant');
  });
});

describe('Engineering Redlines static audit (packages/core)', () => {
  it('contains zero fetch() calls and zero local HTTP/net servers in v0.1 core', () => {
    const coreDir = path.resolve(import.meta.dirname, '../packages/core');
    const files = fs.readdirSync(coreDir).filter((f) => f.endsWith('.ts'));
    assert.ok(files.length >= 6);

    for (const file of files) {
      const src = fs.readFileSync(path.join(coreDir, file), 'utf8');
      assert.doesNotMatch(src, /\bfetch\s*\(/, `${file} must not call fetch() in v0.1`);
      assert.doesNotMatch(src, /createServer\s*\(/, `${file} must not create any local proxy server`);
    }
  });
});
