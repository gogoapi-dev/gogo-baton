import path from 'node:path';
import {
  CacheGuard,
  formatCostQuote,
  resolveModelPricing,
} from '../../core/cache-guard.ts';
import { compileLocalCheckpoint } from '../../core/epoch-compiler.ts';
import { FileStateStore, atomicWriteFileSync } from '../../core/storage.ts';
import type { CacheSnapshot } from '../../core/types.ts';
import {
  loadBatonConfig,
  resolveEffectiveBillingMode,
} from './config.ts';
import { readStatuslineSnapshot } from './statusline.ts';
import { TicketStore } from './tickets.ts';
import { parseClaudeTranscript } from './transcript.ts';

export interface ClaudeHookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
  source?: string;
  reason?: string;
  trigger?: string;
  compact_summary?: string;
  model?: string;
}

export interface HookExecutionResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface HookRuntimeOptions {
  batonHome?: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
}

function getLatestCompactPath(store: FileStateStore, cwd: string): string {
  return path.join(store.getProjectDir(cwd), 'latest-compact.md');
}

function loadBestCacheSnapshot(params: {
  store: FileStateStore;
  cwd: string;
  sessionId: string;
  transcriptPath?: string;
  defaultTtlTier: '5m' | '1h' | 'unknown';
  now: number;
}): {
  snapshot: CacheSnapshot | null;
  model?: string;
  /** Lazy + memoized: real transcripts reach 100MB+, so parse only when actually needed. */
  getTranscript: () => ReturnType<typeof parseClaudeTranscript>;
} {
  const statusRecord = readStatuslineSnapshot(params.store, params.cwd, params.sessionId, params.now);
  const effectiveTranscriptPath = params.transcriptPath ?? statusRecord?.transcriptPath;
  let parsedCache: ReturnType<typeof parseClaudeTranscript> | undefined;
  const getTranscript = (): ReturnType<typeof parseClaudeTranscript> => {
    if (parsedCache === undefined) {
      parsedCache = effectiveTranscriptPath
        ? parseClaudeTranscript(effectiveTranscriptPath, {
            now: params.now,
            defaultTtlTier: params.defaultTtlTier,
          })
        : null;
    }
    return parsedCache;
  };

  // Priority 1: Claude Code native statusline prompt_cache snapshot (no transcript parse)
  if (statusRecord && !statusRecord.snapshot.estimated && statusRecord.snapshot.contextTokens > 0) {
    return {
      snapshot: statusRecord.snapshot,
      model: statusRecord.model,
      getTranscript,
    };
  }

  // Priority 2: Deduplicated transcript usage (or fallback estimate marked estimated=true)
  const parsedTranscript = getTranscript();
  if (parsedTranscript) {
    return {
      snapshot: parsedTranscript.snapshot,
      model: parsedTranscript.latestModel ?? statusRecord?.model,
      getTranscript,
    };
  }

  return {
    snapshot: statusRecord?.snapshot ?? null,
    model: statusRecord?.model,
    getTranscript,
  };
}

/**
 * `UserPromptSubmit`:
 * - Checks 120s same-prompt resend bypass first.
 * - Evaluates cold-cache quote (statusline > deduplicated transcript > estimate).
 * - API key + cold + >= threshold: writes checkpoint & baton ticket, returns quote-style block.
 * - Subscription or warn mode: non-blocking informational quote only.
 * - Any error -> exit 0 failsafe.
 */
