import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { config } from './config.js';
import { renderRow, formatTs } from './render.js';
import { readAudit, renderAuditEntry } from './audit.js';
import { chatKind } from './jids.js';
import type { ContactRow } from './store.js';
import type { openStore } from './store.js';
import type { startArchive } from './whatsapp.js';

type Store = ReturnType<typeof openStore>;
type Wa = ReturnType<typeof startArchive>;

const READ_ONLY = { readOnlyHint: true };
const IMG_MAX_BYTES = 4 * 1024 * 1024;

function text(s: string): CallToolResult {
  return { content: [{ type: 'text', text: s }] };
}

function fail(err: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
    isError: true,
  };
}

/**
 * Build a fresh McpServer (the HTTP transport is stateless: one server +
 * transport per request, per the MCP SDK's stateless streamable-HTTP pattern).
 */
export function createMcpServer({ store, wa }: { store: Store; wa: Wa }) {
  const server = new McpServer({ name: 'wa-archive', version: '0.1.0' });

  server.registerTool(
    'list_chats',
    {
      title: 'List WhatsApp chats',
      description:
        'List archived WhatsApp chats ordered by latest activity, with unread counts. Archived chats are EXCLUDED by default (mirroring the phone main list) — pass include_archived: true to include them. Use unread_only: true to answer "what is unread?". Optional name/JID substring filter.',
      inputSchema: {
        query: z.string().optional().describe('Substring to match against chat name or JID'),
        limit: z.number().int().min(1).max(100).optional().describe('Max chats to return (default 30)'),
        unread_only: z.boolean().optional().describe('Only chats with unread_count > 0'),
        include_archived: z.boolean().optional().describe('Include archived chats (default: false = excluded)'),
      },
      annotations: READ_ONLY,
    },
    async ({ query, limit, unread_only, include_archived }) => {
      try {
        const rows = store.listChats({
          query,
          limit: limit ?? 30,
          unreadOnly: !!unread_only,
          includeArchived: !!include_archived,
        });
        if (!rows.length) return text('No chats found (archive empty, or filters matched nothing).');
        const lines = rows.map((c) => {
          const name = store.chatDisplayName(c.jid);
          const flags = [chatKind(c.jid, c.is_group), c.archived ? 'archived' : null]
            .filter(Boolean)
            .join(', ');
          const unread = c.unread_count > 0 ? ` — unread: ${c.unread_count}` : '';
          const last = c.latest_ts ? formatTs(c.latest_ts) : 'never';
          const preview = c.preview ? ` — ${c.preview}` : '';
          return `${name} (${c.jid}) [${flags}]${unread} — last: ${last}${preview}`;
        });
        return text(lines.join('\n'));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'list_messages',
    {
      title: 'List messages in a chat',
      description:
        'List archived messages of one WhatsApp chat. Default newest first; paginate with before_ts/after_ts (epoch seconds) using the cursor from the last line returned.',
      inputSchema: {
        chat_jid: z.string().describe('Chat JID, e.g. 6512345678@s.whatsapp.net or 120363…@g.us'),
        limit: z.number().int().min(1).max(200).optional().describe('Max messages (default 50)'),
        before_ts: z.number().int().optional().describe('Only messages older than this epoch-second timestamp'),
        after_ts: z.number().int().optional().describe('Only messages newer than this epoch-second timestamp'),
        order: z.enum(['asc', 'desc']).optional().describe('Sort order (default desc = newest first)'),
      },
      annotations: READ_ONLY,
    },
    async ({ chat_jid, limit, before_ts, after_ts, order }) => {
      try {
        const chat = store.getChat(chat_jid);
        if (!chat) return fail(new Error(`unknown chat: ${chat_jid} — use list_chats to find JIDs`));
        const lim = limit ?? 50;
        const rows = store.listMessages({
          chatJid: chat_jid,
          limit: lim,
          beforeTs: before_ts,
          afterTs: after_ts,
          order: order ?? 'desc',
        });
        const hasMore = rows.length > lim;
        const page = rows.slice(0, lim);
        if (!page.length) {
          return text(`No messages in ${chat.name || chat_jid} for this page/filter.`);
        }
        // Render oldest-first for readability regardless of query order.
        const chronological = [...page].sort((a, b) => a.ts - b.ts);
        const lines = chronological.map((r) => renderRow(r, undefined, store.senderDisplayName(r)));
        const header = `${store.chatDisplayName(chat_jid)} (${chat_jid}) — showing ${page.length} message(s)`;
        const footer = hasMore ? `…more messages exist; page again with before_ts/after_ts` : '';
        return text([header, ...lines, footer].filter(Boolean).join('\n'));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'search_messages',
    {
      title: 'Search WhatsApp messages',
      description:
        'Full-text search across all archived WhatsApp messages (newest first). Falls back to substring matching for exotic queries.',
      inputSchema: {
        query: z.string().describe('Search terms (AND-ed, prefix matching)'),
        chat_jid: z.string().optional().describe('Restrict to one chat'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results (default 20)'),
        after_ts: z.number().int().optional(),
        before_ts: z.number().int().optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ query, chat_jid, limit, after_ts, before_ts }) => {
      try {
        const { rows, matched } = store.searchMessages({
          query,
          chatJid: chat_jid,
          limit: limit ?? 20,
          afterTs: after_ts,
          beforeTs: before_ts,
        });
        if (!rows.length) return text(`No messages matching "${query}"${chat_jid ? ` in ${chat_jid}` : ''}.`);
        const lines = rows.map((r) =>
          renderRow(r, store.chatDisplayName(r.chat_jid), store.senderDisplayName(r))
        );
        return text(
          [
            `${rows.length} match(es) for "${query}" (${matched} match${matched === 'like' ? ' (substring fallback)' : ''}):`,
            ...lines,
          ].join('\n')
        );
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'request_history',
    {
      title: 'Request older history for a chat',
      description:
        'Ask your phone for older messages of a chat (on-demand history sync, ~50 per request). Your phone must be online. Waits up to 25s and reports how many messages were added.',
      inputSchema: {
        chat_jid: z.string().describe('Chat JID'),
        count: z.number().int().min(1).max(200).optional().describe('How many older messages to request (default 50)'),
      },
      annotations: READ_ONLY,
    },
    async ({ chat_jid, count }) => {
      try {
        const result = await wa.requestHistory(chat_jid, count ?? 50);
        return text(
          [
            result.requested ? 'History request sent to your phone.' : 'History request not sent.',
            result.note,
          ]
            .filter(Boolean)
            .join('\n')
        );
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'get_status',
    {
      title: 'Archive status',
      description:
        'Health of the WhatsApp archive: connection state, pairing status, last inbound message, database size, media queue, watchdog triggers. Use this when the user asks whether the archive is working or needs re-pairing.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const s = await wa.getStatus();
        const lines = [
          `connection: ${s.connection}`,
          `paired: ${s.paired || 'no'}`,
          `QR pending (needs scan): ${s.qr_pending ? 'YES — see data/wa-archive/qr.png' : 'no'}`,
          `uptime: ${s.uptime_s}s`,
          `last inbound message: ${s.last_inbound}`,
          `last disconnect: ${s.last_disconnect ? `code ${s.last_disconnect.code} at ${formatTs(s.last_disconnect.at / 1000)}` : 'none'}`,
          `last upsert error: ${s.last_upsert_error || 'none'}`,
          `watchdog reconnects: ${s.watchdog_triggers}`,
          `pending history requests: ${s.pending_history_requests.length ? s.pending_history_requests.join(', ') : 'none'}`,
          `media queue: ${s.media_queue.queued} queued, ${s.media_queue.in_flight} downloading`,
          `db: ${s.db.chats} chats, ${s.db.messages} messages, ${s.db.contacts} contacts, ${s.db.lid_mappings} lid mappings, oldest ${s.db.oldest || '—'}, newest ${s.db.newest || '—'}`,
        ];
        return text(lines.join('\n'));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'get_media',
    {
      title: 'View a message\u2019s media',
      description:
        'Fetch a message\u2019s media file (id from the {id:\u2026} marker on list_messages/search lines). If the file is not archived yet it is fetched from the CDN on demand (history media is never auto-downloaded; long-expired links fail with a clear reason). Images \u22644 MB (except webp) come back inline so you can see them; other files come back with their read-only path inside your container (/wa-media/\u2026) for your file/terminal tools.',
      inputSchema: {
        message_id: z.string().describe('Message id (the BARE id inside the {id:\u2026} marker on media lines)'),
      },
      annotations: READ_ONLY,
    },
    async ({ message_id }) => {
      try {
        let row = store.messageById(message_id);
        if (!row) return fail(new Error(`no message with id ${message_id}`));
        if (!row.media_mime) {
          return text(`Message ${message_id} carries no media (type: ${row.msg_type || 'unknown'}).`);
        }
        const mime = row.media_mime;
        let abs = row.media_path ? path.join(config.store, row.media_path) : null;
        if (!abs || !fs.existsSync(abs)) {
          const fetched = await wa.fetchMedia(row);
          if (!fetched.ok) {
            return text(
              `Media for ${message_id} could not be fetched: ${fetched.reason}. ` +
                `Old history media often expires on WhatsApp's CDN — expected, not a bug.`
            );
          }
          row = store.messageById(message_id);
          if (!row?.media_path) return fail(new Error(`media row vanished for ${message_id}`));
          abs = path.join(config.store, row.media_path);
        }
        // Read-only mirror of the archive media dir inside the hermes container.
        const mediaPath = row.media_path;
        if (!mediaPath) return fail(new Error(`media path missing for ${message_id}`));
        const hermesPath = `/wa-media/${mediaPath.replace(/^media\//, '')}`;
        const stat = fs.statSync(abs);
        if (mime.startsWith('image/') && !mime.includes('webp') && stat.size <= IMG_MAX_BYTES) {
          const data = fs.readFileSync(abs).toString('base64');
          return {
            content: [
              { type: 'image', data, mimeType: mime },
              { type: 'text', text: `Image archived at ${hermesPath} (${mime}, ${stat.size} bytes).` },
            ],
          };
        }
        return text(
          `Media archived at ${hermesPath} (${mime}, ${stat.size} bytes) — read-only inside your container; ` +
            `use your file/terminal tools to read it. Inline preview only supports images ≤4 MB (webp excluded).`
        );
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'resolve_contact',
    {
      title: 'Resolve a contact identity',
      description:
        'Look up who a phone number, JID, or LID belongs to, or find contacts by name fragment. Returns the saved contact name, verified/business name, push name, LID↔phone mapping, and the chat state (unread count, archived). Use when the user asks "who is <number>?" or to identify a bare JID/@lid seen in message output. Privacy-restricted senders may legitimately be unresolved.',
      inputSchema: {
        query: z
          .string()
          .describe('Phone number (with or without +), JID, LID, or a name fragment'),
      },
      annotations: READ_ONLY,
    },
    async ({ query }) => {
      try {
        const q = query.trim();
        const lines: string[] = [];
        const fmtContact = (c: ContactRow): string => {
          const parts: string[] = [];
          if (c.jid) parts.push(`jid: ${c.jid}`);
          if (c.pn) parts.push(`phone: +${c.pn}`);
          if (c.lid) parts.push(`lid: ${c.lid}`);
          if (c.name_saved) parts.push(`saved as: "${c.name_saved}"`);
          if (c.verified_name) parts.push(`verified/business name: "${c.verified_name}"`);
          if (c.name_push) parts.push(`push name: "${c.name_push}"`);
          if (c.username) parts.push(`username: ${c.username}`);
          return parts.join(' | ');
        };
        const fmtChat = (jid: string | null | undefined): string | null => {
          if (!jid) return null;
          const chat = store.getChat(jid);
          if (!chat) return null;
          const bits = [`chat: ${store.chatDisplayName(jid)} (${jid})`];
          if (chat.unread_count > 0) bits.push(`unread: ${chat.unread_count}`);
          if (chat.archived) bits.push('archived');
          if (chat.latest_ts) bits.push(`last: ${formatTs(chat.latest_ts)}`);
          return bits.join(', ');
        };
        const pushChatFor = (contact: ContactRow | undefined, jid: string | null | undefined): void => {
          const line =
            fmtChat(jid) ||
            (contact?.pn ? fmtChat(`${contact.pn}@s.whatsapp.net`) : null) ||
            (contact?.lid ? fmtChat(contact.lid) : null);
          if (line) lines.push(line);
        };

        // Tolerate spacing/punctuation in phone-style queries ("+65 9272 7271").
        const compact = q.replace(/[\s\-().]/g, '');
        if (q.includes('@')) {
          const contact = store.resolveContactRecord(q);
          if (contact) lines.push(fmtContact(contact));
          pushChatFor(contact, q);
          if (!contact && !lines.length) lines.push(`Nothing known for ${q}.`);
        } else if (/^\+?\d+$/.test(compact)) {
          const pn = compact.replace(/\D/g, '');
          const contact = store.getContactByPn(pn);
          if (contact) lines.push(fmtContact(contact));
          pushChatFor(contact, `${pn}@s.whatsapp.net`);
          if (!contact && !lines.length) {
            const similar = store.findContactsLike(pn.slice(-8), 5);
            if (similar.length) {
              lines.push('No exact match; similar:');
              lines.push(...similar.map(fmtContact));
            } else {
              lines.push(`Nothing known for ${q}.`);
            }
          }
        } else {
          const matches = store.findContactsLike(q, 10);
          if (!matches.length) lines.push(`No contacts matching "${q}".`);
          else lines.push(...matches.map(fmtContact));
        }
        return text(lines.join('\n'));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'mark_read',
    {
      title: 'Mark a chat as read',
      description:
        'Mark a WhatsApp chat as read (the archive\u2019s only write action; every call is audited). Applies the chat-level app-state mark \u2014 the same mechanism as the phone\u2019s \u201cMark as read\u201d menu \u2014 clearing the unread badge on Nicholas\u2019s devices; read state is account-level, so senders\u2019 sides reflect it too. Works even when the unread mirror is stale. Messages from someone else\u2019s broadcast list live in your chat with the sender (the phone shows them there too) and mark like any other chat \u2014 a broadcast-list mark may not clear the phone badge; the result says so when that applies. Statuses (status@broadcast) and channels (@newsletter) are not supported. If the newest stored message lacks sender info (possible for synced-history group messages), the tool falls back to your newest message as the mark anchor and says so in the result.',
      inputSchema: {
        chat_jid: z
          .string()
          .describe('Chat JID to mark read (from list_chats; DMs end @s.whatsapp.net, groups @g.us, LID chats @lid)'),
      },
    },
    async ({ chat_jid }) => {
      try {
        const result = await wa.markRead(chat_jid);
        const out = result.badge
          ? `Marked ${chat_jid} as read (badge cleared on his devices).`
          : `mark_read ${chat_jid}: badge NOT cleared.`;
        return text(result.note ? `${out} Note: ${result.note}` : out);
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    'get_audit_log',
    {
      title: 'Read the archive audit log',
      description:
        'Show recent audit-log entries (currently: every mark_read call — when, which chat, whether the badge was cleared, outcome). Newest first.',
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional().describe('Max entries (default 20)'),
        since_ts: z.number().int().optional().describe('Only entries at/after this epoch-second timestamp'),
        chat_jid: z.string().optional().describe('Only entries for this chat'),
      },
      annotations: READ_ONLY,
    },
    async ({ limit, since_ts, chat_jid }) => {
      try {
        const entries = readAudit({ limit: limit ?? 20, sinceTs: since_ts, chatJid: chat_jid });
        if (!entries.length) return text('No audit-log entries match (the log records mark_read calls).');
        return text(entries.map(renderAuditEntry).join('\n'));
      } catch (err) {
        return fail(err);
      }
    }
  );

  return server;
}

/**
 * Stateless streamable-HTTP handling for one request.
 * The SDK pattern: fresh server + transport (sessionIdGenerator: undefined,
 * JSON responses) per POST.
 */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  deps: { store: Store; wa: Wa }
): Promise<void> {
  const server = createMcpServer(deps);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => transport.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
