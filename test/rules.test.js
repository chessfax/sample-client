import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseFen, legalMoves, play, canonicalFen, digest, findMove, sanOf, replay, startPosition, uciOf } from "../src/rules.js";

const vectors = (name) => JSON.parse(readFileSync(new URL(`../protocol/vectors/${name}`, import.meta.url), "utf8"));

test("protocol/vectors/digest.json: canonical FEN and digest", () => {
  for (const c of vectors("digest.json").cases) {
    const pos = parseFen(c.fen);
    assert.equal(canonicalFen(pos), c.canonicalFen, c.name);
    assert.equal(digest(pos), c.digest, c.name);
  }
});

function perft(pos, depth) {
  if (depth === 0) return 1;
  let n = 0;
  for (const move of legalMoves(pos)) n += perft(play(pos, move), depth - 1);
  return n;
}

// Published perft counts (chessprogramming.org "Perft Results"): each Position stresses castling,
// en passant, promotion and pins.
const PERFT = [
  ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 3, 8902],
  ["r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 2, 2039],
  ["8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 4, 43238],
  ["r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 3, 9467],
  ["rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 3, 62379],
];

test("perft counts", () => {
  for (const [fen, depth, count] of PERFT) assert.equal(perft(parseFen(fen), depth), count, fen);
});

test("SAN: disambiguation, castling, promotion, en passant, check and mate", () => {
  const san = (fen, uci) => {
    const pos = parseFen(fen);
    return sanOf(pos, legalMoves(pos).find((m) => uciOf(m) === uci));
  };
  assert.equal(san("4k3/8/8/8/8/8/8/1N2KN2 w - - 0 1", "b1d2"), "Nbd2");
  assert.equal(san("4k3/8/8/8/8/1N6/8/1N2K3 w - - 0 1", "b1d2"), "N1d2");
  assert.equal(san("4k3/8/8/8/8/1Q6/8/1Q1QK3 w - - 0 1", "b1c2"), "Qb1c2");
  assert.equal(san("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1", "e1g1"), "O-O");
  assert.equal(san("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1", "e1c1"), "O-O-O");
  assert.equal(san("8/4P3/8/8/8/8/8/k3K3 w - - 0 1", "e7e8q"), "e8=Q");
  assert.equal(san("rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3", "d4e3"), "dxe3");
  assert.equal(san("4k3/8/8/8/8/8/8/R3K3 w - - 0 1", "a1a8"), "Ra8+");
  assert.equal(san("rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2", "d8h4"), "Qh4#");
});

test("findMove reads SAN and UCI", () => {
  const pos = startPosition();
  assert.equal(uciOf(findMove(pos, "e4")), "e2e4");
  assert.equal(uciOf(findMove(pos, "Nf3")), "g1f3");
  assert.equal(uciOf(findMove(pos, "g1f3")), "g1f3");
  assert.equal(findMove(pos, "e5"), null);
  assert.equal(findMove(pos, "Ke2"), null);
  const castle = parseFen("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
  assert.equal(uciOf(findMove(castle, "0-0")), "e1g1");
  assert.equal(uciOf(findMove(castle, "O-O-O")), "e1c1");
  const promote = parseFen("8/4P3/8/8/8/8/8/k3K3 w - - 0 1");
  assert.equal(uciOf(findMove(promote, "e8Q")), "e7e8q");
  assert.equal(uciOf(findMove(promote, "e8=N")), "e7e8n");
});

test("replay finds each end of a Game", () => {
  assert.deepEqual(replay(["f2f3", "e7e5", "g2g4", "d8h4"]).end, { reason: "checkmate", result: "0-1" });
  assert.equal(replay(["e2e4"]).end, null);
  const shuffle = ["g1f3", "g8f6", "f3g1", "f6g8", "g1f3", "g8f6", "f3g1", "f6g8"];
  assert.deepEqual(replay(shuffle).end, { reason: "repetition", result: "1/2-1/2" });
  assert.equal(replay(shuffle.slice(0, 7)).end, null);
  assert.throws(() => replay(["e2e5"]), /not legal/);
});
