// The refusals of the referee (protocol.md "v3.1"): the Relay judges every append against the rules and
// answers 422 `illegal_move`, `wrong_result` or `wrong_hash` to an entry they refuse. The entry is not
// stored and the Game goes on. This client never resends a refused entry, and never builds another
// from the `result` or `hash` the refusal returns: those are for the player and for logs.

import { RelayError } from "./transport.js";

const REFEREE_CODES = new Set(["illegal_move", "wrong_result", "wrong_hash"]);

/** Whether [error] is the referee's refusal of an appended entry. */
export const isRefusal = (error) => error instanceof RelayError && error.status === 422 && REFEREE_CODES.has(error.code);

const KIND_TEXT = {
  drawOffer: "draw offer",
  drawAccept: "draw acceptance",
  drawDecline: "draw refusal",
  resign: "resignation",
  timeResult: "time Result",
};
const entryText = (entry) => (entry.kind === "move" ? `Move ${entry.uci}` : (KIND_TEXT[entry.kind] ?? entry.kind));

/** What the rules gave instead, as the refusal says it, for the player's log. */
function whyText(error) {
  if (error.code === "illegal_move") return "it is not a legal Move there";
  if (error.code === "wrong_hash") return "hash" in (error.fields ?? {}) ? `its digest is not the Position's; the relay's is ${error.fields.hash}` : "its digest is not the Position's";
  if (!("result" in (error.fields ?? {}))) return "its Result is not the rules'";
  const rule = error.fields.result;
  return `its Result is not the rules' (the relay says ${rule === null ? "the Game goes on" : rule})`;
}

/** One plain line for a refused [entry]: which refusal, why, and that it was dropped. */
export function refusalLine(entry, error) {
  const goesOn = entry.kind === "timeResult" ? "This client will not send it again." : "Nothing was stored, your clock keeps running and the Game goes on.";
  return `ChessFax refused your ${entryText(entry)} (${error.code}): ${whyText(error)}. ${goesOn}`;
}
