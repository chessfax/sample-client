#!/usr/bin/env node
// chessfax: a command-line client for ChessFax, protocol 3.0. Run with no command for the help.

import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import * as commands from "../src/commands.js";
import { defaultSeatsPath } from "../src/seats.js";
import { checkBase, RelayError } from "../src/transport.js";

const COMMONS = JSON.parse(readFileSync(new URL("../protocol/commons.json", import.meta.url), "utf8")).address;

const HELP = `Usage: chessfax [--relay URL] [--seats FILE] <command>

  health                       What the Relay serves.
  new [--side S] [--days N]    Create a Game and print its Invite Code. S is white or black,
                               N is 1, 3 or 7 days per Move (default white, 3).
  redeem <CODE>                Take the other Seat of a Game with an Invite Code.
  cancel <GAME>                Cancel your Invite Code before anyone redeems it.
  find [--days N] [--no-wait]  Find an opponent on the same Time Control.
  cancel-find                  Stop looking for an opponent.
  games                        Your Games and their state.
  show <GAME>                  The board, the Moves and whose turn it is.
  move <GAME> <MOVE>           Play a Move, in SAN (Nf3, exd5, O-O, e8=Q) or UCI (g1f3).
  offer-draw <GAME>            Offer a draw, after your own Move.
  accept-draw <GAME>           Accept your opponent's draw offer.
  decline-draw <GAME>          Decline it.
  resign <GAME>                Resign.
  play <GAME>                  Hold the live socket and type Moves, or draw, accept,
                               decline, resign. Falls back to polling.
  log <GAME>                   Check a finished Game in the Public Log.

GAME is the short name that new, redeem and find print (1, 2, …).
The Relay defaults to ${COMMONS}. Seats are kept in ${defaultSeatsPath()}
(or $CHESSFAX_SEATS), readable by you only. No command prints a seat secret.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    relay: { type: "string", default: process.env.CHESSFAX_RELAY ?? COMMONS },
    seats: { type: "string", default: defaultSeatsPath() },
    side: { type: "string", default: "white" },
    days: { type: "string", default: "3" },
    "no-wait": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const [command, ...args] = positionals;
const need = (n, usage) => {
  if (args.length < n) throw new Error(`usage: chessfax ${usage}`);
};

async function main() {
  if (!command || values.help) return console.log(HELP);
  checkBase(values.relay);
  const ctx = commands.context({ seatsPath: values.seats, relay: values.relay });
  const days = Number(values.days);
  switch (command) {
    case "health": return commands.health(ctx);
    case "new":
      if (!["white", "black"].includes(values.side)) throw new Error("--side is white or black");
      return commands.newGame(ctx, { side: values.side, days });
    case "redeem": need(1, "redeem <CODE>"); return commands.redeem(ctx, { code: args[0] });
    case "cancel": need(1, "cancel <GAME>"); return commands.cancelInvite(ctx, { name: args[0] });
    case "find": return commands.find(ctx, { days, wait: !values["no-wait"] });
    case "cancel-find": return commands.cancelFind(ctx);
    case "games": return commands.games(ctx);
    case "show": need(1, "show <GAME>"); return commands.show(ctx, { name: args[0] });
    case "move": need(2, "move <GAME> <MOVE>"); return commands.act(ctx, { name: args[0], action: "move", text: args[1] });
    case "offer-draw":
    case "accept-draw":
    case "decline-draw":
    case "resign":
      need(1, `${command} <GAME>`);
      return commands.act(ctx, { name: args[0], action: command });
    case "play": {
      need(1, "play <GAME>");
      const input = createInterface({ input: process.stdin });
      const stop = new AbortController();
      process.once("SIGINT", () => stop.abort());
      input.once("close", () => stop.abort());
      await commands.play(ctx, { name: args[0], input, signal: stop.signal });
      input.close();
      return;
    }
    case "log": need(1, "log <GAME>"); return commands.checkLog(ctx, { name: args[0] });
    default: throw new Error(`unknown command ${command}; run chessfax --help`);
  }
}

main().catch((error) => {
  if (error instanceof RelayError && error.code === "version_mismatch") {
    console.error("This Game is pinned to a protocol this client does not speak. Update the client.");
  } else if (error instanceof RelayError && error.code === "unsupported_version") {
    console.error(`The Relay does not serve this protocol (it serves majors ${error.fields.majors?.join(", ")}).`);
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
});
