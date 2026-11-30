#!/usr/bin/env node
/**
 * Sanitize a real Claude Code transcript JSONL for public benchmark publication.
 * Strips ALL message text, tool inputs/outputs, file paths, and thinking blocks;
 * retains ONLY billing/cache metadata (timestamp, message.id, model, usage, isSidechain, requestId).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SanitizedRow {
  type?: string;
  isSidechain?: boolean;
  timestamp?: string | number;
  requestId?: string;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    usage?: unknown;
  };
}

export function sanitizeTranscriptJsonl(rawJsonl: string): string {
  const out: string[] = [];
  for (const line of rawJsonl.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      const msg = row.message as Record<string, unknown> | undefined;
      const sanitized: SanitizedRow = {
        ...(typeof row.type === 'string' ? { type: row.type } : {}),
        ...(row.isSidechain === true ? { isSidechain: true } : {}),
        ...(typeof row.timestamp === 'string' || typeof row.timestamp === 'number'
          ? { timestamp: row.timestamp }
          : {}),
        ...(typeof row.requestId === 'string' ? { requestId: row.requestId } : {}),
        ...(msg
          ? {
              message: {
                ...(typeof msg.id === 'string' ? { id: msg.id } : {}),
                ...(typeof msg.role === 'string' ? { role: msg.role } : {}),
                ...(typeof msg.model === 'string' ? { model: msg.model } : {}),
                ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
              },
            }
          : {}),
      };
      out.push(JSON.stringify(sanitized));
    } catch {
      // Skip malformed lines.
    }
  }
  return `${out.join('\n')}\n`;
}

const isDirect =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirect) {
  const inputPath = process.argv[2];
  const outputPath = process.argv[3];
  if (!inputPath || !outputPath) {
    console.error('Usage: node bench/sanitize.ts <input.jsonl> <output-sanitized.jsonl>');
    process.exit(1);
  }
  const raw = fs.readFileSync(inputPath, 'utf8');
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, sanitizeTranscriptJsonl(raw), 'utf8');
  console.log(`Sanitized transcript written to ${outputPath}`);
}
