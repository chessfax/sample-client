// A Game the Relay closed by time: reads never append, and the timeResult step settles races.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as commands from "../src/commands.js";
import { loadSeats } from "../src/seats.js";
import { startFakeRelay } from "./fake-relay.js";

const dir = mkdtempSync(join(tmpdir(), "chessfax-time-"));
let relay;
before(async () => (relay = await startFakeRelay()));
after(() => relay.close());

const client = (name, fetchImpl = fetch) =>
  commands.context({ seatsPath: join(dir, name, "seats.json"), relay: relay.base, out: () => {}, fetchImpl });
const appends = () => relay.requests.filter((r) => r.url === "/v3/events").length;

async function closedGame(prefix) {
  const a = client(`${prefix}-a`);
  const b = client(`${prefix}-b`);
  const { game, inviteCode } = await commands.newGame(a, { side: "white", days: 1 });
  await commands.redeem(b, { code: inviteCode });
  await commands.act(a, { name: "1", action: "move", text: "e4" });
  relay.closeByTime(game.gameId);
  return { a, b };
}

test("a read that only reads (the log check) appends no timeResult", async () => {
  const { a } = await closedGame("log");
  const before = appends();
  await assert.rejects(commands.checkLog(a, { name: "1" }), /lost on time/);
  assert.equal(appends(), before);
});

test("show appends the timeResult once, and the Game then has its Result", async () => {
  const { a, b } = await closedGame("show");
  const before = appends();
  const state = await commands.show(b, { name: "1" });
  assert.equal(state.result, "1-0", "Black, to move after 1. e4, ran out: White wins");
  assert.equal(appends(), before + 1);
  assert.equal((await commands.show(a, { name: "1" })).result, "1-0");
  assert.equal(appends(), before + 1, "the second Seat reads the stored timeResult");
});

test("two Seats that read at once both settle: the second's game_closed is read again, not thrown", async () => {
  const { a, b } = await closedGame("race");
  const [sa, sb] = await Promise.all([commands.show(a, { name: "1" }), commands.show(b, { name: "1" })]);
  assert.equal(sa.result, "1-0");
  assert.equal(sb.result, "1-0");
});

test("a sync answer that does not match the Games asked for is refused", async () => {
  const { a } = await closedGame("sync-check");
  const lying = (rewrite) => async (url, init) => {
    const res = await fetch(url, init);
    if (!url.endsWith("/v3/sync")) return res;
    const body = rewrite(await res.json());
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const seatsPath = a.seatsPath;
  const with_ = (rewrite) => commands.context({ seatsPath, relay: relay.base, out: () => {}, fetchImpl: lying(rewrite) });
  await assert.rejects(commands.show(with_((b) => ({ results: [...b.results, b.results[0]] })), { name: "1" }), /does not match/);
  await assert.rejects(commands.show(with_(() => ({ results: [] })), { name: "1" }), /does not match/);
  await assert.rejects(commands.show(with_((b) => ({ results: [{ ...b.results[0], gameId: "0".repeat(64) }] })), { name: "1" }), /does not match/);
  await assert.rejects(commands.show(with_((b) => ({ results: [{ ...b.results[0], game: { ...b.results[0].game, gameId: "0".repeat(64) } }] })), { name: "1" }), /does not match/);
  assert.ok(loadSeats(seatsPath).games.length === 1);
});
