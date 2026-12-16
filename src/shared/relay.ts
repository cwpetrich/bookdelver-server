// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sidequestered.
// A copy of packages/core/src/relay.ts in the Bookdelver repository, shared with
// this server under the MIT licence (LICENSE). Edit the original there: a test
// in that repository holds this copy to it, byte for byte below this header.

import {
  type Envelope,
  type Gone,
  type GoingEntry,
  type Lobby,
  LOCKSTEP_PROTOCOL,
  type Opaque,
  type RefuseReason,
  type RelayEntry,
  type RelayIn,
  type RelayOut,
  TABLE_WAITS,
  type TableCheckpoint,
  WIRE_LIMITS,
  readRelayIn,
} from './relay-wire.ts'

/**
 * A table's relay (docs/proposals/dm-scenarios.md, slice DM9;
 * docs/proposals/self-hosted-servers.md, section 2): rooms, order,
 * forwarding, the log. Pure: messages in, messages out, no network, and no
 * clock of its own: the time a going waits on is handed in (`leave`, `lose`).
 * It runs in a host's tab (`TabRoom`) and on a server (`packages/server`),
 * the same code, and imports nothing of the game, only the envelope
 * (`relay-wire.ts`).
 */

/** A message for one connection. */
export interface Send {
  to: string
  message: RelayOut
}

/**
 * What a room keeps, to open again (`Relay.resume`): a server's room file, or
 * a host's tab's own (`bookdelver.table.v1`).
 */
export interface KeptRoom {
  /** The room's build: the host's. */
  build: string
  /** The setup as the host sent it, unread but for its players and host (below). */
  setup: Opaque
  players: readonly string[]
  host: number
  /** The latest checkpoint (lockstep 3), if one was taken. */
  checkpoint?: TableCheckpoint
  /** The entries since it, or every one without one, in order. */
  log: readonly RelayEntry[]
  /** Whose each player's place is (a server's members), by player (`placesOwned`). */
  owners?: readonly (string | undefined)[]
  /** Whose phone was here, by player (`placesHeld`): their goings timed again from the restart. */
  here?: readonly boolean[]
}

/**
 * The relay: it opens a room for its host, admits one build (the host's),
 * gives each input its place in order (`seq`) and passes it to every phone,
 * the sender too, passes fingerprints and marks on, keeps the log for phones
 * that come back, and says who is here. It never reads the game: who may send
 * what is every phone's to check, alike (`applyAt`). Since lockstep protocol
 * 2 it reads only the envelope (`readRelayIn`): the payloads, a setup, each
 * input, a checkpoint's state and a mark, it carries unread.
 *
 * Since lockstep 3 (docs/proposals/multiplayer.md, "MP6: the plan") it writes
 * a seat's going into the log itself, in its place in the order (`left` at a
 * `bye`, `lost` once a line closed without one has stayed closed
 * `TABLE_WAITS.lost`, `idle` at the lead phone's word), and keeps the latest
 * checkpoint the lead phone sends, letting go of the entries up to it: an
 * entry's number runs on, and the log holds those since.
 *
 * Since lockstep 4 ("MP7: the plan", MP7b) it passes each part a player who
 * sat brings while the table gathers (`bring`: a dive's, their heroes and
 * their own) to the host's connection alone (`brought`), unread, and keeps
 * none: the host folds them into the setup it opens with.
 *
 * On a server, each connection is a member who said who they are (`hello`):
 * `receive`'s `member`. Then a player's place belongs to that person, who
 * may come back to it on another phone and nobody else may take it. In a
 * host's tab (no members) a place is free to any phone once its own has gone.
 */
