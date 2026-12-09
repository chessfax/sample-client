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
import { b64u, decode, sign, unb64u } from "../protocol/rating/note.js";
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
 * `gate(path)` holds its next request to [path] before it reaches the relay, until `release()`;
 * `rewrite.set(path, f)` passes the next answer's body from [path] through f (sync or async); `asked(path)`
 * counts the requests sent to [path]. Two clients with the same
 * [name] share one Seats file, as two commands of one phone run at once.
 */
function client(relay, name) {
  const lines = [];
  const lose = new Set();
  const gates = new Map();
  const rewrite = new Map();
  const counts = new Map();
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    counts.set(path, (counts.get(path) ?? 0) + 1);
    const held = gates.get(path);
    if (held) {
      gates.delete(path);
      held.reach();
      await held.released;
    }
    const res = await fetch(url, init);
    let text = await res.text();
    const change = rewrite.get(path);
    if (change) {
      rewrite.delete(path);
      text = JSON.stringify(await change(JSON.parse(text)));
    }
    try {
      const body = JSON.parse(text);
      for (const value of [body.note, body.token, body.seatSecret]) if (typeof value === "string") secrets.add(value);
    } catch {}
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
  const gate = (path) => {
    let reach, release;
    const reached = new Promise((resolve) => (reach = resolve));
    const released = new Promise((resolve) => (release = resolve));
    gates.set(path, { reach, released });
    return { reached, release };
  };
  const asked = (path) => counts.get(path) ?? 0;
  return { ctx, lines, lose, gate, rewrite, asked, seats, note: () => readNote(seats().rating.note), text: () => lines.join("\n") };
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

test("a rated Ticket that expired is settled unrated, and find opens a new rated Ticket", async () => {
  const relay = await relayFor();
  const a = client(relay, "oz");
  await commands.find(a.ctx, { days: 3, wait: false });
  const expired = a.seats().ticket.token;
  assert.deepEqual(a.note().open, [expired]);

  clock += 8 * DAY_MS;
  await commands.find(a.ctx, { days: 3, wait: false });
  assert.match(a.text(), /The Ticket expired\. A new one is opened\./);
  assert.match(a.text(), /counted a Ticket that ended unpaired \(unrated\)/, "the expired Ticket's token is settled");
  const { ticket } = a.seats();
  assert.ok(ticket.token && ticket.token !== expired, "the new Ticket is rated, with its own token");
  assert.deepEqual(a.note().open, [ticket.token]);

  const b = client(relay, "pia");
  const game = await commands.find(b.ctx, { days: 3 });
  assert.ok(game.rating, "the Game is rated");
  const mine = await commands.find(a.ctx, { days: 3 });
  assert.equal(mine.gameId, game.gameId);
  assert.equal(mine.token, ticket.token);
  assert.ok(mine.rating);
});

test("a refusal of the note by another command of the same phone is not a lost note", async () => {
  const relay = await relayFor();
  const x = client(relay, "rui");
  const y = client(relay, "rui");
  const b = client(relay, "sol");
  const [white, black] = await pairUp(x, b, 1);
  await act(white, "move", "e4");
  await act(white.ctx === b.ctx ? white : black, "resign");

  const yHeld = y.gate("/v3/note/settle");
  relay.refuseNext("POST /v3/match", 409, "note_full");
  const yRun = commands.find(y.ctx, { days: 3, wait: false });
  await yHeld.reached;
  assert.equal(x.seats().rating.pending.request, "settle", "y settles before its Ticket, and its settle waits");

  const xHeld = x.gate("/v3/match");
  relay.refuseNext("POST /v3/note/settle", 409, "game_not_over");
  const xRun = commands.find(x.ctx, { days: 3, wait: false });
  await xHeld.reached;
  yHeld.release();
  await yRun;
  clock += 1;
  xHeld.release();
  await xRun;

  for (const who of [x, y]) assert.doesNotMatch(who.text(), /was refused/);
  assert.equal(x.seats().rating.history.filter((h) => h.lost).length, 0);
  assert.equal(x.note().games, 1, "y's settle was kept");
  assert.deepEqual(x.note().open, [x.seats().ticket.token], "one rated Ticket on the note");
});

test("a Ticket answer whose note lacks the token is not kept, and is sent again", async () => {
  const relay = await relayFor();
  const a = client(relay, "tam");
  a.rewrite.set("/v3/match", ({ token, ...answer }) => answer);
  await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), /not replaced/);
  assert.equal(a.seats().rating.note, null);
  assert.equal(a.seats().rating.pending.request, "match");
  await commands.find(a.ctx, { days: 3, wait: false });
  assert.deepEqual(a.note().open, [a.seats().ticket.token]);
  assert.equal(a.seats().rating.pending, null);
});