export function handleUserPromptSubmit(
  input: ClaudeHookInput,
  options?: HookRuntimeOptions,
): HookExecutionResult {
  try {
    const now = options?.now ?? Date.now();
    const cwd = input.cwd;
    const sessionId = input.session_id ?? 'default';
    const prompt = (input.prompt ?? '').trim();

    if (!cwd || !prompt || prompt.startsWith('/')) {
      return { exitCode: 0 };
    }

    const config = loadBatonConfig(options?.batonHome);
    if (config.mode === 'off') {
      return { exitCode: 0 };
    }

    const store = new FileStateStore(options?.batonHome);
    const tickets = new TicketStore(store);

    // Resend exact same prompt within 120s -> bypass cold-cache shield seamlessly.
    const bypassed = tickets.findRecentBypassMatch({
      cwd,
      sessionId,
      prompt,
      windowMs: config.resendBypassWindowMs,
      now,
    });
    if (bypassed) {
      return { exitCode: 0 };
    }

    const { snapshot, model, getTranscript } = loadBestCacheSnapshot({
      store,
      cwd,
      sessionId,
      transcriptPath: input.transcript_path,
      defaultTtlTier: config.defaultTtlTier,
      now,
    });

    if (!snapshot) {
      return { exitCode: 0 };
    }

    const pricing = resolveModelPricing(model ?? input.model);
    const guard = new CacheGuard({
      defaultTtlTier: snapshot.ttlTier,
      coldRelayMinTokens: config.coldRelayMinTokens,
      coldRelayMinCostUsd: config.coldRelayMinCostUsd,
      baseOverheadTokens: config.baseOverheadTokens,
      checkpointTargetTokens: config.checkpointTargetTokens,
      pricing,
    });

    const decision = guard.evaluate(snapshot, now);
    if (decision.action !== 'relay_cold_cache') {
      return { exitCode: 0 };
    }

    const quote = formatCostQuote(decision);
    const billingMode = resolveEffectiveBillingMode(
      config.billingMode,
      snapshot.ttlTier,
      options?.env ?? process.env,
    );

    const existingState = store.readSessionState(cwd, sessionId);
    const nextEpoch = (existingState?.epoch ?? 1) + 1;

    const checkpoint = compileLocalCheckpoint({
      store,
      cwd,
      sessionId,
      epoch: nextEpoch,
      reason: 'cold_cache',
      messages: getTranscript()?.messages ?? [],
      pendingPrompt: prompt,
      gitTimeoutMs: config.gitTimeoutMs,
    });

    const ticket = tickets.createTicket({
      cwd,
      sourceSessionId: sessionId,
      originalPrompt: prompt,
      checkpointPath: checkpoint.filePath,
      checkpointMarkdown: checkpoint.markdown,
      quote,
      ttlMs: config.ticketTtlMs,
      now,
    });

    // Subscription users spend plan quota (not per-token API cash) -> warn only, never block.
    if (billingMode === 'subscription' || config.mode === 'warn') {
      const msg = `[gogo-baton] ${quote}. Checkpoint #${ticket.ticketId} saved — run /clear then type "go" anytime to relay cleanly.`;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ systemMessage: msg }),
      };
    }

    const blockReason = [
      `[gogo-baton] Cold cache shield (ticket ${ticket.ticketId})`,
      quote,
      'Checkpoint + your prompt are saved. Run `/clear` then type `go` to continue seamlessly — OR resend the exact same prompt within 120s to proceed without clearing.',
    ].join('\n');

    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: 'block',
        reason: blockReason,
      }),
    };
  } catch {
    return { exitCode: 0 };
  }
}

/**
 * `SessionEnd`: marks pending baton ticket as armed when the user runs `/clear`.
 */
export function handleSessionEnd(
  input: ClaudeHookInput,
  options?: HookRuntimeOptions,
): HookExecutionResult {
  try {
    const cwd = input.cwd;
    const sessionId = input.session_id ?? 'default';
    const trigger = (input.reason ?? input.source ?? '').toLowerCase();
    if (!cwd || (trigger && trigger !== 'clear')) {
      return { exitCode: 0 };
    }
    const store = new FileStateStore(options?.batonHome);
    const tickets = new TicketStore(store);
    tickets.markCleared(cwd, sessionId, options?.now ?? Date.now());
    return { exitCode: 0 };
  } catch {
    return { exitCode: 0 };
  }
}

/**
 * `SessionStart`:
 * - On `clear`: claims unique active baton ticket and injects Checkpoint + intercepted original prompt.
 *   If multiple concurrent tickets exist, does NOT blindly inject — tells user `gogo-baton resume <id>`.
 * - On `compact`: intentionally a no-op; Claude Code already holds `compact_summary` in context,
 *   so re-injecting `latest-compact.md` would duplicate summary tokens. `PostCompact` still archives it locally.
 */
