// A Game as this client sees it: the Relay's read of the Game, replayed and checked with the rules, and
// the entries this Seat may append next. The Relay knows no chess, so every Move, digest, end flag and
// Result it carries is checked here (protocol.md "The entry", "The end of a Game").

import { replay, findMove, uciOf, play, digest, timeResult } from "./rules.js";

/** The Relay's log and this client's rules disagree: the Game is out of sync. */
export class OutOfSync extends Error {}
/** A Game this client cannot play: an unknown pin or Time Control. */
export class Unsupported extends Error {}

const SIDE = { w: "white", b: "black" };
const COLOR = { white: "w", black: "b" };
const otherSide = (side) => (side === "white" ? "black" : "white");
const winFor = (side) => (side === "white" ? "1-0" : "0-1");
const PINS = new Set(["1.0", "2.0", "3.0"]);
const RESULTS = new Set(["1-0", "0-1", "1/2-1/2"]);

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
 * Throws Unsupported for a pin or Time Control this client does not know, and OutOfSync when the
 * Relay's log and this client's rules disagree. The Result is the one the rules give, never the
 * Relay's word: a Result the Relay states is only compared with it.
 */
export function readGame(game) {
  if (!PINS.has(game.v)) throw new Unsupported(`the Game is pinned ${game.v}, which this client does not speak`);
  const timeControl = game.timeControl ?? { kind: "correspondence", days: game.daysPerMove };
  if (timeControl.kind !== "correspondence") throw new Unsupported(`the Game's Time Control is ${timeControl.kind}, which this client does not play`);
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
    if (e.kind === "move") {
      if (replayed.ends[ply] !== null) throw new OutOfSync(`entry ${e.seq} is a Move after the Game ended`);
      ply++;
    }
    if (e.ply !== ply) throw new OutOfSync(`entry ${e.seq} has ply ${e.ply}, not ${ply}`);
    if (e.hash !== digest(replayed.positions[ply])) throw new OutOfSync(`entry ${e.seq}'s digest is not this client's`);
    if (e.kind === "move") {
      const end = replayed.ends[ply];
      if (Boolean(e.end) !== (end !== null)) throw new OutOfSync(`entry ${e.seq}'s end flag disagrees with the rules`);
      if (e.end && e.result === undefined && game.v !== "1.0") throw new OutOfSync(`entry ${e.seq} ends the Game with no result`);
      if (e.end && e.result !== undefined && e.result !== end.result) {
        throw new OutOfSync(`entry ${e.seq}'s result ${e.result} is not ${end.result}`);
      }
    }
  }
  const position = replayed.positions.at(-1);
  const toMove = SIDE[position.turn];
  if (replayed.end !== null && game.status !== "closed") throw new OutOfSync("the rules end the Game, but the Relay has it open");
  const ended = endedOf(game, entries);
  const result = resultOf(ended, replayed.end, position, toMove, entries);
  return {
    v: game.v,
    gameId: game.gameId,
    status: game.status,
    side: game.side,
    timeControl,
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
    result,
  };
}

/** The Result of a closed Game as this client's rules give it, checked against what the Relay says. */
function resultOf(ended, end, position, toMove, entries) {
  if (ended === null) return null;
  const stated = (expected) => {
    if (ended.result !== undefined && ended.result !== expected) {
      throw new OutOfSync(`the Relay says the Result is ${ended.result}, the rules say ${expected}`);
    }
    return expected;
  };
  switch (ended.reason) {
    case "final-move":
      if (end === null) throw new OutOfSync("the Relay says a final Move closed the Game, but the rules do not end it");
      return stated(end.result);
    case "resignation":
      return stated(winFor(otherSide(ended.side)));
    case "agreement":
      return stated("1/2-1/2");
    case "time": {
      if (ended.side !== toMove) throw new OutOfSync(`the Relay says ${ended.side} ran out of time, but ${toMove} is to move`);
      const own = timeResult(position, COLOR[ended.side]).result;
      for (const e of entries.filter((e) => e.kind === "timeResult")) {
        if (e.result !== own) throw new OutOfSync(`entry ${e.seq}'s timeResult ${e.result} is not ${own}`);
      }
      if (ended.result !== undefined && !RESULTS.has(ended.result)) throw new OutOfSync(`the Relay's Result ${ended.result} is not a Result`);
      return ended.result === undefined ? null : stated(own);
    }
    default:
      throw new OutOfSync(`the Relay closed the Game for a reason this client does not know: ${ended.reason}`);
  }
}

/** The Result of a Game lost on time, as the rules give it (protocol.md "Losing on time"). */
export function timeResultOf(state) {
  return timeResult(state.position, COLOR[state.ended.side]).result;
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

/** The `contactOffer` this Seat appends with its Contact key: the previous entry's `ply`, the next `seq`. */
export function contactOfferEntry(state, contactKey) {
  return { ...base(state, "contactOffer"), contactKey };
}

/** The `timeResult` this Seat appends when it is the first to read a Game the Relay closed by time. */
export function timeResultEntry(state) {
  return { ...base(state, "timeResult"), result: timeResultOf(state) };
}

/** Whether this Game still needs a `timeResult` from either Seat. */
export const needsTimeResult = (state) =>
  state.v !== "1.0" && state.ended?.reason === "time" && state.ended.result === undefined;
