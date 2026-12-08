// The rules conformance vectors of chessfax/protocol (perft.json, moves.json, results.json,
// games.json), run as its vectors/README.md says: every value computed by src/rules.js and compared
// exactly. Tag v3.0.0-rc.1 holds none of these files. Until the tag that holds them is in protocol/,
// CHESSFAX_RULES_VECTORS names a vectors/ folder that holds them (chessfax/protocol PR 3); without
// either, these tests are skipped.
//
// Perft is slow (about 19 s in all on a fast machine, twice that on a CI runner), so this file runs
// alone, after the rest (`npm test`), with room for the whole file; each case keeps its own limit, so a
// hang in one is still caught.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFen, legalMoves, play, uciOf, sanOf, canonicalFen, digest, endOf, timeResult, replay } from "../../src/rules.js";

const copy = new URL("../../protocol/vectors", import.meta.url).pathname;
const folder = existsSync(join(copy, "perft.json")) ? copy : process.env.CHESSFAX_RULES_VECTORS;
const skip = folder ? false : "protocol/ holds no rules vectors; set CHESSFAX_RULES_VECTORS to a vectors/ folder that does";
const cases = (name) => (folder ? JSON.parse(readFileSync(join(folder, name), "utf8")).cases : []);

const PER_CASE_MS = 30_000;

/** Perft, counting the last ply's Moves without playing them. */
const perft = (pos, depth) =>
  depth === 1 ? legalMoves(pos).length : legalMoves(pos).reduce((n, move) => n + perft(play(pos, move), depth - 1), 0);

test("the rules vectors are found", { skip }, () => {
  for (const name of ["perft.json", "moves.json", "results.json", "games.json"]) assert.ok(cases(name).length > 0, name);
});

for (const c of cases("perft.json")) {
  test(`perft.json: ${c.name}, to depth ${c.counts.length}`, { skip, timeout: PER_CASE_MS }, () => {
    const pos = parseFen(c.fen);
    c.counts.forEach((count, i) => assert.equal(perft(pos, i + 1), count, `depth ${i + 1}`));
  });
}

test("moves.json: every legal Move and its SAN, the canonical FEN and the digest", { skip }, () => {
  for (const c of cases("moves.json")) {
    const pos = parseFen(c.fen);
    const legal = legalMoves(pos);
    const moves = Object.fromEntries(legal.map((m) => [uciOf(m), sanOf(pos, m, legal)]).sort(([a], [b]) => (a < b ? -1 : 1)));
    assert.deepEqual(moves, c.moves, c.name);
    assert.equal(canonicalFen(pos), c.canonicalFen, c.name);
    assert.equal(digest(pos), c.digest, c.name);
  }
});

test("results.json: the Result of a start Position, and the Result if the side to move runs out", { skip }, () => {
  for (const c of cases("results.json")) {
    const pos = parseFen(c.fen);
    assert.deepEqual(endOf(pos), c.result, c.name);
    if (c.result === null) assert.deepEqual(timeResult(pos), c.sideToMoveRunsOut, c.name);
  }
});

test("games.json: whole Games, with no Result before the last Move", { skip }, () => {
  const protocolResults = [];
  for (const c of cases("games.json")) {
    const game = replay(c.moves, c.start);
    assert.deepEqual(game.sans, c.san, c.name);
    assert.ok(game.ends.slice(0, -1).every((end) => end === null), `${c.name}: no Result before the last Move`);
    const after = game.positions.slice(-c.moves.length);
    assert.deepEqual(after.map(canonicalFen), c.fens, `${c.name}: the FEN after every Move`);
    assert.deepEqual(after.map(digest), c.digests, `${c.name}: the digest after every Move`);
    const last = c.events?.at(-1);
    if (typeof last !== "object" || last === null) assert.deepEqual(game.end, c.result, c.name);
    else if (last.kind === "outOfTime") assert.deepEqual(timeResult(game.positions.at(-1), last.side[0]), c.result, c.name);
    else protocolResults.push(c.name);
  }
  // A resignation or an accepted draw is a Game Event, not a rule of chess: src/game.js reads it, the
  // rules do not. The vectors hold five such Games.
  assert.equal(protocolResults.length, 5, protocolResults.join(", "));
});
