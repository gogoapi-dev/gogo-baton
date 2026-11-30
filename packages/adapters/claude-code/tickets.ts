import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FileStateStore, atomicWriteFileSync, sanitizeSegment } from '../../core/storage.ts';

export interface RelayTicket {
  ticketId: string;
  projectHash: string;
  cwd: string;
  sourceSessionId: string;
  createdAt: number;
  expiresAt: number;
  clearedAt?: number;
  clearedSessionId?: string;
  consumedAt?: number;
  bypassedAt?: number;
  promptHash: string;
  originalPrompt: string;
  checkpointPath?: string;
  checkpointMarkdown: string;
  quote: string;
}

export function hashPrompt(prompt: string): string {
  return createHash('sha256').update(prompt.trim()).digest('hex').slice(0, 24);
}

export class TicketStore {
  private readonly store: FileStateStore;

  constructor(store: FileStateStore) {
    this.store = store;
  }

  private getTicketsDir(cwd: string): string {
    return path.join(this.store.getProjectDir(cwd), 'tickets');
  }

  private getTicketPath(cwd: string, ticketId: string): string {
    return path.join(this.getTicketsDir(cwd), `${sanitizeSegment(ticketId, 'ticket')}.json`);
  }

  createTicket(params: {
    cwd: string;
    sourceSessionId: string;
    originalPrompt: string;
    checkpointPath?: string;
    checkpointMarkdown: string;
    quote: string;
    ttlMs: number;
    now?: number;
  }): RelayTicket {
    const now = params.now ?? Date.now();
    this.pruneExpired(params.cwd, now);

    // Replace any un-cleared active ticket from the exact same source session to avoid false conflicts.
    for (const existing of this.listActiveTickets(params.cwd, now)) {
      if (existing.sourceSessionId === params.sourceSessionId && !existing.clearedAt) {
        this.saveTicket({ ...existing, consumedAt: now });
      }
    }

    const ticket: RelayTicket = {
      ticketId: randomBytes(4).toString('hex'),
      projectHash: this.store.getProjectHash(params.cwd),
      cwd: params.cwd,
      sourceSessionId: params.sourceSessionId,
      createdAt: now,
      expiresAt: now + params.ttlMs,
      promptHash: hashPrompt(params.originalPrompt),
      originalPrompt: params.originalPrompt,
      checkpointPath: params.checkpointPath,
      checkpointMarkdown: params.checkpointMarkdown,
      quote: params.quote,
    };

    this.saveTicket(ticket);
    return ticket;
  }

  saveTicket(ticket: RelayTicket): void {
    atomicWriteFileSync(
      this.getTicketPath(ticket.cwd, ticket.ticketId),
      `${JSON.stringify(ticket, null, 2)}\n`,
    );
  }

  getTicketById(cwd: string, ticketId: string): RelayTicket | null {
    const filePath = this.getTicketPath(cwd, ticketId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as RelayTicket;
    } catch {
      return null;
    }
  }

  listAllTickets(cwd: string): RelayTicket[] {
    const dir = this.getTicketsDir(cwd);
    if (!fs.existsSync(dir)) {
      return [];
    }
    const results: RelayTicket[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) {
        continue;
      }
      try {
        results.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as RelayTicket);
      } catch {
        // Ignore corrupt ticket files.
      }
    }
    return results.sort((a, b) => b.createdAt - a.createdAt);
  }

  listActiveTickets(cwd: string, now = Date.now()): RelayTicket[] {
    return this.listAllTickets(cwd).filter(
      (t) => !t.consumedAt && !t.bypassedAt && t.expiresAt > now,
    );
  }

  /**
   * Same-prompt resend within 120s bypasses the cold-cache block seamlessly.
   */
  findRecentBypassMatch(params: {
    cwd: string;
    sessionId: string;
    prompt: string;
    windowMs: number;
    now?: number;
  }): RelayTicket | null {
    const now = params.now ?? Date.now();
    const targetHash = hashPrompt(params.prompt);
    const active = this.listActiveTickets(params.cwd, now);
    const match = active.find(
      (t) =>
        t.sourceSessionId === params.sessionId &&
        t.promptHash === targetHash &&
        now - t.createdAt <= params.windowMs,
    );
    if (!match) {
      return null;
    }
    this.saveTicket({ ...match, bypassedAt: now });
    return match;
  }

  /**
   * Called by `SessionEnd(clear)`. Works regardless of whether Claude Code passes the
   * old or new `session_id` on clear: matches `sourceSessionId` first, else arms the unique
   * active ticket in the project.
   */
  markCleared(cwd: string, sessionId: string, now = Date.now()): RelayTicket | null {
    const active = this.listActiveTickets(cwd, now);
    if (active.length === 0) {
      return null;
    }
    const exact = active.find((t) => t.sourceSessionId === sessionId);
    const target = exact ?? (active.length === 1 ? active[0] : undefined);
    if (!target) {
      return null;
    }
    const updated: RelayTicket = {
      ...target,
      clearedAt: now,
      clearedSessionId: sessionId,
    };
    this.saveTicket(updated);
    return updated;
  }

  /**
   * Called by `SessionStart(clear)`.
   * - Single unambiguous ticket -> atomically mark consumed and return it.
   * - Multiple concurrent tickets -> DO NOT inject blindly; return conflict list for `gogo-baton resume <id>`.
   */
  claimForSessionStart(
    cwd: string,
    now = Date.now(),
  ):
    | { status: 'claimed'; ticket: RelayTicket }
    | { status: 'conflict'; tickets: RelayTicket[] }
    | { status: 'none' } {
    this.pruneExpired(cwd, now);
    const active = this.listActiveTickets(cwd, now);
    if (active.length === 0) {
      return { status: 'none' };
    }

    const cleared = active.filter((t) => t.clearedAt !== undefined);
    const candidates = cleared.length > 0 ? cleared : active;

    if (candidates.length > 1) {
      return { status: 'conflict', tickets: candidates };
    }

    const chosen = candidates[0]!;
    const consumed: RelayTicket = { ...chosen, consumedAt: now };
    this.saveTicket(consumed);
    return { status: 'claimed', ticket: consumed };
  }

  pruneExpired(cwd: string, now = Date.now()): void {
    const retentionMs = 60 * 60 * 1000;
    for (const ticket of this.listAllTickets(cwd)) {
      const doneAt = ticket.consumedAt ?? ticket.bypassedAt;
      const isStale =
        ticket.expiresAt + retentionMs < now || (doneAt !== undefined && now - doneAt > retentionMs);
      if (isStale) {
        try {
          fs.unlinkSync(this.getTicketPath(cwd, ticket.ticketId));
        } catch {
          // Ignore unlink race.
        }
      }
    }
  }
}
