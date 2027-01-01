import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../lib/store.js';
import { sanitizeFilename } from '../lib/render.js';
import { tempDir, seedMessage, seedMediaFile } from './helpers.js';
import type { MessageRow } from '../lib/store.js';

const LIST = '1700000000@broadcast';
const SENDER = '6591234567@s.whatsapp.net';
const SENDER_DIR = sanitizeFilename(SENDER);

/** Open a store over dir (migration runs on every open). Caller closes. */
function open(dir: string) {
  return openStore(dir);
}

function seedListChat(dir: string) {
  let store = open(dir);
  store.upsertChat({ jid: LIST, name: 'Alfred goh', latestTs: 500, unreadCount: 3 });
  const mediaRel = seedMediaFile(
    dir,
    `media/${sanitizeFilename(LIST)}/${sanitizeFilename(LIST)}__MSG1.jpg`
  );
  seedMessage(store, LIST, 'MSG1', {
    sender_jid: SENDER,
    sender_name: 'Alfred goh',
    ts: 500,
    msg_type: 'image',
    text: 'Happy New Year!',
    media_path: mediaRel,
    media_mime: 'image/jpeg',
    media_status: 'ok',
    key_json: JSON.stringify({ remoteJid: LIST, id: 'MSG1', fromMe: false, participant: SENDER }),
  });
  store.close();
  return store;
}

test('migration: received list messages move to the sender chat, media follows', (t) => {
  const dir = tempDir(t);
  seedListChat(dir); // seeds under LIST, closes
  const store = open(dir); // migration runs here
  t.after(() => store.close());

  // Message moved to the sender chat; wire key preserved verbatim.
  const row = store.db
    .prepare('SELECT * FROM messages WHERE id = ?')
    .get('MSG1') as MessageRow;
  assert.equal(row.chat_jid, SENDER);
  assert.equal(JSON.parse(row.key_json!).remoteJid, LIST);
  // Media moved to the sender's dir; DB path updated; old dir gone.
  assert.equal(row.media_path, `media/${SENDER_DIR}/${SENDER_DIR}__MSG1.jpg`);
  assert.ok(fs.existsSync(path.join(dir, row.media_path!)));
  assert.equal(fs.existsSync(path.join(dir, 'media', sanitizeFilename(LIST))), false);
  // Sender chat created; watermark advanced to the migrated message.
  const chat = store.getChat(SENDER);
  assert.ok(chat);
  assert.equal(chat.latest_ts, 500);
  assert.equal(chat.last_marked_ts, 500);
  // Orphaned list chat row dropped.
  assert.equal(store.getChat(LIST), undefined);
  // FTS still resolves the moved message.
  const hits = (
    store.db
      .prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'happy'")
      .get() as { n: number }
  ).n;
  assert.ok(hits >= 1);
});

test('migration: own list messages stay; list row kept while messages remain', (t) => {
  const dir = tempDir(t);
  let store = open(dir);
  store.upsertChat({ jid: LIST, name: 'My list', latestTs: 100 });
  seedMessage(store, LIST, 'OWN1', { from_me: 1, ts: 100, sender_jid: null });
  seedMessage(store, LIST, 'THEIR1', { from_me: 0, ts: 200, sender_jid: SENDER });
  store.close();
  store = open(dir); // migration
  t.after(() => store.close());

  assert.equal(store.getChat(LIST)!.name, 'My list'); // row kept (OWN1 remains)
  const own = store.db.prepare("SELECT chat_jid FROM messages WHERE id = 'OWN1'").get() as { chat_jid: string };
  const theirs = store.db.prepare("SELECT chat_jid FROM messages WHERE id = 'THEIR1'").get() as { chat_jid: string };
  assert.equal(own.chat_jid, LIST); // own messages stay on the list chat
  assert.equal(theirs.chat_jid, SENDER); // received ones moved
});

