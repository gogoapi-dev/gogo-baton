export interface CacheControl {
  type: 'ephemeral';
  ttl?: '5m' | '1h';
}

export interface TextBlock {
  type: 'text';
  text: string;
  cache_control?: CacheControl;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string | TextBlock[];
  is_error?: boolean;
  /** Non-API local hint recorded when SpillStore offloaded the raw payload. */
  spilled_path?: string;
}

export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature?: string;
}

export interface RedactedThinkingBlock {
  type: 'redacted_thinking';
  data: string;
}

export interface UnknownBlock {
  type: string;
  [key: string]: unknown;
}

export type ContentBlock =
  | TextBlock
  | ToolUseBlock
  | ToolResultBlock
  | ThinkingBlock
  | RedactedThinkingBlock
  | UnknownBlock;

export interface CacheCreationBreakdown {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: CacheCreationBreakdown;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
  timestamp: number;
  epoch?: number;
  usage?: TokenUsage;
  metadata?: Record<string, unknown>;
}

export type CacheTtlTier = '5m' | '1h' | 'unknown';
export type BillingMode = 'api_key' | 'subscription' | 'unknown';

export type CacheMissCause =
  | 'ttl_expired'
  | 'prefix_changed'
  | 'account_rotated_or_proxy_stripped'
  | 'cold_start'
  | 'none';

export interface CacheSnapshot {
  source: 'statusline' | 'transcript' | 'sdk' | 'estimated';
  observedAt: number;
  lastHitAt?: number;
  ttlMs: number;
  ttlTier: CacheTtlTier;
  warm: boolean;
  expiresAt?: number;
  /** Current total prompt tokens in the active epoch/session. */
  contextTokens: number;
  /** Tokens that would be re-cached on a cold request. */
  recacheTokensIfCold: number;
  /** Whether prompt cache hits/writes have ever been observed in this session. */
  cachingObserved: boolean;
  lastMissCause?: CacheMissCause;
  /** True when token counts are heuristic estimates rather than API usage. */
  estimated: boolean;
}

export interface ModelPricing {
  /** Base uncached input price in USD per 1M tokens. */
  inputPerMTok: number;
  /** 5m ephemeral cache write price in USD per 1M tokens (typically 1.25x input). */
  cacheWrite5mPerMTok: number;
  /** 1h ephemeral cache write price in USD per 1M tokens (typically 2.0x input). */
  cacheWrite1hPerMTok: number;
  /** Cache read price in USD per 1M tokens (typically 0.1x input). */
  cacheReadPerMTok: number;
  /** Output price in USD per 1M tokens. */
  outputPerMTok: number;
}

export type RelayAction = 'keep' | 'relay_cold_cache' | 'relay_soft_limit';

export interface RelayDecision {
  action: RelayAction;
  reason: string;
  coldWriteCostUsd: number;
  relayCostUsd: number;
  estimatedSavingsUsd: number;
  estimatedSavingsPct: number;
  contextTokens: number;
  projectedPostRelayTokens: number;
  snapshot: CacheSnapshot;
}

export interface SpillOptions {
  /** Spill outputs larger than this byte count (default: 4096). */
  maxBytes?: number;
  /** Spill outputs with more than this many lines (default: 120). */
  maxLines?: number;
  /** Leading lines to retain inline (default: 30). */
  headLines?: number;
  /** Trailing lines to retain inline (default: 30). */
  tailLines?: number;
}

export interface SpillResult {
  spilled: boolean;
  text: string;
  filePath?: string;
  originalBytes: number;
  originalLines: number;
  keptLines: number;
}

export interface BoundarySplit {
  /** Index in messages[] where the carried-over recent tail starts. */
  splitIndex: number;
  /** Messages condensed into the checkpoint (indices 0 .. splitIndex - 1). */
  archived: Message[];
  /** Clean recent turns carried across the epoch boundary (thinking stripped!). */
  retained: Message[];
  /** Count of thinking/redacted_thinking blocks stripped from retained turns. */
  strippedThinkingBlocks: number;
}

export type CheckpointReason = 'cold_cache' | 'soft_limit' | 'manual' | 'compact';

export interface LocalEvidence {
  cwd: string;
  gitBranch?: string;
  gitDiffStat?: string;
  modifiedFiles: string[];
  recentUserPrompts: string[];
  lastAssistantExcerpt?: string;
  failedCommands: string[];
  todos: string[];
  spilledOutputPaths: string[];
}

export interface EpochCheckpoint {
  epoch: number;
  createdAt: number;
  projectHash: string;
  sessionId: string;
  reason: CheckpointReason;
  goal: string;
  decided: string[];
  pitfalls: string[];
  fileAnchors: string[];
  nextStep: string;
  gitDiffStat?: string;
  failedCommands: string[];
  markdown: string;
  filePath?: string;
  estimatedTokens: number;
}

export interface SessionState {
  sessionId: string;
  projectHash: string;
  cwd: string;
  epoch: number;
  createdAt: number;
  updatedAt: number;
  lastHitAt?: number;
  ttlTier: CacheTtlTier;
  ttlMs: number;
  billingMode: BillingMode;
  cachingObserved: boolean;
  totalSpills: number;
  totalSpilledBytes: number;
  totalRelays: number;
  latestCheckpointPath?: string;
  lastSnapshot?: CacheSnapshot;
}

/**
 * Pluggable persistence layer. Default implementation uses sharded atomic files
 * under `~/.gogo-baton/projects/<hash>/` so secrets never leak into git repos.
 * Desktop apps (e.g. GogoStudio) can inject a custom SQLite or memory store.
 */
export interface StateStore {
  readonly baseDir: string;
  getProjectHash(cwd: string): string;
  getSessionDir(cwd: string, sessionId: string): string;
  readSessionState(cwd: string, sessionId: string): SessionState | null;
  writeSessionState(state: SessionState): void;
  writeSpillOutput(
    cwd: string,
    sessionId: string,
    step: number,
    toolName: string,
    content: string,
  ): string;
  writeCheckpoint(
    cwd: string,
    sessionId: string,
    epoch: number,
    markdown: string,
  ): string;
  readLatestCheckpoint(cwd: string, sessionId: string): string | null;
  appendThreadMessage(cwd: string, sessionId: string, message: Message): void;
  readThreadMessages(cwd: string, sessionId: string): Message[];
}
