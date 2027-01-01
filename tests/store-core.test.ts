import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempStore, seedMessage } from './helpers.js';
import type { MessageRow } from '../lib/store.js';

const DM = '6591234567@s.whatsapp.net';
const GROUP = '120363403058128824@g.us';

test('upsertChat: latest_ts only moves forward; preview follows the newer message', (t) => {
  const { store } = tempStore(t);
  store.upsertChat({ jid: DM, name: 'Alfred', latestTs: 200, preview: 'newer text' });
  store.upsertChat({ jid: DM, name: 'Alfred', latestTs: 100, preview: 'older text' });
  let chat = store.getChat(DM)!;
  assert.equal(chat.latest_ts, 200);
  assert.equal(chat.preview, 'newer text');
  store.upsertChat({ jid: DM, name: 'Alfred', latestTs: 300, preview: 'newest text' });
  chat = store.getChat(DM)!;
  assert.equal(chat.latest_ts, 300);
  assert.equal(chat.preview, 'newest text');
});

test('upsertChat: empty name never clobbers; unread/archived only when set', (t) => {
  const { store } = tempStore(t);
  store.upsertChat({ jid: DM, name: 'Kept', latestTs: 1, unreadCount: 5, archived: true });
  store.upsertChat({ jid: DM, name: '', latestTs: 2 });
  const chat = store.getChat(DM)!;
  assert.equal(chat.name, 'Kept');
  assert.equal(chat.unread_count, 5);
  assert.equal(chat.archived, 1);
  store.upsertChat({ jid: DM, unreadCount: 0, archived: false });
  const chat2 = store.getChat(DM)!;
  assert.equal(chat2.unread_count, 0);
  assert.equal(chat2.archived, 0);
});

test('upsertMessage: redelivery keeps existing text, merges flags, first key_json wins', (t) => {
  const { store } = tempStore(t);
  seedMessage(store, DM, 'MSG1', { text: 'original', ts: 100 });
  // Redelivery with null text must not wipe the stored text.
  seedMessage(store, DM, 'MSG1', { text: null, ts: 100, edited: 1, deleted: 1 });
  let row = store.db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(DM, 'MSG1') as MessageRow;
  assert.equal(row.text, 'original');
  assert.equal(row.edited, 1);
  assert.equal(row.deleted, 1);
  // key_json: first non-null value wins.
  seedMessage(store, DM, 'MSG2', { key_json: '{"a":1}' });
  seedMessage(store, DM, 'MSG2', { key_json: '{"a":2}' });
  row = store.db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(DM, 'MSG2') as MessageRow;
  assert.equal(row.key_json, '{"a":1}');
});

test('upsertMessage: sender_jid repair when ingest lost the participant', (t) => {
  const { store } = tempStore(t);
  // Group row ingested without participant: sender_jid fell back to the chat jid.
  seedMessage(store, GROUP, 'MSG1', { sender_jid: GROUP, from_me: 0 });
  // A richer copy arrives (e.g. live re-delivery with participant).
  seedMessage(store, GROUP, 'MSG1', { sender_jid: DM, from_me: 0 });
  const row = store.db.prepare('SELECT * FROM messages WHERE chat_jid = ? AND id = ?').get(GROUP, 'MSG1') as MessageRow;
  assert.equal(row.sender_jid, DM);
});

test('messageExists detects redeliveries', (t) => {
  const { store } = tempStore(t);
  assert.equal(store.messageExists(DM, 'MSG1'), false);
  seedMessage(store, DM, 'MSG1', {});
  assert.equal(store.messageExists(DM, 'MSG1'), true);
  assert.equal(store.messageExists(DM, 'MSG2'), false);
});

test('markChatRead zeroes the mirror and advances the watermark (never backwards)', (t) => {
  const { store } = tempStore(t);
  store.upsertChat({ jid: DM, latestTs: 500, unreadCount: 7 });
  store.markChatRead(DM, 400);
  let chat = store.getChat(DM)!;
  assert.equal(chat.unread_count, 0);
  assert.equal(chat.last_marked_ts, 400);
  store.markChatRead(DM, 300); // older mark must not move the watermark back
  chat = store.getChat(DM)!;
  assert.equal(chat.last_marked_ts, 400);
  store.upsertChat({ jid: DM, unreadCount: 3 });
  store.advanceWatermark(DM, 600); // watermark without touching unread
  chat = store.getChat(DM)!;
  assert.equal(chat.unread_count, 3);
  assert.equal(chat.last_marked_ts, 600);
});

test('incrementChatUnread and setDeleted', (t) => {
  const { store } = tempStore(t);
  store.upsertChat({ jid: DM, latestTs: 1 });
  store.incrementChatUnread(DM);
  store.incrementChatUnread(DM);
  assert.equal(store.getChat(DM)!.unread_count, 2);
  seedMessage(store, DM, 'MSG1', {});
  store.setDeleted(DM, 'MSG1');
  const row = store.db.prepare('SELECT deleted FROM messages WHERE chat_jid = ? AND id = ?').get(DM, 'MSG1') as MessageRow;
  assert.equal(row.deleted, 1);
  // Deleting a non-existent row is a silent no-op.
  store.setDeleted(DM, 'NOPE');
});

test('FTS stays in sync across insert, edit', (t) => {
  const { store } = tempStore(t);
  const count = (q: string) =>
    (store.db.prepare('SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH ?').get(q) as { n: number }).n;
  seedMessage(store, DM, 'MSG1', { text: 'your parcel is delivered', ts: 100 });
  assert.ok(count('parcel') >= 1);
  store.setEditText(DM, 'MSG1', 'your package was delivered');
  assert.equal(count('parcel'), 0); // edit replaced the indexed text
  assert.ok(count('package') >= 1);
  assert.ok(count('delivered') >= 1);
});

test('listChats: ordering, unread filter, archived exclusion, name/jid search', (t) => {
  const { store } = tempStore(t);
  store.upsertChat({ jid: DM, name: 'Alfred ManaDr', latestTs: 100, unreadCount: 2 });
  store.upsertChat({ jid: GROUP, name: 'Work group', latestTs: 200, unreadCount: 0 });
  store.upsertChat({ jid: '111@lid', name: 'Older', latestTs: 50, archived: true });
  const all = store.listChats({ limit: 10 });
  assert.deepEqual(all.map((c) => c.jid), [GROUP, DM]); // latest_ts desc, archived excluded
  const unread = store.listChats({ unreadOnly: true, limit: 10 });
  assert.deepEqual(unread.map((c) => c.jid), [DM]);
  const withArchived = store.listChats({ limit: 10, includeArchived: true });
  assert.equal(withArchived.length, 3);
  assert.deepEqual(store.listChats({ query: 'alfred', limit: 10 }).map((c) => c.jid), [DM]);
  assert.deepEqual(store.listChats({ query: '120363403', limit: 10 }).map((c) => c.jid), [GROUP]);
});
