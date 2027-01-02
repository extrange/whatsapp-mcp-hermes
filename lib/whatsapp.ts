import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import {
  makeWASocket,
  useMultiFileAuthState,
  proto,
  isJidGroup,
  jidNormalizedUser,
} from 'baileys';
import type { WASocket, WAMessage, BaileysEventMap, ChatModification } from 'baileys';
import { config } from './config.js';
import {
  isBroadcastListJid,
  listMessageStoreJid,
  isUnmarkableJid,
  buildMarkKey,
  listAnchorNote,
} from './jids.js';
import {
  parseContent,
  countsTowardUnread,
  mediaLength,
  toSeconds,
  extForMime,
  sanitizeFilename,
  formatTs,
} from './render.js';
import type { RawMessage } from './render.js';
import { appendAudit } from './audit.js';
import type { MessageRow } from './store.js';
import type { openStore } from './store.js';

type Store = ReturnType<typeof openStore>;

const log = (...args: unknown[]) => console.log(new Date().toISOString(), 'wa-archive:', ...args);
const warn = (...args: unknown[]) => console.warn(new Date().toISOString(), 'wa-archive WARN:', ...args);

function safeJson(v: unknown): string | null {
  try {
    return v == null ? null : JSON.stringify(v);
  } catch {
    return null;
  }
}

/** Store-relative media path (mirrored read-only into the hermes container at /wa-media). */
function mediaRelPath(chatJid: string, id: string, mime: string | null): string {
  const chatDir = sanitizeFilename(chatJid);
  return path.posix.join('media', chatDir, `${chatDir}__${sanitizeFilename(id)}.${extForMime(mime)}`);
}

// Baileys' proto bundle nests these enums under parent messages — there is no
// top-level proto.ProtocolMessage (verified empirically against 7.3.1).
const REVOKE_PM_TYPE: number = proto.Message?.ProtocolMessage?.Type?.REVOKE ?? 0;
const REVOKE_STUB_TYPE: number | undefined = proto.WebMessageInfo?.StubType?.REVOKE;

/** A message as delivered by messages.upsert / history sync. */
type InboundMessage = WAMessage;

interface PendingHistoryEntry {
  requestId: string;
  beforeTs: number;
  startedAt: number;
  note?: string;
  resolvedAt?: number;
  added?: number;
}

interface ArchiveState {
  connection: string;
  qrPending: boolean;
  pairingCodeSent: boolean;
  pairedJid: string | null;
  lastDisconnect: { at: number; code: number | string } | null;
  lastUpsertError: { at: number; message: string } | null;
  lastInboundTs: number;
  receivedPendingNotifications: boolean;
  watchdogTriggers: number;
  lastWatchdogTs: number;
  pendingHistory: Map<string, PendingHistoryEntry>;
  startedAt: number;
  sock: WASocket | null;
  lastProgressLogged: number;
}

interface MediaJob {
  msg: InboundMessage;
  chatJid: string;
  id: string;
  mime: string | null;
}

/** Baileys' DisconnectReason error carries the wire code on .output. */
interface WireError {
  output?: { statusCode?: number; payload?: { message?: string } };
  message?: string;
}

/**
 * Start the WhatsApp archiver daemon. Returns a handle with control/read
 * functions used by the MCP layer.
 */
