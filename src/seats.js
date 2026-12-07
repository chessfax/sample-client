// The local file of Seats: each Game's id, its seat secret and its pin, and the Ticket of a Find an
// opponent in progress. A seat secret is the only proof that a Seat is yours, and there is no seat
// recovery, so the file is readable by its owner only, and nothing in this client prints a secret.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const defaultSeatsPath = () =>
  process.env.CHESSFAX_SEATS ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "chessfax", "seats.json");

/** A new seat secret: 32 random bytes in unpadded base64url (43 characters). */
export const newSeatSecret = () => randomBytes(32).toString("base64url");

const EMPTY = { games: [], ticket: null };

export function loadSeats(path) {
  if (!existsSync(path)) return structuredClone(EMPTY);
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} can be read by other users; run: chmod 600 ${path}`);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Writes the whole file at once: a new file with mode 600, renamed over the old one. */
export function saveSeats(path, seats) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(seats, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

/** Adds a Game under the next free short name ("1", "2", …) and returns it. */
export function addGame(seats, game) {
  const names = new Set(seats.games.map((g) => g.name));
  let n = 1;
  while (names.has(String(n))) n++;
  const entry = { name: String(n), ...game };
  seats.games.push(entry);
  return entry;
}

export function findGame(seats, name) {
  const game = seats.games.find((g) => g.name === name);
  if (!game) throw new Error(`no Game named ${name}; run: chessfax games`);
  return game;
}
