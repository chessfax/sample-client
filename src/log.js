// Checking a finished Game in the Public Log (protocol.md "The Public Log", "The Public Log (v3)").
// The client builds its Game's Log Entry from its own record of the Game, asks the Relay for that one
// entry with `POST /v3/log/entry` (never a whole day), and checks the inclusion proof against the
// day's Fingerprint and the chain of days from `GET /v3/log`.

import { createHash } from "node:crypto";

const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
export const sha256hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
export const ZERO = "0".repeat(64);

const DAY_MS = 86_400_000;
const utcDay = (ms) => Math.floor(ms / DAY_MS);
export const dateOf = (ms) => new Date(utcDay(ms) * DAY_MS).toISOString().slice(0, 10);
const nextDate = (day) => dateOf(Date.parse(`${day}T00:00:00Z`) + DAY_MS);

const canonicalTimeControl = (tc) =>
  tc.kind === "correspondence"
    ? `{"kind":"correspondence","days":${tc.days}}`
    : `{"kind":"${tc.kind}","base":${tc.base},"increment":${tc.increment}}`;

/** A Log Entry's canonical JSON: these keys, in this order, no spaces (protocol.md "Log Entry"). */
export const canonicalEntry = (e) =>
  `{"game":"${e.game}","timeControl":${canonicalTimeControl(e.timeControl)},"moves":${JSON.stringify(e.moves)},` +
  `"days":${JSON.stringify(e.days)},"endDay":${e.endDay},"ending":"${e.ending}","result":"${e.result}"}`;

export const canonicalDayRecord = (d) => `{"day":"${d.day}","prev":"${d.prev}","count":${d.count},"root":"${d.root}"}`;

/**
 * The Log Entry of a finished Game (from src/game.js `readGame`) and its Entry Hash, with the Log Day
 * its end time falls on. A Game closed by time is not handled: its end time is the moment the Relay
 * closed it, which no answer gives a client.
 */
export function logEntryOf(state) {
  if (state.v === "1.0") throw new Error("a Game pinned 1.0 never enters the Public Log");
  if (state.status !== "closed") throw new Error("the Game has not ended");
  if (state.moves.length === 0) throw new Error("a Game with no Move does not enter the Public Log");
  if (state.ended.reason === "time") throw new Error("this client does not check a Game lost on time (see README)");
  const moves = state.entries.filter((e) => e.kind === "move");
  const closing = state.entries.find((e) => ["resign", "drawAccept"].includes(e.kind) || (e.kind === "move" && e.end));
  const first = utcDay(moves[0].serverTime);
  const fields = {
    game: sha256hex(state.gameId),
    timeControl: state.timeControl,
    moves: moves.map((e) => e.uci),
    days: moves.map((e) => utcDay(e.serverTime) - first + 1),
    endDay: utcDay(closing.serverTime) - first + 1,
    ending: state.ended.reason,
    result: state.result,
  };
  return { fields, h: sha256hex(canonicalEntry(fields)), endDate: dateOf(closing.serverTime) };
}

/**
 * The Merkle root rebuilt from an Entry Hash, its position [i] in a day of [count] entries and its
 * audit path: RFC 9162 section 2.1.3.2. Throws on an [i] outside the day or a path of the wrong length.
 */
export function rootFromProof(h, i, count, proof) {
  if (!(i >= 0 && i < count)) throw new Error(`position ${i} is outside a day of ${count}`);
  let fn = i, sn = count - 1;
  let r = sha256([0], Buffer.from(h, "hex"));
  for (const p of proof.map((x) => Buffer.from(x, "hex"))) {
    if (sn === 0) throw new Error("the proof is too long");
    if (fn % 2 === 1 || fn === sn) {
      r = sha256([1], p, r);
      while (fn % 2 === 0 && fn !== 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else {
      r = sha256([1], r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  if (sn !== 0) throw new Error("the proof is too short");
  return r.toString("hex");
}

/** Checks `GET /v3/log`: the days run without a gap, each Fingerprint is its record's, each `prev` the day before's. */
export function checkIndex(index) {
  let prev = ZERO, expected = index.first;
  for (const d of index.days) {
    if (d.day !== expected) throw new Error(`the log index skips from ${expected} to ${d.day}`);
    if (d.prev !== prev) throw new Error(`${d.day}'s prev is not the day before's Fingerprint`);
    if (sha256hex(canonicalDayRecord(d)) !== d.fingerprint) throw new Error(`${d.day}'s Fingerprint is not its record's`);
    prev = d.fingerprint;
    expected = nextDate(d.day);
  }
  return new Map(index.days.map((d) => [d.day, d]));
}

/**
 * Finds [state]'s Game in the Public Log through [relay] and checks it. The entry is in the Log Day
 * of the Game's end, or a later one when that day was already sealed when it arrived; this tries the
 * end's day and the next [tries] - 1 sealed days. Returns where it was found, or null when it is not
 * in any of them yet.
 */
export async function checkGameInLog(relay, state, tries = 3) {
  const { fields, h, endDate } = logEntryOf(state);
  const days = checkIndex(await relay.logIndex());
  const candidates = [...days.keys()].filter((day) => day >= endDate).slice(0, tries);
  for (const day of candidates) {
    let answer;
    try {
      answer = await relay.logEntry({ day, h });
    } catch (error) {
      if (error.code === "not_found") continue;
      throw error;
    }
    if (answer.entry.h !== h) throw new Error(`the Relay answered with another entry (${answer.entry.h})`);
    if (answer.entry.redacted) return { day, h, i: answer.i, count: answer.count, redacted: true };
    const { h: _, ...served } = answer.entry;
    if (sha256hex(canonicalEntry(served)) !== h) throw new Error("the served entry does not hash to its h");
    if (canonicalEntry(served) !== canonicalEntry(fields)) throw new Error("the published entry is not this Game as this client has it");
    const root = rootFromProof(h, answer.i, answer.count, answer.proof);
    const record = { day, prev: answer.prev, count: answer.count, root };
    const row = days.get(day);
    if (sha256hex(canonicalDayRecord(record)) !== row.fingerprint) throw new Error(`the proof does not lead to ${day}'s Fingerprint`);
    return { day, h, i: answer.i, count: answer.count, fingerprint: row.fingerprint, redacted: false };
  }
  return null;
}
