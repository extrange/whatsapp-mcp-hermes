import fs from 'node:fs';
import { config } from './config.js';
import { formatTs } from './render.js';

/** One audit-log line. Older entries carry message_count/quiet; newer badge/remaining. */
export interface AuditEntry {
  ts?: number;
  action?: string;
  chat_jid?: string;
  message_count?: number;
  badge?: boolean;
  quiet?: boolean;
  status?: string;
  error?: string;
  [extra: string]: unknown;
}

/** Append one JSON-line entry to the audit log. Never throws. */
export function appendAudit(entry: Record<string, unknown>, auditPath: string = config.auditPath): void {
  try {
    const line = JSON.stringify({ ts: Math.floor(Date.now() / 1000), ...entry });
    fs.appendFileSync(auditPath, line + '\n');
  } catch (err) {
    console.error(`wa-archive: audit log append failed: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Read audit entries, newest first, with optional filters.
 * Returns raw entries; fields vary by action and release (older entries may
 * carry message_count/quiet, newer ones badge/remaining).
 */
export function readAudit({
  limit = 20,
  sinceTs,
  chatJid,
  auditPath = config.auditPath,
}: {
  limit?: number;
  sinceTs?: number;
  chatJid?: string;
  auditPath?: string;
} = {}): AuditEntry[] {
  let lines;
  try {
    lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const entries: AuditEntry[] = [];
  for (const line of lines.reverse()) {
    try {
      const e = JSON.parse(line) as AuditEntry;
      if (sinceTs != null && (e.ts ?? 0) < sinceTs) continue;
      if (chatJid && e.chat_jid !== chatJid) continue;
      entries.push(e);
      if (entries.length >= limit) break;
    } catch {
      // skip malformed lines
    }
  }
  return entries;
}

export function renderAuditEntry(e: AuditEntry): string {
  const parts = [
    formatTs(e.ts ?? 0),
    e.action || '?',
    e.chat_jid ? `${e.chat_jid}` : '',
    e.message_count != null ? `${e.message_count} receipts` : '',
    e.badge !== undefined ? `badge=${e.badge ? 'cleared' : 'not cleared'}` : '',
    e.quiet != null ? `quiet=${e.quiet}` : '',
    e.status || '?',
  ].filter(Boolean);
  if (e.error) parts.push(`${e.status === 'error' ? 'error' : 'note'}: ${e.error}`);
  return parts.join(' — ');
}
