/**
 * Pure JID / message-shape helpers shared by the daemon, the MCP layer, and
 * the test suite. Keep this module dependency-free (no baileys, no store) so
 * tests can import it cheaply.
 */

/**
 * Broadcast-list chat JID: <digits>@broadcast is a list's transport JID
 * (derived from its creation timestamp). status@broadcast is a status, not a
 * list. Someone else's list delivers a message through the list JID, but the
 * phone shows it in the 1:1 chat with the sender — so the archive stores such
 * messages under the sender (the wire key stays verbatim in key_json). Own
 * list messages (fromMe) stay on the list chat, which is how the phone shows
 * them.
 */
export function isBroadcastListJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@broadcast') && jid !== 'status@broadcast';
}

/** The store JID for an incoming message: someone else's broadcast list is
 * stored under the sender's chat; everything else stays on the wire JID. */
export function listMessageStoreJid(msg, chatJid, fromMe) {
  if (fromMe || !isBroadcastListJid(chatJid)) return chatJid;
  const sender = msg?.key?.participant;
  return sender && sender !== chatJid ? sender : chatJid;
}

/** Statuses and newsletters have no chat-level mark; broadcast lists do. */
export function isUnmarkableJid(jid) {
  return typeof jid === 'string' && (jid.startsWith('status@') || jid.endsWith('@newsletter'));
}

/** Chat classification for display flags: group / status / broadcast-list / dm. */
export function chatKind(jid, isGroup) {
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
export function buildMarkKey(row, chatJid, needsParticipant) {
  if (!row) return null;
  let k = null;
  if (row.key_json) {
    try {
      const parsed = JSON.parse(row.key_json);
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
export function listAnchorNote(row) {
  let remoteJid = null;
  try {
    remoteJid = row?.key_json ? JSON.parse(row.key_json)?.remoteJid : null;
  } catch {
    remoteJid = null;
  }
  return isBroadcastListJid(remoteJid)
    ? 'broadcast-list message: marked in the sender chat (where the phone shows it); if its badge persists on the phone, opening the chat there is the only way to clear it'
    : null;
}
