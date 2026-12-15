# The Bookdelver server protocol

**Status: normative, pre-release.** The Bookdelver app and the reference
server (`packages/server`) follow this document, and anyone may write
another server from it. Until the first public release it changes in place
with the beta. At release, session protocol 1 and lockstep protocol 3 are
frozen and change only by new versions. The reasoning is in
`docs/proposals/self-hosted-servers.md`, and lockstep 3's in
`docs/proposals/multiplayer.md`, "MP6: the plan".

The readers named here are in `packages/core`. They import nothing of the
game: `relay-wire.ts`, `relay.ts`, `session-wire.ts`, `reader.ts` and
`codec.ts`.

## The connection

- A server is one WebSocket endpoint. The app connects only to a `wss://`
  address, or to `ws://` on the same machine (`localhost`, `127.0.0.1`,
  `[::1]`) for trying a server out (`addressProblem`).
- Every frame is text holding one JSON message of at most 1,000,000
  characters (`WIRE_LIMITS.message`). Both sides measure it before parsing
  it. A binary frame, or one over the cap, closes the connection.
- One connection carries two layers. A message with an `sv` key belongs to
  the **session** layer, and one with a `v` key to the **table** layer
  (`isSession`).
- The first message must be `hello`. Until `server` answers it, the server
  drops anything else.
- **Rate limits** belong to the server. The reference server's limits:
  - It closes a connection that sends more than 100 messages in a second.
  - It refuses a table's proposals past 20 a second with `slow`.

## The session layer: `sv` 1

Every message has `sv: 1` and a type `t`. Each side reads the other's
messages strictly (`readToServer`, `readFromServer`):

- known keys only, and no prototype keys;
- text from 1 character up to its cap, with no control characters and no
  leading or trailing spaces;
- whole numbers within their range.

| A phone sends                             | The server answers                                       |
| ----------------------------------------- | -------------------------------------------------------- |
| `hello { build, secret, invite?, name? }` | `server { name, notice, join, owner, you }`, or `refuse` |
| `rename { name }`                         | `you { you }`, or `refuse { reason: 'name' }`            |
| `tables`                                  | `tables { list }`                                        |
| `table`                                   | `room { room }`: a new table's room code                 |
| `leave { forget }`                        | the connection closes                                    |

- **`secret`**: 32 random bytes, base64url (43 characters), made by the app
  for this server alone. The server keeps only its SHA-256. A secret it
  knows names its member; a new one makes a member when:
  - the server is `open`, or
  - `invite` is a live invite's secret.

  A new member's `name` is required. Otherwise the server refuses with
  `invite` or `secret`.

- **`you`**: `{ id, name, role }`.
  - `id`: 8 characters of the share codes' alphabet.
  - `role`: `owner`, `moderator`, `author` or `member`.
- **`join`**: `invite` or `open`.
- **`owner`**: the owner's name ("Run by …").
- **`notice`**: plain text of up to 280 characters, and may be empty. The app
  never shows it as a link or as rich text.
