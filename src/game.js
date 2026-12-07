// A Game as this client sees it: the Relay's read of the Game, replayed and checked with the rules, and
// the entries this Seat may append next. The Relay knows no chess, so every Move, digest, end flag and
// Result it carries is checked here (protocol.md "The entry", "The end of a Game").

import { replay, findMove, uciOf, play, digest, onlyKing } from "./rules.js";

export class OutOfSync extends Error {}

const SIDE = { w: "white", b: "black" };
const otherSide = (side) => (side === "white" ? "black" : "white");
const winFor = (side) => (side === "white" ? "1-0" : "0-1");

/** How a closed log closed, for a pin 1 Game (no `ended`) as for a later one. */
function endedOf(game, entries) {
  if (game.ended !== undefined) return game.ended;
  if (game.status !== "closed") return null;
  const last = entries.findLast((e) => ["move", "resign", "drawAccept", "claim"].includes(e.kind));
  if (last?.kind === "resign") return { reason: "resignation", side: last.side };
  if (last?.kind === "drawAccept") return { reason: "agreement" };
  if (last?.kind === "claim") return { reason: "time", side: otherSide(last.side), result: winFor(last.side) };
  return { reason: "final-move" };
}

/**
 * Replays the `game` object of a `/v3/sync` result read with `since: 0`, checking every entry.
 * Throws OutOfSync when the Relay's log and this client's rules disagree.
 */
export function readGame(game) {
  const entries = game.entries;
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) throw new OutOfSync(`entry ${i + 1} has seq ${e.seq}`);
  });
  const moveEntries = entries.filter((e) => e.kind === "move");
  let replayed;
  try {
    replayed = replay(moveEntries.map((e) => e.uci));
  } catch (error) {
    throw new OutOfSync(error.message);
  }
  let ply = 0;
  for (const e of entries) {
    if (e.kind === "move") ply++;
    if (e.ply !== ply) throw new OutOfSync(`entry ${e.seq} has ply ${e.ply}, not ${ply}`);
    if (e.hash !== digest(replayed.positions[ply])) throw new OutOfSync(`entry ${e.seq}'s digest is not this client's`);
    if (e.kind === "move") {
      const ends = ply === moveEntries.length && replayed.end !== null;
      if (Boolean(e.end) !== ends) throw new OutOfSync(`entry ${e.seq}'s end flag disagrees with the rules`);
      if (e.end && e.result !== undefined && e.result !== replayed.end.result) {
        throw new OutOfSync(`entry ${e.seq}'s result ${e.result} is not ${replayed.end.result}`);
      }
    }
  }
  const position = replayed.positions.at(-1);
  const ended = endedOf(game, entries);
  const toMove = SIDE[position.turn];
  return {
    v: game.v,
    gameId: game.gameId,
    status: game.status,
    side: game.side,
    timeControl: game.timeControl ?? { kind: "correspondence", days: game.daysPerMove },
    latestSeq: game.latestSeq,
    latestPly: game.latestPly,
    openDrawBy: game.openDrawBy,
    deadline: game.deadline,
    serverTime: game.serverTime,
    entries,
    moves: moveEntries.map((e) => e.uci),
    sans: replayed.sans,
    position,
    toMove,
    myTurn: game.status === "active" && toMove === game.side,
    ended,
    result: resultOf(ended, position),
  };
}

function resultOf(ended, position) {
  if (ended === null) return null;
  if (ended.result) return ended.result;
  if (ended.reason === "resignation") return winFor(otherSide(ended.side));
  if (ended.reason === "agreement") return "1/2-1/2";
  return null;
}

/** The Result of a Game lost on time, as the rules give it (protocol.md "Losing on time"). */
export function timeResultOf(state) {
  const ranOut = state.ended.side;
  const winner = otherSide(ranOut);
  return onlyKing(state.position, winner === "white" ? "w" : "b") ? "1/2-1/2" : winFor(winner);
}

const base = (state, kind) => ({ v: state.v, seq: state.latestSeq + 1, ply: state.latestPly, kind, hash: digest(state.position) });

/** The `move` entry for [text], a Move in SAN or UCI. */
export function moveEntry(state, text) {
  if (state.status !== "active") throw new Error(state.status === "waiting" ? "nobody has taken the other Seat yet" : "the Game is over");
  if (!state.myTurn) throw new Error(`it is ${state.toMove}'s turn`);
  const move = findMove(state.position, text);
  if (!move) throw new Error(`${text} is not a legal Move here`);
  const uci = uciOf(move);
  const { end } = replay([...state.moves, uci]);
  const after = play(state.position, move);
  const entry = { v: state.v, seq: state.latestSeq + 1, ply: state.latestPly + 1, kind: "move", uci, hash: digest(after) };
  if (end) {
    entry.end = true;
    if (state.v !== "1.0") entry.result = end.result;
  }
  return entry;
}

export function drawOfferEntry(state) {
  if (state.status !== "active") throw new Error("the Game is not in play");
  if (state.myTurn || state.latestPly === 0) throw new Error("offer a draw after your own Move");
  if (state.openDrawBy === state.side) throw new Error("your draw offer is still open");
  return base(state, "drawOffer");
}

function answerDraw(state, kind) {
  if (!state.myTurn || state.openDrawBy !== otherSide(state.side)) throw new Error("there is no draw offer to answer");
  return base(state, kind);
}
export const drawAcceptEntry = (state) => answerDraw(state, "drawAccept");
export const drawDeclineEntry = (state) => answerDraw(state, "drawDecline");

export function resignEntry(state) {
  if (state.status !== "active") throw new Error("the Game is not in play");
  return base(state, "resign");
}

/** The `timeResult` this Seat appends when it is the first to read a Game the Relay closed by time. */
export function timeResultEntry(state) {
  return { ...base(state, "timeResult"), result: timeResultOf(state) };
}

/** Whether this Game still needs a `timeResult` from either Seat. */
export const needsTimeResult = (state) =>
  state.v !== "1.0" && state.ended?.reason === "time" && state.ended.result === undefined;