test('migration: status@broadcast and sender-less rows are left alone', (t) => {
  const dir = tempDir(t);
  let store = open(dir);
  store.upsertChat({ jid: 'status@broadcast', name: 'Status', latestTs: 10 });
  seedMessage(store, 'status@broadcast', 'ST1', { from_me: 0, ts: 10, sender_jid: null });
  store.upsertChat({ jid: LIST, latestTs: 20 });
  seedMessage(store, LIST, 'NOSND', { from_me: 0, ts: 20, sender_jid: null });
  seedMessage(store, LIST, 'SELF', { from_me: 0, ts: 21, sender_jid: LIST });
  store.close();
  store = open(dir); // migration
  t.after(() => store.close());

  assert.ok(store.getChat('status@broadcast')); // status never migrated
  assert.equal(
    (store.db.prepare("SELECT chat_jid FROM messages WHERE id = 'ST1'").get() as { chat_jid: string }).chat_jid,
    'status@broadcast'
  );
  assert.equal(
    (store.db.prepare("SELECT chat_jid FROM messages WHERE id = 'NOSND'").get() as { chat_jid: string }).chat_jid,
    LIST
  );
  assert.equal(
    (store.db.prepare("SELECT chat_jid FROM messages WHERE id = 'SELF'").get() as { chat_jid: string }).chat_jid,
    LIST
  );
  assert.ok(store.getChat(LIST)); // rows remained -> list chat kept
});

test('migration: idempotent — a second pass changes nothing', (t) => {
  const dir = tempDir(t);
  seedListChat(dir);
  let store = open(dir); // first migration
  store.close();
  store = open(dir); // second migration — must be a no-op
  t.after(() => store.close());

  const row = store.db.prepare("SELECT * FROM messages WHERE id = 'MSG1'").get() as MessageRow;
  assert.equal(row.chat_jid, SENDER);
  assert.equal(row.media_path, `media/${SENDER_DIR}/${SENDER_DIR}__MSG1.jpg`);
  assert.equal(store.getChat(LIST), undefined);
  assert.equal((store.db.prepare('SELECT COUNT(*) n FROM messages').get() as { n: number }).n, 1);
});

test('migration: id collision keeps the target row and drops the source', (t) => {
  const dir = tempDir(t);
  let store = open(dir);
  // Target chat already holds a row with the same message id (redelivery case).
  store.upsertChat({ jid: SENDER, latestTs: 1 });
  seedMessage(store, SENDER, 'MSG1', { text: 'target original', ts: 1, sender_jid: SENDER });
  store.upsertChat({ jid: LIST, latestTs: 500 });
  seedMessage(store, LIST, 'MSG1', {
    text: 'source copy',
    ts: 500,
    sender_jid: SENDER,
    key_json: JSON.stringify({ remoteJid: LIST, id: 'MSG1', fromMe: false, participant: SENDER }),
  });
  store.close();
  store = open(dir); // migration
  t.after(() => store.close());

  const rows = store.db.prepare("SELECT * FROM messages WHERE id = 'MSG1'").all() as MessageRow[];
  assert.equal(rows.length, 1); // INSERT OR IGNORE: target kept, source dropped
  assert.equal(rows[0].chat_jid, SENDER);
  assert.equal(rows[0].text, 'target original');
  assert.equal(store.getChat(LIST), undefined);
});

test('migration: existing target chat keeps its name and newer watermark', (t) => {
  const dir = tempDir(t);
  let store = open(dir);
  store.upsertChat({ jid: SENDER, name: 'Saved name', latestTs: 900, unreadCount: 4 });
  store.upsertChat({ jid: LIST, latestTs: 500 });
  seedMessage(store, LIST, 'MSG1', { from_me: 0, ts: 500, sender_jid: SENDER });
  store.close();
  store = open(dir); // migration
  t.after(() => store.close());

  const chat = store.getChat(SENDER)!;
  assert.equal(chat.name, 'Saved name');
  assert.equal(chat.latest_ts, 900); // MAX — older migrated message does not regress it
  assert.equal(chat.unread_count, 4); // migration never touches unread
});
