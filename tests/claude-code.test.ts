import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  FileStateStore,
} from '../packages/core/index.ts';
import {
  TicketStore,
  handlePostCompact,
  handlePreCompact,
  handleSessionEnd,
  handleSessionStart,
  handleUserPromptSubmit,
  installClaudeHooks,
  parseClaudeTranscript,
  readStatuslineSnapshot,
  runDoctor,
  runStatuslineProbe,
  uninstallClaudeHooks,
} from '../packages/adapters/claude-code/index.ts';
import { isThirdPartyBaseUrl, resolveEffectiveBillingMode } from '../packages/adapters/claude-code/config.ts';
import { parseChainedCommand, shellSingleQuote } from '../packages/adapters/claude-code/installer.ts';
import { formatUsd, resolveModelPricing } from '../packages/core/cache-guard.ts';
import { auditRealTranscript } from '../bench/analyze.ts';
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

function writeTranscript(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

describe('Claude Code transcript parser (dedup + sidechain + proxy audit)', () => {
  it('deduplicates split assistant rows by message.id and excludes sidechains', () => {
    const dir = makeTempDir('gb-tr-');
    const trPath = path.join(dir, 'session.jsonl');
    const t0 = 1_700_000_000_000;

    writeTranscript(trPath, [
      {
        type: 'user',
        timestamp: t0,
        message: { role: 'user', content: 'Implement auth middleware' },
      },
      // Two rows with the SAME message.id and repeated usage (classic CC streaming split)
      {
        type: 'assistant',
        timestamp: t0 + 1_000,
        message: {
          id: 'msg_dup_1',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'thinking', thinking: 'planning...', signature: 'sig_a' }],
          usage: {
            input_tokens: 400,
            cache_creation_input_tokens: 180_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 180_000 },
          },
        },
      },
      {
        type: 'assistant',
        timestamp: t0 + 2_000,
        message: {
          id: 'msg_dup_1',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Done implementing middleware.' }],
          usage: {
            input_tokens: 400,
            cache_creation_input_tokens: 180_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 180_000 },
          },
        },
      },
      // Sidechain subagent row MUST be excluded
      {
        type: 'assistant',
        isSidechain: true,
        timestamp: t0 + 2_500,
        message: {
          id: 'msg_side_1',
          role: 'assistant',
          content: [{ type: 'text', text: 'subagent scratch' }],
          usage: { input_tokens: 50_000, cache_read_input_tokens: 99_000 },
        },
      },
    ]);

    const parsed = parseClaudeTranscript(trPath, { now: t0 + 10_000 });
    assert.ok(parsed);
    assert.equal(parsed.rawAssistantRows, 2);
    assert.equal(parsed.uniqueAssistantMessages, 1);
    assert.equal(parsed.sidechainSkipped, 1);
    assert.equal(parsed.total5mWriteTokens, 180_000, 'must NOT double-count duplicated message.id');
    assert.equal(parsed.cachingObserved, true);
    assert.equal(parsed.observedTtlTier, '5m');
    assert.equal(parsed.snapshot.warm, true);
  });

  it('detects proxy/account-pool cold miss inside warm TTL window', () => {
    const dir = makeTempDir('gb-tr-proxy-');
    const trPath = path.join(dir, 'proxy.jsonl');
    const t0 = 1_700_000_000_000;

    writeTranscript(trPath, [
      {
        type: 'assistant',
        timestamp: t0,
        message: {
          id: 'm1',
          role: 'assistant',
          content: [{ type: 'text', text: 'step 1' }],
          usage: { input_tokens: 200, cache_creation_input_tokens: 120_000, cache_read_input_tokens: 0 },
        },
      },
      // 30s later (well within 5m TTL!), yet cache_read is 0!
      {
        type: 'assistant',
        timestamp: t0 + 30_000,
        message: {
          id: 'm2',
          role: 'assistant',
          content: [{ type: 'text', text: 'step 2' }],
          usage: { input_tokens: 200, cache_creation_input_tokens: 125_000, cache_read_input_tokens: 0 },
        },
      },
    ]);

    const parsed = parseClaudeTranscript(trPath, { now: t0 + 35_000 });
    assert.ok(parsed);
    assert.equal(parsed.lastMissCause, 'account_rotated_or_proxy_stripped');
  });
});

