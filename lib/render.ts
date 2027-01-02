import { normalizeMessageContent } from 'baileys';
import type { WAMessageContent } from 'baileys';
import { config } from './config.js';

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/vnd.android.package-archive': 'apk',
  'text/plain': 'txt',
  'text/csv': 'csv',
};

export function extForMime(mime: string | null | undefined): string {
  if (!mime) return 'bin';
  return MIME_EXT[mime.toLowerCase()] || 'bin';
}

/** WhatsApp messageTimestamp as it arrives: epoch seconds, ms, or a protobuf Long. */
export type TimestampLike =
  | number
  | string
  | { toNumber?: () => number; low?: number; high?: number }
  | null
  | undefined;

/** WhatsApp messageTimestamp is epoch seconds; be defensive about ms and
 *  protobuf Long objects (some delivery paths — placeholders, phone re-sends —
 *  hand us a Long, for which plain Number() is NaN). Never silently fabricate
 *  arrival time: warn when the fallback fires. */
export function toSeconds(ts: TimestampLike): number {
  let n: number;
  if (ts == null) {
    n = NaN;
  } else if (typeof ts === 'object') {
    if (typeof ts.toNumber === 'function') n = ts.toNumber();
    else if (typeof ts.low === 'number') n = (ts.high || 0) * 4294967296 + ts.low; // unsigned Long
    else n = NaN;
  } else {
    n = Number(ts);
  }
  if (!Number.isFinite(n) || n <= 0) {
    console.warn('wa-archive WARN: unparseable messageTimestamp — falling back to arrival time');
    return Math.floor(Date.now() / 1000);
  }
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

export function formatTs(ts: number): string {
  const d = new Date(ts * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: config.tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '?';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

export function phoneFromJid(jid: string | null | undefined): string {
  if (!jid) return '';
  const [local, domain] = jid.split('@');
  if (domain === 's.whatsapp.net') return `+${local}`;
  return jid;
}

/** Minimal message shape the content parsers read. */
export interface RawMessage {
  message?: WAMessageContent | null;
}

export interface ParsedContent {
  text: string | null;
  msgType: string;
  mediaMime: string | null;
  mediaKind: 'image' | 'video' | 'audio' | 'document' | null;
}

/**
 * Parse a WAMessage into { text, msgType, mediaMime, mediaKind } using the
 * normalized content. mediaKind is 'image'|'video'|'audio'|'document'|null.
 */
export function parseContent(msg: RawMessage): ParsedContent {
  // Baileys' generated proto types miss a few fields that exist on the wire
  // (and that we read defensively) — widen for those.
  const content = normalizeMessageContent(msg.message ?? null) as
    | (WAMessageContent & {
        eventResponseMessage?: { response?: number };
        groupMessage?: unknown;
      })
    | undefined;
  let text: string | null = null;
  let msgType = 'other';
  let mediaMime: string | null = null;
  let mediaKind: ParsedContent['mediaKind'] = null;

  if (!content) {
    return { text, msgType, mediaMime, mediaKind };
  }
  if (content.conversation) {
    text = content.conversation;
    msgType = 'text';
  } else if (content.extendedTextMessage?.text) {
    text = content.extendedTextMessage.text;
    msgType = 'text';
  } else if (content.imageMessage) {
    msgType = 'image';
    mediaKind = 'image';
    mediaMime = content.imageMessage.mimetype || 'image/jpeg';
    text = content.imageMessage.caption || null;
  } else if (content.videoMessage) {
    msgType = 'video';
    mediaKind = 'video';
    mediaMime = content.videoMessage.mimetype || 'video/mp4';
    text = content.videoMessage.caption || null;
  } else if (content.audioMessage) {
    msgType = content.audioMessage.seconds ? 'ptt' : 'audio';
    mediaKind = 'audio';
    mediaMime = content.audioMessage.mimetype || 'audio/ogg';
    const secs = content.audioMessage.seconds ? ` (${content.audioMessage.seconds}s)` : '';
    text = `[${msgType === 'ptt' ? 'voice note' : 'audio'}${secs}]`;
  } else if (content.documentMessage) {
    msgType = 'document';
    mediaKind = 'document';
    mediaMime = content.documentMessage.mimetype || null;
    const name = content.documentMessage.fileName ? `: ${content.documentMessage.fileName}` : '';
    text = `[document${name}]`;
  } else if (content.stickerMessage) {
    msgType = 'sticker';
    mediaKind = 'image';
    mediaMime = content.stickerMessage.mimetype || 'image/webp';
    text = '[sticker]';
  } else if (content.locationMessage) {
    msgType = 'location';
    const { degreesLatitude: lat, degreesLongitude: lon, name } = content.locationMessage;
    text = `[location${name ? `: ${name}` : ''}${lat != null && lon != null ? ` (${lat}, ${lon})` : ''}]`;
  } else if (content.liveLocationMessage) {
    msgType = 'live-location';
    text = '[live location]';
  } else if (content.contactMessage) {
    msgType = 'contact';
    text = `[contact: ${content.contactMessage.displayName || 'unknown'}]`;
  } else if (content.contactsArrayMessage) {
    msgType = 'contact';
    const names = (content.contactsArrayMessage.contacts || [])
      .map((c) => {
        const cc = c as { displayName?: string; vcardName?: string };
        return cc.displayName || cc.vcardName;
      })
      .filter(Boolean);
    text = `[contacts: ${names.join(', ') || 'unknown'}]`;
  } else if (content.reactionMessage) {
    msgType = 'reaction';
    text = `[reaction: ${content.reactionMessage.text || ''} → ${content.reactionMessage.key?.id || '?'}]`;
  } else if (content.pollCreationMessage || content.pollCreationMessageV2 || content.pollCreationMessageV3) {
    const poll = (
      content.pollCreationMessage || content.pollCreationMessageV2 || content.pollCreationMessageV3
    )!; // the enclosing condition guarantees one of the three
    const opts = (poll.options || []).map((o) => o.optionName).filter(Boolean);
    msgType = 'poll';
    text = `[poll: ${poll.name || '?'}${opts.length ? ` — ${opts.join(' / ')}` : ''}]`;
  } else if (content.eventMessage) {
    msgType = 'event';
    const ev = content.eventMessage as { conversationTitle?: string; name?: string };
    text = `[event: ${ev.conversationTitle || ev.name || '?'}]`;
  } else if (content.eventResponseMessage) {
    msgType = 'event-response';
    const r = content.eventResponseMessage.response;
    text = `[event response: ${r === 1 ? 'yes' : r === 2 ? 'no' : 'maybe'}]`;
  } else if (content.buttonsMessage) {
    msgType = 'buttons';
    const b = content.buttonsMessage as { contentText?: string; headerText?: string };
    text = `[buttons: ${b.contentText || b.headerText || '?'}]`;
  } else if (content.listResponseMessage) {
    msgType = 'list-response';
    const l = content.listResponseMessage as { title?: string; rowId?: string };
    text = `[list reply: ${l.title || l.rowId || '?'}]`;
  } else if (content.interactiveResponseMessage) {
    msgType = 'interactive';
    const irw = content.interactiveResponseMessage as {
      interactiveMessageContent?: Array<{ body?: { text?: string }; title?: string }>;
    };
    const ir = irw.interactiveMessageContent?.[0];
    text = `[interactive reply: ${ir?.body?.text || ir?.title || '?'}]`;
  } else if (content.protocolMessage) {
    msgType = 'protocol';
    const t = content.protocolMessage.type;
    text = `[${t != null ? `protocol:${t}` : 'protocol'}]`;
  } else if (content.templateMessage || content.templateButtonReplyMessage) {
    msgType = 'template';
    text = '[template message]';
  } else if (content.groupMessage) {
    msgType = 'group';
    text = '[group message]';
  }

  return { text, msgType, mediaMime, mediaKind };
}

/**
 * Should this INBOUND (not-fromMe) message bump the chat's unread mirror?
 *
 * Mirrors what the phone actually badges — real-content messages only:
 * - stubs (system events: joins, group-info changes, ephemeral toggles…) are
 *   never badged (Baileys/WAWeb agree: `!messageStubType`),
 * - reactions and protocol envelopes (control messages like call receipts,
 *   sticker enablers) are not badged,
 * - content-less placeholders — empty `{}`, sender-key distribution, history
 *   notices — render as `[other]` with no text and are not badged.
 */
export function countsTowardUnread(messageStubType: number | null | undefined, msgType: string): boolean {
  if (messageStubType != null) return false;
  return msgType !== 'reaction' && msgType !== 'protocol' && msgType !== 'other';
}

/** Known fileLength (if any) for a media message, in bytes, or null. */
export function mediaLength(msg: RawMessage): number | null {
  const content = normalizeMessageContent(msg.message ?? null);
  if (!content) return null;
  for (const key of ['imageMessage', 'videoMessage', 'documentMessage', 'audioMessage', 'stickerMessage'] as const) {
    const len = content[key]?.fileLength;
    if (typeof len === 'number' && len > 0) return len;
  }
  return null;
}

export function isMediaMessage(msg: RawMessage): boolean {
  return parseContent(msg).mediaKind !== null;
}

/** One stored DB row as far as rendering cares. */
export interface RenderRow {
  id: string;
  ts: number;
  from_me: number;
  sender_jid: string | null;
  sender_name: string | null;
  text: string | null;
  msg_type: string | null;
  media_path: string | null;
  media_mime: string | null;
  media_status: string | null;
  edited: number;
  deleted: number;
}

/** Render one stored DB row as a readable line. */
export function renderRow(row: RenderRow, chatName: string | null | undefined, senderDisplay: string | null | undefined): string {
  const who = row.from_me
    ? 'me'
    : senderDisplay || row.sender_name || phoneFromJid(row.sender_jid) || row.sender_jid || '?';
  let line = `[${formatTs(row.ts)}] ${who}${row.edited ? ' (edited)' : ''}${row.deleted ? ' [deleted]' : ''}: `;
  const body = row.deleted ? '[deleted by sender]' : row.text || `[${row.msg_type || 'message'}]`;
  line += body;
  if (row.media_path) {
    line += ` {id:${row.id} media:${row.media_path}${row.media_status && row.media_status !== 'ok' ? ` (${row.media_status})` : ''}}`;
  } else if (row.media_mime) {
    line += ` {id:${row.id} media:undownloaded${row.media_status ? ` (${row.media_status})` : ''}}`;
  }
  if (chatName) line = `(${chatName}) ${line}`;
  return line;
}

export function sanitizeFilename(s: string): string {
  return String(s).replace(/[^A-Za-z0-9._-]/g, '_');
}
