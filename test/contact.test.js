// src/contact.js against protocol/vectors/contacts-v3.2.json: every derivation in both directions, every
// key's Relay and phone verdicts, and fresh key pairs of our own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  makeKeyPair, decodeContactKey, checkContactKey, sharedZ, hkdfInfo, deriveSecret, inviteId, theirOffer, onRead,
} from "../src/contact.js";

const vectors = JSON.parse(readFileSync(new URL("../protocol/vectors/contacts-v3.2.json", import.meta.url), "utf8"));

for (const pair of vectors.derivation) {
  test(`${pair.name}: both Seats derive the vector's z, info, secret and ids`, () => {
    for (const [mine, theirs] of [[pair.white, pair.black], [pair.black, pair.white]]) {
      assert.equal(sharedZ(mine.privateKey, mine.contactKey, theirs.contactKey).toString("hex"), pair.z);
      assert.equal(hkdfInfo(mine.contactKey, theirs.contactKey), pair.info);
      const secret = deriveSecret(mine.privateKey, mine.contactKey, theirs.contactKey);
      assert.equal(secret, pair.secret);
      for (const { n, id } of pair.ids) assert.equal(inviteId(secret, n), id);
    }
  });
}

test("every contactKey of the vectors gets the Relay's form verdict and the phone's check", () => {
  for (const { name, contactKey, relay, phone } of vectors.keys) {
    assert.equal(decodeContactKey(contactKey) !== null, relay === "accept", `${name}: the form check`);
    assert.equal(checkContactKey(contactKey), phone === "accept", `${name}: the phone's check`);
  }
});

test("a phone refuses its own key, a trailing newline, and a non-string", () => {
  const { contactKey } = vectors.keys[0];
  assert.equal(checkContactKey(contactKey, contactKey), false);
  assert.equal(checkContactKey(`${contactKey}\n`), false);
  assert.equal(checkContactKey(null), false);
});

test("fresh key pairs make 87-character keys that pass the check, and both Seats derive one secret", () => {
  for (let i = 0; i < 50; i++) {
    const a = makeKeyPair();
    const b = makeKeyPair();
    for (const { contactKey, privateKey } of [a, b]) {
      assert.equal(contactKey.length, 87);
      assert.equal(contactKey[0], "B");
      assert.equal(privateKey.length, 64);
      assert.ok(checkContactKey(contactKey));
    }
    assert.equal(deriveSecret(a.privateKey, a.contactKey, b.contactKey), deriveSecret(b.privateKey, b.contactKey, a.contactKey));
  }
});

test("a key that fails the check ends the Game's Contact and deletes the private key; a good one is saved", () => {
  const mine = makeKeyPair();
  const theirs = makeKeyPair();
  const offerEntry = (extra) => [{ kind: "contactOffer", side: "black", ...extra }];
  const bad = onRead({ contactOffer: mine }, theirOffer(offerEntry({ contactKey: vectors.keys.find((k) => k.name === "off_curve").contactKey }), "white"));
  assert.deepEqual(bad, { patch: { contactSettled: true, contactOffer: undefined, theirKey: undefined }, secret: null });
  const forgotten = onRead({ contactOffer: mine }, theirOffer(offerEntry({ contactForgotten: true }), "white"));
  assert.equal(forgotten.patch.contactSettled, true);
  const half = onRead({ contactOffer: mine }, theirOffer(offerEntry({ contact: "x".repeat(43) }), "white"));
  assert.equal(half.patch.contactSettled, true);
  assert.equal(onRead({ contactOffer: mine }, theirOffer([], "white")).secret, null);

  const early = onRead({}, theirOffer(offerEntry({ contactKey: theirs.contactKey }), "white"));
  assert.deepEqual(early, { patch: { theirKey: theirs.contactKey }, secret: null });
  const both = onRead({ contactOffer: mine }, theirOffer(offerEntry({ contactKey: theirs.contactKey }), "white"));
  assert.equal(both.secret, deriveSecret(mine.privateKey, mine.contactKey, theirs.contactKey));
  assert.equal(both.patch.contactOffer, undefined);
  assert.equal(onRead({ contactSettled: true }, theirOffer(offerEntry({ contactKey: theirs.contactKey }), "white")).secret, null);
});

test("a saved key survives a read that shows the other offer forgotten or without a key", () => {
  const theirs = makeKeyPair();
  for (const extra of [{ contactForgotten: true }, { contact: "x".repeat(43) }]) {
    const read = theirOffer([{ kind: "contactOffer", side: "black", ...extra }], "white");
    assert.deepEqual(onRead({ theirKey: theirs.contactKey }, read), { patch: {}, secret: null });
  }
});
