// The command line of bin/chessfax.js: its arguments, its help and what it prints on an error.

import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import * as commands from "./commands.js";
import { defaultSeatsPath } from "./seats.js";
import { checkBase } from "./transport.js";

const COMMONS = JSON.parse(readFileSync(new URL("../protocol/commons.json", import.meta.url), "utf8")).address;

const HELP = `Usage: chessfax [--relay URL] [--seats FILE] <command>

  health                       What the Relay serves.
  new [--side S] [--days N]    Create a Game and print its Invite Code. S is white or black,
                               N is 1, 3 or 7 days per Move (default white, 3).
  redeem <CODE>                Take the other Seat of a Game with an Invite Code.
  cancel <GAME>                Cancel your Invite Code before anyone redeems it.
  find [--days N] [--no-wait] [--unrated]
                               Find an opponent on the same Time Control. Rated unless --unrated.
  switch-find --days N         Switch the waiting Ticket to a Time Control where someone waited longer.
  cancel-find                  Stop looking for an opponent.
  rating [--start-over]        Your rating, from the note the Relay signs; "?" while provisional.
                               --start-over drops the note: the next rated Ticket starts at 1500.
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
  contact-offer <GAME>         "Play again sometime": offer a Contact in a Game.
  contacts                     Your Contacts, and whether one has invited you.
  contact-invite <CONTACT> [--side S] [--days N]
                               Invite a Contact to a Game.
  contact-accept <CONTACT>     Accept the Contact's invite. Nothing else ever accepts one.
  contact-delete <CONTACT>     Delete a Contact and cancel your open invite to it.

GAME is the short name that new, redeem and find print (1, 2, …). CONTACT is c1, c2, …
The Relay defaults to ${COMMONS}. Seats are kept in ${defaultSeatsPath()}
(or $CHESSFAX_SEATS), readable by you only, with your rating note.
No command prints a seat secret or the note.`;

const OPTIONS = {
  relay: { type: "string" },
  seats: { type: "string" },
  side: { type: "string", default: "white" },
  days: { type: "string", default: "3" },
  "no-wait": { type: "boolean", default: false },
  unrated: { type: "boolean", default: false },
  "start-over": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

/** Runs one command line. Every error, a bad argument included, is printed as one plain line. */
export async function run(argv) {
  try {
    await main(argv);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: OPTIONS });
  const [command, ...args] = positionals;
  const need = (n, usage) => {
    if (args.length < n) throw new Error(`usage: chessfax ${usage}`);
  };
  if (!command || values.help) return console.log(HELP);
  const relay = values.relay ?? process.env.CHESSFAX_RELAY ?? COMMONS;
  checkBase(relay);
  const ctx = commands.context({ seatsPath: values.seats ?? defaultSeatsPath(), relay });
  const days = Number(values.days);
  switch (command) {
    case "health": return commands.health(ctx);
    case "new":
      if (!["white", "black"].includes(values.side)) throw new Error("--side is white or black");
      return commands.newGame(ctx, { side: values.side, days });
    case "redeem": need(1, "redeem <CODE>"); return commands.redeem(ctx, { code: args[0] });
    case "cancel": need(1, "cancel <GAME>"); return commands.cancelInvite(ctx, { name: args[0] });
    case "find": return commands.find(ctx, { days, wait: !values["no-wait"], rated: !values.unrated });
    case "switch-find": return commands.switchFind(ctx, { days });
    case "cancel-find": return commands.cancelFind(ctx);
    case "rating": return commands.rating(ctx, { startOver: values["start-over"] });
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
    case "contact-offer": need(1, "contact-offer <GAME>"); return commands.offerContact(ctx, { name: args[0] });
    case "contacts": return commands.contacts(ctx);
    case "contact-invite":
      need(1, "contact-invite <CONTACT>");
      if (!["white", "black"].includes(values.side)) throw new Error("--side is white or black");
      return commands.inviteContact(ctx, { name: args[0], side: values.side, days });
    case "contact-accept": need(1, "contact-accept <CONTACT>"); return commands.acceptContactInvite(ctx, { name: args[0] });
    case "contact-delete": need(1, "contact-delete <CONTACT>"); return commands.deleteContact(ctx, { name: args[0] });
    default: throw new Error(`unknown command ${command}; run chessfax --help`);
  }
}

