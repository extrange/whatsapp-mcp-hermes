/**
 * Pure JID / message-shape helpers shared by the daemon, the MCP layer, and
 * the test suite. Keep this module dependency-free (no baileys, no store) so
 * tests can import it cheaply.
 */

/** A stored message row, as far as the mark logic cares (SQLite SELECT shape). */
export interface MarkKeyRow {
  id: string;
  from_me: number;
  sender_jid: string | null;
  key_json: string | null;
}

/**
 * A WhatsApp message key as stored in key_json. The server's key carries
 * more than the proto core (participantAlt, addressingMode, …) — unknown
 * fields pass through verbatim.
 */
export interface StoredKey {
  remoteJid?: string;
  id?: string;
  fromMe?: boolean;
  participant?: string;
  [extra: string]: unknown;
}

/** Minimal message shape listMessageStoreJid reads. */
export interface IncomingMsgLike {
  key?: { participant?: string | null } | null;
}

/**
 * Broadcast-list chat JID: <digits>@broadcast is a list's transport JID
 * (derived from its creation timestamp). status@broadcast is a status, not a
 * list. Someone else's list delivers a message through the list JID, but the
 * phone shows it in the 1:1 chat with the sender — so the archive stores such
 * messages under the sender (the wire key stays verbatim in key_json). Own
 * list messages (fromMe) stay on the list chat, which is how the phone shows
 * them.
 */
export function isBroadcastListJid(jid: unknown): boolean {
  return typeof jid === 'string' && jid.endsWith('@broadcast') && jid !== 'status@broadcast';
}

/** The store JID for an incoming message: someone else's broadcast list is
 * stored under the sender's chat; everything else stays on the wire JID. */
export function listMessageStoreJid(msg: IncomingMsgLike | null | undefined, chatJid: string, fromMe: boolean): string {
  if (fromMe || !isBroadcastListJid(chatJid)) return chatJid;
  const sender = msg?.key?.participant;
  return sender && sender !== chatJid ? sender : chatJid;
}

/** Statuses and newsletters have no chat-level mark; broadcast lists do. */
export function isUnmarkableJid(jid: unknown): boolean {
  return typeof jid === 'string' && (jid.startsWith('status@') || jid.endsWith('@newsletter'));
}

/** Chat classification for display flags: group / status / broadcast-list / dm. */
export function chatKind(jid: unknown, isGroup?: number | boolean): string {
  if (isGroup) return 'group';
  if (typeof jid !== 'string') return 'dm';
  if (jid.endsWith('@g.us')) return 'group';
  if (jid.startsWith('status@')) return 'status';
  if (jid.endsWith('@broadcast')) return 'broadcast-list';
  return 'dm';
}

/**
 * Build a chatModify-safe key from a stored message row. Group and
 * broadcast-list messages from someone else REQUIRE a participant — without
 * one Baileys 400s, and a malformed app-state change can log devices out, so
 * never emit one: returns null when no valid key can be formed. A stored
 * (server-provided) key_json is used verbatim when it carries id+remoteJid.
 */
export function buildMarkKey(row: MarkKeyRow | null | undefined, chatJid: string, needsParticipant: boolean): StoredKey | null {
  if (!row) return null;
  let k: StoredKey | null = null;
  if (row.key_json) {
    try {
      const parsed = JSON.parse(row.key_json) as StoredKey;
      if (parsed?.id && parsed?.remoteJid) k = parsed;
    } catch {
      k = null;
    }
  }
  if (!k) {
    k = { remoteJid: chatJid, id: row.id, fromMe: !!row.from_me };
    if (needsParticipant && !row.from_me && row.sender_jid && row.sender_jid !== chatJid) {
      k.participant = row.sender_jid;
    }
  }
  if (k && needsParticipant && !k.fromMe && !k.participant) k = null;
  return k;
}

/**
 * Honest caveat for marks anchored on a broadcast-list message: the archive
 * marks the sender chat (where the phone shows the message), but the phone's
 * badge handling for list messages can be local-only — say so instead of
 * claiming the badge.
 */
export function listAnchorNote(row: { key_json?: string | null } | null | undefined): string | null {
  let remoteJid: string | null = null;
  try {
    remoteJid = row?.key_json ? (JSON.parse(row.key_json) as StoredKey)?.remoteJid ?? null : null;
  } catch {
    remoteJid = null;
  }
  return isBroadcastListJid(remoteJid)
    ? 'broadcast-list message: marked in the sender chat (where the phone shows it); if its badge persists on the phone, opening the chat there is the only way to clear it'
    : null;
}