export function handleSessionStart(
  input: ClaudeHookInput,
  options?: HookRuntimeOptions,
): HookExecutionResult {
  try {
    const cwd = input.cwd;
    const source = (input.source ?? '').toLowerCase();
    if (!cwd) {
      return { exitCode: 0 };
    }

    const store = new FileStateStore(options?.batonHome);

    if (source === 'clear') {
      const tickets = new TicketStore(store);
      const claim = tickets.claimForSessionStart(cwd, options?.now ?? Date.now());

      if (claim.status === 'none') {
        return { exitCode: 0 };
      }

      if (claim.status === 'conflict') {
        const ids = claim.tickets.map((t) => `gogo-baton resume ${t.ticketId}`).join(' | ');
        const note = `[gogo-baton] Multiple active baton tickets detected in this project. Skipped auto-inject to prevent cross-terminal mixup. Pick one with: ${ids}`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            systemMessage: note,
            hookSpecificOutput: {
              hookEventName: 'SessionStart',
              additionalContext: note,
            },
          }),
        };
      }

      const { ticket } = claim;
      const injectedContext = [
        ticket.checkpointMarkdown.trim(),
        '',
        '## Pending User Request (Intercepted Before /clear)',
        '```text',
        ticket.originalPrompt,
        '```',
        '',
        '> [gogo-baton handoff instruction] The user just ran `/clear` to avoid a cold-cache rewrite. If their next message is `go` (or a brief confirmation), immediately execute the Pending User Request above using the File Anchors and Pitfalls from this checkpoint without asking them to repeat it.',
      ].join('\n');

      return {
        exitCode: 0,
        stdout: JSON.stringify({
          systemMessage: `[gogo-baton] Baton ${ticket.ticketId} loaded (${ticket.quote}). Type "go" to run your saved prompt.`,
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: injectedContext,
          },
        }),
      };
    }

    return { exitCode: 0 };
  } catch {
    return { exitCode: 0 };
  }
}

/**
 * `PreCompact`:
 * 1. Persists a deterministic local 5-section checkpoint as a safety backup.
 * 2. Emits structured compaction guidance on stdout so CC preserves hard anchors.
 */
export function handlePreCompact(
  input: ClaudeHookInput,
  options?: HookRuntimeOptions,
): HookExecutionResult {
  try {
    const cwd = input.cwd;
    const sessionId = input.session_id ?? 'default';
    if (!cwd) {
      return { exitCode: 0 };
    }

    const config = loadBatonConfig(options?.batonHome);
    const store = new FileStateStore(options?.batonHome);
    const parsed = input.transcript_path
      ? parseClaudeTranscript(input.transcript_path, {
          now: options?.now ?? Date.now(),
          defaultTtlTier: config.defaultTtlTier,
        })
      : null;

    const existing = store.readSessionState(cwd, sessionId);
    const nextEpoch = (existing?.epoch ?? 1) + 1;

    compileLocalCheckpoint({
      store,
      cwd,
      sessionId,
      epoch: nextEpoch,
      reason: 'compact',
      messages: parsed?.messages ?? [],
      gitTimeoutMs: config.gitTimeoutMs,
    });

    const guidance = [
      'Preserve a concise 5-section baton summary during compaction:',
      '1. Goal: current user objective and acceptance criteria.',
      '2. Decided: architectural choices and constraints already agreed.',
      '3. Pitfalls & Do-Not-Touch: failed attempts, exact error messages, and invariants.',
      '4. File Anchors: exact file paths and symbol names modified or under investigation.',
      '5. Next Step: the single immediate next action.',
    ].join('\n');

    return { exitCode: 0, stdout: guidance };
  } catch {
    return { exitCode: 0 };
  }
}

/**
 * `PostCompact`: saves Claude Code's generated `compact_summary` cleanly to disk
 * under `~/.gogo-baton/projects/<hash>/` for auditability and future session anchors.
 */
export function handlePostCompact(
  input: ClaudeHookInput,
  options?: HookRuntimeOptions,
): HookExecutionResult {
  try {
    const cwd = input.cwd;
    const sessionId = input.session_id ?? 'default';
    const summary = (input.compact_summary ?? '').trim();
    if (!cwd || !summary) {
      return { exitCode: 0 };
    }

    const store = new FileStateStore(options?.batonHome);
    const now = options?.now ?? Date.now();
    const archivePath = path.join(
      store.getSessionDir(cwd, sessionId),
      'epochs',
      `compact_${now}.md`,
    );
    const content = `# Claude Code Compact Summary\n\n> Recorded by gogo-baton at ${new Date(now).toISOString()}\n\n${summary}\n`;
    atomicWriteFileSync(archivePath, content);
    atomicWriteFileSync(getLatestCompactPath(store, cwd), content);
    return { exitCode: 0 };
  } catch {
    return { exitCode: 0 };
  }
}
