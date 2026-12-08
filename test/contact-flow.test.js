// Contacts by a Diffie-Hellman exchange, end to end: two clients through a relay (the fake relay in
// test/fake-relay.js, or a real one that serves protocol 3.2 when CHESSFAX_TEST_RELAY names it).
// Never staging or production: CHESSFAX_TEST_RELAY is for a relay on this machine.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as commands from "../src/commands.js";
import { loadSeats } from "../src/seats.js";
import { relayClient } from "../src/relay.js";
import { inviteId } from "../src/contact.js";
import { startFakeRelay } from "./fake-relay.js";

const vectors = JSON.parse(readFileSync(new URL("../protocol/vectors/contacts-v3.2.json", import.meta.url), "utf8"));
const OFF_CURVE = vectors.keys.find((k) => k.name === "off_curve").contactKey;

const dir = mkdtempSync(join(tmpdir(), "chessfax-contact-"));
const REAL = process.env.CHESSFAX_TEST_RELAY;
let relay;
const printed = [];

before(async () => {
  relay = REAL ? { base: REAL, requests: [], close: async () => {} } : await startFakeRelay();
});
after(() => relay.close());

function client(name) {
  const lines = [];
  const ctx = commands.context({
    seatsPath: join(dir, name, "seats.json"),
    relay: relay.base,
    out: (line) => {
      lines.push(line);
      printed.push(line);
    },
  });
  return { ctx, lines, last: () => lines.at(-1), seats: () => loadSeats(ctx.seatsPath) };
}

/** Two clients in a started Game by Invite Code: [alice, bob], each with Game "1". */
async function startedGame(a, b) {
  const { inviteCode } = await commands.newGame(a.ctx, { side: "white", days: 3 });
  await commands.redeem(b.ctx, { code: inviteCode });
}

test("two Seats offer, derive one secret, delete their keys, and the Relay forgets both keys", async () => {
  const a = client("ada");
  const b = client("ben");
  await startedGame(a, b);

  await commands.offerContact(a.ctx, { name: "1" });
  assert.match(a.last(), /Contact offered/);
  assert.equal(a.seats().contacts, undefined, "one Seat alone makes no Contact");
  assert.match(a.seats().games[0].contactOffer.privateKey, /^[0-9a-f]{64}$/);

  await commands.offerContact(b.ctx, { name: "1" });
  assert.match(b.last(), /^Contact c1 made from Game 1/);
  await commands.contacts(a.ctx);
  assert.match(a.lines.join("\n"), /Contact c1 made from Game 1/);

  const [contactA] = a.seats().contacts;
  const [contactB] = b.seats().contacts;
  assert.match(contactA.secret, /^[0-9a-f]{64}$/);
  assert.equal(contactA.secret, contactB.secret);
  assert.equal(contactA.n, 1);
  for (const { seats } of [a, b]) {
    const [game] = seats().games;
    assert.equal(game.contactSettled, true);
    assert.equal(game.contactOffer, undefined, "the private key is deleted with the Contact");
    assert.equal(game.theirKey, undefined);
  }

  await commands.show(b.ctx, { name: "1" });
  const { seatSecret, gameId } = a.seats().games[0];
  const read = await relayClient(relay.base).sync([{ gameId, seatSecret, since: 0 }]);
  const offers = read.results[0].game.entries.filter((e) => e.kind === "contactOffer");
  assert.equal(offers.length, 2);
  for (const e of offers) assert.deepEqual([e.contactKey, e.contactForgotten], [undefined, true]);

  await assert.rejects(commands.offerContact(a.ctx, { name: "1" }), /Contact offers are over/);
});

test("the order of the offers does not matter: the second Seat to offer holds the first's key already", async () => {
  const a = client("cleo");
  const b = client("dev");
  await startedGame(a, b);
  await commands.offerContact(b.ctx, { name: "1" });
  await commands.contacts(a.ctx);
  assert.match(a.lines.join("\n"), /the other player offered a Contact/);
  assert.equal(a.seats().games[0].theirKey.length, 87, "saved on first reading, before this Seat has offered");
  await commands.offerContact(a.ctx, { name: "1" });
  await commands.contacts(b.ctx);
  assert.equal(a.seats().contacts[0].secret, b.seats().contacts[0].secret);
});

