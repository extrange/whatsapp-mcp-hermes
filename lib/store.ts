import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { sanitizeFilename } from './render.js';

/** Row shapes (SQLite SELECT * results). */
export interface ChatRow {
  jid: string;
  name: string | null;
  is_group: number;
  latest_ts: number;
  last_marked_ts: number;
  unread_count: number;
  archived: number;
  preview: string | null;
}

export interface MessageRow {
  chat_jid: string;
  id: string;
  sender_jid: string | null;
  sender_name: string | null;
  from_me: number;
  ts: number;
  text: string | null;
  msg_type: string | null;
  media_path: string | null;
  media_mime: string | null;
  media_status: string | null;
  edited: number;
  deleted: number;
  raw: string | null;
  key_json: string | null;
}

export interface ContactRow {
  jid: string;
  name_saved: string | null;
  name_push: string | null;
  pn: string | null;
  lid: string | null;
  username: string | null;
  verified_name: string | null;
  updated_ts: number;
}

export interface OldestMessageRow {
  id: string;
  sender_jid: string | null;
  from_me: number;
  ts: number;
}

export interface StatsRow {
  chats: number;
  messages: number;
  contacts: number;
  lid_mappings: number;
  oldest_ts: number | null;
  newest_ts: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  latest_ts INTEGER NOT NULL DEFAULT 0,
  last_marked_ts INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  preview TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  chat_jid TEXT NOT NULL,
  id TEXT NOT NULL,
  sender_jid TEXT,
  sender_name TEXT,
  from_me INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL,
  text TEXT,
  msg_type TEXT,
  media_path TEXT,
  media_mime TEXT,
  media_status TEXT,
  edited INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  raw TEXT,
  key_json TEXT,
  PRIMARY KEY (chat_jid, id)
);

CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_jid, ts);