test("refusals that do not use the note free the queue, and a request refused again and again says it is stuck", async () => {
  const relay = await relayFor();
  const a = client(relay, "uma");
  await commands.find(a.ctx, { days: 3, wait: false });
  await commands.cancelFind(a.ctx);
  const note = a.seats().rating.note;
  for (const [status, code] of [[405, "method_not_allowed"], [413, "body_too_large"], [426, "upgrade_required"]]) {
    relay.refuseNext("POST /v3/match", status, code);
    await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), new RegExp(code));
    assert.equal(a.seats().rating.pending, null, `${code} did not use the note`);
    assert.equal(a.seats().rating.note, note);
    await commands.cancelFind(a.ctx);
  }

  relay.refuseNext("POST /v3/match", 403, "forbidden");
  await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), /403 forbidden/);
  assert.equal(a.seats().rating.pending.request, "match", "an unknown refusal may have used the note: it stays");
  relay.refuseNext("POST /v3/match", 403, "forbidden");
  await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), /stuck.*chessfax find --unrated.*chessfax rating --start-over/s);
  await commands.rating(a.ctx, { startOver: true });
  assert.deepEqual([a.seats().rating.note, a.seats().rating.pending], [null, null]);
  assert.match(a.lines.at(-1), /^You started over: your rating starts again at 1500/);
});

/** [note] signed again under a key the relay never published, with [kid]. */
async function forged(note, kid) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  return sign({ ...decode(note).note, kid }, pair.privateKey);
}

/** [note] with one byte of its signature changed. */
function badSignature(note) {
  const raw = unb64u(note);
  raw[raw.length - 7] ^= 1;
  return b64u(raw);
}

test("an answer's note that is not well formed, or signed by no listed key, is not kept: the old note stays and the request goes again", async () => {
  const relay = await relayFor();
  const a = client(relay, "vic");
  await commands.find(a.ctx, { days: 3, wait: false });
  await commands.cancelFind(a.ctx);
  const held = a.seats().rating.note;
  const KEYS = "/v3/note/keys";

  a.rewrite.set("/v3/match", (answer) => ({ ...answer, note: answer.note.slice(0, -4) }));
  await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), /not well formed.*/);
  assert.equal(a.seats().rating.note, held, "the old note stays");
  assert.equal(a.seats().rating.pending.request, "match", "the request stays to go again");
  await commands.find(a.ctx, { days: 3, wait: false });
  assert.deepEqual(a.note().open, [a.seats().ticket.token], "the resent request got the stored answer");
  await commands.cancelFind(a.ctx);

  let keys = a.asked(KEYS);
  const before = a.seats().rating.note;
  a.rewrite.set("/v3/match", async (answer) => ({ ...answer, note: await forged(answer.note, 200) }));
  await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), /signed by a key it does not list; your note was not replaced/);
  assert.equal(a.asked(KEYS) - keys, 1, "an unknown kid reads the keys again, once");
  assert.equal(a.seats().rating.note, before);
  keys = a.asked(KEYS);
  await commands.find(a.ctx, { days: 3, wait: false });
  assert.equal(a.asked(KEYS), keys, "a listed kid needs no read");
  assert.deepEqual(a.note().open, [a.seats().ticket.token]);
  await commands.cancelFind(a.ctx);

  keys = a.asked(KEYS);
  const kept = a.seats().rating.note;
  a.rewrite.set("/v3/match", (answer) => ({ ...answer, note: badSignature(answer.note) }));
  await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), /published keys do not sign/);
  assert.equal(a.asked(KEYS), keys, "a bad signature under a listed kid reads no keys");
  assert.equal(a.seats().rating.note, kept);
  await commands.find(a.ctx, { days: 3, wait: false });
  assert.deepEqual(a.note().open, [a.seats().ticket.token]);
  await commands.cancelFind(a.ctx);

  await relay.rotateNoteKey();
  keys = a.asked(KEYS);
  const kid = readNote(a.seats().rating.note).kid;
  await commands.find(a.ctx, { days: 3, wait: false });
  assert.equal(a.asked(KEYS) - keys, 1, "a key added within the hour is read once, and its note kept");
  assert.equal(a.note().kid, kid + 1);
  assert.equal(a.seats().rating.pending, null);
});

