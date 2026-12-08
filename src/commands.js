// What each command of bin/chessfax.js does. A command takes a context (where the Seats file is,
// which Relay, how to print) so that tests can run two clients side by side.
//
// A seat secret this client chooses (redeem, Find an opponent) is written to the Seats file before
// the request is sent, so a retry after a lost answer takes the same Seat (protocol.md [W9]). Every
// change to the Seats file goes through updateSeats: a lock, a fresh read, then the write, so two
// commands at once never lose each other's Seats. No lock is held while waiting on the Relay, except
// by `new`, whose secret exists only in the Relay's answer.

import { relayClient } from "./relay.js";
import { loadSeats, updateSeats, addGame, findGame, newSeatSecret } from "./seats.js";
import {
  readGame, moveEntry, drawOfferEntry, drawAcceptEntry, drawDeclineEntry, resignEntry,
  timeResultEntry, needsTimeResult, OutOfSync, Unsupported,
} from "./game.js";
import { checkGameInLog } from "./log.js";
import { follow } from "./live.js";
import { boardText } from "./rules.js";
import { isRefusal, refusalLine } from "./referee.js";

const SYNC_BATCH = 5;
const MATCH_POLL_MS = 5_000;

export function context({ seatsPath, relay, out = console.log, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket }) {
  return { seatsPath, defaultRelay: relay, out, relayFor: (base) => relayClient(base, fetchImpl), WebSocketImpl };
}

const timeControlOf = (days) => {
  if (![1, 3, 7].includes(days)) throw new Error("--days is 1, 3 or 7");
  return { kind: "correspondence", days };
};
const seatOf = (game) => ({ gameId: game.gameId, seatSecret: game.seatSecret });

export async function health(ctx) {
  const h = await ctx.relayFor(ctx.defaultRelay).health();
  ctx.out(`${ctx.defaultRelay}: protocol ${h.protocol}, majors ${h.majors.join(", ")}, commit ${h.commit}`);
  if (!h.majors.includes(3)) ctx.out("This Relay does not serve protocol 3 yet.");
  return h;
}

/**
 * Creates a Game with an Invite Code. The Relay makes this Seat's secret and returns it once, so the
 * Seats file is locked, read and proved writable before the request, and the Invite Code is printed
 * only once the secret is saved.
 */
export async function newGame(ctx, { side = "white", days = 3 }) {
  const relay = ctx.relayFor(ctx.defaultRelay);
  const timeControl = timeControlOf(days);
  const { game, inviteCode } = await updateSeats(ctx.seatsPath, async (seats, write) => {
    write();
    const created = await relay.createGame({ side, timeControl });
    const game = addGame(seats, {
      relay: ctx.defaultRelay, gameId: created.gameId, seatSecret: created.seatSecret, side: created.side,
      v: created.v, timeControl: created.timeControl,
    });
    return { game, inviteCode: created.inviteCode };
  });
  ctx.out(`Game ${game.name}: you play ${game.side}. Give your opponent this Invite Code: ${inviteCode}`);
  ctx.out(`It works once and expires in 48 hours.`);
  return { game, inviteCode };
}

const CODE_ALPHABET = /^[0-9A-HJKMNP-TV-Z]{8}$/;