describe('Statusline probe & --chain passthrough', () => {
  it('records atomic per-session snapshot and chains cleanly around existing statusline command', () => {
    const proj = makeTempDir('gb-sl-proj-');
    const home = makeTempDir('gb-sl-home-');
    const now = 1_700_000_000_000;

    const stdinJson = JSON.stringify({
      session_id: 'sess-sl-1',
      cwd: proj,
      model: { id: 'claude-sonnet-4-6' },
      prompt_cache: {
        warm: true,
        ttl: '5m',
        expires_at: now + 240_000,
        recache_tokens_if_cold: 210_000,
        caching_observed: true,
      },
    });

    const out = runStatuslineProbe({
      rawStdin: stdinJson,
      chainCommand: `node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write('USER_SL:'+d.session_id)"`,
      batonHome: home,
      now,
    });

    assert.equal(out, 'USER_SL:sess-sl-1');

    const store = new FileStateStore(home);
    const snap = readStatuslineSnapshot(store, proj, 'sess-sl-1', now + 10_000);
    assert.ok(snap);
    assert.equal(snap.snapshot.warm, true);
    assert.equal(snap.snapshot.recacheTokensIfCold, 210_000);

    // 6 minutes later -> wall-clock re-evaluation marks it cold!
    const coldSnap = readStatuslineSnapshot(store, proj, 'sess-sl-1', now + 360_000);
    assert.ok(coldSnap);
    assert.equal(coldSnap.snapshot.warm, false);
  });
});

