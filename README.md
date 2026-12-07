# ChessFax sample client

A small command-line client for [ChessFax](https://chessfax.com) that speaks protocol 3.0 exactly as
[chessfax/protocol](https://github.com/chessfax/protocol) tag `v3.0.0-rc.1` states it. Read it if
you want to write your own client. It is also the test client for the protocol: its tests send every
request in `protocol/vectors/requests-v3.json` and play whole Games through a relay.

It needs Node 22 or later and has no dependencies. Node 20's built-in `WebSocket` fails to open a
socket that offers two subprotocols, which the live socket needs (`protocol/migration-v3.md`, "The
sample client").

## Play a Game

The relay defaults to `https://chessfax.com`, the address in `protocol/commons.json`. Production
serves protocol 3 only once the Relay that serves it is deployed. Until then, point the client at
a relay that serves `/v3/` with `--relay` or `CHESSFAX_RELAY`. Run `chessfax health` to see the
majors a relay serves.

1. Create a Game and pass the Invite Code it prints to your opponent:

	```sh
	bin/chessfax.js new --side white --days 3
	```

2. Your opponent takes the other Seat:

	```sh
	bin/chessfax.js redeem ABCD-EFGH
	```

3. Play. A Move is SAN (`Nf3`, `exd5`, `O-O`, `e8=Q`) or UCI (`g1f3`):

	```sh
	bin/chessfax.js move 1 e4
	bin/chessfax.js show 1
	```

To play while you watch, run `bin/chessfax.js play 1`. It holds the live socket, prints each change,
and reads Moves and the words `draw`, `accept`, `decline` and `resign` from your keyboard. When the
socket cannot open, it reads the Game by polling instead.

Run `bin/chessfax.js` with no command for every command: `find` and `cancel-find` (Find an opponent),
`cancel` (an unredeemed Invite Code), `games`, `offer-draw`, `accept-draw`, `decline-draw`, `resign`,
and `log` (check a finished Game in the Public Log).

`1` is the short name the client gives the Game in its Seats file. Each client numbers its own Games.

## Where your Seats are kept

The Seats file holds each Game's id, its seat secret and its pin. A seat secret is the only proof
that a Seat is yours, and the Relay cannot recover it. The file is
`$XDG_STATE_HOME/chessfax/seats.json` (by default `~/.local/state/chessfax/seats.json`), or the path in
`CHESSFAX_SEATS` or `--seats`.

- The client writes the file with mode `600` in a folder with mode `700`, as a new file renamed over
  the old one.
- The client refuses to read the file when other users can read it.
- No command prints a seat secret. The tests check every line the clients print.
- When the client chooses a seat secret (`redeem`, `find`), it writes the secret to the file before
  it sends the request. A retry after a lost answer then takes the same Seat.

## Write your own client from this one

Each file holds one concern. Read them in this order.

| File | What it holds |
|---|---|
| `src/requests.js` | The 20 requests of v3: a fixed method and path each. The ids go in the JSON body. |
| `src/transport.js` | Sends one request over HTTPS and turns an `error` answer into a `RelayError` with its `code`. Refuses any path that is not in the table. |
| `src/relay.js` | One function per request, with the body each takes. |
| `src/rules.js` | The rules of chess: legal Moves, SAN and UCI, the end of a Game, the canonical FEN and the digest. |
| `src/game.js` | Replays a Game's entries, checks every Move, digest, end flag and Result, and builds the next entry: a Move, a draw offer or answer, a resignation, a `timeResult`. |
| `src/live.js` | The live socket: the ticket, the subprotocol list, the ping, and what to do when the socket closes or fails. |
| `src/log.js` | The Log Entry of a finished Game, its Entry Hash, the inclusion proof and the chain of Fingerprints. |
| `src/seats.js` | The Seats file. |
| `src/commands.js` | What each command does with the files above. |
| `bin/chessfax.js` | The command line. |

These rules are the ones a new client most often gets wrong:

- **No id in a path or a query string.** Every request goes to one of the fixed paths in
  `src/requests.js`. The Game id, Invite Code, Log Day and Entry Hash go in the JSON body. Cloudflare
  keeps a record of request paths, and a path with an id ties your address to your Game.
- **A Seat that acts sends a bearer.** `Authorization: Bearer <seat secret>` on an append, a cancel and
  a live ticket. `POST /v3/sync` carries one secret per Game in its body instead, because one sync
  can read Games of several Seats.
- **An append carries the Game's pin in `v`.** Every other body carries `"3.0"`. The pin is the `v`
  the Relay returns when it hands you the Game. Keep it with the Game.
- **The Relay knows no chess.** Check every entry yourself: the Move is legal, `hash` is your own
  digest of the Position, `end` is set exactly on the Move that ends the Game, and `result` is the
  Result your rules find. If one disagrees, stop: the Game is out of sync.
- **Read a Game with `POST /v3/sync`,** a batch of one to five Games. There is no other read.
- **The live socket carries a ticket, never an id.** Ask for a ticket with `POST /v3/live/ticket`,
  then open `GET /v3/live` offering the two subprotocols `chessfax.v3` and `ticket.<ticket>`. The
  socket only tells you that something changed. Read the Game again with `/v3/sync` after each pushed
  entry. Polling `/v3/sync` misses nothing but presence.
- **Check a Game in the Public Log with `POST /v3/log/entry`,** never with a whole-day read. Build the
  Log Entry from your own record of the Game, so the check also proves that the published Moves are
  the ones you played.

## Rules of chess: written here, not copied

The task for this client was to vendor `public/chess.js` from
[chessfax/relay](https://github.com/chessfax/relay) at a pinned commit, or to write the part the
client needs. `src/rules.js` is written for this repository, under the MIT licence.

`public/chess.js` is part of the Relay, which is licensed AGPL-3.0-or-later. A program that includes
AGPL code and is given to others must be given under the AGPL as a whole. This repository is meant
to be copied into other clients under the MIT licence, so a vendored AGPL file would put that
condition on every copy. Keeping the file under its own licence with a notice is allowed, but it
would not remove the condition. The client needs about 250 lines of rules, so writing them was the
smaller cost.

`src/rules.js` does not copy `chess.js`. Its tests check it against `protocol/vectors/digest.json`
and against published perft counts for five Positions that cover castling, en passant, promotion and
pins. The rules conformance vectors that the protocol is adding (perft, SAN, Results and whole Games)
are not in tag `v3.0.0-rc.1`. When a tag holds them, this client runs them too.

## Tests

```sh
npm test
```

- `test/vectors.test.js` sends each request of `requests-v3.json` and compares the method, the path,
  the bearer and the body with the example. It reads each example answer back, and each error answer
  of the cases with the fields beside its `code`.
- `test/game.test.js` plays whole Games between two clients: by Invite Code to checkmate, by Find an
  opponent to a draw by agreement, through the live socket to a resignation, and by polling when the
  socket cannot open. It then checks every URL the relay received and every URL the clients asked
  for. Each must be one of the fixed v3 paths, with no query string and no run of digits or hex.
- `test/rules.test.js` and `test/log.test.js` check the rules and the Public Log against the vectors.
- `test/game-state.test.js` checks that a wrong digest, ply, seq, Move, end flag or Result stops the
  Game as out of sync, and the Result a Game lost on time gets.

By default `test/game.test.js` runs against `test/fake-relay.js`, a small stand-in for the Relay
written for these tests. It is not the Relay and checks far less. To run the same Games against a
real relay, for example the Relay under `wrangler dev`, name it:

```sh
CHESSFAX_TEST_RELAY=http://localhost:8787 npm test
```

Against a real relay the test cannot seal a Log Day, so it skips the Public Log steps.

## What the fake relay does not check

`test/fake-relay.js` stands in for the Relay so that the tests need no network. These rules of
`protocol/protocol.md` it does not enforce, so a test that passes against it proves nothing about
them:

- **Time.** No Deadline, no `time_up`, no Outage Grace or Heartbeat, no Fail-safe. A Game closes by
  time only when a test calls `closeByTime()`, and the `deadline` it returns is never enforced.
- **`timeResult`.** It checks `game_not_over`, `game_closed` once one is stored, and that `result` is
  the win of the side that did not run out or a draw. It does not refuse a `timeResult` on a v1
  Game, and it never closes an open Game whose Deadline has passed.
- **The v1 entry format and claims.** It makes no Game pinned `"1.0"`, so it never reads a v1 append
  or a `claim`.
- **Rematch and Contact kinds.** `rematchOffer`, `rematchAccept`, `rematchDecline` and
  `contactOffer` get `400 bad_request`.
- **`log_full`.** No limit of 2,000 entries.
- **A Move's `result`.** It does not check that it is a win for the mover or a draw.
- **Idempotent re-append.** It compares `side`, `kind`, `uci`, `hash`, `ply` and `result`, not
  `contact`.
- **Join, Contact Invites, find.** `POST /v3/games/join`, the four `/v3/contact-invites/` requests
  and `POST /v3/find` get `404 not_found`. `"invite": "token"` is accepted, and no join token is
  returned.
- **Pins.** `gameV` may be `"2.0"` or `"3.0"`, and a `"3.0"` Game is played as a `"2.0"` one.
  `version_mismatch` arises only on an append. The Matchmaker always pins `"2.0"`.
- **Rate limits.** No `429` and no `Retry-After`.
- **The byte limit.** It counts the bytes it reads. It does not read `Content-Length` first.
- **The transport.** No HTTPS and no `426 upgrade_required`, no `PrivateToken`, no `4004` close.
- **The live ticket.** 100 random bytes kept in memory, of the right length and canonical form, not
  AES-256-GCM under a key that can be replaced. A ticket fails only when a test calls
  `forgetTickets()` or after 60 seconds.
- **Retention, Forgetting, redaction.** None.

It also does things the protocol does not state:

- It seals a Log Day only when a test calls `seal()`, and then seals every day up to the last one
  that holds a pending entry, empty days included.
- Each error's `message` is its `code`. A refused upgrade is answered with its status and a JSON
  body, which a WebSocket client cannot read.
- It chooses the colours of a pairing with one random byte.
- It sends `presence` after every `ping`, and when either socket opens or closes.
- It has test hooks no Relay has: `seal()`, `closeByTime()`, `forgetTickets()`, `dropSockets()`,
  `refuseNext()` and `sendRaw()`.

Its order of checks follows "Order of checks (v3)" for the requests it serves, except the rate limit
(step 5), which it does not have. `test/fake-relay.test.js` checks the byte limit and the order of the
id, body and bearer checks.

The proof that the client works against the Relay is a run against the Relay itself (below).

## The protocol copy

`protocol/` is chessfax/protocol at the tag and commit in `PROTOCOL_VERSION`, without that
repository's `.github/` and `scripts/`. The tests read the vectors from this copy.
`scripts/protocol-check.sh` fails when the copy differs from the tag, or when the tag no longer names
that commit. CI runs it on every push and pull request. To move to a new tag, replace `protocol/`
with the new tag's files and update `PROTOCOL_VERSION`.

## What this client does not do

- It does not check a Game lost on time in the Public Log. Such an entry's end day is the day the
  Relay closed the Game, which no answer gives a client.
- It offers and answers no rematch and uses no Contact Invite. `src/relay.js` can send the Contact
  Invite requests, and the vector tests send them.
- It keeps no pending entry between runs. If the answer to a Move is lost, run `show` to see whether
  the Relay stored it, and play the Move again if it did not.

## Licence

MIT (`LICENSE`). `protocol/` is MIT too, except the word list, which is CC BY 4.0. See `NOTICE`.