- **`tables.list`**: up to 50 entries of
  `{ room, title, host, players, free, build, open, you? }` (`you`: the asker's own place at an open table).
- **Refusals** (`SessionRefuse`): `version` (with `want`, the version
  needed), `invite`, `secret`, `name`, `slow`, `garbled`, `full`,
  `banned`, `removed`, `forbidden`.
- **`leave { forget: true }`**: the server deletes the member's record.

### Invites

An invite is a code, `bdinv1.<crc32>.<base64url>`, that wraps the JSON
`{ address, invite, name }` (`encodeInvite`, `decodeInvite`). It travels as
text or as a QR code.

The reference server prints the **owner invite** when it first starts.
Whoever brings it is made the owner.

### Reports and the host's tools (session 1, SH2)

| A phone sends                                             | The server answers                            | Who may                                     |
| --------------------------------------------------------- | --------------------------------------------- | ------------------------------------------- |
| `report { reason, member?, room? }`                       | `reported`                                    | any member                                  |
| `invite { role, uses, hours? }`                           | `invite { id, secret, role, uses, expires? }` | owner; a moderator, for authors and members |
| `invites`                                                 | `invites { list }`                            | owner, moderator                            |
| `revoke { invite }`                                       | `invites { list }`                            | owner, moderator                            |
| `members`                                                 | `members { list }`                            | owner, moderator                            |
| `kick { member, room }`                                   | `members { list }`                            | owner, moderator                            |
| `remove { member }`, `ban { member }`, `unban { member }` | `members { list }`                            | owner, moderator                            |
| `role { member, role }`                                   | `members { list }`                            | owner                                       |
| `settings { name?, notice?, join? }`                      | `server { … }`                                | owner                                       |
| `reports`, `dismiss { report }`                           | `reports { list }`                            | owner, moderator                            |

- **`reason`**: one of `offensive`, `cheating`, `spam` or `other`. There is
  no free text. A report names a member, a table or both.
- **A host's tool reaches only those below them**: owner, then moderator,
  then author and member. Anything else is refused with `forbidden`. No one
  can make an owner invite in the app.
- **An invite** is answered once with its secret. The phone builds the
  `bdinv1.` code from the address it reached. Lists never show a secret.
- **`kick`**: the member's connections in that room are let go (its
  presence changes, so a scenario's host phone hands the seat to the AI
  after its wait) and refused (`kicked`, table layer) if they come back to
  that room. The relay writes their going, `lost`, once the wait is over,
  as for any line that closes.
- **`remove`** deletes the member's record. Their connections are told
  `removed` and closed, and their secret no longer works.
- **`ban`** keeps the record, marked. Their connections are told `banned`
  and closed, `hello` with their secret is refused with `banned`, and the
  invites they made are revoked. **`unban`** lifts it.
- **Lists**: up to 1,000 entries each. Invites are `{ id, role, uses,
expires?, by? }`, members `{ id, name, role, joined, banned, left, lost,
idle }`, and reports `{ id, by, member?: { id, name }, room?, reason, at }`.
  Times are in milliseconds since 1970.
- **A member's goings** (`left`, `lost`, `idle`): how often the server's
  relays wrote each kind of going for them (see the table layer), counted
  across all its tables. A going that a kick or a ban made isn't counted.
  The server reads no game, so a `bye` that is part of a group's pause
  counts as a `left` too.

### The library (session 1, SH3)

| A phone sends                         | The server answers                                 | Who may                                             |
| ------------------------------------- | -------------------------------------------------- | --------------------------------------------------- |
| `lib.list { kind?, q?, by?, after? }` | `lib.page { entries, next? }`                      | any member                                          |
| `lib.get { entry, version? }`         | `lib.code { entry, version, code }`, or `lib.gone` | any member                                          |
| `lib.publish { code, entry? }`        | `lib.entry { entry }`                              | authors, moderators, owners; a version to one's own |
| `lib.withdraw { entry, version? }`    | `lib.gone { entry }`, or `lib.entry`               | its publisher; owners and moderators, any           |

- **A code** is a scenario's (`bdsc…`) or a homebrew piece's (`bdhb…`). The
  server reads its envelope only (`readCodeListing`):
  - the prefix and the CRC-32;
  - base64url that decodes, under the caps: a scenario's code 16,384
    characters and its JSON 65,536 bytes, a piece's 24,000 and 16,384;
  - JSON that parses;
  - the listing's fields, read tolerantly as capped text: a scenario's
    `title`, `intro`, `author`, board size and seats; a piece's `name`,
    `flavour`, `author` and kind.

  A code with no title is refused (`garbled`). It never runs the full
  reader, so a newer build's code is taken. The listing never names a
  scenario's monsters, nor their count. **Every phone reads a code it gets
  strictly**, with the readers a pasted code goes through.

- **Versions**: publishing a new code over one's own entry makes the next
  version, and the same code again is the same version. The last 10 are
  kept, and `lib.get` takes any of them.
- **Caps**: 500 entries a server, 50 a member, 10 published an hour (`slow`),
  50 a page, newest first. `next` is the last entry's id, sent back as
  `after`.
- **`report { entry }`** sends an entry to the host's inbox. A report then
  lists `entry: { id, title }`.
- **`leave { forget: true }`** deletes the member's entries too.

## The table layer: lockstep `v` 3

