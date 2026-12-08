// Contacts by a Diffie-Hellman exchange (protocol.md "v3.2"). Two phones that have played once set up a
// shared secret the Relay cannot compute, then use it to find each other's Contact Invites.
//
// The data this file works on, all kept in the Seats file, none ever printed:
//
//   Game record, the fields a Contact adds to it:
//     contactOffer   { privateKey, contactKey }  This Seat's key pair for this offer: the private key as 64
//                    hex characters, the public key as a Contact key. Written before the offer is sent.
//     theirKey       The other Seat's Contact key, saved when it was first read and checked, since the
//                    Relay forgets it.
//     contactSettled true once nothing more can come of this Game's offers: a Contact was made, or the
//                    other key failed its check or was forgotten before it was read.
//     fromContact    true for a Game that a Contact Invite started: it sends no offer.
//
//   Contact record, in `seats.contacts`:
//     { name, relay, secret, n, invite? }
//     secret   the contact secret, 64 hex characters.
//     n        the counter: the next Contact Invite is at inviteId(secret, n).
//     invite   a Contact Invite this phone has opened or is redeeming, kept until its Game is saved:
//              { role: "open" | "redeem", n, seatSecret, side?, timeControl?, gameId? }.
//
// Nothing here talks to the Relay or the disk. src/commands.js does, in the order the protocol asks.

import { createECDH, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";

// NIST P-256 (secp256r1): y^2 = x^3 - 3x + b over the prime field of p.
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

const KEY_LENGTH = 87;
const INFO_PREFIX = "chessfax-contact-3.2";

const bigOf = (bytes) => BigInt(`0x${bytes.toString("hex")}`);

/**
 * A Contact key as bytes: 65 of them, `0x04` then X and Y, each 32 big-endian bytes, written as unpadded
 * base64url (87 characters). Returns { x, y } as 32-byte Buffers, or null for anything the Relay's form
 * check refuses. A string with a trailing newline fails the length, and JS's `$` does not match before one.
 */
export function decodeContactKey(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.length !== 65 || bytes[0] !== 0x04 || bytes.toString("base64url") !== text) return null;
  return { x: bytes.subarray(1, 33), y: bytes.subarray(33) };
}

export const encodeContactKey = (x, y) => Buffer.concat([Buffer.from([0x04]), x, y]).toString("base64url");

/**
 * Whether a phone accepts [text] as the other Seat's Contact key: the form above, X and Y below p, the
 * point on the curve, and not [ownKey]. A key that fails is dropped without a word to the player.
 */
export function checkContactKey(text, ownKey = null) {
  const key = decodeContactKey(text);
  if (key === null || text === ownKey) return false;
  const x = bigOf(key.x);
  const y = bigOf(key.y);
  if (x >= P || y >= P) return false;
  return (y * y) % P === (((x * x * x - 3n * x + B) % P) + P) % P;
}

/** A fresh key pair for one offer: { privateKey: 64 hex, contactKey }. Never reuse it for anything else. */
export function makeKeyPair() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const point = ecdh.getPublicKey(); // uncompressed: 0x04, X, Y
  return {
    privateKey: ecdh.getPrivateKey().toString("hex").padStart(64, "0"),
    contactKey: encodeContactKey(point.subarray(1, 33), point.subarray(33)),
  };
}

const jwkOf = (key, privateKey) => {
  const { x, y } = decodeContactKey(key);
  const jwk = { kty: "EC", crv: "P-256", x: x.toString("base64url"), y: y.toString("base64url") };
  if (privateKey !== undefined) jwk.d = Buffer.from(privateKey, "hex").toString("base64url");
  return jwk;
};

/** `z`: the X coordinate of (own private key x other public key), always 32 bytes, a leading zero kept. */
export function sharedZ(privateKey, ownKey, otherKey) {
  return diffieHellman({
    privateKey: createPrivateKey({ key: jwkOf(ownKey, privateKey), format: "jwk" }),
    publicKey: createPublicKey({ key: jwkOf(otherKey), format: "jwk" }),
  });
}

/** The HKDF `info`: the prefix, then the two Contact keys, the lower first, compared as ASCII strings. */
export function hkdfInfo(keyA, keyB) {
  const [low, high] = keyA < keyB ? [keyA, keyB] : [keyB, keyA];
  return `${INFO_PREFIX}.${low}.${high}`;
}

/**
 * The contact secret, 64 hex characters: HKDF-SHA256 over `z`, with no salt (HKDF's default of 32 zero
 * bytes) and the `info` above, 32 bytes out. Both Seats get the same one.
 */
export function deriveSecret(privateKey, ownKey, otherKey) {
  const z = sharedZ(privateKey, ownKey, otherKey);
  return Buffer.from(hkdfSync("sha256", z, Buffer.alloc(0), hkdfInfo(ownKey, otherKey), 32)).toString("hex");
}

/** The id of the Contact Invite for counter [n]: hex of HMAC-SHA256(key = the secret's 32 bytes, message = decimal n). */
export const inviteId = (secret, n) => createHmac("sha256", Buffer.from(secret, "hex")).update(String(n)).digest("hex");

/**
 * What a read of a Game shows of the other Seat's offer: { key } with its Contact key, { forgotten: true }
 * once the Relay has blanked it, { none: true } for an offer with no Contact key (v2's `contact` half,
 * which a v3.2 phone makes no Contact from), or null when the other Seat has not offered.
 */
export function theirOffer(entries, mySide) {
  const entry = entries.find((e) => e.kind === "contactOffer" && e.side !== mySide);
  if (!entry) return null;
  if (typeof entry.contactKey === "string") return { key: entry.contactKey };
  return entry.contactForgotten === true ? { forgotten: true } : { none: true };
}

/**
 * What a phone does on reading the other Seat's offer, as the changes to make to the Game record, in one
 * save: `{ patch, secret }`. [game] is the record, [seen] what theirOffer returned. `patch` has `undefined`
 * for a field to delete. `secret` is the new Contact's secret, when both keys are now held.
 *
 * The key is saved at once, whether or not this Seat has offered. A key that fails its check ends the
 * Game's Contact, and this Seat's own private key goes with it: no other key will come. Once a key is
 * saved, the Relay forgetting it (or never having had one to show) changes nothing: the saved key is all
 * this Seat needs, so only a Game with no saved key ends on a read with no key.
 */
export function onRead(game, seen) {
  if (game.contactSettled || seen === null) return { patch: {}, secret: null };
  if (seen.key === undefined && game.theirKey !== undefined) return { patch: {}, secret: null };
  const ended = { contactSettled: true, contactOffer: undefined, theirKey: undefined };
  if (seen.key === undefined || !checkContactKey(seen.key, game.contactOffer?.contactKey)) return { patch: ended, secret: null };
  if (!game.contactOffer && game.theirKey === seen.key) return { patch: {}, secret: null };
  return derive({ ...game, theirKey: seen.key });
}

/**
 * Once the Game holds both this Seat's private key and the other's saved key: the Contact's secret, and
 * the patch that saves the key if it is new and, when both are held, deletes both.
 */
export function derive(game) {
  if (!game.contactOffer || !game.theirKey) return { patch: { theirKey: game.theirKey }, secret: null };
  const { privateKey, contactKey } = game.contactOffer;
  const secret = deriveSecret(privateKey, contactKey, game.theirKey);
  return { patch: { contactSettled: true, contactOffer: undefined, theirKey: undefined }, secret };
}
