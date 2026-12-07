// The rules of chess this client needs: legal Moves, SAN and UCI, the end of a Game, and the digest
// two clients compare (protocol.md "Conventions"). The Relay knows no chess, so each client checks
// every Move itself.
//
// A square is a number from 0 (a1) to 63 (h8): file + 8 * rank. A piece is one letter, upper case for
// White and lower case for Black: P N B R Q K.

import { createHash } from "node:crypto";

export const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const fileOf = (sq) => sq % 8;
const rankOf = (sq) => (sq - (sq % 8)) / 8;
const onBoard = (file, rank) => file >= 0 && file < 8 && rank >= 0 && rank < 8;
const colorOf = (piece) => (piece === piece.toUpperCase() ? "w" : "b");
const typeOf = (piece) => piece.toUpperCase();
const other = (color) => (color === "w" ? "b" : "w");

export const squareName = (sq) => "abcdefgh"[fileOf(sq)] + String(rankOf(sq) + 1);
export const parseSquare = (name) => "abcdefgh".indexOf(name[0]) + 8 * (Number(name[1]) - 1);

const STEPS = {
  N: [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]],
  K: [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]],
};
const RAYS = {
  B: [[1, 1], [-1, 1], [-1, -1], [1, -1]],
  R: [[1, 0], [0, 1], [-1, 0], [0, -1]],
};
RAYS.Q = [...RAYS.B, ...RAYS.R];

// The castling right each corner and king square holds. A Move from or to the square removes it.
const RIGHTS_AT = { 0: "Q", 4: "KQ", 7: "K", 56: "q", 60: "kq", 63: "k" };
const CASTLES = [
  { right: "K", king: 4, to: 6, rook: 7, rookTo: 5, empty: [5, 6], safe: [4, 5, 6] },
  { right: "Q", king: 4, to: 2, rook: 0, rookTo: 3, empty: [1, 2, 3], safe: [4, 3, 2] },
  { right: "k", king: 60, to: 62, rook: 63, rookTo: 61, empty: [61, 62], safe: [60, 61, 62] },
  { right: "q", king: 60, to: 58, rook: 56, rookTo: 59, empty: [57, 58, 59], safe: [60, 59, 58] },
];

/** Reads a FEN. The counters are optional. */
export function parseFen(fen) {
  const [placement, turn, castling, ep, halfmove = "0", fullmove = "1"] = fen.trim().split(/\s+/);
  const board = new Array(64).fill(null);
  placement.split("/").forEach((row, i) => {
    let file = 0;
    for (const ch of row) {
      if (/[1-8]/.test(ch)) file += Number(ch);
      else board[file++ + 8 * (7 - i)] = ch;
    }
  });
  return {
    board,
    turn,
    castling: castling === "-" ? "" : castling,
    ep: ep === "-" ? null : parseSquare(ep),
    halfmove: Number(halfmove),
    fullmove: Number(fullmove),
  };
}

export const startPosition = () => parseFen(START_FEN);

/** Whether a piece of [by] attacks [sq]. */
function attacked(board, sq, by) {
  const f = fileOf(sq), r = rankOf(sq);
  const pieceAt = (file, rank) => (onBoard(file, rank) ? board[file + 8 * rank] : null);
  const is = (piece, type) => piece !== null && colorOf(piece) === by && typeOf(piece) === type;
  const pawnRank = by === "w" ? r - 1 : r + 1;
  if (is(pieceAt(f - 1, pawnRank), "P") || is(pieceAt(f + 1, pawnRank), "P")) return true;
  for (const [df, dr] of STEPS.N) if (is(pieceAt(f + df, r + dr), "N")) return true;
  for (const [df, dr] of STEPS.K) if (is(pieceAt(f + df, r + dr), "K")) return true;
  for (const [type, rays] of [["B", RAYS.B], ["R", RAYS.R]]) {
    for (const [df, dr] of rays) {
      let file = f + df, rank = r + dr;
      while (onBoard(file, rank)) {
        const piece = board[file + 8 * rank];
        if (piece !== null) {
          if (is(piece, type) || is(piece, "Q")) return true;
          break;
        }
        file += df;
        rank += dr;
      }
    }
  }
  return false;
}

