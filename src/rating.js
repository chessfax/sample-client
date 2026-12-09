// The rating note of protocol v3.4 as a phone holds it: reading and checking a note the Relay
// answers, what is due (a settle, a renewal), and how a rating is shown. No I/O. The note's bytes and
// signature are protocol/rating/note.js, the reference code of chessfax/protocol, used as it is.

import { decode, verify, unb64u, b64u, dayNumber } from "../protocol/rating/note.js";

/** A rating is provisional while its deviation is above 110.00 (protocol.md "The note"). */
export const PROVISIONAL_ABOVE = 11000;
/** A phone renews a note that is more than 90 days old ("Renewing a note"). */
export const RENEW_AFTER_DAYS = 90;
/** The answers that mean the note is lost, when no request of this phone with it waits for an answer. */
export const LOST = new Set(["bad_note", "note_spent", "note_expired"]);
/**
 * The answers to a request with a note that did not use it: the phone keeps its note and the request is
 * done. Any other answer (a 5xx, no answer at all) may have used it, so the same request is sent again.
 */
export const NOT_USED = new Set([
  "bad_request", "body_too_large", "method_not_allowed", "upgrade_required", "note_full", "note_overdue", "game_not_over",
  "rate_limited", "matchmaker_full", "unsupported_time_control", "unsupported_version",
]);

export const dayOf = (ms) => Math.floor(ms / 86_400_000);

/** The fields of a note's text: { kid, rating, deviation, volatility, games, conduct, day, open (tokens as text) }. Throws on a note that is not well formed. */
export function readNote(text) {
  const decoded = decode(text);
  if (decoded.error) throw new Error(`the relay answered a rating note that is not well formed (${decoded.error})`);
  return { ...decoded.note, open: decoded.note.open.map(b64u) };
}

/**
 * Checks a note the Relay answered before the phone keeps it (protocol.md "What the phone does with this
 * (v3.4)"): well formed, its `kid` one of [keys] (the `keys` of `GET /v3/note/keys`), its signature good
 * under that key, and, when [open] is given, holding exactly those tokens: the presented note's, plus the
 * Ticket's token after a Ticket, less the settled ones after a settle, the same after a renewal. Returns
 * its fields, or throws; the error has `unknownKid` set when only the kid was not listed, the one failure
 * a fresh read of the keys can cure.
 */
export async function checkNote(text, keys, { open } = {}) {
  const decoded = decode(text);
  if (decoded.error) throw new Error(`the relay answered a rating note that is not well formed (${decoded.error})`);
  const key = keys.find((k) => k.kid === decoded.note.kid);
  if (!key) {
    throw Object.assign(new Error("the relay answered a rating note signed by a key it does not list; your note was not replaced"), { unknownKid: true });
  }
  const raw = unb64u(key.publicKey);
  if (raw?.length !== 32 || !(await verify(decoded, raw))) {
    throw new Error("the relay answered a rating note that its published keys do not sign; your note was not replaced");
  }
  const note = readNote(text);
  if (open !== undefined && !sameTokens(note.open, open)) {
    throw new Error("the relay answered a rating note whose open Games are not the ones the request leaves; your note was not replaced");
  }
  return note;
}

function sameTokens(a, b) {
  const [x, y] = [[...a].sort(), [...b].sort()];
  return x.length === y.length && x.every((t, i) => t === y[i]);
}

/** Whether [note] (fields from readNote) is more than 90 days old on [day] (days since 1970-01-01). */
export const dueForRenewal = (note, day) => day - dayNumber(note.day) > RENEW_AFTER_DAYS;

const points = (hundredths) => Math.floor(hundredths / 100 + 0.5);

/** A rating as a phone shows it: whole points, with "?" while it is provisional or [unsettled] (a finished Game not counted yet). */
export const ratingText = ({ rating, deviation }, unsettled = false) =>
  `${points(rating)}${deviation > PROVISIONAL_ABOVE || unsettled ? "?" : ""}`;

export const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** One side's numbers from a Game's `rating` object, or a note: rating, deviation, rated Games, conduct. */
export const numbersText = (side, unsettled = false) =>
  `${ratingText(side, unsettled)} (deviation ${points(side.deviation)}, ${plural(side.games, "rated Game")}, conduct ${side.conduct})`;

/** A settled result in words: "a win", "a loss, with a conduct point", "unrated". */
export const outcomeText = (entry) =>
  entry.outcome !== "rated" ? "unrated" : ["a loss", "a draw", "a win"][entry.score] + (entry.conduct ? ", with a conduct point" : "");