export function startArchive({ store }: { store: Store }) {
  const state: ArchiveState = {
    connection: 'init',
    qrPending: false,
    pairingCodeSent: false,
    pairedJid: null,
    lastDisconnect: null,
    lastUpsertError: null,
    lastInboundTs: 0,
    receivedPendingNotifications: false,
    watchdogTriggers: 0,
    lastWatchdogTs: 0,
    pendingHistory: new Map(), // chatJid -> { requestId, beforeTs, startedAt }
    startedAt: Date.now(),
    sock: null,
    lastProgressLogged: -1,
  };

  // ---- media download queue (concurrency 2) -------------------------------
  const mediaQueue: MediaJob[] = [];
  let mediaInFlight = 0;
  const MEDIA_CONCURRENCY = 2;

  function pumpMedia() {
    while (mediaInFlight < MEDIA_CONCURRENCY && mediaQueue.length > 0) {
      const job = mediaQueue.shift()!;
      mediaInFlight++;
      downloadMedia(job)
        .catch((err: unknown) =>
          warn(`media download failed for ${job.chatJid}/${job.id}: ${err instanceof Error ? err.message : err}`)
        )
        .finally(() => {
          mediaInFlight--;
          pumpMedia();
        });
    }
  }

  async function downloadMedia(job: MediaJob): Promise<void> {
    const { msg, chatJid, id, mime } = job;
    const maxBytes = config.mediaMaxMb * 1024 * 1024;
    const known = mediaLength(msg);
    if (known && known > maxBytes) {
      store.setMedia(chatJid, id, null, 'skipped');
      log(`media skipped (too large: ${known} bytes): ${chatJid}/${id}`);
      return;
    }
    // The socket can go away between enqueue and download (reconnect); leave
    // the row pending rather than crashing the pump.
    if (!state.sock) return;
    // 'buffer' matters: without it Baileys returns a stream, not a Buffer.
    // The empty options object is what Baileys fills with its socket defaults.
    return state.sock
      .downloadMediaMessage(msg as unknown as WAMessage, 'buffer', {})
      .then((buf) => {
        if (!buf || !buf.length) throw new Error('empty buffer');
        if (buf.length > maxBytes) {
          store.setMedia(chatJid, id, null, 'skipped');
          log(`media skipped after download (too large: ${buf.length} bytes): ${chatJid}/${id}`);
          return;
        }
        const rel = mediaRelPath(chatJid, id, mime);
        fs.mkdirSync(path.dirname(path.join(config.store, rel)), { recursive: true });
        fs.writeFileSync(path.join(config.store, rel), buf);
        store.setMedia(chatJid, id, rel, 'ok');
      });
  }

  function enqueueMedia(msg: InboundMessage, chatJid: string, id: string, mime: string | null) {
    store.setMedia(chatJid, id, null, 'pending');
    mediaQueue.push({ msg, chatJid, id, mime });
    pumpMedia();
  }

  // ---- message handling ----------------------------------------------------
  function handleUpsert({ messages, type }: BaileysEventMap['messages.upsert']) {
    for (const msg of messages) {
      try {
        const chatJid = msg.key?.remoteJid;
        if (!chatJid || !msg.key?.id) continue;

        // Deletions arrive as a REVOKE protocol message referencing the original
        // key. Flag the stored row deleted; don't archive the revoke envelope.
        const pm = msg.message?.protocolMessage;
        const stub = msg.messageStubType;
        const isRevoke =
          (pm?.type != null && pm.type === REVOKE_PM_TYPE) ||
          (stub != null && REVOKE_STUB_TYPE !== undefined && stub === REVOKE_STUB_TYPE);
        if (isRevoke) {
          const targetId = pm?.key?.id;
          if (targetId) {
            store.setDeleted(chatJid, targetId);
            // List-message rows are stored under the sender — the revoke key
            // may carry the list wire JID while the row lives elsewhere.
            if (isBroadcastListJid(chatJid)) {
              const sender = pm?.key?.participant || msg.key.participant;
              if (sender && sender !== chatJid) store.setDeleted(sender, targetId);
            }
          }
          continue;
        }

        const fromMe = !!msg.key.fromMe;
        const ts = toSeconds(msg.messageTimestamp);
        const storeJid = listMessageStoreJid(msg, chatJid, fromMe);
        const { text, msgType, mediaMime, mediaKind } = parseContent(msg);
        const senderJid = fromMe
          ? state.pairedJid || null
          : msg.key.participant || storeJid;
        // Redeliveries (placeholder→readable copies, phone re-sends) must not
        // double-count unread messages.
        const isNew = !store.messageExists(storeJid, msg.key.id);

        store.upsertMessage({
          chat_jid: storeJid,
          id: msg.key.id,
          sender_jid: senderJid,
          sender_name: fromMe ? 'me' : msg.pushName || null,
          from_me: fromMe ? 1 : 0,
          ts,
          text,
          msg_type: msgType,
          media_path: null,
          media_mime: mediaKind ? mediaMime : null,
          media_status: null,
          edited: 0,
          deleted: 0,
          raw: JSON.stringify(msg.message || {}),
          key_json: safeJson(msg.key),
        });

        // Chat bookkeeping.
        const isGroup = isJidGroup(storeJid);
        const existing = store.getChat(storeJid);
        let name = existing?.name || '';
        if (!isGroup && !name && msg.pushName) name = msg.pushName; // 1:1 chats name after the contact
        const preview = text ? text.slice(0, 120) : existing?.preview || null;
        store.upsertChat({
          jid: storeJid,
          name,
          isGroup: isGroup ? 1 : 0,
          latestTs: ts,
          preview,
        });

        if (fromMe) {
          // Sending from any of the account's devices marks the chat read
          // there — the phone clears its badge on send. Mirror that: zero
          // the counter and advance the watermark. Live messages only:
          // history-sync replays of old own-messages must not clear genuine
          // unread.
          if (type === 'notify') store.markChatRead(storeJid, ts);
        } else {
          state.lastInboundTs = Math.max(state.lastInboundTs, ts);
          // Only badge-worthy messages bump the mirror (see countsTowardUnread);
          // redeliveries must not double-count.
          if (isNew && countsTowardUnread(msg.messageStubType, msgType)) store.incrementChatUnread(storeJid);
          if (msg.pushName && senderJid) {
            store.upsertContact({ jid: senderJid, namePush: msg.pushName });
          }
          if (mediaKind && state.sock) {
            enqueueMedia(msg, storeJid, msg.key.id, mediaMime);
          }
        }
        if (type === 'append') {
          log(`backfilled ${messages.length} message(s) (${type}) for ${chatJid}`);
        }
      } catch (err) {
        state.lastUpsertError = {
          at: Date.now(),
          message: String(err instanceof Error ? err.message : err).slice(0, 300),
        };
        warn(`messages.upsert handling error: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  type HistorySetEvent = BaileysEventMap['messaging-history.set'] & { peerDataRequestSessionId?: string | null };

  function handleHistorySet(ev: HistorySetEvent) {
    const {
      chats = [],
      messages = [],
      contacts = [],
      lidPnMappings,
      syncType,
      progress,
      peerDataRequestSessionId,
    } = ev;
    applyChatUpdates(chats);
    applyContacts(contacts);
    applyLidMappings(lidPnMappings);
    let count = 0;
    for (const msg of messages) {
      try {
        const chatJid = msg.key?.remoteJid;
        if (!chatJid || !msg.key?.id) continue;
        const fromMe = !!msg.key.fromMe;
        const storeJid = listMessageStoreJid(msg, chatJid, fromMe);
        const ts = toSeconds(msg.messageTimestamp);
        const { text, msgType, mediaMime, mediaKind } = parseContent(msg);
        store.upsertMessage({
          chat_jid: storeJid,
          id: msg.key.id,
          sender_jid: fromMe ? state.pairedJid : msg.key.participant || storeJid,
          sender_name: fromMe ? 'me' : msg.pushName || null,
          from_me: fromMe ? 1 : 0,
          ts,
          text,
          msg_type: msgType,
          media_path: null,
          media_mime: mediaKind ? mediaMime : null,
          media_status: null,
          edited: 0,
          deleted: 0,
          raw: JSON.stringify(msg.message || {}),
          key_json: safeJson(msg.key),
        });
        const isGroup = isJidGroup(storeJid);
        const existing = store.getChat(storeJid);
        let name = existing?.name || '';
        if (!isGroup && !name && msg.pushName) name = msg.pushName;
        store.upsertChat({
          jid: storeJid,
          name,
          isGroup: isGroup ? 1 : 0,
          latestTs: ts,
          preview: text ? text.slice(0, 120) : null,
        });
        if (!fromMe) {
          state.lastInboundTs = Math.max(state.lastInboundTs, ts);
          // No unread increment here: the sync's chats[] seed counts these.
          const senderJid = msg.key.participant || storeJid;
          if (msg.pushName && senderJid) {
            store.upsertContact({ jid: senderJid, namePush: msg.pushName });
          }
        }
        count++;
      } catch (err) {
        warn(`history message handling error: ${err instanceof Error ? err.message : err}`);
      }
    }
    const syncName =
      syncType != null
        ? (proto.HistorySync?.HistorySyncType as Record<number, string> | undefined)?.[syncType as number] ?? syncType
        : 'on-demand';
    if (typeof progress === 'number' && progress !== state.lastProgressLogged) {
      if (progress % 25 === 0 || progress === 100) {
        state.lastProgressLogged = progress;
        log(`history sync (${syncName}): ${progress}% — ${count} msgs in this chunk`);
      }
    } else {
      log(`history sync (${syncName}): chunk with ${count} messages, ${chats.length} chats`);
    }

    // Resolve any pending on-demand request answered by this chunk.
    if (peerDataRequestSessionId != null) {
      for (const [, pending] of state.pendingHistory) {
        if (pending.requestId === peerDataRequestSessionId) {
          pending.resolvedAt = Date.now();
          pending.added = count;
        }
      }
    }
  }

  function handleMessagesUpdate(updates: unknown) {
    const list = Array.isArray(updates)
      ? (updates as Array<{
          key?: { remoteJid?: string; id?: string } | null;
          update?: { message?: { editedMessage?: { message?: RawMessage['message'] } } };
        }>)
      : [];
    for (const { key, update } of list) {
      try {
        const chatJid = key?.remoteJid;
        if (!chatJid || !key?.id) continue;
        const edited = update?.message?.editedMessage?.message;
        if (edited) {
          const { text } = parseContent({ message: edited });
          if (text) store.setEditText(chatJid, key.id, text);
        }
      } catch (err) {
        warn(`messages.update handling error: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /**
   * Apply chats.upsert / chats.update payloads. `unreadCount` and the archive
   * flag are absolute values when present; Baileys uses null/-1 sentinels for
   * "unknown", which store.upsertChat ignores (negative) — we simply don't pass
   * them through in that case.
   */
  interface ChatSeed {
    id?: string;
    name?: string;
    unreadCount?: number;
    archive?: boolean;
    archived?: boolean;
  }

  function applyChatUpdates(ev: unknown) {
    const chats = (Array.isArray(ev) ? ev : (ev as { chats?: unknown } | null | undefined)?.chats) as
      | ChatSeed[]
      | undefined;
    if (!Array.isArray(chats)) return;
    for (const c of chats) {
      const jid = c.id;
      if (!jid) continue;
      const archive = c.archive ?? c.archived;
      store.upsertChat({
        jid,
        name: c.name || '',
        isGroup: isJidGroup(jid) ? 1 : 0,
        latestTs: 0,
        unreadCount: typeof c.unreadCount === 'number' ? c.unreadCount : undefined,
        archived: typeof archive === 'boolean' ? archive : undefined,
      });
    }
  }

  /** contacts.upsert / contacts.update payloads (and history-sync contacts[]). */
  function applyContacts(ev: unknown) {
    const raw = Array.isArray(ev) ? ev : (ev as { contacts?: unknown } | null | undefined)?.contacts;
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      const c = item as {
        id?: string;
        jid?: string;
        name?: string;
        notify?: string;
        phoneNumber?: string;
        pn?: string;
        lid?: string;
        username?: string;
        verifiedName?: string;
        verified_name?: string;
      };
      const jid = c.id || c.jid;
      if (!jid) continue;
      store.upsertContact({
        jid,
        nameSaved: c.name,
        namePush: c.notify,
        pn: c.phoneNumber ?? c.pn,
        lid: c.lid,
        username: c.username,
        verifiedName: c.verifiedName ?? c.verified_name,
      });
    }
  }

  /** lid-mapping.update payloads ({lid, pn}) and history-sync lidPnMappings. */
  function applyLidMappings(ev: unknown) {
    if (!ev) return;
    interface LidEntry {
      lid?: string;
      lidJid?: string;
      pn?: string;
      pnJid?: string;
      phoneNumber?: string;
    }
    const entries: LidEntry[] = Array.isArray(ev)
      ? (ev as LidEntry[])
      : 'lid' in (ev as object)
        ? [ev as LidEntry]
        : Object.entries(ev as Record<string, unknown>).map(([lid, pn]) => ({ lid, pn: pn as string }));
    let n = 0;
    for (const m of entries) {
      if (!m) continue;
      const lid = m.lid || m.lidJid;
      const pn = m.pn || m.pnJid || m.phoneNumber;
      if (lid && pn) {
        store.upsertContact({ jid: lid, pn });
        n++;
      }
    }
    if (n) log(`lid mappings applied: ${n}`);
  }

  // ---- QR / pairing ----------------------------------------------------------
  async function emitQr(qr: string) {
    state.qrPending = true;
    log('QR code received — scan with WhatsApp (Settings → Linked Devices → Link a device)');
    try {
      qrcodeTerminal.generate(qr, { small: true }, (txt) => console.log(txt));
    } catch { /* non-fatal */ }
    try {
      await QRCode.toFile(config.qrPngPath, qr, { width: 512, margin: 2 });
      log(`QR written to ${config.qrPngPath}`);
    } catch (err) {
      warn(`failed to write qr.png: ${err instanceof Error ? err.message : err}`);
    }
  }

  function clearQr() {
    state.qrPending = false;
    try {
      fs.rmSync(config.qrPngPath, { force: true });
    } catch { /* non-fatal */ }
  }

  async function maybeRequestPairingCode() {
    if (!config.pairPhone) return;
    if (!state.sock || typeof state.sock.requestPairingCode !== 'function') return;
    try {
      const phone = config.pairPhone.replace(/^\+/, '');
      const code = await state.sock.requestPairingCode(phone);
      state.pairingCodeSent = true;
      log(`PAIRING CODE for +${phone}: ${code} (WhatsApp → Linked devices → Link with phone number)`);
    } catch (err) {
      warn(`pairing code request failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ---- connection -------------------------------------------------------------
  let connecting = false;
  let reconnectTimer: NodeJS.Timeout | null = null;

  /**
   * Baileys internally reconnects on transient drops, but gives up when the QR
   * ref cycle ends without a scan ("QR refs attempts ended", 408) or on other
   * fatal closes. Recreate the socket then, so a scannable QR always exists.
   * The 10s delay + 'close' guard avoids racing Baileys' own reconnect logic.
   */
  function scheduleReconnect(reason: string | number) {
    if (reconnectTimer) return;
    log(`socket closed (${reason}) — reconnecting in 10s unless Baileys recovers first`);
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (state.connection === 'close' || state.connection === 'init') {
        await connect();
      }
    }, 10_000);
    reconnectTimer.unref?.();
  }

  async function connect() {
    if (connecting) return;
    connecting = true;
    try {
      await connectInner();
    } finally {
      connecting = false;
    }
  }

  async function connectInner() {
    if (state.sock) {
      try { state.sock.end(undefined); } catch { /* non-fatal */ }
      state.sock = null;
    }
    fs.mkdirSync(config.authDir, { recursive: true });
    try { fs.chmodSync(config.authDir, 0o700); } catch { /* non-fatal */ }
    const { state: authState, saveCreds } = await useMultiFileAuthState(config.authDir);

    let traceLogger: import('pino').Logger | undefined;
    if (config.baileysTrace) {
      const { default: pino } = await import('pino');
      traceLogger = pino({ level: 'trace' });
      log('WA_BAILEYS_TRACE is on — raw Baileys stanzas and decrypted sync actions are being logged');
    }

    const sock = makeWASocket({
      auth: authState,
      printQRInTerminal: false,
      markOnlineOnConnect: false, // don't disturb phone notifications
      syncFullHistory: false,     // recent history push only; deeper via request_history
      defaultQueryTimeoutMs: 60_000,
      ...(traceLogger ? { logger: traceLogger } : {}),
    });
    state.sock = sock;

    sock.ev.process(async (events) => {
      if (config.debugEvents.length) {
        const evMap = events as Record<string, unknown>;
        for (const key of Object.keys(evMap)) {
          if (config.debugEvents.includes(key)) {
            let s;
            try {
              s = JSON.stringify(evMap[key]);
            } catch {
              s = '[unserializable]';
            }
            log(`DEBUG ${key}: ${s.slice(0, 2000)}`);
          }
        }
      }
      if (events['connection.update']) {
        const update = events['connection.update'];
        if (update.qr) {
          await emitQr(update.qr);
          // Pairing-code flow replaces the QR scan when WA_ARCHIVE_PAIR_PHONE is set.
          if (config.pairPhone && !state.pairingCodeSent) await maybeRequestPairingCode();
        }
        if (update.connection) {
          state.connection = update.connection;
          log(`connection: ${update.connection}${update.isNewLogin ? ' (new login)' : ''}`);
          if (update.connection === 'close' || update.connection === 'connecting') {
            state.pairingCodeSent = false;
          }
          if (update.connection === 'close') {
            scheduleReconnect(
              (update.lastDisconnect?.error as WireError | undefined)?.output?.statusCode ?? 'closed'
            );
          }
          if (update.connection === 'open') {
            clearQr();
            state.lastProgressLogged = -1;
            if (sock.user?.id) {
              state.pairedJid = jidNormalizedUser(sock.user.id);
              log(`paired as ${state.pairedJid} (${sock.user.name || 'unknown name'})`);
            }
          }
        }
        if (update.receivedPendingNotifications) {
          state.receivedPendingNotifications = true;
          log('offline backlog delivery complete');
        }
        if (update.lastDisconnect?.error) {
          const err = update.lastDisconnect.error as WireError;
          const code = err?.output?.statusCode;
          state.lastDisconnect = { at: Date.now(), code: code ?? String(err).slice(0, 200) };
          if (code === 401 || code === 419) {
            warn('session logged out or expired — re-pairing required (new QR code expected)');
          } else if (code) {
            warn(`disconnect (code ${code}): ${err?.output?.payload?.message || err.message}`);
          }
        }
      }
      if (events['creds.update']) await saveCreds();
      if (events['messages.upsert']) handleUpsert(events['messages.upsert']);
      if (events['messaging-history.set']) handleHistorySet(events['messaging-history.set']);
      if (events['messages.update']) handleMessagesUpdate(events['messages.update']);
      if (events['chats.upsert']) applyChatUpdates(events['chats.upsert']);
      if (events['chats.update']) applyChatUpdates(events['chats.update']);
      // 'chats.set' is emitted at runtime but missing from Baileys' event map.
      const chatsSet = (events as Record<string, unknown>)['chats.set'];
      if (chatsSet) applyChatUpdates(chatsSet);
      if (events['contacts.upsert']) applyContacts(events['contacts.upsert']);
      if (events['contacts.update']) applyContacts(events['contacts.update']);
      if (events['lid-mapping.update']) applyLidMappings(events['lid-mapping.update']);
    });
  }

  // ---- watchdog (zombie-session heuristic) -----------------------------------
  const watchdogTimer = setInterval(() => {
    try {
      const hours = config.watchdogSilenceHours;
      if (!hours || hours <= 0) return;
      if (state.connection !== 'open') return;
      if (!state.lastInboundTs) return; // never received anything yet — not conclusive
      const silentS = Date.now() / 1000 - state.lastInboundTs;
      if (silentS < hours * 3600) return;
      if (Date.now() - state.lastWatchdogTs < 6 * 3600 * 1000) return; // at most every 6h
      state.lastWatchdogTs = Date.now();
      state.watchdogTriggers++;
      warn(
        `watchdog: connected but no inbound message for ${Math.round(silentS / 3600)}h — forcing socket reconnect ` +
          `(trigger #${state.watchdogTriggers})`
      );
      state.sock?.ws?.close();
    } catch (err) {
      warn(`watchdog error: ${err instanceof Error ? err.message : err}`);
    }
  }, 3600_000);
  watchdogTimer.unref?.();

  // ---- control plane for MCP tools --------------------------------------------
  const api = {
    state,

    async getStatus() {
      const s = store.stats();
      return {
        connection: state.connection,
        paired: state.pairedJid,
        qr_pending: state.qrPending,
        uptime_s: Math.floor((Date.now() - state.startedAt) / 1000),
        last_inbound: state.lastInboundTs
          ? `${formatTs(state.lastInboundTs)} (${state.lastInboundTs})`
          : 'never',
        last_disconnect: state.lastDisconnect,
        last_upsert_error: state.lastUpsertError
          ? `${formatTs(Math.floor(state.lastUpsertError.at / 1000))}: ${state.lastUpsertError.message}`
          : 'none',
        watchdog_triggers: state.watchdogTriggers,
        pending_history_requests: [...state.pendingHistory.keys()],
        media_queue: { queued: mediaQueue.length, in_flight: mediaInFlight },
        db: {
          chats: s.chats,
          messages: s.messages,
          contacts: s.contacts,
          lid_mappings: s.lid_mappings,
          oldest: s.oldest_ts ? formatTs(s.oldest_ts) : null,
          newest: s.newest_ts ? formatTs(s.newest_ts) : null,
        },
      };
    },

    async requestHistory(chatJid: string, count = 50) {
      const chat = store.getChat(chatJid);
      if (!chat) throw new Error(`unknown chat: ${chatJid}`);
      const existing = state.pendingHistory.get(chatJid);
      if (existing && Date.now() - existing.startedAt < 120_000) {
        return { requested: false, note: 'a history request for this chat is already in flight' };
      }
      const oldest = store.oldestMessage(chatJid);
      if (!oldest) throw new Error('chat has no stored messages to anchor a history request');
      const sock = state.sock;
      if (!sock || typeof sock.fetchMessageHistory !== 'function') {
        throw new Error('this Baileys build does not expose fetchMessageHistory');
      }
      const key = {
        remoteJid: chatJid,
        id: oldest.id,
        fromMe: !!oldest.from_me,
        ...(chat.is_group && oldest.sender_jid ? { participant: oldest.sender_jid } : {}),
      };
      const requestId = await sock.fetchMessageHistory(count, key, oldest.ts * 1000);
      if (requestId == null) {
        return {
          requested: false,
          note: 'phone did not acknowledge the request — is it online?',
        };
      }
      const pending: PendingHistoryEntry = { requestId, beforeTs: oldest.ts, startedAt: Date.now() };
      state.pendingHistory.set(chatJid, pending);
      // Wait up to 25s for the ON_DEMAND chunk to land.
      const deadline = Date.now() + 25_000;
      let added = 0;
      while (Date.now() < deadline) {
        added = (
          store.db
            .prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_jid = ? AND ts < ?')
            .get(chatJid, pending.beforeTs) as { n: number }
        ).n;
        if (added > 0) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (added > 0) {
        state.pendingHistory.delete(chatJid);
      } else {
        pending.note = 'no older messages arrived within 25s (phone offline or nothing older)';
        setTimeout(() => state.pendingHistory.delete(chatJid), 120_000);
      }
      return {
        requested: true,
        added,
        note:
          added > 0
            ? `fetched ${added} older message(s)`
            : 'request sent; nothing arrived within 25s — your phone must be online, try again later',
      };
    },

    /**
     * On-demand media fetch: pull a message's file from the CDN the first time
     * it is asked for (history media is never auto-downloaded). Reconstructs
     * the message from stored raw+key; expired CDN links fail with a reason.
     */
    async fetchMedia(row: MessageRow): Promise<{ ok: false; reason: string } | { ok: true; media_path: string }> {
      if (!row.media_mime) return { ok: false, reason: 'message carries no media' };
      const rel = mediaRelPath(row.chat_jid, row.id, row.media_mime);
      const abs = path.join(config.store, rel);
      if (fs.existsSync(abs)) return { ok: true, media_path: rel };
      let content: Record<string, unknown> | null;
      try {
        content = JSON.parse(row.raw || 'null');
      } catch {
        content = null;
      }
      if (!content) return { ok: false, reason: 'no stored message content to fetch from' };
      let key: { remoteJid: string; id: string; fromMe: boolean; participant?: string } | null = null;
      if (row.key_json) {
        try {
          key = JSON.parse(row.key_json);
        } catch {
          key = null;
        }
      }
      if (!key) {
        key = { remoteJid: row.chat_jid, id: row.id, fromMe: !!row.from_me };
        const isGroup = row.chat_jid.endsWith('@g.us');
        if (isGroup && !row.from_me && row.sender_jid && row.sender_jid !== row.chat_jid) {
          key.participant = row.sender_jid;
        }
      }
      const msg = { key, message: content, messageTimestamp: row.ts };
      const maxBytes = config.mediaMaxMb * 1024 * 1024;
      try {
        const buf = await state.sock!.downloadMediaMessage(msg as unknown as WAMessage, 'buffer', {});
        if (!buf || !buf.length) throw new Error('empty download');
        if (buf.length > maxBytes) {
          store.setMedia(row.chat_jid, row.id, null, 'skipped');
          return { ok: false, reason: `media too large (${buf.length} bytes > ${config.mediaMaxMb} MB cap)` };
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, buf);
        store.setMedia(row.chat_jid, row.id, rel, 'ok');
        log(`on-demand media fetched: ${rel} (${buf.length} bytes)`);
        return { ok: true, media_path: rel };
      } catch (err) {
        store.setMedia(row.chat_jid, row.id, null, 'failed');
        const status = (err as { output?: { statusCode?: number }; status?: number })?.output?.statusCode
          ?? (err as { status?: number })?.status;
        const reason = status
          ? `CDN refused the fetch (HTTP ${status}) — the media link has most likely expired`
          : err instanceof Error
            ? err.message
            : String(err);
        return { ok: false, reason };
      }
    },

    async markRead(chatJid: string) {
      if (isUnmarkableJid(chatJid)) {
        throw new Error('statuses and newsletters are not supported by mark_read');
      }
      const chat = store.getChat(chatJid);
      if (!chat) throw new Error(`unknown chat: ${chatJid}`);
      const isGroup = !!chat.is_group || chatJid.endsWith('@g.us');
      // Broadcast-list chats (<digits>@broadcast — someone's list Nicholas
      // receives; status@ is rejected above) are sender-key encrypted like
      // groups: a message from someone else only forms a valid mark when it
      // carries a participant.
      const isBroadcastList = isBroadcastListJid(chatJid);
      const needsParticipant = isGroup || isBroadcastList;
      const notes: string[] = [];

      // Chat-level unread mark (app state) — the same mechanism as the phone's
      // own "Mark as read" menu action. It clears the badge on Nicholas'
      // devices; read state is account-level, so senders' sides reflect it too.
      // Per-message receipts were removed as redundant (they needed sender info
      // that synced history often lacks, and changed nothing observable).
      let badge = false;
      const latest = store.latestMessage(chatJid);
      let key: ReturnType<typeof buildMarkKey> = null;
      let anchor: Pick<MessageRow, 'id' | 'sender_jid' | 'from_me' | 'ts' | 'key_json'> | undefined = latest;
      let usedFallback = false;
      key = buildMarkKey(latest, chatJid, needsParticipant);
      if (!key && latest) {
        // Fallback anchor: newest message that CAN form a valid key (own
        // message, or one with a known sender). The mark then applies only up
        // to that anchor — report it honestly instead of claiming the badge.
        const fb = store.newestAnchorableMessage(chatJid);
        const fbKey = buildMarkKey(fb, chatJid, needsParticipant);
        if (fbKey) {
          key = fbKey;
          anchor = fb;
          usedFallback = true;
        }
      }
      const sock = state.sock;
      if (!latest) {
        notes.push('no messages stored for this chat — cannot mark it read');
      } else if (key && sock && typeof sock.chatModify === 'function') {
        try {
          await sock.chatModify(
            { markRead: true, lastMessages: [{ key, messageTimestamp: anchor?.ts }] } as ChatModification,
            chatJid
          );
          badge = true;
          if (usedFallback) {
            store.advanceWatermark(chatJid, anchor!.ts);
            notes.push(
              `latest message lacks sender info — used fallback anchor from ${formatTs(anchor!.ts)}; the phone may still show newer messages as unread`
            );
          } else {
            store.markChatRead(chatJid, latest.ts);
          }
        } catch (err) {
          notes.push(`chat-level mark failed: ${err instanceof Error ? err.message : err}`);
        }
      } else if (!key) {
        notes.push(
          'no message in this chat can form a valid mark (newest lacks sender info and there is no own/known-sender message) — mark it read on the phone'
        );
      }

      // Broadcast-list messages are archived under the sender's chat (the
      // phone shows them there). A mark there is faithful, but the phone's
      // badge handling for list messages may be local-only — say so instead
      // of claiming the badge for sure.
      if (badge) {
        const listNote = listAnchorNote(anchor);
        if (listNote) notes.push(listNote);
      }

      appendAudit({
        action: 'mark_read',
        chat_jid: chatJid,
        badge,
        status: badge ? 'ok' : 'error',
        ...(notes.length ? { error: notes.join('; ') } : {}),
      });
      log(`mark_read ${chatJid}: badge=${badge}${notes.length ? ` — ${notes.join('; ')}` : ''}`);
      return {
        badge,
        note: notes.length ? notes.join(' ') : null,
      };
    },

    async stop() {
      clearInterval(watchdogTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        await state.sock?.end(undefined);
      } catch { /* non-fatal */ }
    },
  };

  // Seed identity data from what is already archived (idempotent, cheap).
  const bf = store.backfill();
  log(
    `backfill: ${bf.senders} sender pushNames considered, ${bf.unnamedChats} chat names refreshed, ${bf.savedAligned} aligned to saved contact names`
  );

  connect().catch((err: unknown) => {
    // Baileys reconnects internally; a hard failure here means config/auth issues.
    console.error('wa-archive: initial connection failed:', err);
  });

  return api;
}