export class Relay {
  readonly room: string
  /** The room's build: the host's, once it opens. */
  build: string | undefined
  /** The room's setup, as the host sent it: unread but for its players and host. */
  setup: Opaque | undefined
  /** The players by name, and the host's index, as the setup says. */
  players: string[] = []
  host = 0
  /** The entries since the checkpoint (every one without one), in order: the first numbered `base`. */
  readonly log: RelayEntry[] = []
  /** The latest checkpoint the lead phone sent (lockstep 3), unread: the log goes on from it. */
  checkpoint: TableCheckpoint | undefined
  /** The connection playing each player, by player index. */
  private seats: (string | undefined)[] = []
  /** The member (a server's) each player's place belongs to, once one has taken it. */
  private owners: (string | undefined)[] = []
  /**
   * When each player's phone went without a `bye`, by the program's clock: their
   * going (`lost`) is written once `TABLE_WAITS.lost` has passed with none of
   * theirs back (`lose`). Undefined: none waited on.
   */
  private goneAt: (number | undefined)[] = []
  /**
   * The table being gathered before it opens (SH0's lobby), and who sat, by
   * connection, in the order they sat: the host first. Both gone once the
   * room opens, everyone who sat then seated as their player.
   */
  lobby: Lobby | undefined
  private sitters: string[] = []
  /** Each sitter's member, by the same index. */
  private sitterOwners: (string | undefined)[] = []
  /** Why the relay turned something down, for its log: the last few. */
  readonly turnedDown: { conn: string; why: string }[] = []

  constructor(room: string) {
    this.room = room
  }

  /**
   * A room opened before, opened again with what it kept, nobody in it yet:
   * the host's tab back after it closed (SH0, the host's own drop), or a
   * server started again on its data folder. Each phone that comes back says
   * what it holds (`join`) and gets the rest. `now`, the program's clock: each
   * player whose phone was here as it stopped (`kept.here`) has their going
   * waited on from then, as a line closed without a `bye`; left out, none is.
   */
  static resume(room: string, kept: KeptRoom, now?: number): Relay {
    const relay = new Relay(room)
    relay.build = kept.build
    relay.setup = kept.setup
    relay.players = [...kept.players]
    relay.host = kept.host
    relay.checkpoint = kept.checkpoint
    const base = relay.base
    relay.log.push(...kept.log.map((e, i) => ({ ...e, seq: base + i })))
    relay.seats = kept.players.map(() => undefined)
    relay.owners = kept.players.map((_, p) => kept.owners?.[p])
    relay.goneAt = kept.players.map((_, p) =>
      now !== undefined && kept.here?.[p] === true ? now : undefined,
    )
    return relay
  }

  /** The first entry's number the log holds: the one after the checkpoint, or 0. */
  get base(): number {
    return this.checkpoint === undefined ? 0 : this.checkpoint.seq + 1
  }

  /** The next entry's number. */
  get next(): number {
    return this.base + this.log.length
  }

  /** Whose each player's place is (a server's members), by player: to keep across a restart. */
  placesOwned(): (string | undefined)[] {
    return this.players.map((_, p) => this.owners[p])
  }

  /**
   * Whose phone each player's place has, or had until lately (gone without a
   * `bye`, their going still waited on), by player: what a server keeps across
   * a restart (`KeptRoom.here`), each such player's going waited on again then.
   */
  placesHeld(): boolean[] {
    return this.players.map((_, p) => this.seats[p] !== undefined || this.goneAt[p] !== undefined)
  }

  private envelope(): Envelope {
    // Before a room opens it has no build: '-', so even a refusal then reads (a build is never empty).
    return { v: LOCKSTEP_PROTOCOL, build: this.build ?? '-', room: this.room }
  }

  private refuse(conn: string, reason: RefuseReason, why: string = reason): Send[] {
    this.note(conn, why)
    return [
      { to: conn, message: { ...this.envelope(), t: 'refuse', reason, want: this.build ?? '-' } },
    ]
  }

  private note(conn: string, why: string) {
    this.turnedDown.push({ conn, why })
    if (this.turnedDown.length > 50) this.turnedDown.shift()
  }

  /** Which players have a phone here. */
  present(): boolean[] {
    return this.players.map((_, p) => this.seats[p] !== undefined)
  }

  /**
   * The lead phone's player (lockstep 3): the host's while the host has a phone
   * here, else the lowest player's who has one; undefined with nobody here. A
   * checkpoint and an `idle` are taken from it alone.
   */
  lead(): number | undefined {
    const present = this.present()
    if (present[this.host] === true) return this.host
    const p = present.indexOf(true)
    return p < 0 ? undefined : p
  }

  private toAll(message: RelayOut): Send[] {
    return this.seats.flatMap((conn) => (conn === undefined ? [] : [{ to: conn, message }]))
  }

  private presence(): Send[] {
    return this.toAll({ ...this.envelope(), t: 'presence', present: this.present() })
  }

