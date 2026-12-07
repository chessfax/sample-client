// The command line itself: arguments, the error path, and that no seat secret reaches stdout, stderr
// or an error message, over a whole Game played through bin/chessfax.js.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { startFakeRelay } from "./fake-relay.js";

const BIN = new URL("../bin/chessfax.js", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "chessfax-cli-"));
let relay;
const output = [];
before(async () => (relay = await startFakeRelay()));
after(() => relay.close());

/** Runs bin/chessfax.js and answers its exit code, stdout and stderr. */
function cli(args, { seats = "alice", relayBase = relay.base, nodeArgs = [] } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, CHESSFAX_SEATS: join(dir, seats, "seats.json"), CHESSFAX_RELAY: relayBase };
    execFile(process.execPath, [...nodeArgs, BIN, ...args], { env }, (error, stdout, stderr) => {
      output.push(stdout, stderr);
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

const plainError = (r, pattern) => {
  assert.equal(r.code, 1);
  assert.match(r.stderr.trim(), pattern);
  assert.equal(r.stderr.trim().split("\n").length, 1, `one line: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /^\s+at /m, "no stack trace");
};

test("no command prints the help", async () => {
  const r = await cli([]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^Usage: chessfax/);
});

test("an unknown flag, an unknown command and a missing argument print one plain line", async () => {
  plainError(await cli(["--nope"]), /Unknown option '--nope'/);
  plainError(await cli(["games", "--colour", "red"]), /Unknown option '--colour'/);
  plainError(await cli(["dance"]), /^unknown command dance; run chessfax --help$/);
  plainError(await cli(["move", "1"]), /^usage: chessfax move <GAME> <MOVE>$/);
  plainError(await cli(["new", "--days", "2"]), /^--days is 1, 3 or 7$/);
  plainError(await cli(["games"], { relayBase: "http://relay.example" }), /must be https/);
});

test("a relay that cannot be reached prints why, not a stack trace", async () => {
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((resolve) => closed.close(resolve));
  plainError(await cli(["health"], { relayBase: base }), /could not reach the relay for GET \/health: ECONNREFUSED/);
});

test("on Node 20 the client says it needs Node 22, before it loads anything else", async () => {
  const old = 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"20.11.1"})';
  plainError(await cli(["health"], { nodeArgs: ["--import", old] }), /^chessfax needs Node 22 or later; this is Node 20\.11\.1\.$/);
});

test("a whole Game through the command line prints no seat secret on stdout or stderr", async () => {
  const created = await cli(["new", "--side", "white", "--days", "1"], { seats: "alice" });
  assert.equal(created.code, 0, created.stderr);
  const code = /Invite Code: (\S+)/.exec(created.stdout)[1];
  assert.equal((await cli(["redeem", code.toLowerCase()], { seats: "bob" })).code, 0);
  plainError(await cli(["move", "1", "e5"], { seats: "alice" }), /e5 is not a legal Move here/);
  plainError(await cli(["move", "1", "e5"], { seats: "bob" }), /it is white's turn/);
  plainError(await cli(["show", "2"], { seats: "bob" }), /no Game named 2/);
  for (const [who, move] of [["alice", "e4"], ["bob", "e5"]]) assert.equal((await cli(["move", "1", move], { seats: who })).code, 0);
  plainError(await cli(["accept-draw", "1"], { seats: "alice" }), /no draw offer/);
  assert.match((await cli(["show", "1"], { seats: "bob" })).stdout, /1\. e4 e5/);
  assert.match((await cli(["games"], { seats: "alice" })).stdout, /^1 {2}white {2}your move, 2 Moves$/m);
  assert.match((await cli(["resign", "1"], { seats: "bob" })).stdout, /over: 1-0 \(resignation\)/);
  plainError(await cli(["move", "1", "Nf3"], { seats: "alice" }), /the Game is over/);
  const secrets = ["alice", "bob"].flatMap((who) => JSON.parse(readFileSync(join(dir, who, "seats.json"), "utf8")).games.map((g) => g.seatSecret));
  assert.equal(secrets.length, 2);
  for (const secret of secrets) assert.ok(!output.some((text) => text.includes(secret)), "a seat secret was printed");
});