export function inCheck(pos) {
  const king = pos.board.indexOf(pos.turn === "w" ? "K" : "k");
  return attacked(pos.board, king, other(pos.turn));
}

/** Every Move the side to move could make if its own king's safety did not count. */
function candidateMoves(pos) {
  const { board, turn } = pos;
  const moves = [];
  const own = (piece) => piece !== null && colorOf(piece) === turn;
  for (let from = 0; from < 64; from++) {
    const piece = board[from];
    if (!own(piece)) continue;
    const f = fileOf(from), r = rankOf(from), type = typeOf(piece);
    const add = (to, promotion = null) => moves.push({ from, to, promotion });
    if (type === "P") {
      const forward = turn === "w" ? 1 : -1;
      const lastRank = turn === "w" ? 7 : 0;
      const addPawn = (to) => {
        if (rankOf(to) === lastRank) for (const p of "qrbn") add(to, p);
        else add(to);
      };
      const one = from + 8 * forward;
      if (board[one] === null) {
        addPawn(one);
        const startRank = turn === "w" ? 1 : 6;
        if (r === startRank && board[one + 8 * forward] === null) add(one + 8 * forward);
      }
      for (const df of [-1, 1]) {
        if (!onBoard(f + df, r + forward)) continue;
        const to = one + df;
        if ((board[to] !== null && !own(board[to])) || to === pos.ep) addPawn(to);
      }
    } else if (type === "N" || type === "K") {
      for (const [df, dr] of STEPS[type]) {
        if (!onBoard(f + df, r + dr)) continue;
        const to = f + df + 8 * (r + dr);
        if (!own(board[to])) add(to);
      }
    } else {
      for (const [df, dr] of RAYS[type]) {
        let file = f + df, rank = r + dr;
        while (onBoard(file, rank)) {
          const to = file + 8 * rank;
          if (own(board[to])) break;
          add(to);
          if (board[to] !== null) break;
          file += df;
          rank += dr;
        }
      }
    }
  }
  for (const c of CASTLES) {
    if (!pos.castling.includes(c.right) || colorOf(c.right) !== turn) continue;
    if (board[c.king] !== (turn === "w" ? "K" : "k") || board[c.rook] !== (turn === "w" ? "R" : "r")) continue;
    if (c.empty.some((sq) => board[sq] !== null)) continue;
    if (c.safe.some((sq) => attacked(board, sq, other(turn)))) continue;
    moves.push({ from: c.king, to: c.to, promotion: null });
  }
  return moves;
}

/** The Position after [move], which must be one of [pos]'s candidate Moves. */
export function play(pos, move) {
  const board = pos.board.slice();
  const piece = board[move.from];
  const type = typeOf(piece);
  let capture = board[move.to] !== null;
  if (type === "P" && move.to === pos.ep) {
    board[move.to + (pos.turn === "w" ? -8 : 8)] = null;
    capture = true;
  }
  const castle = type === "K" ? CASTLES.find((c) => c.king === move.from && c.to === move.to) : undefined;
  if (castle) {
    board[castle.rookTo] = board[castle.rook];
    board[castle.rook] = null;
  }
  board[move.to] = move.promotion ? (pos.turn === "w" ? move.promotion.toUpperCase() : move.promotion) : piece;
  board[move.from] = null;
  const lost = (RIGHTS_AT[move.from] ?? "") + (RIGHTS_AT[move.to] ?? "");
  return {
    board,
    turn: other(pos.turn),
    castling: [...pos.castling].filter((right) => !lost.includes(right)).join(""),
    ep: type === "P" && Math.abs(move.to - move.from) === 16 ? (move.from + move.to) / 2 : null,
    halfmove: type === "P" || capture ? 0 : pos.halfmove + 1,
    fullmove: pos.turn === "b" ? pos.fullmove + 1 : pos.fullmove,
  };
}

