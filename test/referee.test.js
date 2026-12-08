// The referee's refusals (protocol.md "v3.1"): a refused entry is dropped at once and never resent,
// and a refused timeResult breaks no read.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as commands from "../src/commands.js";
import { loadSeats } from "../src/seats.js";
import { RelayError } from "../src/transport.js";
import { isRefusal, refusalLine } from "../src/referee.js";
import { startFakeRelay } from "./fake-relay.js";

const dir = mkdtempSync(join(tmpdir(), "chessfax-referee-"));
let relay;
before(async () => (relay = await startFakeRelay()));
after(() => relay.close());

const count = (url) => relay.requests.filter((r) => r.url === url).length;
const client = (name, lines = []) =>
  commands.context({ seatsPath: join(dir, name, "seats.json"), relay: relay.base, out: (line) => lines.push(line) });

async function startedGame(prefix, days = 3) {
  const a = client(`${prefix}-a`);
  const b = client(`${prefix}-b`, []);
  const { game, inviteCode } = await commands.newGame(a, { side: "white", days });
  await commands.redeem(b, { code: inviteCode });
  return { a, b, game };
}

const REFUSALS = [
  { code: "illegal_move", fields: {}, says: /not a legal Move/ },
  { code: "wrong_result", fields: { result: null }, says: /the Game goes on/ },
  { code: "wrong_result", fields: { result: "1-0" }, says: /the relay says 1-0/ },
  { code: "wrong_hash", fields: { hash: "ab".repeat(32) }, says: new RegExp("ab".repeat(32)) },
];

REFUSALS.forEach(({ code, fields, says }, n) => {
  test(`a Move refused with ${code}${fields.result === undefined ? "" : ` (${fields.result})`} is dropped: one append, no read, no resend`, async () => {
    const { a } = await startedGame(`move-${n}`);
    relay.refuseNext("POST /v3/events", 422, code, fields);
    const appends = count("/v3/events"), syncs = count("/v3/sync");
    const error = await commands.act(a, { name: "1", action: "move", text: "e4" }).then(() => null, (e) => e);
    assert.match(error.message, new RegExp(`^ChessFax refused your Move e2e4 \\(${code}\\)`));
    assert.match(error.message, says);
    assert.match(error.message, /clock keeps running/);
    assert.equal(count("/v3/events") - appends, 1, "sent once, never resent");
    assert.equal(count("/v3/sync") - syncs, 1, "one read, before the append, none after the refusal");
    const state = await commands.show(a, { name: "1" });
    assert.equal(state.latestSeq, 0, "the Relay stored nothing");
    assert.equal(state.myTurn, true, "the Game goes on at the same seq");
    await commands.act(a, { name: "1", action: "move", text: "e4" });
    assert.equal((await commands.show(a, { name: "1" })).latestSeq, 1, "the same Seat appends again at once");
  });
});

test("a draw offer, a draw answer and a resignation the referee refuses are dropped the same way", async () => {
  const { a, b } = await startedGame("kinds");
  await commands.act(a, { name: "1", action: "move", text: "e4" });
  await commands.act(b, { name: "1", action: "move", text: "e5" });
  await commands.act(a, { name: "1", action: "move", text: "Nf3" });
  const refused = async (who, action, expected) => {
    relay.refuseNext("POST /v3/events", 422, "wrong_hash", { hash: "cd".repeat(32) });
    const appends = count("/v3/events");
    await assert.rejects(commands.act(who, { name: "1", action }), (error) => expected.test(error.message));
    assert.equal(count("/v3/events") - appends, 1, "sent once, never resent");
  };
  await refused(a, "offer-draw", /^ChessFax refused your draw offer \(wrong_hash\)/);
  await refused(a, "resign", /^ChessFax refused your resignation \(wrong_hash\)/);
  await commands.act(a, { name: "1", action: "offer-draw" });
  await refused(b, "accept-draw", /^ChessFax refused your draw acceptance \(wrong_hash\)/);
  await refused(b, "decline-draw", /^ChessFax refused your draw refusal \(wrong_hash\)/);
});

