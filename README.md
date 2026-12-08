# ChessFax sample client

A small command-line client for [ChessFax](https://chessfax.com) that speaks protocol 3.1 exactly as
[chessfax/protocol](https://github.com/chessfax/protocol) tag `v3.1.0-rc.1` states it. Read it if
you want to write your own client. It speaks 3.1's refusals: when the Relay's referee answers `422`
`illegal_move`, `wrong_result` or `wrong_hash` to an entry, the client drops the entry, says so in one
line and never resends it. It is also the test client for the protocol: its tests send every
request in `protocol/vectors/requests-v3.json` and play whole Games through a relay.

It needs Node 22 or later and has no dependencies. Node 20's built-in `WebSocket` fails to open a
socket that offers two subprotocols, which the live socket needs (`protocol/migration-v3.md`, "The
sample client"). `bin/chessfax.js` checks the version before it loads anything else, and on an older
Node it prints one line that says so.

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

Run `bin/chessfax.js` with no command for every command: `find`, `switch-find` and `cancel-find`
(Find an opponent; `find` says when someone has waited longer at another Time Control, and
`switch-find --days N` joins them through `POST /v3/match/switch`),
`cancel` (an unredeemed Invite Code), `games`, `offer-draw`, `accept-draw`, `decline-draw`, `resign`,
and `log` (check a finished Game in the Public Log).

`1` is the short name the client gives the Game in its Seats file. Each client numbers its own Games.

## Where your Seats are kept

The Seats file holds each Game's id, its seat secret and its pin. A seat secret is the only proof
that a Seat is yours, and the Relay cannot recover it. The file is
`$XDG_STATE_HOME/chessfax/seats.json` (by default `~/.local/state/chessfax/seats.json`), or the path in
`CHESSFAX_SEATS` or `--seats`.

- Every change to the file is made under a lock (`seats.json.lock`, created with `wx`) on a fresh read
  of the file. Two commands at once never lose each other's Seats. A lock left by a process that has
  gone is taken over.
- The client writes the file as a new file created with `wx` and mode `600`, flushes it to disk,
  renames it over the old one and flushes the folder. A crash leaves the old file or the new one,
  never half of one. Temporary files that a crashed run left are removed at the next write.
- The client refuses a file or a folder that other users can read, or that another user owns. It
  creates the folder with mode `700`.
- A damaged file is reported as "`<path>` is not valid JSON". The client never prints its contents.
- No command prints a seat secret: not on stdout, not on stderr, not in an error message. The tests
  check every line that the clients print, in process and through `bin/chessfax.js`.
- When the client chooses a seat secret (`redeem`, `find`), it writes the secret to the file before
  it sends the request. A retry after a lost answer then takes the same Seat.
- When the Relay chooses it (`new`), the client takes the lock, reads the file and proves it can
  write it before it sends the request, and prints the Invite Code only after the secret is saved.
  So no command creates a Seat whose secret the client then fails to keep.

## Write your own client from this one

Each file holds one concern. Read them in this order.

| File | What it holds |
|---|---|
| `src/requests.js` | The 20 requests of v3: a fixed method and path each. The ids go in the JSON body. |
| `src/transport.js` | Sends one request over HTTPS and turns an `error` answer, or any answer that is not 2xx, into a `RelayError` with its `code`. Refuses any path that is not in the table, refuses redirects, and times out after 30 seconds. |
| `src/relay.js` | One function per request, with the body each takes. |
| `src/rules.js` | The rules of chess: legal Moves, SAN and UCI, the end of a Game, the canonical FEN and the digest. |
| `src/game.js` | Replays a Game's entries, checks every Move, digest, end flag and Result, and builds the next entry: a Move, a draw offer or answer, a resignation, a `timeResult`. |
| `src/referee.js` | The referee's three `422` refusals (protocol.md "v3.1"): how to recognise one, and the one line that tells the player. |
| `src/live.js` | The live socket: the ticket, the subprotocol list, the ping, and what to do when the socket closes or fails. |
| `src/log.js` | The Log Entry of a finished Game, its Entry Hash, the inclusion proof and the chain of Fingerprints. |
| `src/seats.js` | The Seats file: the lock, the read and the write. |
| `src/commands.js` | What each command does with the files above. |
| `src/cli.js` | The command line: its arguments, its help, and one plain line for every error. |
| `bin/chessfax.js` | Checks the Node version, then runs `src/cli.js`. |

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
  digest of the Position, `end` is set exactly on the Move that ends the Game and on no Move after
  it, and `result` is the Result your rules find. Take the Result of a closed Game from your own
  replay, and compare any Result the Relay states with it, a `timeResult` included. If one
  disagrees, stop: the Game is out of sync. Refuse a pin or a Time Control kind you do not know.
- **A refusal is final for its entry.** On `422 illegal_move`, `wrong_result` or `wrong_hash`, roll the
  pending entry back at once, with no read and no resend, and tell the player. The Relay stored
  nothing and the Game goes on. Never build another entry from the `result` or `hash` a refusal
  returns: they are for logs, and your own rules disagree with the referee. A refused `timeResult` is
  dropped for good: this client keeps `timeResultRefused` in the Game's entry of the Seats file, so no
  later read drafts it again and none throws.
- **A read never writes.** Read with `POST /v3/sync`. Append a `timeResult` as its own step, and when
  the other Seat appended first (`game_closed`, `seq_conflict`), read the Game again.
- **Read a Game with `POST /v3/sync`,** a batch of one to five Games. There is no other read.
- **The live socket carries a ticket, never an id.** Ask for a ticket with `POST /v3/live/ticket`,
  then open `GET /v3/live` offering the two subprotocols `chessfax.v3` and `ticket.<ticket>`. The
  socket only tells you that something changed. Read the Game again with `/v3/sync` when the socket
  opens and after each pushed entry. Polling `/v3/sync` misses nothing but presence. On Node 22, a
  refused upgrade fires `error` and never `close`, so treat an error before the open as a failed
  open.
- **A `429 rate_limited` can come on any rate-limited request.** The limits are approximate
  (protocol.md "Rate limits are approximate"), so never count your own requests to predict the
  refusal. Wait the `Retry-After` seconds, then try again. The client reports the wait in its error.
- **Check a Game in the Public Log with `POST /v3/log/entry`,** never with a whole-day read. Build the
  Log Entry from your own record of the Game, so the check also proves that the published Moves are
  the ones you played.

## Rules of chess: written here, not copied

`src/rules.js` is written for this repository, under the MIT licence. It does not copy
`public/chess.js` from [chessfax/relay](https://github.com/chessfax/relay), which is under
AGPL-3.0-or-later and includes no code from any other chess library. There are two reasons. A second
rules core, written apart from the Relay's, lets the protocol's vectors catch a mistake in either
one. And whether `chess.js` is also offered under the MIT licence is a choice for its copyright
holder, not for this client.

The tests check `src/rules.js` against `protocol/vectors/digest.json`, against published perft
counts for five Positions, and against the protocol's rules conformance vectors (perft, legal Moves
with their SAN, Results and whole Games), which `protocol/` holds from `v3.0.0`. A Game that
ends by a resignation or an accepted draw is checked for its Moves only: that Result is a Game
Event, which `src/game.js` reads, not a rule of chess. With an older `protocol/` that holds no
rules vectors, `CHESSFAX_RULES_VECTORS` names a `vectors/` folder that does:

```sh
CHESSFAX_RULES_VECTORS=<chessfax/protocol checkout>/vectors npm test
```

## Tests

```sh
npm test
```

- `test/vectors.test.js` sends each request of `requests-v3.json` and compares the method, the path,
  the bearer and the body with the example. It reads each example answer, and each error answer of
  the cases with the fields beside its `code`. Each answer comes from a stub that returns the
  vector's own answer, so these tests check how the client builds a request and parses an answer.
  They do not check that a Relay answers that way.
- `test/game.test.js` plays whole Games between two clients: by Invite Code to checkmate, by Find an
  opponent to a draw by agreement, through the live socket to a resignation, and by polling when the
  socket cannot open. It then checks every URL the relay received and every URL the clients asked
  for, the URL an answer ended at included. Each must be one of the fixed v3 paths, with no query
  string and no run of digits or hex.
- `test/live.test.js` checks each rule of "What a client does when the socket closes or fails" on a
  socket that really opens: `bad_live_ticket`, close code `4001`, any other close, a Move made before
  the open, a message that is not JSON, `version_mismatch`, `unsupported_version`, and a per-Game
  error inside a sync `200`.
- `test/seats.test.js` checks two commands at once in one process, six processes at once, a stale
  lock, the write, the folder and owner checks, a damaged file, and `new` and `redeem` against the
  Seats file.
- `test/time-result.test.js` checks that a read never appends, and that two Seats that read a Game
  closed by time at once both settle its `timeResult`.
- `test/referee.test.js` checks that a refused Move, draw kind or resignation is sent once, never
  resent and never followed by a read, and that a refused `timeResult` breaks no `show` or `games` and
  is not drafted again.
- `test/referee-vectors.test.js` plays every case of `protocol/vectors/referee-v3.1.json` through
  `src/rules.js` and `src/game.js`: the client sends what the Relay accepts, and its rules reject or
  derive differently what the Relay refuses.
- `test/transport.test.js` checks a redirect, an answer that is not 2xx or not JSON, a timeout,
  `Retry-After` and a relay that cannot be reached, against a real HTTP server.
- `test/cli.test.js` runs `bin/chessfax.js`: its help, an unknown flag, an unknown command, a missing
  argument, a relay that cannot be reached, Node 20, and a whole Game with its error paths, with no
  seat secret on stdout or stderr.
- `test/rules.test.js`, `test/slow/conformance.test.js` (perft; `npm test` runs it alone, after the rest) and `test/log.test.js` check the rules and the
  Public Log against the vectors.
- `test/game-state.test.js` checks that a wrong digest, ply, seq, Move, end flag or Result stops the
  Game as out of sync, and the Result a Game lost on time gets.
- `test/fake-relay.test.js` checks the fake relay's byte limit and order of checks.

These things are not tested: that the write survives a crash (the `fsync` calls are not observed),
two processes that take over the same stale lock at the same moment, the Relay's time rules (the
fake relay has none, below), and any request the client does not send (join, Contact Invites,
find).

By default every test runs against `test/fake-relay.js`, a small stand-in for the Relay written for
these tests. To run `test/game.test.js` against a real relay, for example the Relay under
`wrangler dev`, name it:

```sh
CHESSFAX_TEST_RELAY=http://localhost:8787 npm test
```

Against a real relay that test cannot seal a Log Day, so it skips the Public Log steps. The other
test files use the fake relay's test hooks and always run against it.

Step 3 of `protocol/migration-v3.md` includes a raw `GET /v3/log?` (a bare `?`) that must get
`400 bad_request`. This client refuses to send any path with a `?`, so send that request with a
client that keeps the `?` on the wire:

```sh
curl -si 'http://localhost:8787/v3/log?'
```

## What the fake relay does not check

`test/fake-relay.js` stands in for the Relay so that the tests need no network. These rules of
`protocol/protocol.md` it does not enforce, so a test that passes against it proves nothing about
them:

- **Time.** No Deadline, no `time_up`, no Outage Grace or Heartbeat, no Fail-safe. A Game closes by
  time only when a test calls `closeByTime()`, and the `deadline` it returns is never enforced.
- **The referee.** It judges no entry: it answers `422` only where a test calls `refuseNext()`. The
  referee's cases are held against the client's rules by `test/referee-vectors.test.js` instead.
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
- **Offer order.** `waitingTimeControls` lists each other Time Control once, by its oldest older
  Ticket, with no hour grouping and no "nearest days first". Tickets never expire.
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

MIT (`LICENSE`). `protocol/` is MIT too, except `protocol/eff_short_wordlist_1.txt`, the EFF's short
word list 1. The EFF's copyright page (<https://www.eff.org/copyright>) puts all original material on
its website under CC BY 4.0 unless otherwise noted, and the word list's page
(<https://www.eff.org/dice>) notes no other licence. This client does not use the word list. It is
in `protocol/` because `protocol/` is an exact copy of the tag. See `NOTICE`.
