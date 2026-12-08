// The live rules of protocol 3.0 ("What a client does when the socket closes or fails"), each against
// the fake relay's socket, which really opens.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import * as commands from "../src/commands.js";
import { startFakeRelay } from "./fake-relay.js";

const dir = mkdtempSync(join(tmpdir(), "chessfax-live-"));
// Long enough that a loaded CI runner's request times stay well inside each wait.
const TIMING = { pingMs: 50, backoffStartMs: 200, backoffMaxMs: 800, reopenMs: 300 };
let relay;
before(async () => (relay = await startFakeRelay()));
after(() => relay.close());

/** A client whose requests are logged with their time, as "<method> <path>" (and "UPGRADE"). */
function client(name, { fetchImpl = fetch, WebSocketImpl = WebSocket } = {}) {
  const lines = [];
  const log = [];
  const ctx = commands.context({
    seatsPath: join(dir, name, "seats.json"),
    relay: relay.base,
    out: (line) => lines.push(line),
    fetchImpl: async (url, init) => {
      log.push({ what: `${init.method} ${new URL(url).pathname}`, at: Date.now() });
      return fetchImpl(url, init);
    },
    WebSocketImpl: class extends WebSocketImpl {
      constructor(url, protocols) {
        log.push({ what: "UPGRADE", at: Date.now() });
        super(url, protocols);
      }
    },
  });
  ctx.liveTiming = TIMING;
  return { ctx, lines, log };
}

async function pair(prefix, options = {}) {
  const a = client(`${prefix}-a`, options.a);
  const b = client(`${prefix}-b`, options.b);
  const { inviteCode } = await commands.newGame(a.ctx, { side: "white", days: 3 });
  await commands.redeem(b.ctx, { code: inviteCode });
  return { a, b };
}

const until = async (check, what) => {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), what);
};
const tickets = (who) => who.log.filter((r) => r.what === "POST /v3/live/ticket");
const opened = (who) => who.lines.some((l) => /^Live: |^Your opponent is away/.test(l));

test("bad_live_ticket: one new ticket at once, then polling with a wait from 5 s doubling to 60 s", async () => {
  let failing = true;
  const Forgetting = class extends WebSocket {
    constructor(url, protocols) {
      if (failing) relay.forgetTickets();
      super(url, protocols);
    }
  };
  const { a, b } = await pair("ticket", { b: { WebSocketImpl: Forgetting } });
  const stop = new AbortController();
  const playing = commands.play(b.ctx, { name: "1", signal: stop.signal });
  await until(() => tickets(b).length >= 6, "six tickets asked for");
  failing = false;
  const at = tickets(b).slice(0, 6).map((r) => r.at);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.ok(gaps[0] < TIMING.backoffStartMs, `the second ticket comes at once (${gaps[0]} ms)`);
  for (const [i, wait] of [200, 400, 800, 800].entries()) {
    assert.ok(gaps[i + 1] >= wait - 5, `wait ${i + 1} is at least ${wait} ms (${gaps[i + 1]} ms)`);
  }
  const between = b.log.filter((r) => r.at > at[1] && r.at < at[2]).map((r) => r.what);
  assert.ok(between.includes("POST /v3/sync"), "it polls between tries");
  assert.ok(b.lines.some((l) => /^live socket did not open \(refused\)/.test(l)));
  await commands.act(a.ctx, { name: "1", action: "move", text: "e4" });
  await until(() => b.lines.includes("1. e4"), "the Move arrives once the socket opens");
  stop.abort();
  await playing;
});

test("play stopped while its ticket is asked for ends, and holds no socket open", async () => {
  const stop = new AbortController();
  const stopping = async (url, init) => {
    const res = await fetch(url, init);
    if (url.endsWith("/v3/live/ticket")) stop.abort();
    return res;
  };
  const { b } = await pair("stopped", { b: { fetchImpl: stopping } });
  await commands.play(b.ctx, { name: "1", signal: stop.signal });
  assert.equal(b.log.filter((r) => r.what === "UPGRADE").length, 0, "no socket was opened after the stop");
});

test("close code 4001: no new ticket without the player", async () => {
  const { a } = await pair("replaced");
  const stop = new AbortController();
  const first = commands.play(a.ctx, { name: "1", signal: stop.signal });
  await until(() => tickets(a).length === 1 && a.log.some((r) => r.what === "UPGRADE"), "the first socket");
  await new Promise((r) => setTimeout(r, 50));
  const second = commands.play({ ...a.ctx, out: () => {} }, { name: "1", signal: stop.signal });
  await first;
  const count = tickets(a).length;
  await new Promise((r) => setTimeout(r, 4 * TIMING.backoffMaxMs));
  assert.equal(tickets(a).length, count, "the replaced play asked for no ticket after 4001");
  assert.ok(a.lines.includes("another client took this Seat's live socket; not reconnecting"));
  stop.abort();
  await second;
});