describe('Claude Code Hooks lifecycle (shield -> bypass / clear -> go)', () => {
  it('blocks API-key cold cache with cost quote, allows 120s same-prompt bypass, and hands off across /clear', () => {
    const proj = makeTempDir('gb-hk-proj-');
    const home = makeTempDir('gb-hk-home-');
    const trPath = path.join(home, 'tr.jsonl');
    const t0 = 1_700_000_000_000;

    writeTranscript(trPath, [
      { type: 'user', timestamp: t0, message: { role: 'user', content: 'Build login API' } },
      {
        type: 'assistant',
        timestamp: t0 + 1_000,
        message: {
          id: 'm_cold',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Login API implemented.' }],
          usage: {
            input_tokens: 500,
            cache_creation_input_tokens: 240_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_5m_input_tokens: 240_000 },
          },
        },
      },
    ]);

    const apiEnv = { ANTHROPIC_API_KEY: 'sk-ant-test-placeholder' };
    const tCold = t0 + 6 * 60 * 1000; // 6 minutes idle -> 5m TTL expired!

    // 1. First submit -> quote-style block
    const blocked = handleUserPromptSubmit(
      {
        session_id: 'old-sess',
        cwd: proj,
        transcript_path: trPath,
        prompt: 'Add rate limit middleware to login route',
      },
      { batonHome: home, now: tCold, env: apiEnv },
    );
    assert.equal(blocked.exitCode, 0);
    assert.ok(blocked.stdout);
    const blockedJson = JSON.parse(blocked.stdout) as { decision: string; reason: string };
    assert.equal(blockedJson.decision, 'block');
    assert.match(blockedJson.reason, /Cold re-cache ≈ \$0\.90/);
    assert.match(blockedJson.reason, /Run `\/clear` then type `go`/);

    // 2. Resend identical prompt within 120s -> bypasses seamlessly!
    const bypassed = handleUserPromptSubmit(
      {
        session_id: 'old-sess',
        cwd: proj,
        transcript_path: trPath,
        prompt: 'Add rate limit middleware to login route',
      },
      { batonHome: home, now: tCold + 15_000, env: apiEnv },
    );
    assert.equal(bypassed.exitCode, 0);
    assert.equal(bypassed.stdout, undefined, '120s resend bypass must allow prompt through');

    // 3. New blocked prompt -> user runs /clear -> SessionEnd(clear) -> SessionStart(clear)
    const blocked2 = handleUserPromptSubmit(
      {
        session_id: 'old-sess',
        cwd: proj,
        transcript_path: trPath,
        prompt: 'Write integration tests for rate limiter',
      },
      { batonHome: home, now: tCold + 20_000, env: apiEnv },
    );
    assert.equal(JSON.parse(blocked2.stdout!).decision, 'block');

    // Even if SessionEnd(clear) passes a DIFFERENT session_id, project ticket arming still works!
    handleSessionEnd(
      { session_id: 'new-sess-or-old', cwd: proj, reason: 'clear' },
      { batonHome: home, now: tCold + 22_000 },
    );

    const started = handleSessionStart(
      { session_id: 'brand-new-sess', cwd: proj, source: 'clear' },
      { batonHome: home, now: tCold + 23_000 },
    );
    assert.equal(started.exitCode, 0);
    assert.ok(started.stdout);
    const startPayload = JSON.parse(started.stdout) as {
      hookSpecificOutput: { additionalContext: string };
    };
    assert.match(startPayload.hookSpecificOutput.additionalContext, /GogoBaton Epoch/);
    assert.match(
      startPayload.hookSpecificOutput.additionalContext,
      /Write integration tests for rate limiter/,
    );
  });

  it('never blocks subscription users (warn-only) and never blindly injects when tickets conflict', () => {
    const proj = makeTempDir('gb-sub-proj-');
    const home = makeTempDir('gb-sub-home-');
    const trPath = path.join(home, 'sub.jsonl');
    const t0 = 1_700_000_000_000;

    writeTranscript(trPath, [
      {
        type: 'assistant',
        timestamp: t0,
        message: {
          id: 'm_sub',
          role: 'assistant',
          content: [{ type: 'text', text: 'Ready.' }],
          usage: {
            input_tokens: 500,
            cache_creation_input_tokens: 220_000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_1h_input_tokens: 220_000 },
          },
        },
      },
    ]);

    // 65m later, NO ANTHROPIC_API_KEY, observed 1h TTL -> inferred subscription -> warn only!
    const res = handleUserPromptSubmit(
      {
        session_id: 'sub-sess-1',
        cwd: proj,
        transcript_path: trPath,
        prompt: 'Fix typo in docs',
      },
      { batonHome: home, now: t0 + 65 * 60 * 1000, env: {} },
    );
    assert.equal(res.exitCode, 0);
    const payload = JSON.parse(res.stdout!) as { decision?: string; systemMessage?: string };
    assert.equal(payload.decision, undefined, 'subscription user must NOT be blocked');
    assert.match(payload.systemMessage ?? '', /Checkpoint #/);

    // Create a second ticket from another terminal -> multi-ticket conflict protection!
    const ticketStore = new TicketStore(new FileStateStore(home));
    const t2 = ticketStore.createTicket({
      cwd: proj,
      sourceSessionId: 'sub-sess-2',
      originalPrompt: 'Second terminal prompt',
      checkpointMarkdown: '# Epoch 2',
      quote: 'test quote',
      ttlMs: 600_000,
      now: t0 + 65 * 60 * 1000 + 1_000,
    });

    const startConflict = handleSessionStart(
      { session_id: 'fresh-sess', cwd: proj, source: 'clear' },
      { batonHome: home, now: t0 + 65 * 60 * 1000 + 2_000 },
    );
    const conflictOut = JSON.parse(startConflict.stdout!) as { systemMessage: string };
    assert.match(conflictOut.systemMessage, /gogo-baton resume/);
    assert.match(conflictOut.systemMessage, new RegExp(t2.ticketId));
  });

  it('handles PreCompact -> PostCompact archiving without duplicate SessionStart(compact) injection', () => {
    const proj = makeTempDir('gb-cmp-proj-');
    const home = makeTempDir('gb-cmp-home-');

    const pre = handlePreCompact(
      { session_id: 'cmp-1', cwd: proj, trigger: 'auto' },
      { batonHome: home },
    );
    assert.equal(pre.exitCode, 0);
    assert.match(pre.stdout ?? '', /5-section baton summary/);

    const post = handlePostCompact(
      {
        session_id: 'cmp-1',
        cwd: proj,
        compact_summary: 'Goal: ship v0.1. File Anchor: packages/core/cache-guard.ts',
      },
      { batonHome: home },
    );
    assert.equal(post.exitCode, 0);

    // Compact summary is archived cleanly on disk for auditability.
    const store = new FileStateStore(home);
    const latestCompact = path.join(store.getProjectDir(proj), 'latest-compact.md');
    assert.ok(fs.existsSync(latestCompact));
    assert.match(fs.readFileSync(latestCompact, 'utf8'), /packages\/core\/cache-guard\.ts/);

    // SessionStart(compact) must stay silent so CC's own compact_summary is never double-injected.
    const start = handleSessionStart(
      { session_id: 'cmp-1', cwd: proj, source: 'compact' },
      { batonHome: home },
    );
    assert.equal(start.exitCode, 0);
    assert.equal(start.stdout, undefined);
  });

  it('doctor reports billingMode=unknown when no transcript or API-key env is present', () => {
    const proj = makeTempDir('gb-doc-unk-proj-');
    const home = makeTempDir('gb-doc-unk-home-');
    const claudeDir = makeTempDir('gb-doc-unk-claude-');

    const report = runDoctor({
      cwd: proj,
      batonHome: home,
      claudeDir,
      env: {},
    });
    assert.equal(report.billingMode, 'unknown');
  });
});

