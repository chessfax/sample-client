// Two clients play whole Games through a relay: by default the fake relay in test/fake-relay.js, or
// a real one (wrangler dev) when CHESSFAX_TEST_RELAY names it. Every request the relay receives is
// then checked: a fixed v3 path, with no query string and no id.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import * as commands from "../src/commands.js";
import { loadSeats } from "../src/seats.js";
import { REQUESTS } from "../src/requests.js";
import { startFakeRelay } from "./fake-relay.js";

const dir = mkdtempSync(join(tmpdir(), "chessfax-test-"));
let relay;
const recorded = [];
const printed = [];

/** A fetch that records each URL it is asked for and the URL it ended at, on top of the relay's own record. */
const recordingFetch = async (url, init) => {
  recorded.push({ method: init.method, url });
  const res = await fetch(url, init);
  if (res.url !== url) recorded.push({ method: init.method, url: res.url, final: true });
  return res;
};
class RecordingWebSocket extends WebSocket {
  constructor(url, protocols) {
    recorded.push({ method: "GET", url, upgrade: true });
    super(url, protocols);
  }
}

function client(name) {
  const lines = [];
  const ctx = commands.context({
    seatsPath: join(dir, name, "seats.json"),
    relay: relay.base,
    out: (line) => {
      lines.push(line);
      printed.push(line);
    },
    fetchImpl: recordingFetch,
    WebSocketImpl: RecordingWebSocket,
  });
  ctx.matchPollMs = 20;
  ctx.liveTiming = { pingMs: 50, backoffStartMs: 20, backoffMaxMs: 80 };
  return { ctx, lines, last: () => lines.at(-1) };
}

// A real relay has no seal() for the test to call, and its own record of requests is not ours to
// read: there, the Public Log steps are skipped and only the clients' own record of URLs is checked.
const REAL = process.env.CHESSFAX_TEST_RELAY;
before(async () => {
  relay = REAL ? { base: REAL, requests: [], seal: null, close: async () => {} } : await startFakeRelay();
});
after(() => relay.close());

