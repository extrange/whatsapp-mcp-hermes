import fs from 'node:fs';
import { config } from './config.mjs';
import { formatTs } from './render.mjs';

/** Append one JSON-line entry to the audit log. Never throws. */
export function appendAudit(entry, auditPath = config.auditPath) {
  try {
    const line = JSON.stringify({ ts: Math.floor(Date.now() / 1000), ...entry });
    fs.appendFileSync(auditPath, line + '\n');
  } catch (err) {
    console.error(`wa-archive: audit log append failed: ${err.message}`);
  }
}

/**
 * Read audit entries, newest first, with optional filters.
 * Returns raw entries; fields vary by action and release (older entries may
 * carry message_count/quiet, newer ones badge/remaining).
 */
export function readAudit({ limit = 20, sinceTs, chatJid, auditPath = config.auditPath } = {}) {
  let lines;
  try {
    lines = fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const entries = [];
  for (const line of lines.reverse()) {
    try {
      const e = JSON.parse(line);
      if (sinceTs != null && e.ts < sinceTs) continue;
      if (chatJid && e.chat_jid !== chatJid) continue;
      entries.push(e);
      if (entries.length >= limit) break;
    } catch {
      // skip malformed lines
    }
  }
  return entries;
}

export function renderAuditEntry(e) {
  const parts = [
    formatTs(e.ts),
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