  /** Whether the log takes no more: its most since the checkpoint, or its last number. */
  private full(): boolean {
    return this.log.length >= WIRE_LIMITS.log || this.next >= WIRE_LIMITS.seq
  }

  /** The player connection `conn` plays, if it's joined. */
  playerOf(conn: string): number | undefined {
    const p = this.seats.indexOf(conn)
    return p < 0 ? undefined : p
  }

  /**
   * A message from connection `conn` (untrusted): what to send, and to whom.
   * `member`: who the connection is, on a server (a seat is theirs).
   */
  receive(conn: string, value: unknown, member?: string): Send[] {
    const read = readRelayIn(value)
    if (!('ok' in read)) {
      const v =
        typeof value === 'object' && value !== null ? (value as { v?: unknown }).v : undefined
      return this.refuse(conn, v !== LOCKSTEP_PROTOCOL ? 'protocol' : 'garbled', read.problems[0])
    }
    const m = read.ok
    if (m.room !== this.room) return this.refuse(conn, 'no-room')
    if (m.t === 'gather' || m.t === 'sit' || m.t === 'claim' || m.t === 'bring') {
      if (this.setup !== undefined) return this.refuse(conn, 'open')
      return this.gathering(conn, m, member)
    }
    if (m.t === 'open') {
      if (this.setup !== undefined) return this.refuse(conn, 'open')
      if (this.lobby !== undefined) {
        // A gathered table opens with everyone who sat, each as their player, the host first.
        if (conn !== this.sitters[0]) return this.refuse(conn, 'open')
        if (m.build !== this.build) return this.refuse(conn, 'build')
        if (m.host !== 0 || m.players.length !== this.sitters.length) {
          return this.refuse(conn, 'player')
        }
        this.setup = m.setup
        this.players = m.players
        this.host = m.host
        this.seats = [...this.sitters]
        this.owners = [...this.sitterOwners]
        this.goneAt = m.players.map(() => undefined)
        this.lobby = undefined
        this.sitters = []
        this.sitterOwners = []
        return [...this.seats.map((c, p) => this.welcome(c!, p, 0)), ...this.presence()]
      }
      this.build = m.build
      this.setup = m.setup
      this.players = m.players
      this.host = m.host
      this.seats = m.players.map((_, p) => (p === m.host ? conn : undefined))
      this.owners = m.players.map((_, p) => (p === m.host ? member : undefined))
      this.goneAt = m.players.map(() => undefined)
      return [this.welcome(conn, m.host, 0), ...this.presence()]
    }
    if (m.t === 'bye' && this.setup === undefined && this.sitters.includes(conn)) {
      return this.leave(conn)
    }
    if (this.setup === undefined) return this.refuse(conn, 'no-room')
    if (m.build !== this.build) return this.refuse(conn, 'build')
    if (m.t === 'join') {
      if (m.player >= this.players.length) return this.refuse(conn, 'player')
      const owner = this.owners[m.player]
      // A place a person has taken is theirs alone, on whichever phone they come back on.
      if (owner !== undefined && owner !== member) return this.refuse(conn, 'taken')
      const held = this.seats[m.player]
      if (held !== undefined && held !== conn && (member === undefined || owner !== member)) {
        return this.refuse(conn, 'taken')
      }
      // A connection takes one player's place: any other it held is let go.
      this.seats = this.seats.map((c) => (c === conn ? undefined : c))
      this.seats[m.player] = conn
      // A phone of theirs back: nothing is written of the one that went.
      this.goneAt[m.player] = undefined
      if (member !== undefined) this.owners[m.player] = member
      return [this.welcome(conn, m.player, m.have), ...this.presence()]
    }
    const player = this.playerOf(conn)
    if (player === undefined) {
      this.note(conn, `${m.t} before joining`)
      return []
    }
    switch (m.t) {
      case 'propose': {
        if (this.full()) return this.refuse(conn, 'full')
        const entry: RelayEntry = { seq: this.next, from: player, input: m.input }
        this.log.push(entry)
        return this.toAll({ ...this.envelope(), t: 'entry', entry })
      }
      case 'print':
        return this.toAll({ ...this.envelope(), t: 'print', player, seq: m.seq, fp: m.fp }).filter(
          (s) => s.to !== conn,
        )
      case 'point':
        // A mark: to every other phone, never kept or numbered (it changes nothing a rule reads).
        return this.toAll({ ...this.envelope(), t: 'point', player, at: m.at }).filter(
          (s) => s.to !== conn,
        )
      case 'want': {
        // From where it asks, if the relay still has what follows; else from the checkpoint, with it.
        const from = Math.min(Math.max(m.from, this.base), this.next)
        const kept = m.from < this.base ? this.checkpoint : undefined
        return [
          {
            to: conn,
            message: {
              ...this.envelope(),
              t: 'sync',
              setup: this.setup,
              from,
              log: this.log.slice(from - this.base),
              ...(kept === undefined ? {} : { checkpoint: kept }),
            },
          },
        ]
      }
      case 'checkpoint': {
        if (player !== this.lead()) {
          this.note(conn, 'a checkpoint from a phone not the lead')
          return []
        }
        if (m.seq < this.base || m.seq >= this.next) {
          this.note(conn, `a checkpoint after entry ${m.seq}, which the log doesn't hold`)
          return []
        }
        // Kept unread; every entry up to it let go. Numbers run on.
        this.log.splice(0, m.seq + 1 - this.base)
        this.checkpoint = { seq: m.seq, state: m.state, fp: m.fp }
        return []
      }
      case 'idle': {
        // The lead phone's word that a player held someone up too long: the game checks it (MP6c).
        if (player !== this.lead()) {
          this.note(conn, 'idle from a phone not the lead')
          return []
        }
        if (this.seats[m.player] === undefined) {
          this.note(conn, `idle for player ${m.player}, who has no phone here`)
          return []
        }
        return this.going(m.player, 'idle')
      }
      case 'bye':
        // Leaving: the place free, and the player's going written at once.
        this.seats[player] = undefined
        this.goneAt[player] = undefined
        return [...this.going(player, 'left'), ...this.presence()]
    }
  }