test("a Game by Invite Code, played to checkmate in SAN and UCI, then found in the Public Log", async () => {
  const a = client("alice");
  const b = client("bob");
  const { game, inviteCode } = await commands.newGame(a.ctx, { side: "white", days: 3 });
  assert.equal(game.name, "1");
  assert.match(inviteCode, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  await commands.redeem(b.ctx, { code: inviteCode.toLowerCase() });
  assert.equal(b.last(), "Game 1: you play black.");

  const moves = [[a, "e4"], [b, "e7e5"], [a, "Qh5"], [b, "b8c6"], [a, "Bc4"], [b, "Nf6"], [a, "Qxf7#"]];
  for (const [who, text] of moves) await commands.act(who.ctx, { name: "1", action: "move", text });
  assert.equal(a.last(), "Game 1: over: 1-0 (final-move)");
  const seen = await commands.show(b.ctx, { name: "1" });
  assert.deepEqual(seen.sans, ["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6", "Qxf7#"]);
  assert.equal(seen.result, "1-0");
  await assert.rejects(commands.act(b.ctx, { name: "1", action: "move", text: "Ke7" }), /over/);

  if (!relay.seal) return;
  assert.equal(await commands.checkLog(a.ctx, { name: "1" }), null, "not published before the day is sealed");
  relay.seal();
  const found = await commands.checkLog(a.ctx, { name: "1" });
  assert.equal(found.count, 1);
  const foundByB = await commands.checkLog(b.ctx, { name: "1" });
  assert.equal(foundByB.h, found.h);
});

test("Find an opponent pairs two clients; a draw offer is declined, then another accepted", async () => {
  const a = client("carol");
  const b = client("dave");
  assert.equal(await commands.find(a.ctx, { days: 1, wait: false }), null);
  const [ga, gb] = await Promise.all([commands.find(a.ctx, { days: 1 }), commands.find(b.ctx, { days: 1 })]);
  assert.notEqual(ga.side, gb.side);
  assert.equal(loadSeats(a.ctx.seatsPath).ticket, null);
  const [white, black] = ga.side === "white" ? [a, b] : [b, a];
  const name = (who) => (who === a ? ga.name : gb.name);
  const act = (who, action, text) => commands.act(who.ctx, { name: name(who), action, text });

  await assert.rejects(act(white, "offer-draw"), /after your own Move/);
  await act(white, "move", "d4");
  await act(white, "offer-draw");
  await assert.rejects(act(white, "offer-draw"), /still open/);
  await act(black, "decline-draw");
  await act(black, "move", "d5");
  await act(black, "offer-draw");
  await assert.rejects(act(black, "accept-draw"), /no draw offer/);
  const done = await act(white, "accept-draw");
  assert.deepEqual(done.ended, { reason: "agreement" });
  assert.equal(done.result, "1/2-1/2");
  if (!relay.seal) return;
  relay.seal();
  assert.equal((await commands.checkLog(black.ctx, { name: name(black) })).redacted, false);
});

test("switch-find joins a player who waited longer at another Time Control; no_ticket_waiting keeps waiting", async () => {
  const a = client("nora");
  const b = client("omar");
  await commands.find(a.ctx, { days: 7, wait: false });
  await commands.find(b.ctx, { days: 1, wait: false });
  assert.equal(b.last(), "Someone has waited longer at 7 days. To play there: switch-find --days 7");
  assert.equal(await commands.switchFind(b.ctx, { days: 3 }), null);
  assert.equal(b.last(), "That player was just matched. Still waiting at 1 day.");
  const game = await commands.switchFind(b.ctx, { days: 7 });
  assert.deepEqual(game.timeControl, { kind: "correspondence", days: 7 });
  assert.equal(loadSeats(b.ctx.seatsPath).ticket, null);
  const theirs = await commands.cancelFind(a.ctx);
  assert.equal(theirs.gameId, game.gameId);
  assert.notEqual(theirs.side, game.side);
});

test("cancel-find answers with the Game when the Matchmaker paired the Ticket first", async () => {
  const a = client("erin");
  const b = client("frank");
  await commands.find(a.ctx, { days: 7, wait: false });
  await commands.find(b.ctx, { days: 7, wait: false });
  const game = await commands.cancelFind(a.ctx);
  assert.equal(game.name, "1");
  assert.match(a.lines.join("\n"), /^Matched\. Game 1/m);
});

test("an Invite Code is cancelled before anyone redeems it", async () => {
  const a = client("gina");
  const { inviteCode } = await commands.newGame(a.ctx, { side: "black", days: 1 });
  await commands.cancelInvite(a.ctx, { name: "1" });
  assert.equal(loadSeats(a.ctx.seatsPath).games.length, 0);
  await assert.rejects(commands.redeem(client("hal").ctx, { code: inviteCode }), /invite_not_found/);
});

test("play holds the live socket: each side types its Moves and sees the other's, until a resignation", async () => {
  const a = client("ivy");
  const b = client("jack");
  const { inviteCode } = await commands.newGame(a.ctx, { side: "white", days: 3 });
  await commands.redeem(b.ctx, { code: inviteCode });
  const typeInto = () => {
    const stream = new PassThrough();
    return { stream, input: createInterface({ input: stream }) };
  };
  const ia = typeInto();
  const ib = typeInto();
  const playing = [
    commands.play(a.ctx, { name: "1", input: ia.input }),
    commands.play(b.ctx, { name: "1", input: ib.input }),
  ];
  const waitFor = async (who, pattern) => {
    for (let i = 0; i < 200 && !who.lines.some((l) => pattern.test(l)); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(who.lines.some((l) => pattern.test(l)), `${pattern} printed`);
  };
  await waitFor(a, /^Live: your opponent has this Game open\.$/);
  ia.stream.write("e4\n");
  await waitFor(b, /^1\. e4$/);
  ib.stream.write("c5\n");
  await waitFor(a, /^1\. e4 c5$/);
  ib.stream.write("resign\n");
  const [stateA, stateB] = await Promise.all(playing);
  assert.equal(stateA.result, "1-0");
  assert.equal(stateB.result, "1-0");
  assert.ok(recorded.some((r) => r.upgrade), "a live socket was opened");
});

test("a second play on the same Seat takes the socket; the first stops and does not reconnect", async () => {
  const a = client("kim");
  const b = client("lee");
  const { inviteCode } = await commands.newGame(a.ctx, { side: "white", days: 3 });
  await commands.redeem(b.ctx, { code: inviteCode });
  const stop = new AbortController();
  const first = commands.play(a.ctx, { name: "1", signal: stop.signal });
  await new Promise((r) => setTimeout(r, 100));
  const second = commands.play(a.ctx, { name: "1", signal: stop.signal });
  await first;
  assert.ok(a.lines.includes("another client took this Seat's live socket; not reconnecting"));
  stop.abort();
  await second;
});

test("when the socket cannot open, play falls back to polling and still sees every Move", async () => {
  const a = client("mo");
  const b = client("nia");
  const { inviteCode } = await commands.newGame(a.ctx, { side: "white", days: 3 });
  await commands.redeem(b.ctx, { code: inviteCode });
  class NoSocket extends EventTarget {
    constructor() {
      super();
      setTimeout(() => this.dispatchEvent(Object.assign(new Event("close"), { code: 1006 })), 5);
    }
    close() {}
  }
  b.ctx.WebSocketImpl = NoSocket;
  const playing = commands.play(b.ctx, { name: "1" });
  await new Promise((r) => setTimeout(r, 60));
  await commands.act(a.ctx, { name: "1", action: "move", text: "Nf3" });
  await commands.act(a.ctx, { name: "1", action: "resign" });
  const state = await playing;
  assert.equal(state.moves[0], "g1f3");
  assert.equal(state.result, "0-1");
  assert.ok(b.lines.some((l) => /^live socket did not open .*; polling every/.test(l)));
  assert.ok(b.lines.includes("1. Nf3"), "the Move arrived by polling");
});

test("the Seats file is readable by its owner only, and a readable one is refused", () => {
  const path = join(dir, "alice", "seats.json");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "alice")).mode & 0o777, 0o700);
  const open = join(dir, "open.json");
  writeFileSync(open, JSON.stringify({ games: [], ticket: null }));
  chmodSync(open, 0o644);
  assert.throws(() => loadSeats(open), /chmod 600/);
});