test("any other close: a read, then a new ticket after a wait", async () => {
  const { a, b } = await pair("dropped");
  const stop = new AbortController();
  const playing = commands.play(b.ctx, { name: "1", signal: stop.signal });
  await until(() => opened(b), "the socket opened");
  const dropAt = Date.now();
  relay.dropSockets(1001);
  await until(() => tickets(b).some((r) => r.at > dropAt), "a new ticket");
  const after = b.log.filter((r) => r.at >= dropAt);
  const firstTicket = after.findIndex((r) => r.what === "POST /v3/live/ticket");
  assert.ok(after.slice(0, firstTicket).some((r) => r.what === "POST /v3/sync"), "it read the Game before the new ticket");
  assert.ok(after[firstTicket].at - dropAt >= TIMING.reopenMs - 5, "it waited before the new ticket");
  await until(() => b.log.filter((r) => r.what === "UPGRADE").length === 2, "the second socket");
  await new Promise((r) => setTimeout(r, 30));
  await commands.act(a.ctx, { name: "1", action: "move", text: "d4" });
  await until(() => b.lines.includes("1. d4"), "the new socket carries the next Move");
  stop.abort();
  await playing;
});

test("a Move made after the last read and before the socket opens is read once it opens", async () => {
  let a;
  let moveFirst = true;
  const movingFetch = async (url, init) => {
    const res = await fetch(url, init);
    if (moveFirst && url.endsWith("/v3/live/ticket")) {
      moveFirst = false;
      await commands.act(a.ctx, { name: "1", action: "move", text: "Nf3" });
    }
    return res;
  };
  const players = await pair("before-open", { b: { fetchImpl: movingFetch } });
  a = players.a;
  const { b } = players;
  const stop = new AbortController();
  const playing = commands.play(b.ctx, { name: "1", signal: stop.signal });
  await until(() => b.lines.includes("1. Nf3"), "the Move is read without a push");
  stop.abort();
  await playing;
});

test("a message that is not JSON is ignored, and play goes on", async () => {
  const { a, b } = await pair("garbage");
  const stop = new AbortController();
  const playing = commands.play(b.ctx, { name: "1", signal: stop.signal });
  await until(() => opened(b), "the socket opened");
  relay.sendRaw("{not json");
  await until(() => b.lines.some((l) => /not JSON; ignored/.test(l)), "the note");
  await commands.act(a.ctx, { name: "1", action: "move", text: "c4" });
  await until(() => b.lines.includes("1. c4"), "play goes on");
  stop.abort();
  await playing;
});

test("version_mismatch on a typed Move prints the Game's pin, as a plain line", async () => {
  const { a } = await pair("mismatch");
  const stream = new PassThrough();
  const stop = new AbortController();
  const playing = commands.play(a.ctx, { name: "1", input: createInterface({ input: stream }), signal: stop.signal });
  await until(() => opened(a), "the socket opened");
  relay.refuseNext("POST /v3/events", 409, "version_mismatch", { gameV: "1.0" });
  stream.write("e4\n");
  await until(() => a.lines.some((l) => /pinned 1\.0/.test(l)), "the pin is printed");
  assert.ok(!a.lines.some((l) => /\n\s+at /.test(l)), "no stack trace");
  stop.abort();
  await playing;
});

test("unsupported_version from the read ends play with the majors the relay serves", async () => {
  let retired = false;
  const retiredFetch = async (url, init) => {
    if (!retired || !url.endsWith("/v3/sync")) return fetch(url, init);
    const error = { code: "unsupported_version", message: "…", majors: [1, 2] };
    return new Response(JSON.stringify({ error }), { status: 400 });
  };
  const { a, b } = await pair("unsupported", { b: { fetchImpl: retiredFetch } });
  const playing = commands.play(b.ctx, { name: "1" });
  await until(() => opened(b), "the socket opened");
  retired = true;
  await commands.act(a.ctx, { name: "1", action: "move", text: "e4" });
  await assert.rejects(playing, { message: "the relay does not serve this protocol (it serves majors 1, 2)" });
});

test("a per-Game error inside a sync 200 ends play with a plain message", async () => {
  let gone = false;
  const goneFetch = async (url, init) => {
    const res = await fetch(url, init);
    if (!gone || !url.endsWith("/v3/sync")) return res;
    const { results } = await res.json();
    const body = { results: results.map((r) => ({ gameId: r.gameId, ok: false, error: { code: "game_not_found", message: "…" } })) };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const { a, b } = await pair("per-game", { b: { fetchImpl: goneFetch } });
  const playing = commands.play(b.ctx, { name: "1" });
  await until(() => opened(b), "the socket opened");
  gone = true;
  // Attached first: play may end before the Move's own request returns.
  const ended = assert.rejects(playing, { message: "Game 1: game_not_found" });
  await commands.act(a.ctx, { name: "1", action: "move", text: "e4" });
  await ended;
});
