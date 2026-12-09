# ChessFax sample client

A small command-line client for [ChessFax](https://chessfax.com) that speaks protocol 3.4 exactly as
[chessfax/protocol](https://github.com/chessfax/protocol) tag `v3.4.0-rc.2` states it. Read it if
you want to write your own client. It speaks 3.1's refusals: when the Relay's referee answers `422`
`illegal_move`, `wrong_result` or `wrong_hash` to an entry, the client drops the entry, says so in one
line and never resends it. It speaks 3.2's Contacts: two players who have played make a shared secret
by a Diffie-Hellman exchange the Relay cannot follow, then invite each other to Games with it (below).
It speaks 3.4's ratings: Find an opponent Games are rated, and the phone carries its own rating as a
note the Relay signs (below).
It is also the test client for the protocol: its tests send every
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
and `log` (check a finished Game in the Public Log), `rating`, and the Contact commands below.

`1` is the short name the client gives the Game in its Seats file. Each client numbers its own Games.

## Contacts

A Contact lets two players who have played once play again, with no identity beyond a secret their
two phones share. Protocol 3.2 makes that secret by a Diffie-Hellman exchange (`protocol/protocol.md`,
"v3.2"): each player offers a P-256 public key, the **Contact key**, and the secret comes from the
two keys, so the Relay, which stores only the public keys, cannot compute it.

```sh
bin/chessfax.js contact-offer 1       # "Play again sometime": offer a Contact in Game 1
bin/chessfax.js contacts              # reads your Games; a Contact appears when both of you have offered
bin/chessfax.js contact-invite c1     # open a Contact Invite to Contact c1 (--side, --days)
bin/chessfax.js contacts              # shows an invite from c1, and settles one you opened
bin/chessfax.js contact-accept c1     # your yes: take the Seat of c1's invite and start the Game
bin/chessfax.js contact-delete c1     # delete the Contact and cancel your open invite to it
```

A client sends one offer per Game (this one has no rematches, so a Game is its own chain), never in a
Game that a Contact Invite started, and never redeems an invite without the player's `contact-accept`.
It never prints a contact secret or a private key. What each part of `src/contact.js` does:

- `makeKeyPair`: a fresh key pair for one offer. `contactKey` is the public key as 65 bytes (`0x04`, X, Y),
  unpadded base64url, 87 characters.
- `checkContactKey`: what a phone checks in the other Seat's key: the Relay's form, X and Y below `p`,
  the point on the curve, and not its own key. A key that fails is dropped and this Seat's private key is
  deleted with it.
- `deriveSecret`: `z` (32 bytes, a leading zero kept) from ECDH, then HKDF-SHA256 with no salt and the
  `info` `chessfax-contact-3.2.<lower key>.<higher key>`, the two keys compared as ASCII strings.
- `inviteId(secret, n)`: the Contact Invite id, hex of HMAC-SHA256 of the decimal counter `n`.

The order of saves is the protocol's, so a crash or a lost answer loses nothing:

1. The key pair is saved with the Game, in the Seats file, before the offer is first sent. A retry sends
   the same key. A `400` from a Relay that serves 3.1 or older deletes the pair and counts the offer as not sent.
2. The other Seat's key is saved on first reading it, whether or not this Seat has offered, because the
   Relay forgets it. Then the client reads the Game once more with `since` at its latest `seq`, to say that
   it holds every entry: the Relay forgets a key only once both Seats have read past it, and the replaying
   reads that use `since: 0` never say so.
3. When both keys are held, one write stores the Contact (`secret`, `n` = 1) and deletes both keys.
4. A Contact Invite's seat secret is written before the open or redeem request. `n` moves to `n + 1` in
   the write that stores the Game the invite started: for the phone that redeems, after its answer; for
   the phone that opened it, when `contacts` finds the Game started.

## Ratings

Protocol 3.4 rates Games that Find an opponent pairs (`protocol/protocol.md`, "v3.4"). The Relay keeps no
account. The phone carries its rating as a **note**: its rating, deviation and volatility (Glicko-2), its
rated Games, its conduct count, the day it was issued, the tokens of its open Games, and the Relay's
Ed25519 signature. Every request that carries the note uses it and answers the next one, so an older note
can never be shown again to undo a loss.

```sh
bin/chessfax.js find                  # a rated Ticket: sends the note, or "new" for a first one
bin/chessfax.js find --unrated        # sends no note: the Game is unrated, as in 3.2
bin/chessfax.js rating                # your rating, "?" while provisional, and what is not counted yet
bin/chessfax.js rating --start-over   # drop the note: the next rated Ticket starts again at 1500
```

When `find` is matched it prints the Opponent's numbers from the answer's `rating`: rating, deviation,
rated Games and conduct. `show` prints both sides' numbers for a rated Game. Nothing prints the note, a
token or a seat secret. Rated Games happen only through Find an opponent: the client never sends a note on
an Invite Code or a Contact Invite.

The client keeps one note for one Relay in the Seats file, under `rating`: the note, the request in flight
(`pending`), and a history of its settles. Each Ticket opened with the note keeps its `token`, and so does
the Game it becomes, with the matched `rating`. In this order:

1. **One request at a time.** A request that carries the note (`POST /v3/match`, `POST /v3/note/settle`,
   `POST /v3/note/renew`) is written to `pending` before it is first sent. Until it has an answer, every
   command sends that same request again before any other. The Relay answers a retry with its stored
   answer, so a lost answer loses nothing. Once a rated Ticket has its token, `find` reads it with
   `GET /v3/match` and never sends a `POST` without the note for it, which would open an unrated Ticket in
   place of an expired one.
2. **Check, then replace.** The note in an answer is checked before it is kept: well formed, signed under a
   key of `GET /v3/note/keys` (read once an hour, and read again once when a note names a kid the list
   lacks; never for any other failure), and holding exactly the open Games the request leaves: the presented note's tokens, plus the
   Ticket's `token` after a Ticket (an answer with a note and no `token` fails), less the settled tokens
   after a settle, the same after a renewal. One write then replaces the note and clears `pending`, as long
   as the Seats file still holds the note the request carried (another command of the phone may have kept
   an answer for it first). A note that fails the check is not kept, and `pending` stays.
3. **Settle as soon as something ends.** When a read finds a Game with a token closed, or a Ticket with a
   token ends unpaired (`cancel-find`, an expired Ticket), the next settle takes in every result the Relay
   has written, in the Relay's order. When `find` finds its rated Ticket expired (`404 ticket_not_found`),
   it forgets the Ticket, settles its token, and opens a new rated Ticket. A Ticket request sent again
   after its Ticket is gone answers `waiting` with a note and a `token` but no `ticketExpiresAt`: the
   client keeps the note, reads the Ticket with `GET /v3/match`, and on `404 ticket_not_found` forgets it
   and settles the token. `games`, `show`, a Move and `play` settle at their end.
4. **Renew after 90 days.** A note more than 90 days old is renewed, so it does not expire at 180.
5. **The refusals.** `409 note_overdue` (a result unsettled for 30 days) and `409 note_full` (5 open
   Games) on a Ticket: settle, then open the Ticket again. `409 game_not_over` on a settle: nothing has
   ended yet. These and the refusals that come before the note is read (`400 bad_request`,
   `405 method_not_allowed`, `413 body_too_large`, `426 upgrade_required`, `429`, an unsupported version or
   Time Control) did not use the note: `pending` is cleared and the note kept. An answer with no `note` (a
   Relay older than 3.4) leaves the note unused and the Ticket unrated. Any other `4xx`, or an answer whose
   note fails step 2, may have used the note, so `pending` stays; from the second such failure the client
   says the request is stuck and names the ways out: `find --unrated` to play meanwhile, or
   `rating --start-over`.
6. **A lost note.** The protocol treats `409 note_spent`, `409 note_expired` and `401 bad_note` as a lost
   note "when no request of its own with that note is waiting for an answer". Every request of this client
   with a note is written to `pending` before it is sent, so the only request of its own that can hold the
   note is one that carried the note the Seats file holds. When one of these codes answers the request in
   flight, the client reads the Seats file again: if it still holds that note, no other request of its own
   used it, and the note is lost. The client says so, and the next Ticket starts over with `"new"` at 1500.
   If the file holds a newer note, another command of the phone (a second `chessfax` running at once)
   used the note and kept its answer, so nothing is lost and the request goes again with the newer note.
   The window this leaves is two commands at once where one has used the note and not yet written its
   answer when the other reads the file; a retry would not close it, since the Relay answers the same
   code again.

`rating` shows the rating in whole points with a `?` while the deviation is above 110.00, and names each
Game that has ended but is not counted yet. The client never computes a rating: only the Relay does.
What each part of `src/rating.js` does:

- `readNote`, `checkNote`: a note's fields, through `protocol/rating/note.js` (the reference code of
  chessfax/protocol, used as it is), and the check of step 2, open Games included.
- `dueForRenewal`: more than 90 days since the note's `day`.
- `LOST`, `NOT_USED`: the answers that lose the note, and the answers that did not use it.
- `ratingText`, `numbersText`, `outcomeText`: what the player reads.

The note is a bearer value. The Seats file is readable by its owner only, but this client cannot keep it
out of a backup of your home folder. A note restored from a backup has been used: it gets `note_spent`
and the client starts over.

## Where your Seats are kept

The Seats file holds each Game's id, its seat secret and its pin, each Contact's secret and counter,
and the rating note. A seat secret is the only proof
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
| `src/requests.js` | The 20 requests of v3 and the three of v3.4's note: a fixed method and path each. The ids go in the JSON body. |
| `src/transport.js` | Sends one request over HTTPS and turns an `error` answer, or any answer that is not 2xx, into a `RelayError` with its `code`. Refuses any path that is not in the table, refuses redirects, and times out after 30 seconds. |
| `src/relay.js` | One function per request, with the body each takes. |
| `src/contact.js` | Contacts: the Contact key, its check, the Diffie-Hellman secret, the invite ids, and what a read of the other Seat's offer changes. No I/O. |
| `src/rating.js` | The rating note: reading and checking one, when to renew, the answers that lose it, and how a rating is shown. No I/O. |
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
- **A Contact key is checked by the phone, not the Relay.** The Relay checks only its form. Check that X
  and Y are below `p` and that the point is on the curve before you use it, drop it quietly if it fails,
  and keep the key pair and the other Seat's key in the Seats file, never in a backup.
- **Save the other Seat's `contactKey` the first time you read it,** then send a read whose `since` is at
  the Game's latest `seq`. The Relay forgets a key only after both Seats' reads have passed it.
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
- **The rating note goes through a queue of one.** Write the request before you send it, send the same
  request again after a lost answer before any other, and replace the note with the one each answer
  carries. Never go back to an older note: it is spent.
- **Check a Game in the Public Log with `POST /v3/log/entry`,** never with a whole-day read. Build the
  Log Entry from your own record of the Game, so the check also proves that the published Moves are
  the ones you played.

## Rules of chess: written here, not copied

`src/rules.js` is written for this repository, under the MIT licence. It does not copy
`public/chess.js` from [chessfax/relay](https://github.com/chessfax/relay), which is under
AGPL-3.0-or-later and includes no code from any other chess library. There are two reasons. A second
rules core, written apart from the Relay's, lets the protocol's vectors catch a mistake in either
one. And when this client was written, whether `chess.js` was also offered under the MIT licence was
a choice for its copyright holder, not for this client. Since `v3.4.0-rc.1`, `protocol/` holds it as
`rules/chess.js` under the MIT licence (`protocol/NOTICE`). The client still plays by its own rules, for
the first reason. Only the fake relay uses `protocol/rules/chess.js`, for the time rule's Result of a
rated Game.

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
- `test/contact.test.js` runs every `derivation` of `protocol/vectors/contacts-v3.2.json` in both
  directions (`z`, `info`, the secret and the ids), every `keys` entry's Relay and phone verdicts, and
  fresh key pairs.
- `test/contact-flow.test.js` makes a Contact between two clients through a relay, in both orders of
  offer, checks that the Relay forgets both keys, then opens, finds, redeems and counts a Contact
  Invite, drops an off-curve key, handles a `400` from a 3.1 Relay, and checks that no secret is printed.
- `test/rating-vectors.test.js` reads and verifies every valid note of `protocol/vectors/rating-v3.4.json`,
  gives every refused note the Relay's code by the client's own check, holds `protocol/rating/glicko2.js`
  to the Glicko-2 grid and Glickman's example, and replays every request scenario on the fake relay's
  store of notes with the vectors' keys, token key and moments: each answer's code, token, `settled` and
  note fields, and each retry's answer byte for byte.
- `test/rating-flow.test.js` plays rated Games between clients on the fake relay with a shared clock:
  two Games open at once, a settle after each, a settle that fails and is sent again, an unsettled Game
  shown, a renewal after 91 days, a key rotation, a conduct point, a Ticket whose answer is lost after the
  Matchmaker's step, a lost settle, an overdue note, a cancelled Ticket, a note restored from a backup
  (`note_spent`), a key taken out (`bad_note`), `note_full`, `--unrated`, an unrated Opponent, a 3.2
  relay, an expired rated Ticket settled and replaced by a new rated one, two commands of one phone at
  once where one settles while the other opens a Ticket with the same note, a Ticket answer with no
  `token`, the refusals that free `pending`, a request stuck after two refusals, and `--start-over`. It
  also feeds the client answers whose note is not well formed, is signed by a kid the relay never listed
  (the keys read again exactly once), has a bad signature under a listed kid (no read), or after a settle
  or a renewal holds other tokens than the request leaves: each time the old note and `pending` stay, and
  the request sent again gets the good answer. A key added within the hour is read once and kept. A
  Ticket request sent again after its Ticket expired gets `waiting` with no `ticketExpiresAt`, one
  `GET /v3/match`, `404`, and an unrated settle. No note, token or seat secret is printed.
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
fake relay has none, below), and any request the client does not send (join, rematch).

By default every test runs against `test/fake-relay.js`, a small stand-in for the Relay written for
these tests. To run `test/game.test.js` against a real relay, for example the Relay under
`wrangler dev`, name it:

```sh
CHESSFAX_TEST_RELAY=http://localhost:8787 npm test
```

Against a real relay that test cannot seal a Log Day, so it skips the Public Log steps. The same
variable runs `test/contact-flow.test.js` against a relay that serves protocol 3.2 (never staging or
production: it names a relay on your machine); the two cases that need the fake relay's hooks skip.
The other test files use the fake relay's test hooks and always run against it.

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
- **Rematch kinds.** `rematchOffer`, `rematchAccept` and `rematchDecline` get `400 bad_request`.
- **Contact offers.** It checks a `contactKey`'s form and that exactly one of `contact` and `contactKey`
  is sent, but not the other rules of "Order of checks" around them, and it does not check a `contact`
  half's rules beyond its form. It forgets a `contactKey` as "Forgetting a Contact key" says, from each
  Seat's `since`.
- **`log_full`.** No limit of 2,000 entries.
- **A Move's `result`.** It does not check that it is a win for the mover or a draw.
- **Idempotent re-append.** It compares `side`, `kind`, `uci`, `hash`, `ply`, `result`, `contact` and
  `contactKey`.
- **Join, find, and a Contact Invite's expiry.** `POST /v3/games/join` and `POST /v3/find` get
  `404 not_found`. `"invite": "token"` is accepted, and no join token is returned. A Contact Invite
  never expires after its 48 hours, and its open, read, redeem and cancel are not rate-limited.
- **Pins.** `gameV` may be `"2.0"` or `"3.0"`, and a `"3.0"` Game is played as a `"2.0"` one.
  `version_mismatch` arises only on an append. The Matchmaker always pins `"2.0"`.
- **Offer order.** `waitingTimeControls` lists each other Time Control once, by its oldest older
  Ticket, with no hour grouping and no "nearest days first".
- **Rate limits.** No `429` and no `Retry-After`.
- **The byte limit.** It counts the bytes it reads. It does not read `Content-Length` first.
- **The transport.** No HTTPS and no `426 upgrade_required`, no `PrivateToken`, no `4004` close.
- **The live ticket.** 100 random bytes kept in memory, of the right length and canonical form, not
  AES-256-GCM under a key that can be replaced. A ticket fails only when a test calls
  `forgetTickets()` or after 60 seconds.
- **Retention, Forgetting, redaction.** None.
- **The store of notes.** `NoteStore` follows the model Relay of chessfax/protocol's
  `scripts/rating-vectors.mjs`. Nothing in it is sealed or kept under a keyed hash, and nothing is ever
  deleted: a use is found only until the used note's `day` + 181. The Matchmaker is never full, and keeps
  every token it opened. A waiting Ticket expires 7 days after it opened, at the next request the fake
  relay takes, which writes a rated Ticket's result then. Every Game with a
  Move is judged, so a Game is unrated only when a Ticket had no note or the Game has no Move. The note
  requests are not rate-limited, and no Analytics event is written.
- **The time rule's Result.** A rated Game closed by `closeByTime()` takes its score from
  `protocol/rules/chess.js`'s `timeResult`, whether or not a `timeResult` was appended.

It also does things the protocol does not state:

- It seals a Log Day only when a test calls `seal()`, and then seals every day up to the last one
  that holds a pending entry, empty days included.
- Each error's `message` is its `code`. A refused upgrade is answered with its status and a JSON
  body, which a WebSocket client cannot read.
- It chooses the colours of a pairing with one random byte.
- It sends `presence` after every `ping`, and when either socket opens or closes.
- It has test hooks no Relay has: `seal()`, `closeByTime()`, `forgetTickets()`, `dropSockets()`,
  `refuseNext()`, `sendRaw()`, `rotateNoteKey()`, `revokeNoteKey()` and `hangUpNextMatch()`.
- With `ratings: false` it is a 3.2 Relay: it ignores `note`, and `/v3/note/` gets `404 not_found`.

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
- It offers and answers no rematch. A Contact it makes has no name for the other player, only `c1`,
  `c2`, …, and it does not wait for an invite: `contacts` looks for one when you run it.
- It keeps one rating note, for the Relay that issued it. A `find` on another relay is unrated.
- It does not read `/health` before it sends a note. A Relay older than 3.4 ignores the note.
- It keeps no pending entry between runs. If the answer to a Move is lost, run `show` to see whether
  the Relay stored it, and play the Move again if it did not.

## Licence

MIT (`LICENSE`). `protocol/` is MIT too, except `protocol/eff_short_wordlist_1.txt`, the EFF's short
word list 1. The EFF's copyright page (<https://www.eff.org/copyright>) puts all original material on
its website under CC BY 4.0 unless otherwise noted, and the word list's page
(<https://www.eff.org/dice>) notes no other licence. This client does not use the word list. It is
in `protocol/` because `protocol/` is an exact copy of the tag. See `NOTICE`.
