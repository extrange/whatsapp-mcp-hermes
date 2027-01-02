import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseContent, countsTowardUnread } from '../lib/render.js';
import type { RawMessage } from '../lib/render.js';

/**
 * The unread mirror must track what the phone badges: real-content inbound
 * messages only. Reactions, protocol envelopes, stubs and content-less
 * placeholders ({}, sender-key distribution, history notices) used to bump
 * the counter and left stale badges the phone had already cleared.
 */

const ANY_STUB = 43; // any non-null WebMessageInfo.StubType

test('countsTowardUnread: real content counts', () => {
  for (const msgType of [
    'text', 'image', 'video', 'audio', 'ptt', 'document', 'sticker',
    'location', 'live-location', 'contact', 'poll', 'event', 'event-response',
    'buttons', 'list-response', 'interactive', 'template', 'group',
  ]) {
    assert.equal(countsTowardUnread(null, msgType), true, msgType);
  }
});

test('countsTowardUnread: reactions, protocol envelopes and stubs do not count', () => {
  assert.equal(countsTowardUnread(null, 'reaction'), false);
  assert.equal(countsTowardUnread(null, 'protocol'), false);
  // A stub wins even when the payload carries content.
  assert.equal(countsTowardUnread(ANY_STUB, 'text'), false);
});

test('countsTowardUnread: content-less placeholders ([other]) do not count', () => {
  assert.equal(countsTowardUnread(null, 'other'), false);
});

/** End-to-end: parseContent classification feeding the counter decision. */
function counts(msg: RawMessage & { messageStubType?: number }): boolean {
  const { msgType } = parseContent(msg);
  return countsTowardUnread(msg.messageStubType ?? null, msgType);
}

test('ingest classification: badge-worthy vs not', () => {
  // Counts.
  assert.equal(counts({ message: { conversation: 'Want to come for dinner tomorrow?' } }), true);
  assert.equal(counts({ message: { imageMessage: { mimetype: 'image/jpeg', caption: 'hi' } } }), true);
  assert.equal(counts({ message: { documentMessage: { mimetype: 'application/pdf', fileName: 'x.pdf' } } }), true);
  assert.equal(counts({ message: { stickerMessage: { mimetype: 'image/webp' } } }), true);
  assert.equal(counts({ message: { buttonsMessage: { contentText: 'Pick one' } } }), true);

  // Does not count.
  assert.equal(counts({ message: { reactionMessage: { text: '👌', key: { id: 'ABC' } } } }), false);
  assert.equal(counts({ message: { protocolMessage: { type: 3 } } }), false);
  assert.equal(counts({ message: {} }), false); // empty placeholder
  assert.equal(counts({ message: null }), false);
  assert.equal(counts({ message: { senderKeyDistributionMessage: { groupId: 'g.us' } } }), false);
  assert.equal(
    counts({ message: { messageContextInfo: {}, messageHistoryNotice: { messageHistoryMetadata: {} } } }),
    false
  );
  assert.equal(counts({ message: { conversation: 'system-ish' }, messageStubType: ANY_STUB }), false);
});
