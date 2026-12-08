// The Seats file: two commands at once, the write, and a damaged or foreign file.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, statSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as commands from "../src/commands.js";
import { loadSeats, updateSeats, addGame } from "../src/seats.js";
import { startFakeRelay } from "./fake-relay.js";

const run = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), "chessfax-seats-"));
let relay;
before(async () => (relay = await startFakeRelay()));
after(() => relay.close());

const client = (seatsPath, lines = []) => {
  const ctx = commands.context({ seatsPath, relay: relay.base, out: (l) => lines.push(l) });
  ctx.matchPollMs = 20;
  return ctx;
};

test("a Game created while find waits is still in the file after find saves its match", async () => {
  const path = join(dir, "both", "seats.json");
  const a = client(path);
  const finding = commands.find(a, { days: 7 });
  await new Promise((r) => setTimeout(r, 50));
  const { game: created } = await commands.newGame(a, { side: "white", days: 3 });
  await commands.find(client(join(dir, "other", "seats.json")), { days: 7 });
  const matched = await finding;
  const seats = loadSeats(path);
  assert.equal(seats.ticket, null);
  assert.deepEqual(seats.games.map((g) => g.gameId).sort(), [created.gameId, matched.gameId].sort());
  assert.ok(seats.games.every((g) => /^[A-Za-z0-9_-]{43}$/.test(g.seatSecret)), "every Seat kept its secret");
});

test("a redeem that waits on the Relay keeps a Game another command saved meanwhile", async () => {
  const path = join(dir, "redeem", "seats.json");
  const { inviteCode } = await commands.newGame(client(join(dir, "creator", "seats.json")), { side: "white", days: 1 });
  const b = client(path);
  const slowFetch = async (url, init) => {
    if (url.endsWith("/v3/invites/redeem")) await new Promise((r) => setTimeout(r, 100));
    return fetch(url, init);
  };
  const slow = commands.context({ seatsPath: path, relay: relay.base, out: () => {}, fetchImpl: slowFetch });
  const redeeming = commands.redeem(slow, { code: inviteCode });
  await new Promise((r) => setTimeout(r, 30));
  await commands.newGame(b, { side: "black", days: 1 });
  await redeeming;
  assert.equal(loadSeats(path).games.length, 2);
});

test("six processes adding a Game at once all keep theirs", async () => {
  const path = join(dir, "processes", "seats.json");
  const ids = Array.from({ length: 6 }, (_, i) => String(i).repeat(64));
  const script = new URL("./fixtures/add-seat.js", import.meta.url).pathname;
  await Promise.all(ids.map((id) => run(process.execPath, [script, path, id, "40"])));
  assert.deepEqual(loadSeats(path).games.map((g) => g.gameId).sort(), ids);
  assert.ok(!existsSync(`${path}.lock`), "the lock is released");
});

test("a lock left by a process that has gone is taken over", async () => {
  const path = join(dir, "stale", "seats.json");
  mkdirSync(join(dir, "stale"), { mode: 0o700 });
  writeFileSync(`${path}.lock`, "999999999");
  await updateSeats(path, (seats) => addGame(seats, { relay: "r", gameId: "a".repeat(64), seatSecret: "s", side: "white" }));
  assert.equal(loadSeats(path).games.length, 1);
});

test("the write leaves mode 600, no temporary file, and removes one a crashed run left", async () => {
  const folder = join(dir, "write");
  const path = join(folder, "seats.json");
  await updateSeats(path, () => {});
  writeFileSync(join(folder, "seats.json.4242.0a0b0c0d0e0f.tmp"), "{}", { mode: 0o600 });
  await updateSeats(path, () => {});
  assert.deepEqual(readdirSync(folder), ["seats.json"]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a Seats folder other users can read is refused", async () => {
  const folder = join(dir, "open-folder");
  mkdirSync(folder, { mode: 0o700 });
  chmodSync(folder, 0o755);
  await assert.rejects(updateSeats(join(folder, "seats.json"), () => {}), /chmod 700/);
  assert.throws(() => loadSeats(join(folder, "seats.json")), /chmod 700/);
});

test("a Seats file owned by another user is refused", () => {
  const folder = join(dir, "owner");
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, "seats.json"), '{"games":[],"ticket":null}', { mode: 0o600 });
  const real = process.getuid;
  process.getuid = () => real() + 1;
  try {
    assert.throws(() => loadSeats(join(folder, "seats.json")), /belongs to another user/);
  } finally {
    process.getuid = real;
  }
});

test("a damaged Seats file is reported by its path only, never quoted", () => {
  const folder = join(dir, "damaged");
  mkdirSync(folder, { mode: 0o700 });
  const path = join(folder, "seats.json");
  const secret = "qIuqZK9xsl3m2Vh0aD7rT1yW4bE6cN8pF5gJ2kL0oQs";
  writeFileSync(path, `{"games":[{"seatSecret":"${secret}"`, { mode: 0o600 });
  assert.throws(() => loadSeats(path), { message: `${path} is not valid JSON` });
});

test("new refuses before it asks the Relay when the Seats file cannot be read, and so loses no secret", async () => {
  const folder = join(dir, "unreadable");
  mkdirSync(folder, { mode: 0o700 });
  const path = join(folder, "seats.json");
  writeFileSync(path, "not json", { mode: 0o600 });
  const before = relay.requests.length;
  await assert.rejects(commands.newGame(client(path), { side: "white", days: 3 }), /not valid JSON/);
  assert.equal(relay.requests.length, before, "no Game was created");
});

test("new prints the Invite Code only after the secret is saved", async () => {
  const path = join(dir, "print-after-save", "seats.json");
  let savedWhenPrinted = null;
  const ctx = commands.context({
    seatsPath: path, relay: relay.base,
    out: (line) => {
      if (line.includes("Invite Code")) savedWhenPrinted = loadSeats(path).games.length;
    },
  });
  await commands.newGame(ctx, { side: "white", days: 3 });
  assert.equal(savedWhenPrinted, 1);
});

test("redeem stores the Invite Code as the Relay reads it and clears a pending redeem the Relay refused", async () => {
  const path = join(dir, "normalise", "seats.json");
  const ctx = client(path);
  await assert.rejects(commands.redeem(ctx, { code: "zzzz-zzzz" }), /invite_not_found/);
  assert.equal(loadSeats(path).redeeming, undefined, "the refused redeem is cleared");
  const { inviteCode } = await commands.newGame(client(join(dir, "normalise-creator", "seats.json")), { side: "white", days: 1 });
  const lower = inviteCode.toLowerCase().replace("-", " ");
  await updateSeats(path, (seats) => {
    seats.redeeming = { relay: relay.base, inviteCode, seatSecret: "A".repeat(43) };
  });
  const game = await commands.redeem(ctx, { code: lower });
  assert.equal(game.seatSecret, "A".repeat(43), "a retry in another case is the same pending redeem");
  assert.throws(() => commands.normalInviteCode("ABCD-EFG"), /not an Invite Code/);
  assert.equal(commands.normalInviteCode("abcd efgh"), "ABCD-EFGH");
  assert.equal(commands.normalInviteCode("oil0-1234"), "0110-1234");
});