describe('Installer, Doctor & CLI end-to-end', () => {
  it('installs idempotently, preserves existing hooks, chains/unwraps statusLine, and runs doctor', () => {
    const proj = makeTempDir('gb-cli-proj-');
    const home = makeTempDir('gb-cli-home-');
    const claudeDir = makeTempDir('gb-claude-dir-');

    // Pre-populate existing user hook & custom statusLine
    const settingsPath = path.join(proj, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
          },
          statusLine: { type: 'command', command: 'my-fancy-sl --theme dark' },
        },
        null,
        2,
      ),
    );

    // Install via CLI twice (verify idempotency!)
    let stdout = '';
    const code1 = runCli(['init', '--statusline', '--mode', 'block'], {
      cwd: proj,
      batonHome: home,
      claudeDir,
      stdout: (s) => {
        stdout += s;
      },
    });
    assert.equal(code1, 0);
    assert.match(stdout, /Statusline chained cleanly/);

    installClaudeHooks({ cwd: proj, withStatusline: true });
    const afterInstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      statusLine: { command: string };
    };
    assert.equal(afterInstall.hooks.UserPromptSubmit!.length, 2, 'must preserve user hook and avoid duplicate baton hooks');
    assert.equal(afterInstall.statusLine.command, "gogo-baton statusline --chain 'my-fancy-sl --theme dark'");

    // Doctor detects proxy stripping when transcript shows zero caching
    const noCacheTr = path.join(home, 'nocache.jsonl');
    writeTranscript(noCacheTr, [
      {
        type: 'assistant',
        timestamp: Date.now(),
        message: {
          id: 'nc1',
          role: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
          usage: { input_tokens: 95_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      },
    ]);

    const report = runDoctor({
      cwd: proj,
      batonHome: home,
      claudeDir,
      transcriptPath: noCacheTr,
      env: { ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'https://proxy.example.com' },
    });
    assert.equal(report.transcriptAudit?.cachingObserved, false);
    assert.ok(
      report.checks.some((c) => c.status === 'warn' && /ZERO cache reads\/writes/i.test(c.detail)),
    );

    // Clean uninstall restores exact user hook & original statusLine
    const un = uninstallClaudeHooks({ cwd: proj });
    assert.equal(un.restoredStatusline, 'my-fancy-sl --theme dark');
    const afterUninstall = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      statusLine: { command: string };
    };
    assert.equal(afterUninstall.hooks.UserPromptSubmit!.length, 1);
    assert.equal(afterUninstall.hooks.UserPromptSubmit![0]!.hooks[0]!.command, 'echo user-hook');
    assert.equal(afterUninstall.statusLine.command, 'my-fancy-sl --theme dark');
  });
});