  /**
   * The lobby's messages (SH0), before the room opens: the host gathers
   * (and changes) the table, phones sit down by name, players take seats
   * nobody plays or leave theirs. Every change goes to everyone who sat.
   * Since lockstep 4, a player who sat brings their part (`bring`): to the
   * host alone, and kept by nobody here.
   */
  private gathering(
    conn: string,
    m: Extract<RelayIn, { t: 'gather' } | { t: 'sit' } | { t: 'claim' } | { t: 'bring' }>,
    member: string | undefined,
  ): Send[] {
    if (m.t === 'gather') {
      if (this.lobby === undefined) {
        this.build = m.build
        this.sitters = [conn]
        this.sitterOwners = [member]
      } else if (conn !== this.sitters[0]) {
        this.note(conn, 'gather from a player, not the host')
        return []
      } else if (m.build !== this.build) return this.refuse(conn, 'build')
      // Who sat is the relay's to say; the host names only themself.
      const players = [m.lobby.players[0]!, ...(this.lobby?.players.slice(1) ?? [])]
      const claims = m.lobby.claims.map((c) => (c < players.length ? c : -1))
      this.lobby = { ...m.lobby, players, claims }
      return this.toSitters()
    }
    if (this.lobby === undefined) return this.refuse(conn, 'no-room')
    if (m.build !== this.build) return this.refuse(conn, 'build')
    const lobby = this.lobby
    const me = this.sitters.indexOf(conn)
    if (m.t === 'bring') {
      // A part goes to the host's connection as it came, with the sitter's place as the lobby
      // stands: never kept, numbered or sent anywhere else. The host's own stays on its phone.
      if (me < 1) {
        this.note(
          conn,
          me === 0
            ? 'a part from the host, whose own stays on its phone'
            : 'a part from a phone that hasn’t sat',
        )
        return []
      }
      const brought: RelayOut = { ...this.envelope(), t: 'brought', player: me, part: m.part }
      return [{ to: this.sitters[0]!, message: brought }]
    }
    if (m.t === 'sit') {
      const taken = lobby.players.some(
        (n, p) => p !== me && n.toLowerCase() === m.name.toLowerCase(),
      )
      if (taken) return this.refuse(conn, 'name')
      if (me >= 0) {
        this.lobby = { ...lobby, players: lobby.players.map((n, p) => (p === me ? m.name : n)) }
        return this.toSitters()
      }
      if (lobby.players.length >= WIRE_LIMITS.players) return this.refuse(conn, 'crowd')
      this.sitters.push(conn)
      this.sitterOwners.push(member)
      this.lobby = { ...lobby, players: [...lobby.players, m.name] }
      return this.toSitters()
    }
    if (me < 0 || m.seat >= lobby.seats.length) {
      this.note(conn, 'a claim from no player, or for no seat')
      return []
    }
    const held = lobby.claims[m.seat]!
    if (m.take && held !== -1 && held !== me) return this.refuse(conn, 'name')
    // The Author plays no seat.
    if (m.take && me === 0 && lobby.author) return this.refuse(conn, 'name')
    const claims = lobby.claims.map((c, k) => (k !== m.seat ? c : m.take ? me : c === me ? -1 : c))
    this.lobby = { ...lobby, claims }
    return this.toSitters()
  }

