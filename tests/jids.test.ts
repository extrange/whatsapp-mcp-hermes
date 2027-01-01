import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isBroadcastListJid,
  listMessageStoreJid,
  isUnmarkableJid,
  chatKind,
  buildMarkKey,
  listAnchorNote,
} from '../lib/jids.js';

const LIST = '1700000000@broadcast';
const SENDER = '6591234567@s.whatsapp.net';

test('isBroadcastListJid: numeric @broadcast is a list; status is not', () => {
  assert.equal(isBroadcastListJid(LIST), true);
  assert.equal(isBroadcastListJid('status@broadcast'), false);
  assert.equal(isBroadcastListJid('120363@g.us'), false);
  assert.equal(isBroadcastListJid('123@newsletter'), false);
  assert.equal(isBroadcastListJid('6591234567@lid'), false);
  assert.equal(isBroadcastListJid(null), false);
  assert.equal(isBroadcastListJid(undefined), false);
});

test('isUnmarkableJid: only statuses and newsletters', () => {
  assert.equal(isUnmarkableJid('status@broadcast'), true);
  assert.equal(isUnmarkableJid('status@broadcast:123'), true);
  assert.equal(isUnmarkableJid('12345@newsletter'), true);
  // Broadcast lists ARE markable (via the sender chat after re-keying).
  assert.equal(isUnmarkableJid(LIST), false);
  assert.equal(isUnmarkableJid('6591234567@s.whatsapp.net'), false);
  assert.equal(isUnmarkableJid('120363@g.us'), false);
  assert.equal(isUnmarkableJid(null), false);
});

test('listMessageStoreJid: own lists and statuses stay on the wire JID', () => {
  const msg = (participant: string | undefined) => ({ key: { remoteJid: LIST, participant } });
  // Someone else's list -> stored under the sender.
  assert.equal(listMessageStoreJid(msg(SENDER), LIST, false), SENDER);
  // Own list message -> stays on the list chat (that is how the phone shows it).
  assert.equal(listMessageStoreJid(msg(undefined), LIST, true), LIST);
  // List message without a participant -> cannot attribute; stays.
  assert.equal(listMessageStoreJid(msg(undefined), LIST, false), LIST);
  // Sender identical to the chat jid -> stays.
  assert.equal(listMessageStoreJid(msg(LIST), LIST, false), LIST);
  // Non-list chats are never re-keyed.
  assert.equal(listMessageStoreJid(msg(SENDER), '120363@g.us', false), '120363@g.us');
  assert.equal(listMessageStoreJid(msg(SENDER), 'status@broadcast', false), 'status@broadcast');
  // Malformed msg shape does not throw.
  assert.equal(listMessageStoreJid({}, LIST, false), LIST);
});

test('chatKind: group / status / broadcast-list / dm', () => {
  assert.equal(chatKind('120363@g.us', 1), 'group');
  assert.equal(chatKind('120363@g.us', 0), 'group');
  assert.equal(chatKind('status@broadcast', 0), 'status');
  assert.equal(chatKind(LIST, 0), 'broadcast-list');
  assert.equal(chatKind('6591234567@s.whatsapp.net', 0), 'dm');
  assert.equal(chatKind('123@lid', 0), 'dm');
  assert.equal(chatKind(null, 0), 'dm');
});

test('buildMarkKey: stored key_json is used verbatim when complete', () => {
  const key = { remoteJid: LIST, id: 'MSG1', fromMe: false, participant: SENDER };
  const row = { id: 'MSG1', from_me: 0, sender_jid: SENDER, key_json: JSON.stringify(key) };
  assert.deepEqual(buildMarkKey(row, 'chat@x', false), key);
});

test('buildMarkKey: falls back to a constructed key', () => {
  const row = { id: 'MSG2', from_me: 1, sender_jid: null, key_json: null };
  assert.deepEqual(buildMarkKey(row, '6591234567@s.whatsapp.net', false), {
    remoteJid: '6591234567@s.whatsapp.net',
    id: 'MSG2',
    fromMe: true,
  });
});

test('buildMarkKey: participant rules for groups and broadcast lists', () => {
  const chatJid = '120363@g.us';
  // Received message WITH a sender -> participant added.
  const withSender = { id: 'M', from_me: 0, sender_jid: SENDER, key_json: null };
  assert.equal(buildMarkKey(withSender, chatJid, true)?.participant, SENDER);
  // Received message WITHOUT sender info -> no valid key (never emit one).
  const noSender = { id: 'M', from_me: 0, sender_jid: null, key_json: null };
  assert.equal(buildMarkKey(noSender, chatJid, true), null);
  // Own message -> no participant needed.
  const own = { id: 'M', from_me: 1, sender_jid: null, key_json: null };
  assert.ok(buildMarkKey(own, chatJid, true));
  // Without needsParticipant, a sender-less received key is fine (1:1 chats).
  assert.ok(buildMarkKey(noSender, '6591234567@s.whatsapp.net', false));
  // Stored key missing participant on a group chat -> rejected.
  const storedNoParticipant = {
    id: 'M',
    from_me: 0,
    sender_jid: SENDER,
    key_json: JSON.stringify({ remoteJid: chatJid, id: 'M', fromMe: false }),
  };
  assert.equal(buildMarkKey(storedNoParticipant, chatJid, true), null);
});

test('buildMarkKey: malformed key_json falls back, null row is null', () => {
  const bad = { id: 'M', from_me: 0, sender_jid: SENDER, key_json: '{not json' };
  const k = buildMarkKey(bad, '6591234567@s.whatsapp.net', false);
  assert.equal(k?.id, 'M');
  assert.equal(k?.remoteJid, '6591234567@s.whatsapp.net');
  // key_json without id/remoteJid -> fallback.
  const partial = { id: 'M', from_me: 1, sender_jid: null, key_json: '{"foo":1}' };
  assert.equal(buildMarkKey(partial, 'chat@x', false)?.remoteJid, 'chat@x');
  assert.equal(buildMarkKey(null, 'chat@x', false), null);
});

test('listAnchorNote: only fires for broadcast-list wire keys', () => {
  const listRow = { key_json: JSON.stringify({ remoteJid: LIST, id: 'M', fromMe: false }) };
  const note = listAnchorNote(listRow);
  assert.ok(note && note.includes('broadcast-list'));
  assert.equal(listAnchorNote({ key_json: JSON.stringify({ remoteJid: '6591234567@lid' }) }), null);
  assert.equal(listAnchorNote({ key_json: null }), null);
  assert.equal(listAnchorNote({ key_json: '{bad' }), null);
  assert.equal(listAnchorNote(null), null);
});
