import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendAudit, readAudit, renderAuditEntry } from '../lib/audit.js';
import { tempDir } from './helpers.js';

test('appendAudit/readAudit round-trip with filters', (t) => {
  const dir = tempDir(t);
  const auditPath = path.join(dir, 'audit.log');
  const now = Math.floor(Date.now() / 1000);

  appendAudit({ action: 'mark_read', chat_jid: '6591234567@s.whatsapp.net', badge: true, status: 'ok' }, auditPath);
  appendAudit(
    { action: 'mark_read', chat_jid: '120363@g.us', badge: false, status: 'error', error: 'some note' },
    auditPath
  );
  fs.appendFileSync(auditPath, '{malformed\n'); // garbage must be skipped
  appendAudit({ action: 'mark_read', chat_jid: '6591234567@s.whatsapp.net', badge: true, status: 'ok' }, auditPath);

  const all = readAudit({ auditPath, limit: 10 });
  assert.equal(all.length, 3); // malformed line skipped
  const first = all[0];
  assert.ok(first);
  assert.ok(first.ts! >= now); // newest first
  assert.equal(first.chat_jid, '6591234567@s.whatsapp.net');

  const byChat = readAudit({ auditPath, chatJid: '120363@g.us', limit: 10 });
  assert.equal(byChat.length, 1);
  assert.equal(byChat[0].badge, false);

  const sinceFuture = readAudit({ auditPath, sinceTs: now + 60, limit: 10 });
  assert.equal(sinceFuture.length, 0);
  const sincePast = readAudit({ auditPath, sinceTs: now - 60, limit: 1 });
  assert.equal(sincePast.length, 1);

  // Missing file -> empty, never throws.
  assert.deepEqual(readAudit({ auditPath: path.join(dir, 'nope.log') }), []);
});

test('renderAuditEntry: badge status and notes', () => {
  const ok = renderAuditEntry({ ts: 1798761405, action: 'mark_read', chat_jid: 'x@lid', badge: true, status: 'ok' });
  assert.ok(ok.includes('badge=cleared'));
  const bad = renderAuditEntry({
    ts: 1798761405,
    action: 'mark_read',
    chat_jid: 'x@lid',
    badge: false,
    status: 'error',
    error: 'broadcast-list message: marked in the sender chat',
  });
  assert.ok(bad.includes('badge=not cleared'));
  assert.ok(bad.includes('broadcast-list message'));
});
