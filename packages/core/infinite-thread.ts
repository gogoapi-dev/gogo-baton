import { randomUUID } from 'node:crypto';
import { findSafeSplit } from './boundary.ts';
import { CacheGuard, estimateMessageTokens } from './cache-guard.ts';
import type { CacheGuardConfig } from './cache-guard.ts';
import { compileLocalCheckpoint } from './epoch-compiler.ts';
import { SpillStore } from './spill-store.ts';
import { FileStateStore } from './storage.ts';
import type {
  ContentBlock,
  EpochCheckpoint,
  Message,
  RelayDecision,
  SessionState,
  SpillOptions,
  SpillResult,
  StateStore,
  TokenUsage,
} from './types.ts';

export interface InfiniteThreadOptions {
  cwd: string;
  sessionId?: string;
  store?: StateStore;
  spillOptions?: SpillOptions;
  cacheGuard?: CacheGuardConfig;
  /** Number of clean recent user turns carried across an epoch boundary (default: 1). */
  keepRecentTurns?: number;
  /** Persist append-only ui_messages to disk (default: true). */
  persistThread?: boolean;
}

export interface PreparedRequest {
  epoch: number;
  relayed: boolean;
  decision: RelayDecision;
  checkpoint?: EpochCheckpoint;
  strippedThinkingBlocks: number;
  /** Exact prompt frame to send to the LLM API. Immutable while in the same epoch. */
  messages: Message[];
}

/**
 * InfiniteThread decouples the human-facing continuous message stream (`uiMessages[]`)
 * from the LLM-facing context frame (`epochContext[]`).
 *
 * Designed for direct integration into desktop clients (e.g. GogoStudio):
 * - UI never clears or jumps windows.
 * - Tool outputs spill to disk at write time (old prefixes are never mutated while cache is warm).
 * - When cache is cold or soft limit is reached, the baton relays cleanly into a new epoch
 *   with intact tool_use/tool_result pairing and thinking blocks stripped from carried turns.
 */
export class InfiniteThread {
  readonly cwd: string;
  readonly sessionId: string;
  readonly store: StateStore;
  readonly spillStore: SpillStore;
  readonly cacheGuard: CacheGuard;

  private readonly keepRecentTurns: number;
  private readonly persistThread: boolean;
  private readonly uiMessages: Message[] = [];
  private epochContext: Message[] = [];
  private epoch = 1;
  private totalSpills = 0;
  private totalSpilledBytes = 0;
  private totalRelays = 0;
  private latestCheckpointPath?: string;
  private createdAt: number;