export function legalMoves(pos) {
  return candidateMoves(pos).filter((move) => {
    const after = play(pos, move);
    return !inCheck({ ...after, turn: pos.turn });
  });
}

export const uciOf = (move) => squareName(move.from) + squareName(move.to) + (move.promotion ?? "");

/** The SAN of [move] in [pos], with + or # when it gives check or mate. */
export function sanOf(pos, move, legal = legalMoves(pos)) {
  const piece = pos.board[move.from];
  const type = typeOf(piece);
  let san;
  if (type === "K" && Math.abs(move.to - move.from) === 2) {
    san = move.to > move.from ? "O-O" : "O-O-O";
  } else if (type === "P") {
    const capture = fileOf(move.from) !== fileOf(move.to);
    san = (capture ? "abcdefgh"[fileOf(move.from)] + "x" : "") + squareName(move.to);
    if (move.promotion) san += "=" + move.promotion.toUpperCase();
  } else {
    const rivals = legal.filter((m) => m.to === move.to && m.from !== move.from && pos.board[m.from] === piece);
    let from = "";
    if (rivals.length > 0) {
      if (rivals.every((m) => fileOf(m.from) !== fileOf(move.from))) from = squareName(move.from)[0];
      else if (rivals.every((m) => rankOf(m.from) !== rankOf(move.from))) from = squareName(move.from)[1];
      else from = squareName(move.from);
    }
    san = type + from + (pos.board[move.to] !== null ? "x" : "") + squareName(move.to);
  }
  const after = play(pos, move);
  if (inCheck(after)) san += legalMoves(after).length > 0 ? "+" : "#";
  return san;
}

/**
 * The legal Move that [text] names, in UCI (e2e4, e7e8q) or SAN (e4, Nf3, exd5, O-O, e8=Q), or null.
 * SAN is matched against the SAN of every legal Move, with check marks, annotations and the = of a
 * promotion optional, and 0-0 read as O-O.
 */
