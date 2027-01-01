import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempStore } from './helpers.mjs';

const LID = '115736634744919@lid';
const PN = '6587184811@s.whatsapp.net';
const PN_DIGITS = '6587184811';

test('chatDisplayName: contact names outrank a stale stored chat name', (t) => {
  const { store } = tempStore(t);
  // The Alfred regression: chat row holds a phone-shaped placeholder written
  // before the contact existed; the contact's push name must win.
  store.upsertChat({ jid: LID, name: `+${PN_DIGITS}`, latestTs: 1 });
  store.upsertContact({ jid: LID, namePush: 'Alfred goh', pn: PN_DIGITS });
  assert.equal(store.chatDisplayName(LID), 'Alfred goh');
  // Saved name outranks everything.
  store.upsertContact({ jid: LID, nameSaved: 'Alfred ManaDr' });
  assert.equal(store.chatDisplayName(LID), 'Alfred ManaDr');
  // Verified (business) name outranks push but not saved.
  store.upsertContact({ jid: LID, verifiedName: 'ManaDr Clinic' });
  assert.equal(store.chatDisplayName(LID), 'Alfred ManaDr');
  // Fresh contact (no saved): verified outranks push.
  store.upsertContact({ jid: '999000999@lid', verifiedName: 'Biz Name', namePush: 'Push Name', pn: '6590009999' });
  assert.equal(store.chatDisplayName('999000999@lid'), 'Biz Name');
});

test('chatDisplayName: stored chat name is the fallback before the phone number', (t) => {
  const { store } = tempStore(t);
  store.upsertChat({ jid: LID, name: 'Seeded name', latestTs: 1 });
  store.upsertContact({ jid: LID }); // contact exists, no names
  assert.equal(store.chatDisplayName(LID), 'Seeded name');
  // No contact at all -> phone number from the JID.
  assert.equal(store.chatDisplayName('6591234567@s.whatsapp.net'), '+6591234567');
  // LID with a mapping but no names -> phone number via the mapping.
  store.upsertContact({ jid: '111222333@lid', namePush: null, pn: '6599998888' });
  store.upsertChat({ jid: '111222333@lid', latestTs: 1 });
  assert.equal(store.chatDisplayName('111222333@lid'), '+6599998888');
});

test('chatDisplayName: groups keep their subject', (t) => {
  const { store } = tempStore(t);
  const GROUP = '120363403058128824@g.us';
  store.upsertChat({ jid: GROUP, name: 'Work group', isGroup: 1, latestTs: 1 });
  assert.equal(store.chatDisplayName(GROUP), 'Work group');
  store.upsertChat({ jid: '120363999999999@g.us', isGroup: 1, latestTs: 1 });
  assert.equal(store.chatDisplayName('120363999999999@g.us'), '120363999999999@g.us');
});

test('resolveContactRecord: merges the LID/PN pair in both directions', (t) => {
  const { store } = tempStore(t);
  // LID row carries the push name; the phone saved the name on the PN row.
  store.upsertContact({ jid: LID, namePush: 'Alfred goh', pn: PN_DIGITS });
  store.upsertContact({ jid: PN, nameSaved: 'Alfred ManaDr' });
  const fromLid = store.resolveContactRecord(LID);
  assert.equal(fromLid.name_saved, 'Alfred ManaDr');
  assert.equal(fromLid.name_push, 'Alfred goh');
  const fromPn = store.resolveContactRecord(PN);
  assert.equal(fromPn.name_saved, 'Alfred ManaDr');
  assert.equal(fromPn.name_push, 'Alfred goh');
  // Bare phone number resolves too.
  const fromDigits = store.resolveContactRecord(PN_DIGITS);
  assert.equal(fromDigits.name_saved, 'Alfred ManaDr');
  // No pair -> the row as-is.
  store.upsertContact({ jid: '999888777@lid', namePush: 'Solo' });
  const solo = store.resolveContactRecord('999888777@lid');
  assert.equal(solo.name_push, 'Solo');
  assert.equal(solo.name_saved, null);
});

test('backfill: refreshes placeholders and aligns saved names; leaves the rest', (t) => {
  const { store } = tempStore(t);
  // A: phone-shaped placeholder, contact now has a push name -> refreshed.
  store.upsertChat({ jid: '111000111@lid', name: '+6590001111', latestTs: 1 });
  store.upsertContact({ jid: '111000111@lid', namePush: 'Real Name', pn: '6590001111' });
  // B: stored name stale, contact has a SAVED name -> aligned to saved.
  store.upsertChat({ jid: '222000222@lid', name: 'Stale name', latestTs: 2 });
  store.upsertContact({ jid: '222000222@lid', nameSaved: 'Saved Name', pn: '6590002222' });
  // C: phone-shaped name, contact has NO names -> stays (fallback still best).
  store.upsertChat({ jid: '333000333@lid', name: '+6590003333', latestTs: 3 });
  store.upsertContact({ jid: '333000333@lid', pn: '6590003333' });
  // D: non-phone stale name, contact has only a push name -> left as-is
  //    (alignment is for saved names; display already prefers push).
  store.upsertChat({ jid: '444000444@lid', name: 'Old seed name', latestTs: 4 });
  store.upsertContact({ jid: '444000444@lid', namePush: 'Pushy Name', pn: '6590004444' });
  // E: group — never touched.
  store.upsertChat({ jid: '120363111111111@g.us', name: '+6590005555', isGroup: 1, latestTs: 5 });

  const bf = store.backfill();
  assert.equal(store.getChat('111000111@lid').name, 'Real Name');
  assert.equal(store.getChat('222000222@lid').name, 'Saved Name');
  assert.equal(store.getChat('333000333@lid').name, '+6590003333');
  assert.equal(store.getChat('444000444@lid').name, 'Old seed name');
  assert.equal(store.getChat('120363111111111@g.us').name, '+6590005555');
  // Idempotent: a second pass changes nothing.
  const bf2 = store.backfill();
  assert.equal(bf2.savedAligned, 0);
  assert.equal(store.getChat('111000111@lid').name, 'Real Name');
  assert.equal(store.getChat('222000222@lid').name, 'Saved Name');
  // Aligned names are searchable.
  assert.deepEqual(
    store.listChats({ query: 'saved name', limit: 5 }).map((c) => c.jid),
    ['222000222@lid']
  );
});