test("a settle's or a renewal's note must hold exactly the tokens the request leaves", async () => {
  const relay = await relayFor();
  const [white, black] = await pairUp(client(relay, "wen"), client(relay, "xia"), 3);
  const withGame = black.seats().rating.note;
  await act(white, "move", "e4");
  black.rewrite.set("/v3/note/settle", (answer) => ({ ...answer, note: withGame }));
  await act(black, "resign");
  assert.match(black.text(), /Rating note: the relay answered a rating note whose open Games are not the ones the request leaves/);
  assert.equal(black.seats().rating.note, withGame);
  assert.equal(black.seats().rating.pending.request, "settle");
  await commands.rating(black.ctx);
  assert.deepEqual([black.note().games, black.note().open], [1, []]);

  clock += 91 * DAY_MS;
  const settled = black.seats().rating.note;
  black.rewrite.set("/v3/note/renew", (answer) => ({ ...answer, note: withGame }));
  await commands.rating(black.ctx);
  assert.match(black.text(), /open Games are not the ones the request leaves/);
  assert.equal(black.seats().rating.note, settled);
  assert.equal(black.seats().rating.pending.request, "renew");
  await commands.rating(black.ctx);
  assert.equal(black.seats().rating.pending, null);
  assert.ok(black.note().day > readNote(settled).day, "the resent renewal was kept");
});

test("a Ticket request sent again after its Ticket is gone answers waiting with no expiry: the phone reads 404 and settles the token", async () => {
  const relay = await relayFor();
  const a = client(relay, "yan");
  relay.hangUpNextMatch();
  await assert.rejects(commands.find(a.ctx, { days: 3, wait: false }), /could not reach the relay/);
  assert.equal(a.seats().rating.pending.request, "match");

  clock += 8 * DAY_MS;
  const reads = a.asked("/v3/match");
  a.rewrite.set("/v3/match", (answer) => {
    assert.deepEqual(Object.keys(answer).sort(), ["note", "status", "token"]);
    assert.equal(answer.status, "waiting");
    return answer;
  });
  await commands.rating(a.ctx);
  assert.equal(a.asked("/v3/match") - reads, 2, "the resent POST, then one GET");
  assert.match(a.text(), /That Ticket had already ended at the relay\./);
  assert.match(a.text(), /counted a Ticket that ended unpaired \(unrated\)/);
  assert.equal(a.seats().ticket, null);
  assert.equal(a.seats().rating.pending, null);
  assert.deepEqual(a.note().open, [], "the token was settled");

  await commands.find(a.ctx, { days: 3, wait: false });
  assert.deepEqual(a.note().open, [a.seats().ticket.token], "the next Ticket is rated with a new token");
});

test("no note, token or seat secret is ever printed", () => {
  assert.ok(secrets.size > 20);
  for (const line of printed) for (const secret of secrets) assert.ok(!line.includes(secret), `printed: ${line}`);
});