test("a 422 with a code that is not the referee's is thrown as it was", async () => {
  const { a } = await startedGame("other-422");
  relay.refuseNext("POST /v3/events", 422, "something_else");
  await assert.rejects(commands.act(a, { name: "1", action: "move", text: "e4" }), /422 something_else/);
});

async function closedByTime(prefix) {
  const lines = [];
  const { a, b, game } = await startedGame(prefix, 1);
  await commands.act(a, { name: "1", action: "move", text: "e4" });
  relay.closeByTime(game.gameId);
  return { a: client(`${prefix}-a`, lines), b, lines };
}

test("a refused timeResult breaks no read, is not drafted again, and the other Seat may still settle the Game", async () => {
  const { a, b, lines } = await closedByTime("time");
  relay.refuseNext("POST /v3/events", 422, "wrong_result", { result: "1/2-1/2" });
  const appends = count("/v3/events");

  const first = await commands.show(a, { name: "1" });
  assert.equal(count("/v3/events") - appends, 1, "one timeResult sent, not retried");
  assert.equal(first.status, "closed");
  assert.equal(first.result, null, "no Result until a timeResult is stored");
  assert.equal(lines.filter((l) => /^ChessFax refused your time Result \(wrong_result\)/.test(l)).length, 1);
  assert.match(lines.find((l) => /refused/.test(l)), /1\/2-1\/2/);
  assert.equal(loadSeats(a.seatsPath).games[0].timeResultRefused, true, "the Seats file remembers it");

  await commands.show(a, { name: "1" });
  await commands.games(a);
  await commands.act(a, { name: "1", action: "resign" }).catch(() => {});
  assert.equal(count("/v3/events") - appends, 1, "later reads never draft it again");
  assert.equal(lines.filter((l) => /refused/.test(l)).length, 1, "the player hears of it once");

  assert.equal((await commands.show(b, { name: "1" })).result, "1-0", "the other Seat's own timeResult is accepted");
  assert.equal((await commands.show(a, { name: "1" })).result, "1-0");
  assert.equal(count("/v3/events") - appends, 2);
});

test("play ends on a Game whose timeResult the referee refused, and says so", async () => {
  const { a, lines } = await closedByTime("time-play");
  relay.refuseNext("POST /v3/events", 422, "wrong_result", { result: "1/2-1/2" });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 5_000);
  await commands.play(a, { name: "1", signal: stop.signal });
  clearTimeout(timer);
  assert.ok(!stop.signal.aborted, "play ended by itself, not by the 5 s abort");
  assert.equal(lines.filter((l) => /refused your time Result/.test(l)).length, 1);
});

test("a refusal without its field says no false reason", () => {
  assert.doesNotMatch(refusalLine({ kind: "move", uci: "e2e4" }, new RelayError(422, { code: "wrong_hash" })), /undefined/);
  assert.doesNotMatch(refusalLine({ kind: "move", uci: "e2e4" }, new RelayError(422, { code: "wrong_result" })), /says the Game goes on/);
});

test("a refused timeResult does not make `games` throw", async () => {
  const { a, lines } = await closedByTime("time-games");
  relay.refuseNext("POST /v3/events", 422, "wrong_hash", { hash: "ef".repeat(32) });
  const states = await commands.games(a);
  assert.equal([...states.values()][0].status, "closed");
  assert.ok(lines.some((l) => /^1\s+white\s+over: result to come \(time\)$/.test(l)));
  assert.ok(lines.some((l) => /time Result \(wrong_hash\).*(ef){32}/.test(l)));
});

test("isRefusal is the referee's three 422 codes only", () => {
  for (const code of ["illegal_move", "wrong_result", "wrong_hash"]) assert.ok(isRefusal(new RelayError(422, { code })));
  assert.ok(!isRefusal(new RelayError(409, { code: "wrong_hash" })));
  assert.ok(!isRefusal(new RelayError(422, { code: "bad_request" })));
  assert.ok(!isRefusal(new Error("illegal_move")));
  assert.match(refusalLine({ kind: "move", uci: "e2e5" }, new RelayError(422, { code: "illegal_move" })), /Move e2e5/);
});