  /** The lobby to everyone who sat, each told which player they are. */
  private toSitters(): Send[] {
    const lobby = this.lobby
    if (lobby === undefined) return []
    return this.sitters.map((to, you) => ({
      to,
      message: { ...this.envelope(), t: 'lobby', lobby, you },
    }))
  }

  /**
   * Connection `conn` is gone without a `bye` (its line closed, or a server
   * let it go): its player's place is free, and everyone is told. `now`, by
   * the program's clock: from then the relay waits `TABLE_WAITS.lost` for a
   * phone of theirs back before it writes their going (`lose`); left out, it
   * waits on none (a host's tab closing, its relay going with it). Before the
   * room opens, a sitter's place in the lobby goes, and nothing is written.
   */
  leave(conn: string, now?: number): Send[] {
    if (this.setup === undefined && this.lobby !== undefined) {
      const p = this.sitters.indexOf(conn)
      if (p < 0) return []
      if (p === 0) {
        // The host has gone before the table opened: the lobby with them.
        const rest = this.sitters.slice(1)
        this.lobby = undefined
        this.sitters = []
        this.sitterOwners = []
        return rest.flatMap((c) => this.refuse(c, 'no-room'))
      }
      this.sitters.splice(p, 1)
      this.sitterOwners.splice(p, 1)
      const lobby = this.lobby
      this.lobby = {
        ...lobby,
        players: lobby.players.filter((_, q) => q !== p),
        claims: lobby.claims.map((c) => (c === p ? -1 : c > p ? c - 1 : c)),
      }
      return this.toSitters()
    }
    const p = this.playerOf(conn)
    if (p === undefined) return []
    this.seats[p] = undefined
    this.goneAt[p] = now
    return this.presence()
  }

  /**
   * The goings due by `now`, by the program's clock (a server's timer, a host
   * tab's frame), written: each player whose phone went without a `bye`
   * `TABLE_WAITS.lost` ago or more, none of theirs back since (`lost`), in
   * player order. What to send.
   */
  lose(now: number): Send[] {
    const out: Send[] = []
    for (let p = 0; p < this.goneAt.length; p++) {
      const at = this.goneAt[p]
      if (at === undefined || now - at < TABLE_WAITS.lost) continue
      this.goneAt[p] = undefined
      out.push(...this.going(p, 'lost'))
    }
    return out
  }

  /**
   * Player `p`'s going written into the log, in its place in the order, and
   * sent to every phone here. None when the log is full: noted.
   */
  private going(p: number, gone: Gone): Send[] {
    if (this.full()) {
      this.note('-', `player ${p}'s going (${gone}) and the log full`)
      return []
    }
    const entry: GoingEntry = { seq: this.next, from: p, gone }
    this.log.push(entry)
    return this.toAll({ ...this.envelope(), t: 'entry', entry })
  }

  /**
   * A phone seated as `player`, holding `have` entries: the setup, and the log
   * from what it holds while the relay still has what follows; else from the
   * checkpoint, with it, or from the first entry without one.
   */
  private welcome(conn: string, player: number, have: number): Send {
    const goesOn = have >= this.base && have <= this.next
    const from = goesOn ? have : this.base
    return {
      to: conn,
      message: {
        ...this.envelope(),
        t: 'welcome',
        player,
        setup: this.setup,
        from,
        log: this.log.slice(from - this.base),
        present: this.present(),
        ...(goesOn || this.checkpoint === undefined ? {} : { checkpoint: this.checkpoint }),
      },
    }
  }
}
