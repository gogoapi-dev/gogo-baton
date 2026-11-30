import { execFileSync } from 'node:child_process';
import { estimateTextTokens } from './cache-guard.ts';
import type {
  CheckpointReason,
  ContentBlock,
  EpochCheckpoint,
  LocalEvidence,
  Message,
  StateStore,
  ToolResultBlock,
} from './types.ts';

/**
 * Optional extension hook for v0.2 / GogoStudio desktop clients that want an LLM
 * to refine the deterministic local checkpoint. Unused in v0.1 (0 network calls).
 */
export type CheckpointSummarizer = (
  evidence: LocalEvidence,
  draftMarkdown: string,
) => Promise<string>;

function runGitSafe(cwd: string, args: string[], timeoutMs: number): string | undefined {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 512 * 1024,
    });
    const trimmed = out.replace(/[\r\n]+$/, '');
    return trimmed.trim().length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function getMessagePlainText(message: Message): string {
  if (typeof message.content === 'string') {
    return message.content.trim();
  }
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text.trim());
    }
  }
  return parts.filter(Boolean).join('\n').trim();
}

function truncateLine(text: string, maxLen = 220): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, maxLen - 3)}...`;
}

function collectSpillsAndErrors(messages: readonly Message[]): {
  failedCommands: string[];
  spilledOutputPaths: string[];
  todos: string[];
} {
  const failedCommands: string[] = [];
  const spilledSet = new Set<string>();
  const todoSet = new Set<string>();

  for (const msg of messages) {
    const text = getMessagePlainText(msg);
    for (const line of text.split(/\r?\n/)) {
      if (/\b(TODO|FIXME|NEXT)\b[:：\s]/i.test(line)) {
        todoSet.add(truncateLine(line, 160));
      }
    }

    if (!Array.isArray(msg.content)) {
      continue;
    }

    for (const block of msg.content as ContentBlock[]) {
      if (block.type === 'tool_result') {
        const tr = block as ToolResultBlock;
        if (tr.spilled_path) {
          spilledSet.add(tr.spilled_path);
        }
        const body =
          typeof tr.content === 'string'
            ? tr.content
            : Array.isArray(tr.content)
              ? tr.content.map((b) => b.text).join('\n')
              : '';

        if (tr.is_error || /\b(error:|failed|exception|exit code [1-9])/i.test(body)) {
          const firstErrorLine =
            body
              .split(/\r?\n/)
              .find((l) => /error|fail|exception|exit code/i.test(l)) ?? body;
          if (firstErrorLine.trim()) {
            failedCommands.push(truncateLine(firstErrorLine, 200));
          }
        }
      }
    }
  }

  return {
    failedCommands: failedCommands.slice(-5),
    spilledOutputPaths: [...spilledSet].slice(-10),
    todos: [...todoSet].slice(-6),
  };
}

/**
 * Deterministically gather hard local facts (git branch/diff/status, recent user prompts,
 * last assistant answer, failed commands, TODOs, spilled output paths) with a strict timeout.
 * Zero network calls, zero LLM hallucination.
 */
export function collectLocalEvidence(params: {
  cwd: string;
  messages: readonly Message[];
  gitTimeoutMs?: number;
}): LocalEvidence {
  const timeoutMs = params.gitTimeoutMs ?? 1200;
  const gitBranch = runGitSafe(params.cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs)?.trim();
  const gitDiffStat = runGitSafe(params.cwd, ['diff', '--stat'], timeoutMs)?.trim();
  const gitStatus = runGitSafe(params.cwd, ['status', '--short'], timeoutMs);

  const modifiedFiles: string[] = [];
  if (gitStatus) {
    for (const line of gitStatus.split(/\r?\n/)) {
      const match = line.match(/^.{2}\s+(.+)$/);
      if (match?.[1]) {
        modifiedFiles.push(match[1].trim());
      }
    }
  }

  const recentUserPrompts: string[] = [];
  let lastAssistantExcerpt: string | undefined;

  for (const msg of params.messages) {
    const plain = getMessagePlainText(msg);
    if (!plain) {
      continue;
    }
    if (msg.role === 'user') {
      recentUserPrompts.push(truncateLine(plain, 280));
    } else if (msg.role === 'assistant') {
      lastAssistantExcerpt = truncateLine(plain, 420);
    }
  }

  const { failedCommands, spilledOutputPaths, todos } = collectSpillsAndErrors(params.messages);

  return {
    cwd: params.cwd,
    gitBranch,
    gitDiffStat,
    modifiedFiles: modifiedFiles.slice(0, 20),
    recentUserPrompts: recentUserPrompts.slice(-5),
    lastAssistantExcerpt,
    failedCommands,
    todos,
    spilledOutputPaths,
  };
}

export function renderCheckpointMarkdown(params: {
  epoch: number;
  reason: CheckpointReason;
  goal: string;
  decided: string[];
  pitfalls: string[];
  fileAnchors: string[];
  nextStep: string;
  gitBranch?: string;
  gitDiffStat?: string;
  lastAssistantExcerpt?: string;
  spilledOutputPaths?: string[];
}): string {
  const lines: string[] = [
    `# GogoBaton Epoch ${params.epoch} Checkpoint`,
    '',
    `> Trigger: \`${params.reason}\`${params.gitBranch ? ` | Branch: \`${params.gitBranch}\`` : ''}`,
    '',
    '## 1. Goal',
    params.goal || '(No explicit user goal captured yet)',
    '',
    '## 2. Decided',
    ...(params.decided.length > 0
      ? params.decided.map((item) => `- ${item}`)
      : ['- Continue current task with existing repository state.']),
    '',
    '## 3. Pitfalls & Do-Not-Touch',
    ...(params.pitfalls.length > 0
      ? params.pitfalls.map((item) => `- ${item}`)
      : ['- No recent failing commands or explicit blockers recorded.']),
    '',
    '## 4. File Anchors',
    ...(params.fileAnchors.length > 0
      ? params.fileAnchors.map((file) => `- \`${file}\``)
      : ['- (Clean working tree / no uncommitted file changes detected)']),
  ];

  if (params.gitDiffStat) {
    lines.push('', '```text', params.gitDiffStat, '```');
  }

  if (params.spilledOutputPaths && params.spilledOutputPaths.length > 0) {
    lines.push('', 'Spilled full logs (read on demand):');
    for (const p of params.spilledOutputPaths) {
      lines.push(`- \`${p}\``);
    }
  }

  lines.push('', '## 5. Next Step', params.nextStep || 'Continue from the latest user request.');

  if (params.lastAssistantExcerpt) {
    lines.push('', '### Last Assistant Context', params.lastAssistantExcerpt);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Compile and persist a structured 5-section Epoch Checkpoint purely locally (zero network).
 */
export function compileLocalCheckpoint(params: {
  store?: StateStore;
  cwd: string;
  sessionId: string;
  epoch: number;
  reason: CheckpointReason;
  messages: readonly Message[];
  pendingPrompt?: string;
  gitTimeoutMs?: number;
}): EpochCheckpoint {
  const evidence = collectLocalEvidence({
    cwd: params.cwd,
    messages: params.messages,
    gitTimeoutMs: params.gitTimeoutMs,
  });

  const goal =
    evidence.recentUserPrompts[0] ??
    (params.pendingPrompt ? truncateLine(params.pendingPrompt, 280) : 'Resume active coding session.');

  const decided: string[] = [];
  if (evidence.recentUserPrompts.length > 1) {
    for (const prompt of evidence.recentUserPrompts.slice(1)) {
      decided.push(`User instruction: ${prompt}`);
    }
  }
  if (evidence.lastAssistantExcerpt) {
    decided.push(`Latest progress: ${truncateLine(evidence.lastAssistantExcerpt, 220)}`);
  }

  const pitfalls = [...evidence.failedCommands];
  const nextStep =
    params.pendingPrompt?.trim() ||
    evidence.todos.at(-1) ||
    evidence.recentUserPrompts.at(-1) ||
    'Proceed with the next step requested by the user.';

  const markdown = renderCheckpointMarkdown({
    epoch: params.epoch,
    reason: params.reason,
    goal,
    decided,
    pitfalls,
    fileAnchors: evidence.modifiedFiles,
    nextStep,
    gitBranch: evidence.gitBranch,
    gitDiffStat: evidence.gitDiffStat,
    lastAssistantExcerpt: evidence.lastAssistantExcerpt,
    spilledOutputPaths: evidence.spilledOutputPaths,
  });

  const filePath = params.store
    ? params.store.writeCheckpoint(params.cwd, params.sessionId, params.epoch, markdown)
    : undefined;

  return {
    epoch: params.epoch,
    createdAt: Date.now(),
    projectHash: params.store ? params.store.getProjectHash(params.cwd) : 'ephemeral',
    sessionId: params.sessionId,
    reason: params.reason,
    goal,
    decided,
    pitfalls,
    fileAnchors: evidence.modifiedFiles,
    nextStep,
    gitDiffStat: evidence.gitDiffStat,
    failedCommands: evidence.failedCommands,
    markdown,
    filePath,
    estimatedTokens: estimateTextTokens(markdown),
  };
}
