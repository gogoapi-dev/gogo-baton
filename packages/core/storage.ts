import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Message, SessionState, StateStore } from './types.ts';

/**
 * Resolve root directory for gogo-baton runtime artifacts.
 * Defaults to `~/.gogo-baton` (outside user repositories to prevent accidental secret commits).
 */
export function resolveBatonHome(customHome?: string): string {
  if (customHome && customHome.trim().length > 0) {
    return path.resolve(customHome);
  }
  const envHome = process.env.GOGO_BATON_HOME;
  if (envHome && envHome.trim().length > 0) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), '.gogo-baton');
}

/**
 * Deterministic short hash for a project working directory.
 */
export function computeProjectHash(cwd: string): string {
  let normalized = path.resolve(cwd);
  try {
    normalized = fs.realpathSync(normalized);
  } catch {
    // Directory may not exist yet in tests; resolved path is sufficient.
  }
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Restrict a path segment to safe filename characters to block path traversal.
 */
export function sanitizeSegment(raw: string, fallback = 'default'): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 96);
}

/**
 * Atomic file write via temp file + rename in the same directory.
 * Guarantees readers never see truncated JSON or partial checkpoints.
 */
export function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export class FileStateStore implements StateStore {
  readonly baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = resolveBatonHome(baseDir);
  }

  getProjectHash(cwd: string): string {
    return computeProjectHash(cwd);
  }

  getProjectDir(cwd: string): string {
    return path.join(this.baseDir, 'projects', this.getProjectHash(cwd));
  }

  getSessionDir(cwd: string, sessionId: string): string {
    return path.join(this.getProjectDir(cwd), 'sessions', sanitizeSegment(sessionId, 'session'));
  }

  readSessionState(cwd: string, sessionId: string): SessionState | null {
    const filePath = path.join(this.getSessionDir(cwd, sessionId), 'meta.json');
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as SessionState;
    } catch {
      return null;
    }
  }

  writeSessionState(state: SessionState): void {
    const filePath = path.join(this.getSessionDir(state.cwd, state.sessionId), 'meta.json');
    atomicWriteFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  writeSpillOutput(
    cwd: string,
    sessionId: string,
    step: number,
    toolName: string,
    content: string,
  ): string {
    const safeTool = sanitizeSegment(toolName, 'tool').toLowerCase();
    const paddedStep = String(Math.max(0, Math.floor(step))).padStart(4, '0');
    const filePath = path.join(
      this.getSessionDir(cwd, sessionId),
      'outputs',
      `step_${paddedStep}_${safeTool}.log`,
    );
    atomicWriteFileSync(filePath, content);
    return filePath;
  }

  writeCheckpoint(
    cwd: string,
    sessionId: string,
    epoch: number,
    markdown: string,
  ): string {
    const paddedEpoch = String(Math.max(0, Math.floor(epoch))).padStart(3, '0');
    const filePath = path.join(
      this.getSessionDir(cwd, sessionId),
      'epochs',
      `epoch_${paddedEpoch}.md`,
    );
    atomicWriteFileSync(filePath, markdown);
    return filePath;
  }

  readLatestCheckpoint(cwd: string, sessionId: string): string | null {
    const epochsDir = path.join(this.getSessionDir(cwd, sessionId), 'epochs');
    if (!fs.existsSync(epochsDir)) {
      return null;
    }
    const files = fs
      .readdirSync(epochsDir)
      .filter((name) => /^epoch_\d+\.md$/.test(name))
      .sort();
    const latest = files.at(-1);
    if (!latest) {
      return null;
    }
    try {
      return fs.readFileSync(path.join(epochsDir, latest), 'utf8');
    } catch {
      return null;
    }
  }

  appendThreadMessage(cwd: string, sessionId: string, message: Message): void {
    const dir = this.getSessionDir(cwd, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'thread.jsonl');
    fs.appendFileSync(filePath, `${JSON.stringify(message)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  readThreadMessages(cwd: string, sessionId: string): Message[] {
    const filePath = path.join(this.getSessionDir(cwd, sessionId), 'thread.jsonl');
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    const messages: Message[] = [];
    for (const line of lines) {
      try {
        messages.push(JSON.parse(line) as Message);
      } catch {
        // Ignore malformed trailing line.
      }
    }
    return messages;
  }
}
