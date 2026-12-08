// Every case of protocol/vectors/referee-v3.1.json, held against this client's own rules. The Relay
// judges an append; a client that follows the rules sends only what the Relay accepts, and finds
// itself in the refusal the Relay gives. A 201 case is an append this client's rules would send
// (or, for a kind it never sends, accept); a refusal case is one its rules reject, or derive another
// Result or digest for. That makes this client the third implementation held to the vectors.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readGame, moveEntry, drawOfferEntry, resignEntry, timeResultEntry } from "../src/game.js";
import { RelayError } from "../src/transport.js";
import { isRefusal, refusalLine } from "../src/referee.js";
import { digest, findMove, legalMoves, uciOf, replay, timeResult } from "../src/rules.js";

const { cases } = JSON.parse(readFileSync(new URL("../protocol/vectors/referee-v3.1.json", import.meta.url), "utf8"));

/** The Game as the Relay would serve it to the appending Seat: its stored entries, and no more. */
function stateOf(c) {
  const moves = c.entries.map((e) => e.uci);
  const { end, positions } = replay(moves);
  const position = positions.at(-1);
  const closed = end !== null ? { status: "closed", ended: { reason: "final-move" } }
    : c.closedByTime ? { status: "closed", ended: { reason: "time", side: position.turn === "w" ? "white" : "black" } }
      : { status: "active" };
  if (c.pin === "1.0") delete closed.ended;
  return readGame(view(c, closed));
}

const view = (c, status) => ({
  v: c.pin,
  gameId: "0".repeat(64),
  side: c.append.side,
  timeControl: { kind: "correspondence", days: 3 },
  latestSeq: c.entries.length,
  latestPly: c.entries.length,
  openDrawBy: null,
  deadline: null,
  serverTime: 0,
  entries: c.entries,
  ...status,
});

/** The entry this client would send for the case's append: the same kind, from the same Game. */
function ownEntry(state, append) {
  switch (append.kind) {
    case "move": return moveEntry(state, append.uci);
    case "drawOffer": return drawOfferEntry(state);
    case "resign": return resignEntry(state);
    case "timeResult": return timeResultEntry(state);
    default: return null;
  }
}

const sentBy = (c) => {
  const { side, ...entry } = c.append;
  return { v: c.pin, ...entry };
};

for (const c of cases) {
  test(`referee vector: ${c.name}`, () => {
    const state = stateOf(c);
    const refusal = c.expect.status === 422 ? c.expect.error : null;
    if (refusal?.code === "illegal_move") {
      assert.throws(() => ownEntry(state, c.append), /not a legal Move/, "the client's rules refuse the Move");
      return;
    }
    const own = ownEntry(state, c.append);

    if (refusal === null) {
      if (own === null) {
        assert.equal(c.append.kind, "contactOffer", "the only kind this client never sends");
        assert.equal(c.append.hash, digest(state.position), "its hash is the digest of the final Position");
      } else {
        assert.deepEqual(own, sentBy(c), "the client's own entry is the append the Relay accepts");
      }
      return;
    }

    switch (refusal.code) {
      case "wrong_result": {
        assert.notDeepEqual(own, sentBy(c), "the client would not send this entry");
        const rules = c.append.kind === "timeResult"
          ? own.result
          : (replay([...state.moves, c.append.uci]).end?.result ?? null);
        assert.equal(rules, refusal.result, "the client's rules give the Result the Relay names");
        break;
      }
      case "wrong_hash":
        if (own === null) assert.equal(digest(state.position), refusal.hash);
        else assert.equal(own.hash, refusal.hash, "the client's digest is the one the Relay names");
        assert.notEqual(c.append.hash, refusal.hash);
        break;
      default:
        assert.fail(`an unknown refusal ${refusal.code}`);
    }
  });
}

for (const c of cases.filter((c) => c.name.includes("illegal") || c.expect.error?.code === "illegal_move")) {
  test(`referee vector: ${c.name}: the client's rules refuse the Move`, () => {
    const state = stateOf(c);
    assert.ok(!legalMoves(state.position).some((m) => uciOf(m) === c.append.uci));
    assert.equal(findMove(state.position, c.append.uci), null);
    assert.throws(() => moveEntry(state, c.append.uci), /not a legal Move/);
  });
}

test("every refusal of the vectors is one the client reads, drops and says", () => {
  const refusals = cases.filter((c) => c.expect.status === 422);
  assert.ok(refusals.length > 20);
  assert.deepEqual([...new Set(refusals.map((c) => c.expect.error.code))].sort(), ["illegal_move", "wrong_hash", "wrong_result"]);
  for (const c of refusals) {
    const error = new RelayError(422, { code: c.expect.error.code, message: "…", ...c.expect.error });
    assert.ok(isRefusal(error), c.name);
    const line = refusalLine(c.append, error);
    assert.ok(line.includes(`(${c.expect.error.code})`), c.name);
    if (c.expect.error.hash) assert.ok(line.includes(c.expect.error.hash), c.name);
    assert.ok(!line.includes("\n"), "one line");
  }
});

test("the time rule of the vectors is the client's: only the winner's lone king draws", () => {
  const timed = cases.filter((c) => c.closedByTime);
  assert.ok(timed.length >= 5);
  for (const c of timed) {
    const state = stateOf(c);
    const rules = timeResult(state.position, state.position.turn).result;
    const stated = c.expect.status === 201 ? c.append.result : (c.expect.error.code === "wrong_result" ? c.expect.error.result : rules);
    assert.equal(rules, stated, c.name);
  }
});