describe('Real-machine QA regressions (CC 2.1.330, 2026-11-29)', () => {
  it('ignores api-request-blob rows and trailing <synthetic> zero-usage rows', () => {
    const dir = makeTempDir('gb-qa-tr-');
    const trPath = path.join(dir, 'session.jsonl');
    const t0 = 1_700_000_000_000;
    const usage = {
      input_tokens: 2,
      cache_read_input_tokens: 150_000,
      cache_creation_input_tokens: 2_000,
      cache_creation: { ephemeral_1h_input_tokens: 2_000, ephemeral_5m_input_tokens: 0 },
    };
    writeTranscript(trPath, [
      { type: 'user', timestamp: t0, message: { role: 'user', content: 'real prompt' } },
      // Request replay blobs: role user/assistant/system, no id, no usage
      { type: 'api-request-blob', timestamp: t0, message: { role: 'user', content: 'replayed prompt' } },
      { type: 'api-request-blob', timestamp: t0, message: { role: 'assistant', content: '[{"type":"thinking"}]' } },
      { type: 'assistant', timestamp: t0 + 1_000, requestId: 'req_1', message: { id: 'msg_1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'a' }], usage } },
      { type: 'assistant', timestamp: t0 + 1_100, requestId: 'req_1', message: { id: 'msg_1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'b' }], usage } },
      {
        type: 'assistant',
        timestamp: t0 + 2_000,
        message: {
          id: 'synthetic_1',
          role: 'assistant',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'No response requested.' }],
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      },
    ]);

    const parsed = parseClaudeTranscript(trPath, { now: t0 + 5_000 });
    assert.ok(parsed);
    assert.equal(parsed.rawAssistantRows, 2, 'blob + synthetic rows are not assistant API rows');
    assert.equal(parsed.uniqueAssistantMessages, 1);
    assert.equal(parsed.messages.filter((m) => m.role === 'user').length, 1, 'replayed blob prompt must not duplicate');
    assert.equal(parsed.snapshot.contextTokens, 152_002, 'synthetic zero row must not become latest context');
    assert.equal(parsed.lastMissCause, 'none');
    assert.equal(parsed.latestModel, 'claude-opus-5-5');
  });

  it('prices current models correctly and audits mixed-model transcripts per request', () => {
    assert.equal(resolveModelPricing('claude-opus-5-5').inputPerMTok, 4);
    assert.equal(resolveModelPricing('claude-opus-5-5').cacheReadPerMTok, 0.2);
    assert.equal(resolveModelPricing('claude-opus-5-5').cacheWrite1hPerMTok, 8);
    assert.equal(resolveModelPricing('claude-sonnet-5-5').cacheReadPerMTok, 0.1);
    assert.equal(resolveModelPricing('claude-opus-4-8').inputPerMTok, 5);
    assert.equal(resolveModelPricing('claude-sonnet-4-6').inputPerMTok, 3);
    assert.equal(resolveModelPricing('claude-fable-5-2').inputPerMTok, 8);

    const dir = makeTempDir('gb-qa-mix-');
    const trPath = path.join(dir, 'mixed.jsonl');
    const t0 = 1_700_000_000_000;
    const write1M = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 } };
    writeTranscript(trPath, [
      { type: 'assistant', timestamp: t0, message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', content: 'x', usage: write1M } },
      { type: 'assistant', timestamp: t0 + 1_000, message: { id: 'm2', role: 'assistant', model: 'claude-sonnet-5-5', content: 'y', usage: write1M } },
    ]);
    const report = auditRealTranscript(trPath);
    // 1M 1h writes: Opus 5.5 $8 + Sonnet 5.5 $4
    assert.equal(report.actualInputCostUsd, 12);
    assert.equal(report.model, 'claude-opus-5-5+claude-sonnet-5-5');
  });

  it('treats desktop-app ANTHROPIC_BASE_URL=api.anthropic.com as first-party, relays as api_key', () => {
    assert.equal(isThirdPartyBaseUrl('https://api.anthropic.com'), false);
    assert.equal(isThirdPartyBaseUrl('https://relay.example.com/v1'), true);
    assert.equal(
      resolveEffectiveBillingMode('auto', '1h', { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }),
      'subscription',
    );
    assert.equal(
      resolveEffectiveBillingMode('auto', '1h', { ANTHROPIC_BASE_URL: 'https://relay.example.com' }),
      'api_key',
    );
  });

  it('custom --bin without marker stays idempotent, and --chain survives $(...) and quotes through a real shell', () => {
    const projectDir = makeTempDir('gb-qa-inst-');
    const settingsPath = path.join(projectDir, '.claude', 'settings.json');
    const original = {
      statusLine: {
        type: 'command',
        command: `bash -c 'input=$(cat); echo "orig:$(echo "$input" | head -c 15)"'`,
        padding: 1,
      },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }] },
    };
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(original, null, 2));

    const bin = `node ${path.join(projectDir, 'dist', 'index.js')}`;
    installClaudeHooks({ cwd: projectDir, withStatusline: true, binCommand: bin });
    installClaudeHooks({ cwd: projectDir, withStatusline: true, binCommand: bin });
    const installed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      hooks: Record<string, unknown[]>;
      statusLine: { command: string; padding?: number };
    };
    assert.equal(installed.hooks.UserPromptSubmit!.length, 1, 're-init must not duplicate');
    assert.equal(installed.statusLine.padding, 1, 'statusLine extra keys preserved');
    assert.equal(parseChainedCommand(installed.statusLine.command), original.statusLine.command);
    assert.match(installed.statusLine.command, /# gogo-baton$/);

    // The quoted --chain argument must reach argv byte-identical through sh.
    const echoed = execFileSync('sh', ['-c', `printf '%s' ${shellSingleQuote(original.statusLine.command)}`], {
      encoding: 'utf8',
    });
    assert.equal(echoed, original.statusLine.command);

    const un = uninstallClaudeHooks({ cwd: projectDir });
    assert.equal(un.restoredStatusline, original.statusLine.command);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), original);
  });

  it('formats sub-cent quotes (Haiku) instead of a misleading $0.00', () => {
    assert.equal(formatUsd(1.5), '$1.50');
    assert.equal(formatUsd(0.005), '$0.005');
    assert.equal(formatUsd(0.0002), '<$0.001');
    assert.equal(formatUsd(0), '$0');
  });

  it('still unwraps legacy v0.1.0 double-quoted --chain wrappers', () => {
    assert.equal(
      parseChainedCommand('gogo-baton statusline --chain "my-sl --say \\"hi\\""'),
      'my-sl --say "hi"',
    );
  });
});

describe('Full-repo Engineering Redlines static audit', () => {
  it('contains zero fetch() calls and zero local servers across ALL packages/', () => {
    const root = path.resolve(import.meta.dirname, '../packages');
    const files: string[] = [];
    function walk(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.ts')) {
          files.push(full);
        }
      }
    }
    walk(root);
    assert.ok(files.length >= 14);

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(src, /\bfetch\s*\(/, `${file} must not call fetch() in v0.1`);
      assert.doesNotMatch(src, /createServer\s*\(/, `${file} must not bind any local server`);
    }
  });
});
