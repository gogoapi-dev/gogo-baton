import type { SpillOptions, SpillResult, StateStore, ToolResultBlock } from './types.ts';

const DEFAULT_MAX_BYTES = 4096;
const DEFAULT_MAX_LINES = 120;
const DEFAULT_HEAD_LINES = 30;
const DEFAULT_TAIL_LINES = 30;
const SINGLE_LINE_HEAD_CHARS = 1500;
const SINGLE_LINE_TAIL_CHARS = 1500;

export class SpillStore {
  private readonly store: StateStore;
  private readonly cwd: string;
  private readonly sessionId: string;
  private readonly defaults: Required<SpillOptions>;
  private stepCounter: number;

  constructor(params: {
    store: StateStore;
    cwd: string;
    sessionId: string;
    initialStep?: number;
    options?: SpillOptions;
  }) {
    this.store = params.store;
    this.cwd = params.cwd;
    this.sessionId = params.sessionId;
    this.stepCounter = params.initialStep ?? 0;
    this.defaults = {
      maxBytes: params.options?.maxBytes ?? DEFAULT_MAX_BYTES,
      maxLines: params.options?.maxLines ?? DEFAULT_MAX_LINES,
      headLines: params.options?.headLines ?? DEFAULT_HEAD_LINES,
      tailLines: params.options?.tailLines ?? DEFAULT_TAIL_LINES,
    };
  }

  /**
   * Truncate oversized tool output AT WRITE TIME and persist the full raw output
   * outside the repository (`~/.gogo-baton/projects/<hash>/sessions/<id>/outputs/`).
   * Once returned and appended to epoch history, the prefix must never be mutated again.
   */
  spillText(toolName: string, rawText: string, override?: SpillOptions): SpillResult {
    const maxBytes = override?.maxBytes ?? this.defaults.maxBytes;
    const maxLines = override?.maxLines ?? this.defaults.maxLines;
    const headLines = override?.headLines ?? this.defaults.headLines;
    const tailLines = override?.tailLines ?? this.defaults.tailLines;

    const originalBytes = Buffer.byteLength(rawText, 'utf8');
    const lines = rawText.length === 0 ? [] : rawText.split(/\r?\n/);
    const originalLines = lines.length;

    if (originalBytes <= maxBytes && originalLines <= maxLines) {
      return {
        spilled: false,
        text: rawText,
        originalBytes,
        originalLines,
        keptLines: originalLines,
      };
    }

    this.stepCounter += 1;
    const filePath = this.store.writeSpillOutput(
      this.cwd,
      this.sessionId,
      this.stepCounter,
      toolName,
      rawText,
    );

    if (originalLines > headLines + tailLines) {
      const head = lines.slice(0, headLines).join('\n');
      const tail = lines.slice(originalLines - tailLines).join('\n');
      const omittedLines = originalLines - headLines - tailLines;
      const summary = [
        head,
        '',
        `... [gogo-baton spilled ${omittedLines} lines (${originalLines} total lines, ${originalBytes} bytes)] ...`,
        `[full output saved at: ${filePath}]`,
        '',
        tail,
      ].join('\n');

      return {
        spilled: true,
        text: summary,
        filePath,
        originalBytes,
        originalLines,
        keptLines: headLines + tailLines,
      };
    }

    // Handle dense/minified outputs with few lines but huge byte length.
    const headChars = rawText.slice(0, SINGLE_LINE_HEAD_CHARS);
    const tailChars = rawText.slice(Math.max(SINGLE_LINE_HEAD_CHARS, rawText.length - SINGLE_LINE_TAIL_CHARS));
    const omittedChars = Math.max(0, rawText.length - headChars.length - tailChars.length);
    const summary = [
      headChars,
      '',
      `... [gogo-baton spilled ${omittedChars} chars (${originalLines} lines, ${originalBytes} bytes)] ...`,
      `[full output saved at: ${filePath}]`,
      '',
      tailChars,
    ].join('\n');

    return {
      spilled: true,
      text: summary,
      filePath,
      originalBytes,
      originalLines,
      keptLines: originalLines,
    };
  }

  /**
   * Build an Anthropic-compatible tool_result block with write-time spilling applied.
   */
  createToolResultBlock(params: {
    toolUseId: string;
    toolName: string;
    output: string;
    isError?: boolean;
    override?: SpillOptions;
  }): { block: ToolResultBlock; result: SpillResult } {
    const result = this.spillText(params.toolName, params.output, params.override);
    const block: ToolResultBlock = {
      type: 'tool_result',
      tool_use_id: params.toolUseId,
      content: result.text,
      ...(params.isError !== undefined ? { is_error: params.isError } : {}),
      ...(result.filePath ? { spilled_path: result.filePath } : {}),
    };
    return { block, result };
  }
}