  constructor(options: InfiniteThreadOptions) {
    this.cwd = options.cwd;
    this.sessionId = options.sessionId ?? randomUUID();
    this.store = options.store ?? new FileStateStore();
    this.keepRecentTurns = options.keepRecentTurns ?? 1;
    this.persistThread = options.persistThread ?? true;
    this.createdAt = Date.now();

    const existing = this.store.readSessionState(this.cwd, this.sessionId);
    if (existing) {
      this.epoch = existing.epoch;
      this.totalSpills = existing.totalSpills;
      this.totalSpilledBytes = existing.totalSpilledBytes;
      this.totalRelays = existing.totalRelays;
      this.latestCheckpointPath = existing.latestCheckpointPath;
      this.createdAt = existing.createdAt;
    }

    this.spillStore = new SpillStore({
      store: this.store,
      cwd: this.cwd,
      sessionId: this.sessionId,
      initialStep: this.totalSpills,
      options: options.spillOptions,
    });

    this.cacheGuard = new CacheGuard(options.cacheGuard);
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  /** Complete human-visible conversation history (never truncated or mutated). */
  getUiMessages(): readonly Message[] {
    return this.uiMessages;
  }

  /** Active LLM prompt frame for the current epoch. */
  getEpochContext(): readonly Message[] {
    return this.epochContext;
  }

  appendUserMessage(content: string | ContentBlock[], now = Date.now()): Message {
    const msg: Message = {
      id: `usr_${randomUUID().slice(0, 12)}`,
      role: 'user',
      content,
      timestamp: now,
      epoch: this.epoch,
    };
    this.uiMessages.push(msg);
    this.epochContext.push(msg);
    if (this.persistThread) {
      this.store.appendThreadMessage(this.cwd, this.sessionId, msg);
    }
    this.syncEstimatedTokensIfNeeded(now);
    this.saveState(now);
    return msg;
  }

  appendAssistantMessage(
    content: string | ContentBlock[],
    usage?: TokenUsage,
    now = Date.now(),
  ): Message {
    const msg: Message = {
      id: `ast_${randomUUID().slice(0, 12)}`,
      role: 'assistant',
      content,
      timestamp: now,
      epoch: this.epoch,
      ...(usage ? { usage } : {}),
    };
    this.uiMessages.push(msg);
    this.epochContext.push(msg);
    if (this.persistThread) {
      this.store.appendThreadMessage(this.cwd, this.sessionId, msg);
    }

    if (usage) {
      this.cacheGuard.recordUsage(usage, now);
    } else {
      this.syncEstimatedTokensIfNeeded(now);
    }
    this.saveState(now);
    return msg;
  }

  /**
   * Append a tool result with WRITE-TIME spill-to-disk truncation.
   * Existing prefix messages are untouched (zero cache fragmentation).
   */
  appendToolResult(params: {
    toolUseId: string;
    toolName: string;
    output: string;
    isError?: boolean;
    now?: number;
  }): { message: Message; spill: SpillResult } {
    const now = params.now ?? Date.now();
    const { block, result } = this.spillStore.createToolResultBlock({
      toolUseId: params.toolUseId,
      toolName: params.toolName,
      output: params.output,
      isError: params.isError,
    });

    if (result.spilled) {
      this.totalSpills += 1;
      this.totalSpilledBytes += result.originalBytes;
    }

    // Store the full raw payload reference in UI message metadata while keeping
    // the epoch prompt frame lean from the very moment of write.
    const epochMsg: Message = {
      id: `tr_${randomUUID().slice(0, 12)}`,
      role: 'user',
      content: [block],
      timestamp: now,
      epoch: this.epoch,
      ...(result.spilled
        ? {
            metadata: {
              spilled: true,
              spilledPath: result.filePath,
              originalBytes: result.originalBytes,
              originalLines: result.originalLines,
            },
          }
        : {}),
    };

    this.uiMessages.push(epochMsg);
    this.epochContext.push(epochMsg);
    if (this.persistThread) {
      this.store.appendThreadMessage(this.cwd, this.sessionId, epochMsg);
    }
    this.syncEstimatedTokensIfNeeded(now);
    this.saveState(now);
    return { message: epochMsg, spill: result };
  }

  /**
   * Prepare the next LLM request.
   * - While cache is warm & below soft limit: returns exact untouched `epochContext[]`.
   * - On cold cache or soft limit (or manual forceRelay): invisibly relays into Epoch N+1
   *   with a deterministic local checkpoint + safe retained tail (thinking blocks stripped).
   */
  prepareModelRequest(options?: {
    now?: number;
    forceRelay?: boolean;
    pendingPrompt?: string;
  }): PreparedRequest {
    const now = options?.now ?? Date.now();
    const decision = this.cacheGuard.evaluate(undefined, now);

    const shouldRelay = Boolean(options?.forceRelay) || decision.action !== 'keep';
    if (!shouldRelay) {
      return {
        epoch: this.epoch,
        relayed: false,
        decision,
        strippedThinkingBlocks: 0,
        messages: [...this.epochContext],
      };
    }

    const split = findSafeSplit(this.epochContext, {
      keepRecentTurns: this.keepRecentTurns,
    });

    const nextEpoch = this.epoch + 1;
    const reason = options?.forceRelay
      ? 'manual'
      : decision.action === 'relay_cold_cache'
        ? 'cold_cache'
        : 'soft_limit';

    const checkpoint = compileLocalCheckpoint({
      store: this.store,
      cwd: this.cwd,
      sessionId: this.sessionId,
      epoch: nextEpoch,
      reason,
      messages: split.archived.length > 0 ? split.archived : this.epochContext,
      pendingPrompt: options?.pendingPrompt,
    });

    const checkpointUserMsg: Message = {
      id: `ep_${nextEpoch}_ctx`,
      role: 'user',
      content: [
        {
          type: 'text',
          text: checkpoint.markdown,
          cache_control: { type: 'ephemeral' },
        },
      ],
      timestamp: now,
      epoch: nextEpoch,
      metadata: {
        isEpochCheckpoint: true,
        checkpointPath: checkpoint.filePath,
      },
    };

    const nextContext: Message[] = [checkpointUserMsg];
    if (split.retained.length > 0) {
      // Preserve strict user/assistant alternation required by Anthropic Messages API.
      if (split.retained[0]?.role === 'user') {
        nextContext.push({
          id: `ep_${nextEpoch}_ack`,
          role: 'assistant',
          content: `Acknowledged Epoch ${nextEpoch} checkpoint. Ready to continue.`,
          timestamp: now,
          epoch: nextEpoch,
          metadata: { isEpochAck: true },
        });
      }
      nextContext.push(...split.retained);
    }

    this.epoch = nextEpoch;
    this.epochContext = nextContext;
    this.totalRelays += 1;
    this.latestCheckpointPath = checkpoint.filePath;

    const postRelayTokens = estimateMessageTokens(this.epochContext);
    this.cacheGuard.resetForNewEpoch(postRelayTokens, now);
    this.saveState(now);

    return {
      epoch: this.epoch,
      relayed: true,
      decision,
      checkpoint,
      strippedThinkingBlocks: split.strippedThinkingBlocks,
      messages: [...this.epochContext],
    };
  }

  getState(now = Date.now()): SessionState {
    const snap = this.cacheGuard.snapshot(now);
    return {
      sessionId: this.sessionId,
      projectHash: this.store.getProjectHash(this.cwd),
      cwd: this.cwd,
      epoch: this.epoch,
      createdAt: this.createdAt,
      updatedAt: now,
      lastHitAt: snap.lastHitAt,
      ttlTier: snap.ttlTier,
      ttlMs: snap.ttlMs,
      billingMode: 'api_key',
      cachingObserved: snap.cachingObserved,
      totalSpills: this.totalSpills,
      totalSpilledBytes: this.totalSpilledBytes,
      totalRelays: this.totalRelays,
      latestCheckpointPath: this.latestCheckpointPath,
      lastSnapshot: snap,
    };
  }

  private syncEstimatedTokensIfNeeded(now: number): void {
    const snap = this.cacheGuard.snapshot(now);
    if (snap.estimated) {
      this.cacheGuard.updateEstimatedTokens(estimateMessageTokens(this.epochContext), now);
    }
  }

  private saveState(now: number): void {
    this.store.writeSessionState(this.getState(now));
  }
}
