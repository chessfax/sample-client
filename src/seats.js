// The local file of Seats: each Game's id, its seat secret and its pin, the Ticket of a Find an
// opponent in progress, and the Contacts (src/contact.js says what each holds). A seat secret is the only proof that a Seat is yours, and there is no seat
// recovery, so the file is readable by its owner only, nothing in this client prints a secret, and
// every change to the file is made under a lock on a fresh read of it.

import { randomBytes } from "node:crypto";
import {
  mkdirSync, readFileSync, writeFileSync, renameSync, statSync, existsSync, openSync, closeSync, fsyncSync,
  readdirSync, unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";

export const defaultSeatsPath = () =>
  process.env.CHESSFAX_SEATS ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "chessfax", "seats.json");

/** A new seat secret: 32 random bytes in unpadded base64url (43 characters). */
export const newSeatSecret = () => randomBytes(32).toString("base64url");

const EMPTY = { games: [], ticket: null };
const POSIX = process.platform !== "win32";
const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 25;

/** Refuses a file or folder that other users can read or that another user owns. */
function checkPrivate(path, { folder }) {
  if (!POSIX) return;
  const stat = statSync(path);
  if (stat.uid !== process.getuid()) throw new Error(`${path} belongs to another user; the Seats file must be yours`);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${path} can be read by other users; run: chmod ${folder ? 700 : 600} ${path}`);
  }
}

/** Reads the Seats file. A missing file is an empty one. Never quotes the file's contents. */
export function loadSeats(path) {
  if (existsSync(dirname(path))) checkPrivate(dirname(path), { folder: true });
  if (!existsSync(path)) return structuredClone(EMPTY);
  checkPrivate(path, { folder: false });
  let seats;
  try {
    seats = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (seats === null || typeof seats !== "object" || !Array.isArray(seats.games)) throw new Error(`${path} is not a Seats file`);
  return seats;
}

/**
 * Writes the whole file at once: a new file created with `wx` and mode 600, flushed to disk, renamed
 * over the old one, then the folder flushed, so a crash leaves the old file or the new one. Removes
 * temporary files a crashed run left. Call it only under the lock (updateSeats).
 */
function writeSeats(path, seats) {
  const folder = dirname(path);
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(seats, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  if (POSIX) {
    const dir = openSync(folder, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
  const stale = new RegExp(`^${basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+\\.[0-9a-f]+\\.tmp$`);
  for (const name of readdirSync(folder)) if (stale.test(name)) unlinkSync(join(folder, name));
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/** Takes `<path>.lock`, created with `wx`. A lock whose process has gone is removed. */
async function lock(path) {
  const lockPath = `${path}.lock`;
  const giveUp = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const holder = Number(readFileOr(lockPath, ""));
    if (Number.isInteger(holder) && holder > 0 && !alive(holder)) {
      unlinkSync(lockPath);
      continue;
    }
    if (Date.now() > giveUp) throw new Error(`another chessfax command holds ${lockPath}; try again`);
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

const readFileOr = (path, fallback) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return fallback;
  }
};

/**
 * Changes the Seats file: takes the lock, reads the file afresh, runs [change] on it, writes it and
 * releases the lock. [change] gets the Seats and a `write` function that writes them at once (to
 * prove the file can be written before a request whose answer must be kept). Returns what [change]
 * returns. Hold the lock only as long as the change needs it.
 */
export async function updateSeats(path, change) {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  checkPrivate(folder, { folder: true });
  const unlock = await lock(path);
  try {
    const seats = loadSeats(path);
    const result = await change(seats, () => writeSeats(path, seats));
    writeSeats(path, seats);
    return result;
  } finally {
    unlock();
  }
}

/** Adds a Game under the next free short name ("1", "2", …) and returns it. A Game already in the file is returned as it is. */
export function addGame(seats, game) {
  const known = seats.games.find((g) => g.gameId === game.gameId && g.relay === game.relay);
  if (known) return known;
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

/** Adds a Contact under the next free short name ("c1", "c2", …) and returns it. Its counter starts at 1. */
export function addContact(seats, contact) {
  seats.contacts ??= [];
  const names = new Set(seats.contacts.map((c) => c.name));
  let n = 1;
  while (names.has(`c${n}`)) n++;
  const entry = { name: `c${n}`, ...contact, n: 1 };
  seats.contacts.push(entry);
  return entry;
}

export function findContact(seats, name) {
  const contact = (seats.contacts ?? []).find((c) => c.name === name);
  if (!contact) throw new Error(`no Contact named ${name}; run: chessfax contacts`);
  return contact;
}
