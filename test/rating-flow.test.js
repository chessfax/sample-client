// Rated Games end to end (protocol.md "v3.4"): clients carry their rating notes through Find an opponent
// Games on the fake relay, with a clock both share. Overlapping Games, settles, a renewal, a key
// rotation, lost answers, an overdue note, a lost note, and the 3.2 flow with no note.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as commands from "../src/commands.js";
import { loadSeats } from "../src/seats.js";
import { readNote } from "../src/rating.js";
import { startFakeRelay } from "./fake-relay.js";

const DAY_MS = 86_400_000;
const dir = mkdtempSync(join(tmpdir(), "chessfax-rating-"));
let clock = Date.parse("2026-12-14T12:00:00Z");
const now = () => clock;
const relays = [];
const printed = [];
const secrets = new Set();
after(() => Promise.all(relays.map((r) => r.close())));

async function relayFor(options = {}) {
  const relay = await startFakeRelay({ now, ...options });
  relays.push(relay);
  return relay;
}

/**
 * A client on [relay]. Its fetch keeps every note and token an answer carries, to check that none is ever
 * printed, and loses the answer of the next request to a path in `lose` after the relay has taken it.
 */
function client(relay, name) {
  const lines = [];
  const lose = new Set();
  const fetchImpl = async (url, init) => {
    const res = await fetch(url, init);
    const text = await res.text();
    try {
      const body = JSON.parse(text);
      for (const value of [body.note, body.token, body.seatSecret]) if (typeof value === "string") secrets.add(value);
    } catch {}
    const path = new URL(url).pathname;
    if (lose.delete(path)) throw new TypeError("fetch failed");
    return new Response(text, { status: res.status, headers: res.headers });
  };
  const ctx = commands.context({
    seatsPath: join(dir, name, "seats.json"), relay: relay.base, fetchImpl, now,
    out: (line) => {
      lines.push(line);
      printed.push(line);
    },
  });
  ctx.matchPollMs = 10;
  const seats = () => loadSeats(ctx.seatsPath);
  return { ctx, lines, lose, seats, note: () => readNote(seats().rating.note), text: () => lines.join("\n") };
}

/** Both clients find an opponent at [days] and are paired with each other: [white, black] with their Game names. */
async function pairUp(a, b, days) {
  const [ga, gb] = await Promise.all([commands.find(a.ctx, { days }), commands.find(b.ctx, { days })]);
  assert.equal(ga.gameId, gb.gameId);
  return ga.side === "white" ? [{ ...a, game: ga.name }, { ...b, game: gb.name }] : [{ ...b, game: gb.name }, { ...a, game: ga.name }];
}
const act = (who, action, text) => commands.act(who.ctx, { name: who.game, action, text });