export function findMove(pos, text) {
  const legal = legalMoves(pos);
  const uci = text.trim().toLowerCase();
  if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) {
    const byUci = legal.find((m) => uciOf(m) === uci);
    if (byUci) return byUci;
  }
  const plain = (san) => san.replace(/[+#!?]/g, "").replace(/0/g, "O").replace("=", "");
  const wanted = plain(text.trim());
  return legal.find((m) => plain(sanOf(pos, m, legal)) === wanted) ?? null;
}

/** Whether neither side can ever give mate: king against king, with at most one knight or same-coloured bishops. */
function deadPosition(board) {
  const rest = [];
  board.forEach((piece, sq) => {
    if (piece !== null && typeOf(piece) !== "K") rest.push({ type: typeOf(piece), shade: (fileOf(sq) + rankOf(sq)) % 2 });
  });
  if (rest.length === 0) return true;
  if (rest.length === 1 && (rest[0].type === "N" || rest[0].type === "B")) return true;
  return rest.every((p) => p.type === "B") && new Set(rest.map((p) => p.shade)).size === 1;
}

/** The en passant square, only when an en passant capture is legal. */
function liveEp(pos) {
  if (pos.ep === null) return null;
  const pawn = pos.turn === "w" ? "P" : "p";
  return legalMoves(pos).some((m) => m.to === pos.ep && pos.board[m.from] === pawn) ? pos.ep : null;
}

/** The canonical FEN: castling in KQkq order, an en passant square only when its capture is legal. */
export function canonicalFen(pos) {
  const rows = [];
  for (let rank = 7; rank >= 0; rank--) {
    let row = "", empty = 0;
    for (let file = 0; file < 8; file++) {
      const piece = pos.board[file + 8 * rank];
      if (piece === null) empty++;
      else {
        row += (empty || "") + piece;
        empty = 0;
      }
    }
    rows.push(row + (empty || ""));
  }
  const castling = [..."KQkq"].filter((r) => pos.castling.includes(r)).join("") || "-";
  const ep = liveEp(pos);
  return [rows.join("/"), pos.turn, castling, ep === null ? "-" : squareName(ep), pos.halfmove, pos.fullmove].join(" ");
}

/** The digest (`hash`): SHA-256, lowercase hex, of the first four fields of the canonical FEN. */
export function digest(pos) {
  const firstFour = canonicalFen(pos).split(" ").slice(0, 4).join(" ");
  return createHash("sha256").update(firstFour).digest("hex");
}

/**
 * Replays [uci] Moves from [startFen] (the start Position by default). Returns each Position with each
 * Move's SAN, the Result of every Position (`ends[i]` for `positions[i]`, as the Result rules give it
 * with the repetitions so far) and `end`, the last one's. Throws on the first Move that is not legal.
 */
export function replay(uci, startFen = START_FEN) {
  let pos = parseFen(startFen);
  const positions = [pos];
  const sans = [];
  const seen = new Map();
  const key = (p) => canonicalFen(p).split(" ").slice(0, 4).join(" ");
  seen.set(key(pos), 1);
  const ends = [endOf(pos, false)];
  for (const [i, text] of uci.entries()) {
    const legal = legalMoves(pos);
    const move = legal.find((m) => uciOf(m) === text);
    if (!move) throw new Error(`Move ${i + 1} (${text}) is not legal`);
    sans.push(sanOf(pos, move, legal));
    pos = play(pos, move);
    positions.push(pos);
    const k = key(pos);
    seen.set(k, (seen.get(k) ?? 0) + 1);
    ends.push(endOf(pos, seen.get(k) >= 3));
  }
  return { positions, sans, ends, end: ends.at(-1) };
}

const RESULT_OF = { w: "1-0", b: "0-1" };

/**
 * The Result of [pos] (protocol vectors/README.md "The Result rules"), or null while the Game goes on:
 * { result, reason } with reason "checkmate", "stalemate", "insufficientMaterial", "repetition" or
 * "fiftyMoveRule". [repeated] says that the Position has now occurred three times.
 */
export function endOf(pos, repeated = false) {
  const mover = other(pos.turn);
  if (legalMoves(pos).length === 0) {
    if (inCheck(pos)) return { result: RESULT_OF[mover], reason: "checkmate" };
    return { result: "1/2-1/2", reason: "stalemate" };
  }
  if (deadPosition(pos.board)) return { result: "1/2-1/2", reason: "insufficientMaterial" };
  if (repeated) return { result: "1/2-1/2", reason: "repetition" };
  if (pos.halfmove >= 100) return { result: "1/2-1/2", reason: "fiftyMoveRule" };
  return null;
}

/** Whether [color] has only its king left, so it can never give mate (FIDE 6.9, the exact case). */
export const onlyKing = (pos, color) =>
  pos.board.every((piece) => piece === null || colorOf(piece) !== color || typeOf(piece) === "K");

/**
 * The Result when [ranOut] ("w" or "b", by default the side to move) runs out of time: the other side
 * wins, unless it has only its king left, which is a draw.
 */
export function timeResult(pos, ranOut = pos.turn) {
  const winner = other(ranOut);
  if (onlyKing(pos, winner)) return { result: "1/2-1/2", reason: "insufficientMaterial" };
  return { result: RESULT_OF[winner], reason: "time" };
}

/** A text board, White at the bottom, for a terminal. */
export function boardText(pos) {
  const lines = [];
  for (let rank = 7; rank >= 0; rank--) {
    let line = `${rank + 1} `;
    for (let file = 0; file < 8; file++) line += " " + (pos.board[file + 8 * rank] ?? ".");
    lines.push(line);
  }
  lines.push("   a b c d e f g h");
  return lines.join("\n");
}