test("a Contact Invite: opened at id(n), found by the other phone, redeemed only on its yes, and n moves on both", async () => {
  const a = client("eve");
  const b = client("finn");
  await startedGame(a, b);
  await commands.offerContact(a.ctx, { name: "1" });
  await commands.offerContact(b.ctx, { name: "1" });
  await commands.contacts(a.ctx);
  const { secret } = a.seats().contacts[0];

  await commands.contacts(b.ctx);
  assert.match(b.last(), /^c1  no invite open/);
  await commands.inviteContact(a.ctx, { name: "c1", side: "black", days: 1 });
  assert.equal(a.seats().contacts[0].invite.n, 1);
  await commands.contacts(a.ctx);
  assert.match(a.last(), /^c1  your invite is open/);

  await commands.contacts(b.ctx);
  assert.match(b.last(), /^c1  invites you: you play white, 1 day per Move/);
  assert.equal(b.seats().games.length, 1, "finding an invite starts no Game");
  assert.equal(b.seats().contacts[0].n, 1);
  await commands.acceptContactInvite(b.ctx, { name: "c1" });
  assert.equal(b.last(), "Game 2 with c1: you play white.");
  assert.deepEqual([b.seats().contacts[0].n, b.seats().contacts[0].invite], [2, undefined]);
  assert.equal(b.seats().games[1].fromContact, true);

  await commands.contacts(a.ctx);
  assert.match(a.last(), /^c1  your invite was accepted: Game 2, you play black/);
  assert.deepEqual([a.seats().contacts[0].n, a.seats().contacts[0].invite], [2, undefined]);

  await commands.act(b.ctx, { name: "2", action: "move", text: "e4" });
  await commands.act(a.ctx, { name: "2", action: "move", text: "e5" });
  await assert.rejects(commands.offerContact(a.ctx, { name: "2" }), /already hold that Contact/);

  await commands.contacts(b.ctx);
  assert.match(b.last(), /^c1  no invite open/);
  assert.notEqual(inviteId(secret, 1), inviteId(secret, 2));
  const urls = [...relay.requests.map((r) => r.url)];
  for (const url of urls) assert.doesNotMatch(url, /\?|[0-9a-f]{32}/, `no id in the path ${url}`);
});

test("a key that fails the phone's check ends the Contact with no word, and deletes this Seat's private key", async () => {
  const a = client("gus");
  const b = client("hana");
  await startedGame(a, b);
  await commands.offerContact(a.ctx, { name: "1" });
  const bob = b.seats().games[0];
  const read = await relayClient(relay.base).sync([{ gameId: bob.gameId, seatSecret: bob.seatSecret, since: 0 }]);
  const { latestSeq, latestPly, v } = read.results[0].game;
  const { hash } = read.results[0].game.entries.at(-1);
  await relayClient(relay.base).append({
    gameId: bob.gameId, seatSecret: bob.seatSecret, entry: { v, seq: latestSeq + 1, ply: latestPly, kind: "contactOffer", contactKey: OFF_CURVE, hash },
  });
  const before = a.lines.length;
  await commands.contacts(a.ctx);
  assert.equal(a.seats().contacts, undefined);
  assert.deepEqual(a.lines.slice(before), ["No Contacts."]);
  const [game] = a.seats().games;
  assert.deepEqual([game.contactSettled, game.contactOffer, game.theirKey], [true, undefined, undefined]);
});

test("a Relay that serves 3.1 answers 400: the key pair is deleted and the offer counts as not sent", { skip: REAL !== undefined }, async () => {
  const a = client("ivy");
  const b = client("jon");
  await startedGame(a, b);
  relay.refuseNext("POST /v3/events", 400, "bad_request");
  await assert.rejects(commands.offerContact(a.ctx, { name: "1" }), /takes no Contact keys.*No offer was sent/);
  assert.equal(a.seats().games[0].contactOffer, undefined);
  await commands.offerContact(a.ctx, { name: "1" });
  assert.match(a.last(), /Contact offered/);
});

test("an invite opened after a failed request keeps its seat secret; deleting the Contact cancels the open invite", { skip: REAL !== undefined }, async () => {
  const a = client("kai");
  const b = client("lena");
  await startedGame(a, b);
  await commands.offerContact(a.ctx, { name: "1" });
  await commands.offerContact(b.ctx, { name: "1" });
  await commands.contacts(a.ctx);

  relay.refuseNext("POST /v3/contact-invites/open", 503, "unavailable");
  await assert.rejects(commands.inviteContact(a.ctx, { name: "c1" }));
  const { seatSecret } = a.seats().contacts[0].invite;
  await commands.inviteContact(a.ctx, { name: "c1" });
  assert.equal(a.seats().contacts[0].invite.seatSecret, seatSecret, "the retry takes the same Seat");

  await commands.deleteContact(a.ctx, { name: "c1" });
  assert.deepEqual(a.seats().contacts, []);
  await commands.contacts(b.ctx);
  assert.match(b.last(), /^c1  no invite open/);
});

test("no command prints a contact secret, a private key or a seat secret", () => {
  const text = printed.join("\n");
  for (const name of ["ada", "ben", "cleo", "dev", "eve", "finn", "gus", "hana", "ivy", "jon", "kai", "lena"]) {
    let seats;
    try {
      seats = loadSeats(join(dir, name, "seats.json"));
    } catch {
      continue;
    }
    for (const g of seats.games) assert.ok(!text.includes(g.seatSecret));
    for (const c of seats.contacts ?? []) assert.ok(!text.includes(c.secret));
  }
  assert.doesNotMatch(text, /[0-9a-f]{64}/);
});
