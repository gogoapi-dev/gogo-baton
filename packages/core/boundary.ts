import type { BoundarySplit, ContentBlock, Message, ToolResultBlock, ToolUseBlock } from './types.ts';

function getBlocks(message: Message): ContentBlock[] {
  return Array.isArray(message.content) ? message.content : [];
}

export function extractToolUseIds(message: Message): string[] {
  if (message.role !== 'assistant') {
    return [];
  }
  const ids: string[] = [];
  for (const block of getBlocks(message)) {
    if (block.type === 'tool_use' && typeof (block as ToolUseBlock).id === 'string') {
      ids.push((block as ToolUseBlock).id);
    }
  }
  return ids;
}

export function extractToolResultIds(message: Message): string[] {
  if (message.role !== 'user') {
    return [];
  }
  const ids: string[] = [];
  for (const block of getBlocks(message)) {
    if (block.type === 'tool_result' && typeof (block as ToolResultBlock).tool_use_id === 'string') {
      ids.push((block as ToolResultBlock).tool_use_id);
    }
  }
  return ids;
}

export function isToolResultMessage(message: Message): boolean {
  return extractToolResultIds(message).length > 0;
}

export function isThinkingBlock(block: ContentBlock): boolean {
  return block.type === 'thinking' || block.type === 'redacted_thinking';
}

/**
 * Return a shallow-cloned message with ALL `thinking` and `redacted_thinking` blocks stripped.
 * CRITICAL: Anthropic models enforce cryptographic/history verification on signed thinking blocks.
 * When carrying recent turns across an epoch boundary (where earlier history is replaced by a checkpoint),
 * thinking blocks MUST be removed wholesale (never edited in-place) to prevent HTTP 400 errors.
 */
export function stripThinkingBlocks(message: Message): {
  message: Message;
  strippedCount: number;
} {
  if (typeof message.content === 'string') {
    return { message: { ...message }, strippedCount: 0 };
  }

  let strippedCount = 0;
  const filtered: ContentBlock[] = [];
  for (const block of message.content) {
    if (isThinkingBlock(block)) {
      strippedCount += 1;
      continue;
    }
    filtered.push(block);
  }

  // Ensure an assistant message never becomes completely empty after stripping thinking blocks.
  if (filtered.length === 0 && strippedCount > 0) {
    filtered.push({ type: 'text', text: '[thinking omitted across epoch boundary]' });
  }

  return {
    message: {
      ...message,
      content: filtered,
    },
    strippedCount,
  };
}

/**
 * Verify that no tool_use/tool_result pairs are broken or orphaned across a message slice.
 */
export function validateToolPairing(messages: readonly Message[]): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  const pendingToolUseIds = new Set<string>();

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'assistant') {
      if (pendingToolUseIds.size > 0) {
        errors.push(
          `Message[${i}] is assistant while prior tool_use IDs remain unresolved: ${[...pendingToolUseIds].join(', ')}`,
        );
        pendingToolUseIds.clear();
      }
      for (const id of extractToolUseIds(msg)) {
        pendingToolUseIds.add(id);
      }
    } else {
      const resultIds = extractToolResultIds(msg);
      for (const id of resultIds) {
        if (!pendingToolUseIds.has(id)) {
          errors.push(`Message[${i}] contains orphan tool_result for unknown tool_use_id=${id}`);
        } else {
          pendingToolUseIds.delete(id);
        }
      }
      if (pendingToolUseIds.size > 0 && resultIds.length === 0) {
        errors.push(
          `Message[${i}] is a user turn without tool_result for pending tool_use IDs: ${[...pendingToolUseIds].join(', ')}`,
        );
      }
    }
  }

  if (pendingToolUseIds.size > 0) {
    errors.push(
      `Trailing unresolved tool_use IDs at end of slice: ${[...pendingToolUseIds].join(', ')}`,
    );
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Find a safe boundary index in `messages` so that:
 * 1. `retained` starts on a genuine user turn (never mid-assistant, never a tool_result turn).
 * 2. Neither `archived` nor `retained` splits any `tool_use` <-> `tool_result` pair.
 * 3. All `thinking` / `redacted_thinking` blocks in `retained` are stripped cleanly for the new epoch.
 */
export function findSafeSplit(
  messages: readonly Message[],
  options?: { keepRecentTurns?: number },
): BoundarySplit {
  const keepRecentTurns = Math.max(0, options?.keepRecentTurns ?? 1);

  if (messages.length === 0 || keepRecentTurns === 0) {
    return {
      splitIndex: messages.length,
      archived: [...messages],
      retained: [],
      strippedThinkingBlocks: 0,
    };
  }

  // Collect all candidate indices where a brand-new user turn begins (not a tool_result reply).
  const candidateStarts: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'user' && !isToolResultMessage(msg)) {
      // Ensure previous message isn't an assistant message still waiting for tool_result.
      const prev = i > 0 ? messages[i - 1] : undefined;
      if (prev && extractToolUseIds(prev).length > 0) {
        continue;
      }
      candidateStarts.push(i);
    }
  }

  // Pick from the end so we keep up to `keepRecentTurns` full turns, while validating both halves.
  let chosenIndex = messages.length;
  for (let c = candidateStarts.length - 1; c >= 0; c -= 1) {
    const idx = candidateStarts[c]!;
    const turnsKept = candidateStarts.length - c;
    if (turnsKept < keepRecentTurns && c > 0) {
      continue;
    }

    const leftCheck = validateToolPairing(messages.slice(0, idx));
    const rightCheck = validateToolPairing(messages.slice(idx));
    if (leftCheck.valid && rightCheck.valid) {
      chosenIndex = idx;
      break;
    }
  }

  // If the desired N-turn split wasn't valid (e.g. trailing unresolved tool_use), try closer to the end.
  if (chosenIndex === messages.length && candidateStarts.length > 0) {
    for (let c = candidateStarts.length - 1; c >= 0; c -= 1) {
      const idx = candidateStarts[c]!;
      const leftCheck = validateToolPairing(messages.slice(0, idx));
      const rightCheck = validateToolPairing(messages.slice(idx));
      if (leftCheck.valid && rightCheck.valid) {
        chosenIndex = idx;
        break;
      }
    }
  }

  const archived = messages.slice(0, chosenIndex);
  const rawRetained = messages.slice(chosenIndex);

  let strippedThinkingBlocks = 0;
  const retained: Message[] = [];
  for (const msg of rawRetained) {
    const { message: cleaned, strippedCount } = stripThinkingBlocks(msg);
    strippedThinkingBlocks += strippedCount;
    retained.push(cleaned);
  }

  return {
    splitIndex: chosenIndex,
    archived,
    retained,
    strippedThinkingBlocks,
  };
}

/**
 * Verify redline #1: within a hot epoch, previously sent prefix messages MUST remain byte-identical.
 */
export function verifyPrefixImmutability(
  previousPrefix: readonly Message[],
  nextContext: readonly Message[],
): boolean {
  if (nextContext.length < previousPrefix.length) {
    return false;
  }
  for (let i = 0; i < previousPrefix.length; i += 1) {
    if (JSON.stringify(previousPrefix[i]) !== JSON.stringify(nextContext[i])) {
      return false;
    }
  }
  return true;
}