/** An Invite Code as the Relay reads it (protocol.md): case, "-" and spaces ignored, O as 0, I and L as 1. */
export function normalInviteCode(text) {
  const code = text.toUpperCase().replace(/[-\s]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (!CODE_ALPHABET.test(code)) throw new Error(`${text} is not an Invite Code (8 letters and digits, such as ABCD-EFGH)`);
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

// Answers after which a pending redeem can never succeed with its secret.
const REDEEM_REFUSED = new Set(["invite_not_found", "invite_used", "bad_request"]);

/** Takes the other Seat of a Game with an Invite Code. */
export async function redeem(ctx, { code: text }) {
  const code = normalInviteCode(text);
  const pending = await updateSeats(ctx.seatsPath, (seats) => {
    const retry = seats.redeeming?.inviteCode === code && seats.redeeming.relay === ctx.defaultRelay;
    if (!retry) seats.redeeming = { relay: ctx.defaultRelay, inviteCode: code, seatSecret: newSeatSecret() };
    return seats.redeeming;
  });
  const ours = (seats) => seats.redeeming?.seatSecret === pending.seatSecret;
  let taken;
  try {
    taken = await ctx.relayFor(pending.relay).redeemInvite({ inviteCode: code, seatSecret: pending.seatSecret });
  } catch (error) {
    if (REDEEM_REFUSED.has(error.code)) {
      await updateSeats(ctx.seatsPath, (seats) => {
        if (ours(seats)) delete seats.redeeming;
      });
    }
    throw error;
  }
  const game = await updateSeats(ctx.seatsPath, (seats) => {
    if (ours(seats)) delete seats.redeeming;
    return addGame(seats, {
      relay: pending.relay, gameId: taken.gameId, seatSecret: pending.seatSecret, side: taken.side,
      v: taken.v, timeControl: taken.timeControl,
    });
  });
  ctx.out(`Game ${game.name}: you play ${game.side}.`);
  return game;
}

/** Cancels this Seat's unredeemed Invite Code. */
export async function cancelInvite(ctx, { name }) {
  const game = findGame(loadSeats(ctx.seatsPath), name);
  try {
    await ctx.relayFor(game.relay).cancelInvite(seatOf(game));
  } catch (error) {
    if (error.code === "invite_redeemed") {
      ctx.out(`Too late: your opponent has taken the other Seat. Game ${name} goes on.`);
      return;
    }
    if (error.code !== "game_not_found") throw error;
  }
  await updateSeats(ctx.seatsPath, (seats) => {
    seats.games = seats.games.filter((g) => !(g.gameId === game.gameId && g.relay === game.relay));
  });
  ctx.out(`Game ${name} cancelled.`);
}

/** Find an opponent: opens a Ticket and, unless [wait] is false, reads it until it is matched. */
export async function find(ctx, { days = 3, wait = true }) {
  const ticket = await updateSeats(ctx.seatsPath, (seats) => {
    seats.ticket ??= { relay: ctx.defaultRelay, seatSecret: newSeatSecret(), timeControl: timeControlOf(days) };
    return seats.ticket;
  });
  const relay = ctx.relayFor(ticket.relay);
  let answer = await relay.openTicket({ timeControl: ticket.timeControl, seatSecret: ticket.seatSecret });
  if (answer.status === "waiting") {
    ctx.out("Waiting for an opponent on the same Time Control…");
    const others = answer.waitingTimeControls ?? [];
    if (others.length) ctx.out(`Someone has waited longer at ${others.map((t) => daysText(t.days)).join(", ")}. To play there: switch-find --days ${others[0].days}`);
  }
  while (answer.status === "waiting" && wait) {
    await new Promise((resolve) => setTimeout(resolve, ctx.matchPollMs ?? MATCH_POLL_MS));
    answer = await relay.readTicket({ seatSecret: ticket.seatSecret });
  }
  if (answer.status !== "matched") return null;
  return takeMatch(ctx, ticket, answer);
}

/** Saves the Game a Ticket was matched to, on a fresh read of the Seats file, and closes the Ticket. */
async function takeMatch(ctx, ticket, matched) {
  const game = await updateSeats(ctx.seatsPath, (seats) => {
    if (seats.ticket?.seatSecret === ticket.seatSecret) seats.ticket = null;
    return addGame(seats, {
      relay: ticket.relay, gameId: matched.gameId, seatSecret: ticket.seatSecret, side: matched.side,
      v: matched.v, timeControl: matched.timeControl,
    });
  });
  ctx.out(`Matched. Game ${game.name}: you play ${game.side}.`);
  return game;
}

/**
 * Switches the waiting Ticket to [days], where an older Ticket waits ("Switching Time Control"): the
 * Game is the older Ticket's Time Control. When that player was matched first, the Ticket keeps waiting.
 */
export async function switchFind(ctx, { days }) {
  const { ticket } = loadSeats(ctx.seatsPath);
  if (!ticket) {
    ctx.out("No Find an opponent in progress.");
    return null;
  }
  try {
    return takeMatch(ctx, ticket, await ctx.relayFor(ticket.relay).switchTicket({ seatSecret: ticket.seatSecret, timeControl: timeControlOf(days) }));
  } catch (error) {
    if (error.code === "ticket_matched") return takeMatch(ctx, ticket, error.fields);
    if (error.code === "no_ticket_waiting") {
      ctx.out(`That player was just matched. Still waiting at ${daysText(ticket.timeControl.days)}.`);
      return null;
    }
    if (error.code !== "ticket_not_found") throw error;
  }
  await updateSeats(ctx.seatsPath, (seats) => {
    if (seats.ticket?.seatSecret === ticket.seatSecret) seats.ticket = null;
  });
  ctx.out("The Ticket expired. Run find again.");
  return null;
}

const daysText = (days) => (days === 1 ? "1 day" : `${days} days`);

/** Cancels the waiting Ticket, or takes the Game when the Matchmaker paired it first. */
export async function cancelFind(ctx) {
  const { ticket } = loadSeats(ctx.seatsPath);
  if (!ticket) {
    ctx.out("No Find an opponent in progress.");
    return null;
  }
  try {
    await ctx.relayFor(ticket.relay).cancelTicket({ seatSecret: ticket.seatSecret });
  } catch (error) {
    if (error.code === "ticket_matched") return takeMatch(ctx, ticket, error.fields);
    if (error.code !== "ticket_not_found") throw error;
  }
  await updateSeats(ctx.seatsPath, (seats) => {
    if (seats.ticket?.seatSecret === ticket.seatSecret) seats.ticket = null;
  });
  ctx.out("Find an opponent cancelled.");
  return null;
}

/** Reads Games through `POST /v3/sync`, five at a time. Only reads: it never appends. */
async function readGames(ctx, games) {
  const states = new Map();
  for (let i = 0; i < games.length; i += SYNC_BATCH) {
    const batch = games.slice(i, i + SYNC_BATCH);
    const byRelay = Map.groupBy(batch, (g) => g.relay);
    for (const [base, group] of byRelay) {
      const answer = await ctx.relayFor(base).sync(group.map((g) => ({ ...seatOf(g), since: 0 })));
      checkSyncAnswer(answer, group);
      answer.results.forEach((result, j) => states.set(group[j], result.ok ? readSafely(result.game) : { error: result.error }));
    }
  }
  return states;
}

/** A sync answer holds one result per Game asked for, in the same order, each for that Game. */
function checkSyncAnswer(answer, group) {
  const results = answer?.results;
  const fits = Array.isArray(results) && results.length === group.length && results.every((r, j) =>
    r !== null && typeof r === "object" && r.gameId === group[j].gameId &&
    (r.ok === true ? r.game?.gameId === group[j].gameId && Array.isArray(r.game.entries) : r.ok === false && typeof r.error?.code === "string"));
  if (!fits) throw new Error("the relay's sync answer does not match the Games asked for");
}

const TIME_RESULT_TRIES = 2;

/**
 * Appends the `timeResult` of each Game the Relay closed by time that has none yet, then reads it
 * again. When the other Seat appended first (`game_closed`, `seq_conflict`), the read shows its
 * entry. Tries at most twice per Game. A timeResult the referee refuses is dropped for good: the Seats
 * file remembers it (`timeResultRefused`), so no later read drafts it again and no read throws for it.
 */
async function appendTimeResults(ctx, states) {
  for (const [game, first] of states) {
    let state = first;
    for (let i = 0; i < TIME_RESULT_TRIES && isDue(game, state); i++) {
      const entry = timeResultEntry(state);
      try {
        await appendEntry(ctx, game, entry);
      } catch (error) {
        if (isRefusal(error)) {
          await dropTimeResult(ctx, game, entry, error);
          break;
        }
        if (error.code !== "game_closed" && error.code !== "seq_conflict") throw error;
      }
      state = (await readGames(ctx, [game])).get(game);
    }
    states.set(game, state);
  }
  return states;
}

async function dropTimeResult(ctx, game, entry, error) {
  game.timeResultRefused = true;
  await updateSeats(ctx.seatsPath, (seats) => {
    const saved = seats.games.find((g) => g.gameId === game.gameId && g.relay === game.relay);
    if (saved) saved.timeResultRefused = true;
  });
  (ctx.notice ?? ctx.out)(refusalLine(entry, error));
}

const refusedTimeResult = (ctx, game) =>
  game.timeResultRefused || Boolean(loadSeats(ctx.seatsPath).games.find((g) => g.gameId === game.gameId && g.relay === game.relay)?.timeResultRefused);

const isDue = (game, state) => !game.timeResultRefused && !state.error && !state.outOfSync && !state.unsupported && needsTimeResult(state);

function readSafely(game) {
  try {
    return readGame(game);
  } catch (error) {
    if (error instanceof OutOfSync) return { outOfSync: error.message, v: game.v };
    if (error instanceof Unsupported) return { unsupported: error.message, v: game.v };
    throw error;
  }
}

/** Reads one Game; with [settle], first appends its `timeResult` when one is due. */
async function readOne(ctx, game, { settle = false } = {}) {
  let states = await readGames(ctx, [game]);
  if (settle) states = await appendTimeResults(ctx, states);
  const state = states.get(game);
  if (state.error) throw new Error(`Game ${game.name}: ${state.error.code}`);
  if (state.outOfSync) throw new Error(`Game ${game.name} is out of sync: ${state.outOfSync}`);
  if (state.unsupported) throw new Error(`Game ${game.name}: ${state.unsupported}. Update the client.`);
  return state;
}

function appendEntry(ctx, game, entry) {
  return ctx.relayFor(game.relay).append({ ...seatOf(game), entry });
}

export const summary = (state) => {
  if (state.error) return state.error.code;
  if (state.outOfSync) return `out of sync (${state.outOfSync})`;
  if (state.unsupported) return `not playable by this client (${state.unsupported})`;
  if (state.status === "waiting") return "waiting for the other Seat";
  if (state.status === "closed") return `over: ${state.result ?? "result to come"} (${state.ended.reason})`;
  const draw = state.openDrawBy && state.openDrawBy !== state.side ? ", draw offered to you" : "";
  return `${state.myTurn ? "your move" : `${state.toMove} to move`}, ${state.moves.length} ${state.moves.length === 1 ? "Move" : "Moves"}${draw}`;
};

/** Lists the Seats in the file with each Game's state. Prints no secret and no id. */
export async function games(ctx) {
  const seats = loadSeats(ctx.seatsPath);
  if (seats.ticket) ctx.out(`Find an opponent: waiting (days ${seats.ticket.timeControl.days})`);
  if (seats.games.length === 0) ctx.out("No Games. Start one with: chessfax new");
  const states = await appendTimeResults(ctx, await readGames(ctx, seats.games));
  for (const game of seats.games) ctx.out(`${game.name}  ${game.side.padEnd(5)}  ${summary(states.get(game))}`);
  return states;
}

export async function show(ctx, { name }) {
  const game = findGame(loadSeats(ctx.seatsPath), name);
  const state = await readOne(ctx, game, { settle: true });
  printGame(ctx, game, state);
  return state;
}

function printGame(ctx, game, state) {
  ctx.out(boardText(state.position));
  const pairs = [];
  for (let i = 0; i < state.sans.length; i += 2) pairs.push(`${i / 2 + 1}. ${state.sans.slice(i, i + 2).join(" ")}`);
  if (pairs.length) ctx.out(pairs.join("  "));
  ctx.out(`Game ${game.name}, you play ${game.side}: ${summary(state)}`);
}

const ACTIONS = {
  move: moveEntry,
  "offer-draw": drawOfferEntry,
  "accept-draw": drawAcceptEntry,
  "decline-draw": drawDeclineEntry,
  resign: resignEntry,
};

/**
 * Appends one entry: a Move (SAN or UCI), a draw offer or answer, or a resignation. A refusal of the
 * referee (422) is the entry rolled back: no read, no resend, one line for the player.
 */
export async function act(ctx, { name, action, text }) {
  const game = findGame(loadSeats(ctx.seatsPath), name);
  const state = await readOne(ctx, game, { settle: true });
  const entry = ACTIONS[action](state, text);
  try {
    await appendEntry(ctx, game, entry);
  } catch (error) {
    if (error.code === "seq_conflict") throw new Error("your opponent acted first; read the Game again with: chessfax show " + name);
    if (error.code === "time_up") throw new Error(`time is up: ${error.fields.side} ran out`);
    if (isRefusal(error)) throw new Error(refusalLine(entry, error));
    throw error;
  }
  const after = await readOne(ctx, game);
  ctx.out(`Game ${name}: ${summary(after)}`);
  return after;
}

/**
 * Holds the live socket for one Game and prints each change; typed lines act on the Game (a Move,
 * "draw", "accept", "decline", "resign"). Without a socket it polls.
 */
export async function play(ctx, { name, input = null, signal }) {
  const game = findGame(loadSeats(ctx.seatsPath), name);
  let lastSeq = -1;
  const readAndPrint = async () => {
    const state = await readOne(ctx, game, { settle: true });
    if (state.latestSeq !== lastSeq) printGame(ctx, game, state);
    lastSeq = state.latestSeq;
    return state;
  };
  const words = { draw: "offer-draw", accept: "accept-draw", decline: "decline-draw", resign: "resign" };
  input?.on("line", async (line) => {
    const text = line.trim();
    if (!text) return;
    try {
      // play prints the Game itself; a refused timeResult found on the way is still said.
      await act({ ...ctx, out: () => {}, notice: ctx.out }, { name, action: words[text] ?? "move", text });
    } catch (error) {
      ctx.out(error.message);
    }
  });
  let presence = null;
  return follow({
    relay: ctx.relayFor(game.relay),
    seat: seatOf(game),
    readGame: readAndPrint,
    // A Game whose timeResult the referee refused is over for this Seat: only the other can settle it.
    isOver: (state) => state.status === "closed" && (!needsTimeResult(state) || refusedTimeResult(ctx, game)),
    onPresence: (message) => {
      if (message.live !== presence) ctx.out(message.live ? "Live: your opponent has this Game open." : "Your opponent is away.");
      presence = message.live;
    },
    onNote: ctx.out,
    signal,
    WebSocketImpl: ctx.WebSocketImpl,
    timing: ctx.liveTiming,
  });
}

/** Checks a finished Game in the Public Log. */
export async function checkLog(ctx, { name }) {
  const game = findGame(loadSeats(ctx.seatsPath), name);
  const state = await readOne(ctx, game);
  const found = await checkGameInLog(ctx.relayFor(game.relay), state);
  if (found === null) {
    ctx.out(`Game ${name} is not in the Public Log yet. A day is published after it is sealed, at 00:05 UTC the next day.`);
  } else if (found.redacted) {
    ctx.out(`Game ${name} is in the Public Log of ${found.day}, redacted.`);
  } else {
    ctx.out(`Game ${name} is in the Public Log of ${found.day} as entry ${found.i + 1} of ${found.count}.`);
    ctx.out(`Its Entry Hash ${found.h} and the proof lead to the day's Fingerprint ${found.fingerprint}.`);
  }
  return found;
}