These are DM9's lockstep messages (`docs/proposals/dm-scenarios.md`, "DM9
as built"), scoped to a room, and lockstep 3's beside them
(`docs/proposals/multiplayer.md`, "MP6: the plan", "Lockstep 3"): a seat's
going written into the log, the lead phone's checkpoint, and a mark. Every
message has `v: 3`, `build` (the app's version and commit, 1 to 64
characters), `room` (6 characters of the share codes' alphabet) and `t`. A
message of another version is refused with `protocol`: a phone or a server
still on lockstep 2 must update.

**A relay reads only the envelope** (`readRelayIn`). That means the kind,
the room, the build, the sequence numbers, and an `open`'s players and
host. It carries the payloads unread: an `open`'s `setup`, a `propose`'s
`input`, a `checkpoint`'s `state` and a `point`'s `at`. It measures them:

- any JSON value nested at most 16 deep;
- no `__proto__`, `constructor` or `prototype` key;
- a mark's place (`at`) at most 200 characters as JSON (`WIRE_LIMITS.point`);
- copied, never kept as received.

Every phone reads every payload strictly (`readToPhone`), a checkpoint's
state by its game when it starts from one. An entry whose input no phone can
read is dropped by every phone alike (verdict `garbled`), so the table goes
on.

| A phone sends                   | Meaning                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `gather { lobby }`              | The host gathers a table before it opens, and again on each change                    |
| `sit { name }`                  | A phone sits down at a table being gathered                                           |
| `claim { seat, take }`          | A player takes a free seat, or leaves one of theirs                                   |
| `open { setup }`                | The host opens the room. After a lobby, everyone who sat is seated                    |
| `join { player, have }`         | Take player `player`'s place, holding `have` entries (every one before entry `have`)  |
| `propose { input }`             | An input for the relay to put in order                                                |
| `print { seq, fp }`             | This phone's fingerprint after entry `seq`                                            |
| `want { from }`                 | The log from entry `from`                                                             |
| `bye`                           | Leaving: the relay writes the player's going, `left`                                  |
| `checkpoint { seq, state, fp }` | The game after entry `seq` (`state`) and its print (`fp`), from the lead phone alone  |
| `point { at }`                  | A mark at `at`, for the other phones                                                  |
| `idle { player }`               | The lead phone's word that `player` has held someone up too long: their going, `idle` |

| The relay sends                                              | Meaning                                                                                                                 |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `lobby { lobby, you }`                                       | The table being gathered, to each who sat, with which player they are                                                   |
| `welcome { player, setup, from, log, present, checkpoint? }` | Seated: the setup and the log from what the phone holds; from the checkpoint, with it, when the phone can't go on alone |
| `sync { setup, from, log, checkpoint? }`                     | The log asked for; from the checkpoint, with it, when the entries asked for are let go                                  |
| `entry { entry }`                                            | An entry in order, to every phone, the sender too: `{ seq, from, input }`, or a going, `{ seq, from, gone }`            |
| `print { player, seq, fp }`                                  | A phone's fingerprint, passed on                                                                                        |
| `point { player, at }`                                       | A player's mark, passed on to every other phone                                                                         |
| `presence { present }`                                       | Which players have a phone here                                                                                         |
| `refuse { reason, want }`                                    | Turned away. `want` is the room's build (`-` before a room opens)                                                       |

Refusals (`RefuseReason`): `build`, `protocol`, `no-room`, `open`, `taken`,
`player`, `full`, `garbled`, `crowd`, `name`, `slow`, `closed`, `kicked`.

**A seat's going** (`{ seq, from, gone }`): the relay's own word that player
`from` went, written into the log in its place in the order, so every phone
takes it at the same point. No proposal can make one. `gone` is one of:

- `left`: the player's phone sent `bye`. Written at once.
- `lost`: the player's phone went without one (its connection closed, or
  the server's heartbeat found it silent: 30 to 60 seconds), and no phone of
  theirs came back within **20 seconds** (`TABLE_WAITS.lost`). A phone back
  within the wait never left, and nothing is written. The wait runs from the
  latest close.
- `idle`: the lead phone said the player has held someone up for **2
  minutes** (`TABLE_WAITS.idle`). The relay takes it from the lead phone
  alone, and only for a player whose phone is here.

A relay writes no going in a lobby, before the room opens. The program
around a relay hands it the time (a server's clock, a host's tab's frame),
so the relay itself stays pure: `leave(conn, now)` when a line closes, and
`lose(now)` as time passes.

**The lead phone**: the host's while the host has a phone at the table,
else the lowest player's who has one (`Relay.lead`). A relay takes a
checkpoint and an `idle` from it alone, and drops the same from any other.

**A checkpoint** (`{ seq, state, fp }`): the game after entry `seq`, as the
lead phone holds it (a dive's, as a bookmark), and that phone's print after
the entry. The relay keeps the latest, unread, and lets go of every entry up
to it. It takes one only after an entry the log holds and past the one it
has. Entry numbers run on past it.

**Rules a relay keeps:**

- A room admits one build: the host's.
- The relay numbers each input from 0 and sends it to every seated phone.
  An entry's number runs on past a checkpoint, up to 9,999,999
  (`WIRE_LIMITS.seq`).
- A room's log holds at most 5,000 entries since its checkpoint, or since
  the first without one (`full`). A full log takes no going either.
- It writes each seated player's going, as above.
- **A welcome or a sync goes on from what the phone holds** when the relay
  still has every entry after it. Otherwise it starts from the checkpoint,
  which it carries, with the entries since. Without a checkpoint it starts
  from the first entry, as lockstep 2 did.
- **A mark goes to every other seated phone.** It is never kept, numbered or
  sent back to its sender.
- **On a server, a seat belongs to a person.** It belongs to the member
  whose connection first took it. That member may take it back from another
  connection, and nobody else may take it (`taken`).
- **A room has a server around it.** Any member may ask for a room code
  (`table`). The room is listed in `tables` while it gathers and while it
  plays. It closes after 24 hours idle. A message to a closed or unknown
  room is refused with `no-room`.
- **A server keeps an open room over a restart**: its setup, whose place is
  whose, its checkpoint and the entries since, and whose phone was here.
  Each player whose phone was here has their going waited on again from the
  restart.

**Rules every phone keeps** (the relay doesn't need them):

- Apply entries only in order, and only at settled points.
- Compare prints with the host's after every entry.
- On a difference, replay from the log once; if it still differs, the
  table is `broken`.
- Only the host sends `control`.
- An entry stamped with this phone's player that it never proposed is
  shown: "This server played a move as you".
- **A going is the game's to apply, at its place.** A scenario's fight takes
  every going as nothing (verdict `gone`): its seats go to the AI by the
  host's `control`, a minute after a phone goes, as before. A dive turns
  `left` and `lost` into its band's `away`, and `idle` too if the band held
  someone up at that entry; any other going is taken as nothing (the dive
  paused, the band away already, the dive over).
- **The lead phone** sends a checkpoint when one is due, and says `idle`
  for a player who has held someone up for 2 minutes. A phone that can't
  start from a checkpoint it is sent stops (`checkpoint`): a scenario's
  fight keeps none.

## Hidden information

Only hero decisions travel, plus one print per entry, a mark now and then,
and a checkpoint from the lead phone. No message, and no pause, comes from
a monster's turn, hidden or seen. Every phone holds the whole game, and so
does a server's operator, who can read any setup, checkpoint and log.

## Conformance

A server that passes the conformance suite works with the app
(`packages/server`, `conformance.test.ts`; later `npx … conformance
wss://…`). The suite covers:

- hello: owner, invite, open, refusals;
- a table gathered, opened and played to its end, with the same prints on
  both phones;
- a reconnect replayed on a new connection;
- each refusal;
- the caps;
- lockstep 3:
  - a going after a `bye` and after a close;
  - none for a phone back within the wait, and none in a lobby;
  - `idle` from the lead phone alone;
  - a mark passed on;
  - a checkpoint kept unread, the log before it let go, and a late phone
    welcomed from it;
  - entries numbered past 5,000, with `full` counted from the checkpoint;
  - a restart keeping the checkpoint;
  - each member's goings counted, and none counted for a kick.
