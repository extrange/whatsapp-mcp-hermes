import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { openStore } from '../lib/store.js';
import type { MessageRow } from '../lib/store.js';

type Store = ReturnType<typeof openStore>;

/** Temp dir, removed when the test finishes. */
export function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-archive-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Isolated store in a temp dir; closed and removed after the test. */
export function tempStore(t: TestContext): { store: Store; dir: string } {
  const dir = tempDir(t);
  const store = openStore(dir);
  t.after(() => {
    try {
      store.close();
    } catch {
      /* non-fatal */
    }
  });
  return { store, dir };
}

/** Seed a message row with sane defaults. */
export function seedMessage(store: Store, chatJid: string, id: string, over: Partial<MessageRow> = {}): void {
  store.upsertMessage({
    chat_jid: chatJid,
    id,
    sender_jid: over.sender_jid ?? null,
    sender_name: over.sender_name ?? null,
    from_me: over.from_me ?? 0,
    ts: over.ts ?? 1000,
    text: over.text ?? null,
    msg_type: over.msg_type ?? 'chat',
    media_path: over.media_path ?? null,
    media_mime: over.media_mime ?? null,
    media_status: over.media_status ?? null,
    edited: over.edited ?? 0,
    deleted: over.deleted ?? 0,
    raw: over.raw ?? '{}',
    key_json: over.key_json ?? null,
  });
}

/** Write a media file under the store dir; returns its store-relative path. */
export function seedMediaFile(dir: string, relPath: string, content = 'jpeg-bytes'): string {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return relPath;
}
