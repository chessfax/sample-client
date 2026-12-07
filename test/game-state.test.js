import { test } from "node:test";
import assert from "node:assert/strict";
import { readGame, OutOfSync, moveEntry, timeResultEntry, needsTimeResult } from "../src/game.js";
import { replay, digest, parseFen } from "../src/rules.js";

const GAME_ID = "5f0c1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e";

/** A Relay read of a v2 Game whose entries are the [uci] Moves, each with the right digest. */
function gameOf(uci, extra = {}) {
  const { positions } = replay(uci);
  const entries = uci.map((m, i) => ({
    v: "2.0", gameId: GAME_ID, seq: i + 1, ply: i + 1, side: i % 2 ? "black" : "white", kind: "move", uci: m,
    hash: digest(positions[i + 1]), serverTime: 1_790_000_000_000 + i,
  }));
  return {
    v: "2.0", gameId: GAME_ID, status: "active", side: "white", timeControl: { kind: "correspondence", days: 3 },
    latestSeq: entries.length, latestPly: entries.length, openDrawBy: null, ended: null, deadline: 0, serverTime: 0,
    entries, ...extra,
  };
}

test("readGame stops at an entry whose digest, ply, seq or end flag is not this client's", () => {
  assert.equal(readGame(gameOf(["e2e4", "e7e5"])).myTurn, true);
  const wrongHash = gameOf(["e2e4"]);
  wrongHash.entries[0].hash = "0".repeat(64);
  assert.throws(() => readGame(wrongHash), OutOfSync);
  const wrongPly = gameOf(["e2e4"]);
  wrongPly.entries[0].ply = 2;
  assert.throws(() => readGame(wrongPly), OutOfSync);
  const wrongSeq = gameOf(["e2e4"]);
  wrongSeq.entries[0].seq = 2;
  assert.throws(() => readGame(wrongSeq), OutOfSync);
  const illegal = gameOf(["e2e4"]);
  illegal.entries[0].uci = "e2e5";
  assert.throws(() => readGame(illegal), OutOfSync);
  const mate = gameOf(["f2f3", "e7e5", "g2g4", "d8h4"]);
  assert.throws(() => readGame(mate), /end flag/);
  Object.assign(mate.entries[3], { end: true, result: "1-0" });
  assert.throws(() => readGame(mate), /result/);
});

test("the Move that ends the Game carries end and the Result; a pin 1 Game's carries no result", () => {
  const state = readGame(gameOf(["f2f3", "e7e5", "g2g4"], { side: "black" }));
  assert.deepEqual(moveEntry(state, "Qh4#"), {
    v: "2.0", seq: 4, ply: 4, kind: "move", uci: "d8h4", hash: digest(replay(["f2f3", "e7e5", "g2g4", "d8h4"]).positions[4]),
    end: true, result: "0-1",
  });
  const v1 = gameOf(["f2f3", "e7e5", "g2g4"], { side: "black", v: "1.0" });
  v1.entries.forEach((e) => (e.v = "1.0"));
  assert.equal(moveEntry(readGame(v1), "Qh4").result, undefined);
});

test("a Game closed by time gets the timeResult the rules give it", () => {
  const closed = { status: "closed", ended: { reason: "time", side: "black" } };
  const state = readGame(gameOf(["e2e4", "e7e5"], closed));
  assert.equal(needsTimeResult(state), true);
  assert.equal(timeResultEntry(state).result, "1-0");
  const loneKing = readGame(gameOf([], closed));
  loneKing.position = parseFen("4k3/8/8/8/8/8/8/4K3 w - - 0 1");
  assert.equal(timeResultEntry(loneKing).result, "1/2-1/2", "a lone king cannot win on time");
  assert.equal(needsTimeResult(readGame(gameOf(["e2e4"], { ...closed, ended: { ...closed.ended, result: "1-0" } }))), false);
});