test("no seat secret was ever printed", () => {
  const secrets = ["alice", "bob", "carol", "dave", "ivy", "jack"].flatMap((who) =>
    JSON.parse(readFileSync(join(dir, who, "seats.json"), "utf8")).games.map((g) => g.seatSecret),
  );
  assert.ok(secrets.length >= 6);
  for (const secret of secrets) assert.ok(!printed.some((line) => line.includes(secret)), "a secret was printed");
});

/** Why [url] is not a request this client may send, or null when it is one. */
export function badRequestUrl({ method, url }) {
  const { pathname, search } = new URL(url, "http://relay.test");
  if (url.includes("?") || search) return `query string in ${url}`;
  if (!Object.values(REQUESTS).some((r) => r.method === method && r.path === pathname)) return `not a fixed v3 path: ${method} ${pathname}`;
  if (/\d{7}|[0-9a-f]{8}/i.test(pathname)) return `a run of digits or hex in ${pathname}`;
  return null;
}

test("every request the relay received, and every URL the clients asked for, holds no id", () => {
  assert.ok(recorded.length > 50);
  assert.ok(recorded.some((r) => r.upgrade));
  if (!REAL) assert.ok(relay.requests.some((r) => r.upgrade), "the relay received the upgrade");
  for (const r of [...relay.requests, ...recorded]) assert.equal(badRequestUrl(r), null);
});

test("the URL check catches an id in the path or the query string", () => {
  const gameId = "5f0c1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e";
  assert.match(badRequestUrl({ method: "GET", url: `/v2/games/${gameId}/events` }), /not a fixed v3 path/);
  assert.match(badRequestUrl({ method: "POST", url: `/v3/sync?gameId=${gameId}` }), /query string/);
  assert.match(badRequestUrl({ method: "GET", url: "/v3/log?" }), /query string/);
  assert.match(badRequestUrl({ method: "POST", url: "/v3/invites/ABCD-EFGH/redeem" }), /not a fixed v3 path/);
  assert.match(badRequestUrl({ method: "GET", url: "ws://127.0.0.1:1/v3/live/ticket.x-q5Sd" }), /not a fixed v3 path/);
});