CREATE TABLE IF NOT EXISTS contacts (
  jid TEXT PRIMARY KEY,
  name_saved TEXT,
  name_push TEXT,
  pn TEXT,
  lid TEXT,
  username TEXT,
  verified_name TEXT,
  updated_ts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS lid_mappings (
  lid TEXT PRIMARY KEY,
  pn TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text,
  content='messages',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

-- Keep the FTS index in sync with the content table (standard content-sync recipe).
CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, coalesce(new.text, ''));
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, coalesce(old.text, ''));
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, coalesce(old.text, ''));
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, coalesce(new.text, ''));
END;
`;

/** Additive migration for databases created before a column existed. */
function migrate(db: Database.Database) {
  const cols = (db.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes('unread_count')) {
    db.exec('ALTER TABLE chats ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('archived')) {
    db.exec('ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
  }
  const msgCols = (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!msgCols.includes('key_json')) {
    db.exec('ALTER TABLE messages ADD COLUMN key_json TEXT');
  }
}

export function normalizePn(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  const local = s.split('@')[0];
  return /^\d+$/.test(local) ? local : null;
}

function isGroupJid(jid: unknown): boolean {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

/**
 * One-time data correction (idempotent; no-op once migrated): messages that
 * arrived via someone else's broadcast list used to be stored under the list's
 * wire JID (<digits>@broadcast). The phone shows such messages in the 1:1 chat
 * with the sender, so move them there (the wire key stays verbatim in
 * key_json), move their media files to the sender's media dir, and drop the
 * now-empty list chat rows. status@broadcast is a status, not a list, and
 * own list messages (from_me=1) stay on the list chat — both as before.
 * The watermark advance reflects that these were read on the phone (the only
 * pre-existing case: the 31 Dec broadcast card, badge cleared by opening the
 * chat there).
 */
function migrateListMessagesToSender(db: Database.Database, storeDir: string) {
  const rows = db
    .prepare(
      `SELECT * FROM messages
       WHERE chat_jid LIKE '%@broadcast' AND chat_jid != 'status@broadcast'
         AND from_me = 0 AND sender_jid IS NOT NULL AND sender_jid != ''
         AND sender_jid != chat_jid`
    )
    .all() as MessageRow[];
  if (!rows.length) return;

  const ins = db.prepare(
    `INSERT OR IGNORE INTO messages
     (chat_jid, id, sender_jid, sender_name, from_me, ts, text, msg_type, media_path, media_mime, media_status, edited, deleted, raw, key_json)
     VALUES (@chat_jid, @id, @sender_jid, @sender_name, @from_me, @ts, @text, @msg_type, @media_path, @media_mime, @media_status, @edited, @deleted, @raw, @key_json)`
  );
  const del = db.prepare('DELETE FROM messages WHERE chat_jid = @chat_jid AND id = @id');
  const ensureTarget = db.prepare(
    `INSERT INTO chats (jid, name, is_group, latest_ts, last_marked_ts, unread_count, archived, preview)
     VALUES (@jid, '', 0, 0, 0, 0, 0, NULL) ON CONFLICT(jid) DO NOTHING`
  );
  const touchTarget = db.prepare(
    'UPDATE chats SET latest_ts = MAX(latest_ts, @ts), last_marked_ts = MAX(last_marked_ts, @ts) WHERE jid = @jid'
  );
  const remaining = db.prepare('SELECT COUNT(*) n FROM messages WHERE chat_jid = ?');
  const dropListChat = db.prepare('DELETE FROM chats WHERE jid = ?');

  const moveMedia = (m: MessageRow): string | null => {
    if (!m.media_path || !m.media_status) return m.media_path; // only files actually on disk move
    const src = path.join(storeDir, m.media_path);
    if (!fs.existsSync(src)) return m.media_path;
    const ext = m.media_path.slice(m.media_path.lastIndexOf('.') + 1);
    const dir = sanitizeFilename(m.sender_jid ?? m.chat_jid);
    const rel = `media/${dir}/${dir}__${sanitizeFilename(m.id)}.${ext}`;
    const dst = path.join(storeDir, rel);
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      try {
        fs.rmdirSync(path.dirname(src));
      } catch {
        /* non-fatal */
      }
      return rel;
    } catch {
      return m.media_path; // keep the old path; the row still resolves
    }
  };

  db.transaction(() => {
    for (const m of rows) {
      ensureTarget.run({ jid: m.sender_jid });
      ins.run({ ...m, chat_jid: m.sender_jid, media_path: moveMedia(m) });
      del.run({ chat_jid: m.chat_jid, id: m.id });
      touchTarget.run({ jid: m.sender_jid, ts: m.ts });
    }
    for (const srcJid of new Set(rows.map((m) => m.chat_jid))) {
      if ((remaining.get(srcJid) as { n: number }).n === 0) dropListChat.run(srcJid);
    }
  })();
}

export function openStore(storeDir: string = config.store) {
  fs.mkdirSync(path.join(storeDir, 'media'), { recursive: true });
  const db = new Database(path.join(storeDir, 'messages.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);
  migrate(db);
  migrateListMessagesToSender(db, storeDir);

  const stmts = {
    upsertChat: db.prepare(`
      INSERT INTO chats (jid, name, is_group, latest_ts, preview, unread_count, archived)
      VALUES (@jid, @name, @is_group, @latest_ts, @preview, @unread_count, @archived)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(NULLIF(excluded.name, ''), chats.name),
        is_group = MAX(chats.is_group, excluded.is_group),
        preview = CASE WHEN excluded.latest_ts >= chats.latest_ts THEN excluded.preview ELSE chats.preview END,
        latest_ts = MAX(chats.latest_ts, excluded.latest_ts),
        unread_count = CASE WHEN @set_unread THEN @unread_count ELSE chats.unread_count END,
        archived = CASE WHEN @set_archived THEN @archived ELSE chats.archived END
    `),
    upsertMessage: db.prepare(`
      INSERT INTO messages
        (chat_jid, id, sender_jid, sender_name, from_me, ts, text, msg_type,
         media_path, media_mime, media_status, edited, deleted, raw, key_json)
      VALUES
        (@chat_jid, @id, @sender_jid, @sender_name, @from_me, @ts, @text, @msg_type,
         @media_path, @media_mime, @media_status, @edited, @deleted, @raw, @key_json)
      ON CONFLICT(chat_jid, id) DO UPDATE SET
        text = COALESCE(excluded.text, messages.text),
        msg_type = COALESCE(excluded.msg_type, messages.msg_type),
        sender_name = COALESCE(excluded.sender_name, messages.sender_name),
        media_path = COALESCE(excluded.media_path, messages.media_path),
        media_mime = COALESCE(excluded.media_mime, messages.media_mime),
        media_status = COALESCE(excluded.media_status, messages.media_status),
        edited = MAX(messages.edited, excluded.edited),
        deleted = MAX(messages.deleted, excluded.deleted),
        raw = COALESCE(excluded.raw, messages.raw),
        key_json = CASE WHEN messages.key_json IS NULL THEN excluded.key_json ELSE messages.key_json END,
        -- Repair rows whose participant was lost at ingest (synced history group
        -- messages sometimes arrive without it): a richer copy wins.
        sender_jid = CASE
          WHEN messages.sender_jid = messages.chat_jid
            AND excluded.sender_jid IS NOT NULL
            AND excluded.sender_jid != messages.chat_jid
            THEN excluded.sender_jid
          ELSE COALESCE(excluded.sender_jid, messages.sender_jid)
        END
    `),
    messageExists: db.prepare('SELECT 1 FROM messages WHERE chat_jid = ? AND id = ?'),
    upsertContact: db.prepare(`
      INSERT INTO contacts (jid, name_saved, name_push, pn, lid, username, verified_name, updated_ts)
      VALUES (@jid, @name_saved, @name_push, @pn, @lid, @username, @verified_name, @updated_ts)
      ON CONFLICT(jid) DO UPDATE SET
        name_saved = COALESCE(excluded.name_saved, contacts.name_saved),
        name_push = COALESCE(excluded.name_push, contacts.name_push),
        pn = COALESCE(excluded.pn, contacts.pn),
        lid = COALESCE(excluded.lid, contacts.lid),
        username = COALESCE(excluded.username, contacts.username),
        verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
        updated_ts = MAX(contacts.updated_ts, excluded.updated_ts)
    `),
    setLidMapping: db.prepare(`
      INSERT INTO lid_mappings (lid, pn) VALUES (?, ?)
      ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn
    `),
    getChat: db.prepare('SELECT * FROM chats WHERE jid = ?'),
    setMedia: db.prepare(
      'UPDATE messages SET media_path = ?, media_status = ? WHERE chat_jid = ? AND id = ?'
    ),
    setEditText: db.prepare(
      'UPDATE messages SET text = ?, edited = 1 WHERE chat_jid = ? AND id = ?'
    ),
    setDeleted: db.prepare('UPDATE messages SET deleted = 1 WHERE chat_jid = ? AND id = ?'),
    incrementUnread: db.prepare('UPDATE chats SET unread_count = unread_count + 1 WHERE jid = ?'),
    oldestMessage: db.prepare(
      'SELECT id, sender_jid, from_me, ts FROM messages WHERE chat_jid = ? ORDER BY ts ASC LIMIT 1'
    ),
    lastInboundTs: db.prepare('SELECT MAX(ts) AS ts FROM messages WHERE from_me = 0'),
    stats: db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM chats) AS chats,
        (SELECT COUNT(*) FROM messages) AS messages,
        (SELECT COUNT(*) FROM contacts) AS contacts,
        (SELECT COUNT(*) FROM lid_mappings) AS lid_mappings,
        (SELECT MIN(ts) FROM messages) AS oldest_ts,
        (SELECT MAX(ts) FROM messages) AS newest_ts
    `),
    messageById: db.prepare('SELECT * FROM messages WHERE id = ? LIMIT 1'),
  };

  return {
    db,
    stmts,

    /**
     * Upsert a chat. `unreadCount`/`archived` are absolute values; pass
     * undefined/null to leave the current value untouched.
     */
    upsertChat({
      jid,
      name = '',
      isGroup = 0,
      latestTs = 0,
      preview = null,
      unreadCount,
      archived,
    }: {
      jid: string;
      name?: string;
      isGroup?: number;
      latestTs?: number;
      preview?: string | null;
      unreadCount?: number;
      archived?: boolean;
    }) {
      const setUnread = typeof unreadCount === 'number' && Number.isFinite(unreadCount) && unreadCount >= 0;
      const setArchived = typeof archived === 'boolean';
      stmts.upsertChat.run({
        jid,
        name: name || '',
        is_group: isGroup ? 1 : 0,
        latest_ts: latestTs,
        preview,
        unread_count: setUnread ? Math.floor(unreadCount!) : 0,
        archived: setArchived ? (archived ? 1 : 0) : 0,
        set_unread: setUnread ? 1 : 0,
        set_archived: setArchived ? 1 : 0,
      });
    },

    /** True when this (chat, id) row is new (not a redelivery of a stored message). */
    messageExists(chatJid: string, id: string): boolean {
      return !!stmts.messageExists.get(chatJid, id);
    },

    upsertMessage(row: MessageRow): void {
      stmts.upsertMessage.run({ ...row, key_json: row.key_json ?? null });
    },

    /** Newest message of a chat (for chat-level actions like markRead). */
    latestMessage(chatJid: string): Pick<MessageRow, 'id' | 'sender_jid' | 'sender_name' | 'from_me' | 'ts' | 'key_json'> | undefined {
      return db
        .prepare(
          'SELECT id, sender_jid, sender_name, from_me, ts, key_json FROM messages WHERE chat_jid = ? ORDER BY ts DESC LIMIT 1'
        )
        .get(chatJid) as Pick<MessageRow, 'id' | 'sender_jid' | 'sender_name' | 'from_me' | 'ts' | 'key_json'> | undefined;
    },

    /**
     * Newest message that can form a valid chatModify key: own messages
     * (fromMe needs no participant) or received ones with a known sender.
     * Fallback anchor for group chats whose newest messages lost sender info
     * in history sync.
     */
    newestAnchorableMessage(
      chatJid: string
    ): Pick<MessageRow, 'id' | 'sender_jid' | 'from_me' | 'ts' | 'key_json'> | undefined {
      return db
        .prepare(
          `SELECT id, sender_jid, from_me, ts, key_json FROM messages
           WHERE chat_jid = ?
             AND (from_me = 1 OR (sender_jid IS NOT NULL AND sender_jid != chat_jid))
           ORDER BY ts DESC LIMIT 1`
        )
        .get(chatJid) as Pick<MessageRow, 'id' | 'sender_jid' | 'from_me' | 'ts' | 'key_json'> | undefined;
    },

    /** Advance the watermark WITHOUT touching the unread mirror. */
    advanceWatermark(chatJid: string, ts: number): void {
      db.prepare('UPDATE chats SET last_marked_ts = MAX(last_marked_ts, ?) WHERE jid = ?').run(
        ts,
        chatJid
      );
    },

    /** Chat-level read mark: zero the unread mirror, advance the watermark. */
    markChatRead(chatJid: string, ts: number): void {
      db.prepare(
        'UPDATE chats SET last_marked_ts = MAX(last_marked_ts, ?), unread_count = 0 WHERE jid = ?'
      ).run(ts, chatJid);
    },

    incrementChatUnread(chatJid: string): void {
      stmts.incrementUnread.run(chatJid);
    },

    upsertContact(rec: {
      jid: string;
      nameSaved?: string | null;
      namePush?: string | null;
      pn?: string | null;
      lid?: string | null;
      username?: string | null;
      verifiedName?: string | null;
    }): void {
      stmts.upsertContact.run({
        jid: rec.jid,
        name_saved: rec.nameSaved || null,
        name_push: rec.namePush || null,
        pn: normalizePn(rec.pn),
        lid: rec.lid || null,
        username: rec.username || null,
        verified_name: rec.verifiedName || null,
        updated_ts: Math.floor(Date.now() / 1000),
      });
      const pn = normalizePn(rec.pn);
      if (rec.lid && pn) stmts.setLidMapping.run(rec.lid, pn);
      // The record's own jid may be the LID or the PN half of the pair.
      if (typeof rec.jid === 'string' && rec.jid.endsWith('@lid') && pn) {
        stmts.setLidMapping.run(rec.jid, pn);
      }
      if (typeof rec.jid === 'string' && rec.jid.endsWith('@s.whatsapp.net') && rec.lid && pn) {
        stmts.setLidMapping.run(rec.lid, pn);
      }
    },

    getContact(jid: string | null | undefined): ContactRow | undefined {
      if (!jid) return undefined;
      return db.prepare('SELECT * FROM contacts WHERE jid = ?').get(jid) as ContactRow | undefined;
    },

    getContactByPn(pnDigits: string | null | undefined): ContactRow | undefined {
      if (!pnDigits) return undefined;
      // Prefer the exact PN-form row: the pn COLUMN is also set on the LID
      // half of the pair, and row order would otherwise pick whichever was
      // inserted first.
      return (
        (db.prepare('SELECT * FROM contacts WHERE jid = ?').get(`${pnDigits}@s.whatsapp.net`) as
          | ContactRow
          | undefined) ?? (db.prepare('SELECT * FROM contacts WHERE pn = ?').get(pnDigits) as ContactRow | undefined)
      );
    },

    findContactsLike(query: string, limit = 10): ContactRow[] {
      const like = `%${query}%`;
      return db
        .prepare(
          `
          SELECT * FROM contacts
          WHERE name_saved LIKE ? OR name_push LIKE ? OR verified_name LIKE ?
             OR pn LIKE ? OR username LIKE ?
          ORDER BY updated_ts DESC LIMIT ?
        `
        )
        .all(like, like, like, like, like, limit) as ContactRow[];
    },

    getLidMapping(lid: string): string | null {
      return (
        (db.prepare('SELECT pn FROM lid_mappings WHERE lid = ?').get(lid) as { pn: string } | undefined)?.pn || null
      );
    },

    getReverseLidMapping(pnDigits: string | null | undefined): string | null {
      if (!pnDigits) return null;
      return (
        (db.prepare('SELECT lid FROM lid_mappings WHERE pn = ? LIMIT 1').get(pnDigits) as
          | { lid: string }
          | undefined)?.lid || null
      );
    },

    /**
     * Best display name for a chat JID: saved contact name → verified
     * (business) name → push name → synced chat name → phone number → raw
     * JID. Contact names outrank the stored chat name because chats.name can
     * hold a stale placeholder (e.g. a phone-number fallback written before
     * the sender contact existed). Groups keep their subject.
     */
    chatDisplayName(jid: string): string {
      const chat = this.getChat(jid);
      if (isGroupJid(jid) || chat?.is_group) {
        return chat?.name || jid;
      }
      const contact = this.resolveContactRecord(jid);
      if (contact?.name_saved) return contact.name_saved;
      // Contact names outrank the stored chat name: chats.name can hold a
      // stale placeholder (e.g. a phone-number fallback written before the
      // sender contact existed). Groups return above and keep their subject.
      if (contact?.verified_name) return contact.verified_name;
      if (contact?.name_push) return contact.name_push;
      if (chat?.name && chat.name !== jid) return chat.name;
      const pn = jid.endsWith('@lid') ? this.getLidMapping(jid) : normalizePn(jid);
      if (pn) return `+${pn}`;
      return jid;
    },

    /** Resolve any JID/LID/phone to a contacts row (with LID↔PN cross-links). */
    resolveContactRecord(jidOrQuery: string | null | undefined): ContactRow | undefined {
      const q = String(jidOrQuery || '').trim();
      if (!q) return undefined;
      let contact = this.getContact(q);
      if (!contact && q.endsWith('@lid')) {
        const pn = this.getLidMapping(q);
        if (pn) contact = this.getContactByPn(pn);
        if (!contact)
          contact = db.prepare('SELECT * FROM contacts WHERE lid = ?').get(q) as ContactRow | undefined;
      }
      if (!contact) {
        const pn = normalizePn(q);
        if (pn) {
          contact = this.getContactByPn(pn);
          if (!contact) {
            const lid = this.getReverseLidMapping(pn);
            if (lid) contact = this.getContact(lid);
          }
        }
      }
      return contact ? this.mergePairNames(contact, q) : undefined;
    },

    /**
     * Fill missing identity fields from the other half of the LID↔PN pair.
     * The phone syncs saved contact names against whichever JID form it holds,
     * while push names arrive per-message on the form the sender used — so the
     * same person can have the saved name on one row and the push name on the
     * other. Display must see both.
     */
    mergePairNames(contact: ContactRow | undefined, q: string): ContactRow | undefined {
      if (!contact) return contact;
      let pairJid: string | null = null;
      if (q.endsWith('@lid')) {
        const pn = this.getLidMapping(q) || contact.pn;
        if (pn) pairJid = `${pn}@s.whatsapp.net`;
      } else {
        const lid = contact.lid || this.getReverseLidMapping(normalizePn(q));
        if (lid) pairJid = String(lid).endsWith('@lid') ? String(lid) : `${lid}@lid`;
      }
      if (!pairJid || pairJid === q) return contact;
      const pair = this.getContact(pairJid);
      if (!pair || pair.jid === contact.jid) return contact; // no self-merge
      return {
        ...contact,
        name_saved: contact.name_saved || pair.name_saved,
        name_push: contact.name_push || pair.name_push,
        verified_name: contact.verified_name || pair.verified_name,
        username: contact.username || pair.username,
      };
    },

    /** Best display name for a message sender. */
    senderDisplayName(row: Pick<MessageRow, 'from_me' | 'sender_jid' | 'sender_name'>): string {
      if (row.from_me) return 'me';
      const contact = this.resolveContactRecord(row.sender_jid);
      const pn = normalizePn(row.sender_jid);
      return (
        contact?.name_saved ||
        contact?.verified_name ||
        row.sender_name ||
        contact?.name_push ||
        (pn ? `+${pn}` : null) ||
        row.sender_jid ||
        '?'
      );
    },

    getChat(jid: string): ChatRow | undefined {
      return stmts.getChat.get(jid) as ChatRow | undefined;
    },

    setMedia(chatJid: string, id: string, mediaPath: string | null, status: string | null): void {
      stmts.setMedia.run(mediaPath, status, chatJid, id);
    },

    setEditText(chatJid: string, id: string, text: string): void {
      stmts.setEditText.run(text, chatJid, id);
    },

    setDeleted(chatJid: string, id: string): void {
      stmts.setDeleted.run(chatJid, id);
    },

    oldestMessage(chatJid: string): OldestMessageRow | undefined {
      return stmts.oldestMessage.get(chatJid) as OldestMessageRow | undefined;
    },

    listChats({
      query,
      limit = 30,
      unreadOnly = false,
      includeArchived = false,
    }: {
      query?: string;
      limit?: number;
      unreadOnly?: boolean;
      includeArchived?: boolean;
    }): ChatRow[] {
      let sql = 'SELECT * FROM chats WHERE 1=1';
      const args: Array<string | number> = [];
      if (query) {
        sql += ' AND (name LIKE ? OR jid LIKE ?)';
        const like = `%${query}%`;
        args.push(like, like);
      }
      if (unreadOnly) sql += ' AND unread_count > 0';
      if (!includeArchived) sql += ' AND archived = 0';
      sql += ' ORDER BY latest_ts DESC LIMIT ?';
      args.push(limit);
      return db.prepare(sql).all(...args) as ChatRow[];
    },

    listMessages({
      chatJid,
      limit = 50,
      beforeTs,
      afterTs,
      order = 'desc',
    }: {
      chatJid: string;
      limit?: number;
      beforeTs?: number;
      afterTs?: number;
      order?: string;
    }): MessageRow[] {
      let sql = 'SELECT * FROM messages WHERE chat_jid = ?';
      const args: Array<string | number> = [chatJid];
      if (beforeTs) {
        sql += ' AND ts < ?';
        args.push(beforeTs);
      }
      if (afterTs) {
        sql += ' AND ts > ?';
        args.push(afterTs);
      }
      sql += ` ORDER BY ts ${order === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`;
      args.push(limit + 1); // +1 so the caller can detect has_more
      return db.prepare(sql).all(...args) as MessageRow[];
    },

    countMessages(chatJid: string): number {
      return (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_jid = ?').get(chatJid) as { n: number }).n;
    },

    /** FTS5 search; falls back to substring LIKE when the query is not valid FTS syntax. */
    searchMessages({
      query,
      chatJid,
      limit = 20,
      afterTs,
      beforeTs,
    }: {
      query: string;
      chatJid?: string;
      limit?: number;
      afterTs?: number;
      beforeTs?: number;
    }): { rows: MessageRow[]; matched: 'fts' | 'like' } {
      const tokens = query
        .split(/\s+/)
        .map((t) => t.replace(/"/g, ''))
        .filter(Boolean);
      let rows: MessageRow[] = [];
      let matched: 'fts' | 'like' = 'fts';
      try {
        const ftsQuery = tokens.map((t) => `"${t}"*`).join(' AND ');
        let sql = `
          SELECT m.* FROM messages m
          WHERE m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)
        `;
        const args: Array<string | number> = [ftsQuery];
        if (chatJid) {
          sql += ' AND m.chat_jid = ?';
          args.push(chatJid);
        }
        if (afterTs) {
          sql += ' AND m.ts > ?';
          args.push(afterTs);
        }
        if (beforeTs) {
          sql += ' AND m.ts < ?';
          args.push(beforeTs);
        }
        sql += ' ORDER BY m.ts DESC LIMIT ?';
        args.push(limit);
        rows = db.prepare(sql).all(...args) as MessageRow[];
      } catch {
        matched = 'like';
        let sql = 'SELECT * FROM messages WHERE text LIKE ?';
        const args: Array<string | number> = [`%${query}%`];
        if (chatJid) {
          sql += ' AND chat_jid = ?';
          args.push(chatJid);
        }
        if (afterTs) {
          sql += ' AND ts > ?';
          args.push(afterTs);
        }
        if (beforeTs) {
          sql += ' AND ts < ?';
          args.push(beforeTs);
        }
        sql += ' ORDER BY ts DESC LIMIT ?';
        args.push(limit);
        rows = db.prepare(sql).all(...args) as MessageRow[];
      }
      return { rows, matched };
    },

    messageById(id: string): MessageRow | undefined {
      return stmts.messageById.get(id) as MessageRow | undefined;
    },

    lastInbound(): number {
      return (stmts.lastInboundTs.get() as { ts: number | null } | undefined)?.ts || 0;
    },

    stats(): StatsRow {
      return stmts.stats.get() as StatsRow;
    },

    /**
     * One-time-ish backfill for databases that predate contact tracking:
     * seed contacts from stored pushNames, then fill unnamed DM chat names
     * from what we know. Idempotent; cheap.
     */
    backfill() {
      const senders = db
        .prepare(`
          SELECT sender_jid, sender_name FROM messages
          WHERE sender_name IS NOT NULL AND from_me = 0
          GROUP BY sender_jid
        `)
        .all() as Array<{ sender_jid: string | null; sender_name: string | null }>;
      for (const s of senders) {
        if (s.sender_jid) this.upsertContact({ jid: s.sender_jid, namePush: s.sender_name });
      }
      // Refresh placeholder names too: an early start may have written the
      // phone-number fallback (no contact yet), and a real name can arrive
      // later (e.g. pushName on the first message from that sender). Only
      // phone-shaped names are refreshed; when the fallback is still the best
      // available, chatDisplayName returns the same string and nothing moves.
      const unnamed = db
        .prepare("SELECT jid, is_group, name FROM chats WHERE name IS NULL OR name = '' OR name GLOB '+*'")
        .all() as Array<{ jid: string; is_group: number; name: string | null }>;
      for (const c of unnamed) {
        if (isGroupJid(c.jid) || c.is_group) continue;
        const name = this.chatDisplayName(c.jid);
        if (name && name !== c.jid && name !== c.name) {
          db.prepare('UPDATE chats SET name = ? WHERE jid = ?').run(name, c.jid);
        }
      }
      // Align 1:1 chat names with the phone's saved contact name when one
      // exists — that is the name the phone displays. The saved name may live
      // on the pair's other JID row (chat keyed by LID, phone saved the name
      // against the phone number), so resolve through the pair-aware record.
      let savedAligned = 0;
      for (const c of db.prepare('SELECT jid, name FROM chats WHERE is_group = 0').all() as Array<{
        jid: string;
        name: string | null;
      }>) {
        const contact = this.resolveContactRecord(c.jid);
        if (contact?.name_saved && contact.name_saved !== c.name) {
          db.prepare('UPDATE chats SET name = ? WHERE jid = ?').run(contact.name_saved, c.jid);
          savedAligned++;
        }
      }
      return { senders: senders.length, unnamedChats: unnamed.length, savedAligned };
    },

    close(): void {
      db.close();
    },
  };
}