test("two clients play overlapping rated Games, settle each, renew, and carry their notes across a key rotation", async () => {
  const relay = await relayFor();
  const a = client(relay, "ada");
  const b = client(relay, "bea");

  const [w1, b1] = await pairUp(a, b, 1);
  for (const who of [a, b]) {
    assert.match(who.text(), /^Rated Game\. Your opponent: 1500\? \(deviation 350, 0 rated Games, conduct 0\)\.$/m);
    assert.equal(who.note().open.length, 1, "the Ticket's token is on the note");
    assert.equal(who.seats().games[0].token, who.note().open[0]);
  }
  const [w2, b2] = await pairUp(a, b, 3);
  assert.equal(a.note().open.length, 2, "two Games open at once on one note");
  assert.equal(a.seats().games[1].rating.white.open, 2);

  await act(w1, "move", "e4");
  await act(b1, "resign");
  assert.equal(b1.note().games, 1, "the resigning Seat settled at once");
  assert.ok(b1.note().rating < 150000);
  assert.match(b1.text(), new RegExp(`counted Game ${b1.game} \\(a loss\\)`));
  assert.equal(w1.note().games, 0, "the winner has not read the Game yet");

  await commands.games(w1.ctx);
  assert.equal(w1.note().games, 1);
  assert.ok(w1.note().rating > 150000);
  assert.equal(w1.note().open.length, 1);
  assert.deepEqual(w1.seats().games.find((g) => g.name === w1.game).settled, { outcome: "rated", score: 2, conduct: 0 });

  await act(w2, "move", "d4");
  await act(b2, "move", "d5");
  await act(b2, "offer-draw");
  relay.refuseNext("POST /v3/note/settle", 503, "unavailable");
  await act(w2, "accept-draw");
  assert.match(w2.text(), /Rating note: 503 unavailable\. It is sent again with your next command\./);
  assert.equal(w2.seats().rating.pending.request, "settle", "the settle stays written");
  relay.refuseNext("POST /v3/note/settle", 503, "unavailable");
  const before = w2.note();
  await commands.rating(w2.ctx);
  assert.match(w2.text(), new RegExp(`^Rating ${Math.floor(before.rating / 100 + 0.5)}\\? \\(deviation \\d+, 1 rated Game, conduct 0\\)\\.$`, "m"));
  assert.match(w2.text(), new RegExp(`^Game ${w2.game} has ended\\. Your rating does not count it yet\\.$`, "m"));
  await commands.rating(w2.ctx);
  assert.equal(w2.note().games, 2);
  assert.equal(w2.note().open.length, 0);
  await commands.show(b2.ctx, { name: b2.game });
  assert.equal(b2.note().games, 2);
  assert.match(b2.text(), /^Rated: white 1500\? \(deviation 350, 0 rated Games, conduct 0\), black 1500\? /m, "each side as its note showed at its Ticket");

  clock += 91 * DAY_MS;
  const day = readNote(a.seats().rating.note).day;
  await commands.rating(a.ctx);
  assert.match(a.text(), /Your rating note is renewed\./);
  assert.notEqual(a.note().day, day);
  assert.deepEqual([a.note().games, a.note().kid], [2, 1]);

  await relay.rotateNoteKey();
  const [w3, b3] = await pairUp(a, b, 7);
  assert.equal(w3.note().kid, 2, "the next note is under the new key, verified with a fresh read of the keys");
  await act(w3, "move", "Nf3");
  relay.closeByTime(w3.seats().games.find((g) => g.name === w3.game).gameId);
  await commands.games(b3.ctx);
  assert.equal(b3.note().conduct, 1, "black ran out without having been sent White's Move: a conduct point");
  assert.match(b3.text(), /a loss, with a conduct point/);
  await commands.games(w3.ctx);
  assert.deepEqual([w3.note().games, w3.note().conduct], [3, 0]);

  await commands.rating(a.ctx);
  assert.match(a.lines.at(-1), /^\d{4}-\d{2}-\d{2} {2}\d+\?? after Game \d \(a (win|loss)/);
});

test("a lost answer is sent again: a hung-up Ticket and a lost settle each get the stored answer", async () => {
  const relay = await relayFor();
  const a = client(relay, "cy");
  const b = client(relay, "di");

  relay.hangUpNextMatch();
  await assert.rejects(commands.find(a.ctx, { days: 1, wait: false }), /could not reach the relay/);
  const pending = a.seats().rating.pending;
  assert.deepEqual([pending.request, pending.note], ["match", "new"]);
  await commands.find(b.ctx, { days: 1, wait: false });
  assert.equal(b.seats().games.length, 1, "the hung-up Ticket was opened and paired");
  const game = await commands.find(a.ctx, { days: 1 });
  assert.equal(a.seats().rating.pending, null);
  assert.deepEqual(a.note().open, [game.token], "one Ticket, one token");
  assert.match(a.text(), /Rated Game/);

  const [white, black] = game.side === "white" ? [{ ...a, game: "1" }, { ...b, game: "1" }] : [{ ...b, game: "1" }, { ...a, game: "1" }];
  await act(white, "move", "e4");
  black.lose.add("/v3/note/settle");
  await act(black, "resign");
  assert.match(black.text(), /Rating note: could not reach the relay/);
  const lost = black.seats().rating;
  assert.equal(lost.pending.request, "settle");
  await commands.rating(black.ctx);
  assert.equal(black.note().games, 1, "the resent settle got the stored answer");
  assert.equal(black.seats().rating.history.filter((h) => h.settled).length, 1);
});

test("an overdue note is settled before its Ticket, and a cancelled Ticket is settled unrated", async () => {
  const relay = await relayFor();
  const [white, black] = await pairUp(client(relay, "ed"), client(relay, "flo"), 3);
  await act(white, "move", "e4");
  await act(black, "resign");

  clock += 31 * DAY_MS;
  await commands.find(white.ctx, { days: 3, wait: false });
  assert.match(white.text(), /counted Game 1 \(a win\)/, "note_overdue, then one settle, then the Ticket");
  assert.equal(white.note().games, 1);
  assert.equal(white.note().open.length, 1);
  await commands.cancelFind(white.ctx);
  assert.match(white.lines.at(-1), /counted a Ticket that ended unpaired \(unrated\)/);
  assert.equal(white.note().open.length, 0);
  assert.equal(white.note().games, 1);
});

test("a lost note starts over at 1500: a note restored from a backup is spent, a key taken out gives bad_note", async () => {
  const relay = await relayFor();
  const a = client(relay, "gil");
  const b = client(relay, "hu");
  const [white, black] = await pairUp(a, b, 1);
  copyFileSync(white.ctx.seatsPath, join(dir, "backup.json"));
  await act(white, "move", "e4");
  await act(black, "resign");
  await commands.games(white.ctx);
  assert.equal(white.note().games, 1);

  copyFileSync(join(dir, "backup.json"), white.ctx.seatsPath);
  await commands.find(white.ctx, { days: 3, wait: false });
  assert.match(white.text(), /Your rating note was refused \(note_spent\)\. Your rating starts again at 1500/);
  assert.deepEqual([white.note().rating, white.note().games, white.note().open.length], [150000, 0, 1]);
  await commands.cancelFind(white.ctx);

  await relay.revokeNoteKey(black.note().kid);
  await commands.find(black.ctx, { days: 7, wait: false });
  assert.match(black.text(), /Your rating note was refused \(bad_note\)/);
  assert.deepEqual([black.note().rating, black.note().games], [150000, 0]);
  await commands.cancelFind(black.ctx);
  await commands.rating(black.ctx);
  assert.match(black.text(), /note refused \(bad_note\): started again at 1500/);

  relay.refuseNext("POST /v3/match", 409, "note_full");
  const note = black.seats().rating.note;
  await assert.rejects(commands.find(black.ctx, { days: 7, wait: false }), /holds 5 open Games/);
  assert.equal(black.seats().rating.note, note, "a refused Ticket does not use the note");
  assert.equal(black.seats().rating.pending, null);
});

test("the 3.2 flow: --unrated sends no note, an unrated opponent leaves the Game unrated, and a 3.2 relay answers none", async () => {
  const relay = await relayFor();
  const ike = client(relay, "ike");
  const jo = client(relay, "jo");
  await Promise.all([commands.find(ike.ctx, { days: 1, rated: false }), commands.find(jo.ctx, { days: 1, rated: false })]);
  for (const who of [ike, jo]) {
    assert.equal(who.seats().rating, undefined, "no note is ever asked for");
    assert.equal(who.seats().games[0].token, undefined);
    assert.equal(who.seats().games[0].rating, undefined);
  }

  const rated = client(relay, "kai");
  const plain = client(relay, "lu");
  const [g] = await Promise.all([commands.find(rated.ctx, { days: 3 }), commands.find(plain.ctx, { days: 3, rated: false })]);
  assert.match(rated.text(), /^Unrated Game: your opponent's Ticket had no rating note\.$/m);
  const [white, black] = g.side === "white" ? [{ ...rated, game: "1" }, { ...plain, game: "1" }] : [{ ...plain, game: "1" }, { ...rated, game: "1" }];
  await act(white, "move", "e4");
  await act(black, "resign");
  await commands.games(rated.ctx);
  assert.match(rated.text(), /counted Game 1 \(unrated\)/);
  assert.deepEqual([rated.note().games, rated.note().rating, rated.note().open.length], [0, 150000, 0]);

  const old = await relayFor({ ratings: false });
  const c = client(old, "mo");
  const d = client(old, "ny");
  await Promise.all([commands.find(c.ctx, { days: 1 }), commands.find(d.ctx, { days: 1 })]);
  for (const who of [c, d]) {
    assert.match(who.text(), /The relay answered without a rating note: this Ticket is unrated\./);
    assert.deepEqual([who.seats().rating.note, who.seats().rating.pending], [null, null]);
    assert.equal(who.seats().games[0].rating, undefined);
  }
});

test("no note, token or seat secret is ever printed", () => {
  assert.ok(secrets.size > 20);
  for (const line of printed) for (const secret of secrets) assert.ok(!line.includes(secret), `printed: ${line}`);
});
