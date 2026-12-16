// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sidequestered.
// A copy of packages/core/src/relay-wire.ts in the Bookdelver repository, shared with
// this server under the MIT licence (LICENSE). Edit the original there: a test
// in that repository holds this copy to it, byte for byte below this header.

import { Reader, Stop } from './reader.ts'

/**
 * The table layer's envelope (docs/proposals/self-hosted-servers.md, section
 * 2, "From DM9's relay to the protocol"; docs/server-protocol.md): what a
 * relay reads of a lockstep message, and nothing more. A relay, the one in
 * a host's tab or a server anyone may run, reads the message's kind, the
 * room, the build, the players and the sequence numbers. The payloads (a
 * room's setup, a proposal's input, a checkpoint's state, a mark's place, a
 * player's part) it carries as opaque JSON values, measured (size, depth) and
 * never interpreted: every phone reads them strictly (`readToPhone`, in
 * `lockstep-wire.ts`; a table's game, its state and a part). So a relay needs
 * no rules code, and an old server never refuses a newer build's moves.
 *
 * This module imports nothing of the game: the server runs it as it is.
 */

/**
 * The lockstep protocol's version: a message of another is refused ("update
 * the app"). 4 since MP7b (docs/proposals/multiplayer.md, "MP7: the plan"): a
 * player's part brought to the host while a table gathers (`bring`,
 * `brought`), and the game a lobby gathers for (`Lobby.game`). 3 since MP6e
 * ("MP6: the plan", "Lockstep 3"): a seat's going written into the log,
 * checkpoints, pointing.
 */
export const LOCKSTEP_PROTOCOL = 4

/** The caps on a message. */
export const WIRE_LIMITS = {
  /**
   * A message's JSON, in characters: a welcome with a whole fight's log fits
   * easily, and a checkpoint's state (a bookmark in the middle of a dive is
   * tens of thousands).
   */
  message: 1_000_000,
  /**
   * Entries a room's log holds: those since its checkpoint (lockstep 3), every
   * one without one; and in one welcome or sync. A fight is a few hundred
   * decisions; a dive takes a checkpoint every thousand entries at most.
   */
  log: 5_000,
  /** An entry's number, which runs on past a checkpoint (lockstep 3): below this. */
  seq: 10_000_000,
  /** A mark's place (`point`), as JSON, in characters: a mark is a few numbers. */
  point: 200,
  /**
   * A player's part (`bring`, lockstep 4), as JSON, in characters. A dive's is
   * a player's heroes going down, each a code and the sheet their first
   * level's choices open with, and their own cards: four heroes of level 20
   * and every card the game has come to well under a tenth of it.
   */
  part: 200_000,
  /** The build's text ("0.1.0+201c9a8"). */
  build: 64,
  /** Players at a table: the seats, and a DM beside them. */
  players: 6,
  playerName: 24,
  /** A table's seats: a party's most (`BATTLE_PARTY_MAX`, held equal by a test); three before 2026-11-01. */
  seats: 4,
  /** A creature's index in a fight, and a hex's. */
  combatant: 63,
  cell: 4_095,
  /** A walk's hexes. */
  path: 64,
  /** The creatures, conditions or Metamagic options one action names. */
  many: 16,
  /** A feature's id (an art's, a rider's). */
  id: 48,
  /** A play of a scenario. */
  play: 1_000_000,
  /** A lobby's title (the scenario's), and a seat's name (its hero's). */
  title: 80,
  seatName: 40,
  /** How deep an opaque payload may nest. */
  depth: 16,
} as const

/**
 * A table's two waits, in milliseconds (docs/proposals/multiplayer.md, "MP6:
 * the plan", questions 1 and 2, answered by the owner on 2026-12-15).
 */
export const TABLE_WAITS = {
  /**
   * A player's phone gone without a `bye` (its line closed, or a server's
   * heartbeat finding it silent) this long with none of theirs back: their
   * going, `lost`, which the relay writes (`Relay.lose`). A phone back within
   * it never left, and nothing is written.
   */
  lost: 20_000,
  /**
   * A player holding someone up this long: their going, `idle`, said by the
   * lead phone (`Relay.lead`) and written by the relay. The phones' to time
   * (MP6f); the game's to check, at that entry, that they held someone up
   * (MP6c), and a going that didn't is taken as nothing.
   */
  idle: 120_000,
} as const

/** A room's code: six characters of the share codes' alphabet (`seed.ts`), read aloud easily. */
export const ROOM_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const ROOM_LENGTH = 6

/** Whether `text` is a room code. */
export function isRoomCode(text: string): boolean {
  return text.length === ROOM_LENGTH && [...text].every((c) => ROOM_ALPHABET.includes(c))
}

/** What every message carries. */
export interface Envelope {
  v: typeof LOCKSTEP_PROTOCOL
  build: string
  room: string
}

/**
 * The games a lobby gathers for, beside a scenario's (lockstep 4): a dive's
 * (docs/proposals/multiplayer.md, "MP7: the plan"), each player who sits
 * bringing their part to the host (`bring`).
 */
export type LobbyGame = 'dive'
export const LOBBY_GAMES: readonly LobbyGame[] = ['dive']

/**
 * A table being gathered, before it opens (docs/proposals/self-hosted-servers.md,
 * slice SH0, "a lobby"): what it plays, who has sat down, who plays which
 * seat, and whether the host sits as the Author. The host keeps it; the
 * relay keeps who sat (each by their name), and passes it to everyone.
 * Nothing in it tells of the fight beyond the scenario's title and its
 * heroes' names: no monster, hidden or seen. Since lockstep 4 it says which
 * game it gathers for (`game`): a dive's, or left out, a scenario's.
 */
export interface Lobby {
  /**
   * The game it gathers for (lockstep 4): `dive`, a dive's table (MP7), whose
   * players each bring their part to the host (`bring`) and which has no
   * Author; left out, a scenario's. A server lists its tables by it
   * (`TableListing.game`).
   */
  game?: LobbyGame
  /** The scenario's title; a dive's, its book's line (MP7c). */
  title: string
  /** The seats, in seat order, by their heroes' names. */
  seats: string[]
  /** The players by name, in the order they sat: the host first. */
  players: string[]
  /** Who plays each seat: a player's index, or -1 for the AI. */
  claims: number[]
  /**
   * The host sits as the Author: they play no seat, and play the monsters
   * they take in the fight (DM10). Otherwise the host is a player too.
   */
  author: boolean
}

/** Why the relay turns a phone away. */
export type RefuseReason =
  /** Another build than the room's: whoever is behind must update. */
  | 'build'
  /** Another protocol than the relay's. */
  | 'protocol'
  /** No such room open yet. */
  | 'no-room'
  /** The room is open already (a second `open`). */
  | 'open'
  /** That player's place is taken by a phone still here, or by another person. */
  | 'taken'
  /** No such player at this table. */
  | 'player'
  /** The room's log is full. */
  | 'full'
  /** The message didn't read. */
  | 'garbled'
  /** The table being gathered has its most players. */
  | 'crowd'
  /** That name is taken at this table, or that seat by another player. */
  | 'name'
  /** Too many messages, too fast (a server's rate limit). */
  | 'slow'
  /** The room is closed: its host closed it, or it lay idle too long. */
  | 'closed'
  /** Kicked from this table by the server's host or a moderator. */
  | 'kicked'

export const REFUSE_REASONS: readonly RefuseReason[] = [
  'build',
  'protocol',
  'no-room',
  'open',
  'taken',
  'player',
  'full',
  'garbled',
  'crowd',
  'name',
  'slow',
  'closed',
  'kicked',
]

export type WireResult<T> = { ok: T } | { problems: string[] }

/**
 * A payload a relay carries and never reads: a room's setup, a proposal's
 * input, a checkpoint's state, a mark's place.
 */
export type Opaque = unknown

/**
 * How a seat went (lockstep 3; docs/proposals/mp-parties.md, sections 5 and
 * 7): `left` after its phone's `bye`; `lost` once its line closed without
 * one and none of its player's phones came back within `TABLE_WAITS.lost`;
 * `idle` at the lead phone's word that its player held someone up for
 * `TABLE_WAITS.idle`. Only a relay writes one: no proposal can.
 */
export type Gone = 'left' | 'lost' | 'idle'
export const GONE: readonly Gone[] = ['left', 'lost', 'idle']

/**
 * A seat's going (lockstep 3): the relay's own word that player `from` went
 * (`gone`), written into the log in its place in the order, so every phone
 * takes it at the same point. A dive's phone turns it into its band's `away`
 * (MP6f); a scenario's takes it as nothing (verdict `gone`).
 */
export interface GoingEntry {
  seq: number
  from: number
  gone: Gone
}

/**
 * An entry in the order the relay gave it, as a relay holds it: a phone's
 * proposal, its input unread, or a seat's going.
 */
export type RelayEntry = { seq: number; from: number; input: Opaque } | GoingEntry

/**
 * A table's checkpoint (lockstep 3): its game after entry `seq` (a dive's as a
 * bookmark, MP6c), from the lead phone, with that phone's print after it
 * (`fp`). The relay keeps the latest, unread (measured, as a setup is), and
 * lets go of every entry up to it; a phone that can't go on from what it
 * holds starts from it.
 */
export interface TableCheckpoint {
  seq: number
  state: Opaque
  fp: string
}

/**
 * A message to a relay, as a relay reads it: its envelope, and its payloads
 * opaque. An `open`'s setup is read only for its players (by name) and its
 * host, which the relay seats.
 */
export type RelayIn = Envelope &
  (
    | { t: 'gather'; lobby: Lobby }
    | { t: 'sit'; name: string }
    | { t: 'claim'; seat: number; take: boolean }
    | { t: 'bring'; part: Opaque }
    | { t: 'open'; setup: Opaque; players: string[]; host: number }
    | { t: 'join'; player: number; have: number }
    | { t: 'propose'; input: Opaque }
    | { t: 'print'; seq: number; fp: string }
    | { t: 'want'; from: number }
    | { t: 'bye' }
    | { t: 'checkpoint'; seq: number; state: Opaque; fp: string }
    | { t: 'point'; at: Opaque }
    | { t: 'idle'; player: number }
  )

/** A message from a relay, its payloads as they came. A phone reads it strictly (`readToPhone`). */
export type RelayOut = Envelope &
  (
    | { t: 'lobby'; lobby: Lobby; you: number }
    | {
        t: 'welcome'
        player: number
        setup: Opaque
        from: number
        log: RelayEntry[]
        present: boolean[]
        checkpoint?: TableCheckpoint
      }
    | { t: 'sync'; setup: Opaque; from: number; log: RelayEntry[]; checkpoint?: TableCheckpoint }
    | { t: 'entry'; entry: RelayEntry }
    | { t: 'print'; player: number; seq: number; fp: string }
    | { t: 'point'; player: number; at: Opaque }
    | { t: 'brought'; player: number; part: Opaque }
    | { t: 'presence'; present: boolean[] }
    | { t: 'refuse'; reason: RefuseReason; want: string }
  )

/** An entry's number (`seq`): any below `WIRE_LIMITS.seq`. */
export const ENTRY_NUMBER = { min: 0, max: WIRE_LIMITS.seq - 1 } as const

/** A count of entries (`have`, `from`): up to `WIRE_LIMITS.seq`. */
export const ENTRY_COUNT = { min: 0, max: WIRE_LIMITS.seq } as const

/** A reader with the envelope's own reads. */
export class EnvelopeReader extends Reader {
  /** An object of exactly `allowed`'s keys, those in `required` there. */
  shape(
    value: unknown,
    where: string,
    allowed: readonly string[],
    required: readonly string[] = allowed,
  ): Record<string, unknown> | undefined {
    const o = this.object(value, where, allowed)
    if (o === undefined) return undefined
    for (const key of required) {
      if (this.field(o, key) === undefined) {
        this.problem(where, `"${key}" is missing`)
        return undefined
      }
    }
    return o
  }

  bool(value: unknown, where: string): boolean | undefined {
    if (typeof value !== 'boolean') {
      this.problem(where, 'should be true or false')
      return undefined
    }
    return value
  }

  /** Eight hexadecimal digits: a fingerprint or a hash. */
  print(value: unknown, where: string): string | undefined {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}$/.test(value)) {
      this.problem(where, 'should be 8 hexadecimal digits')
      return undefined
    }
    return value
  }

  /**
   * An opaque payload: any JSON value (plain objects, lists, text, finite
   * numbers, true, false, null) nested at most `WIRE_LIMITS.depth` deep, no
   * prototype key anywhere; a fresh copy, never the input. Its size is the
   * message's cap, held before it was parsed.
   */
  opaque(value: unknown, where: string, depth = 0): Opaque {
    if (depth > WIRE_LIMITS.depth) {
      this.problem(where, `nests deeper than ${WIRE_LIMITS.depth}`)
      return undefined
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
    if (typeof value === 'number') {
      if (Number.isFinite(value)) return value
      this.problem(where, 'should be a finite number')
      return undefined
    }
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        const v = this.opaque((value as unknown[])[i], `${where}[${i}]`, depth + 1)
        if (this.problems.length > 0) return undefined
        out.push(v)
      }
      return out
    }
    if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(value)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          this.problem(where, `holds a key "${key}"`)
          return undefined
        }
        const v = this.opaque((value as Record<string, unknown>)[key], `${where}.${key}`, depth + 1)
        if (this.problems.length > 0) return undefined
        out[key] = v
      }
      return out
    }
    this.problem(where, 'should be JSON')
    return undefined
  }
}

/**
 * A lobby from untrusted data: its names as a scenario's names are, its claims
 * in range; since lockstep 4 its game, a dive's (`LOBBY_GAMES`) with no Author,
 * or left out.
 */
export function readLobby(r: EnvelopeReader, value: unknown, where: string): Lobby | undefined {
  const keys = ['title', 'seats', 'players', 'claims', 'author']
  const o = r.shape(value, where, [...keys, 'game'], keys)
  if (o === undefined) return undefined
  const rawGame = r.field(o, 'game')
  const game = rawGame === undefined ? undefined : r.oneOf(rawGame, `${where}.game`, LOBBY_GAMES)
  const title = r.text(r.field(o, 'title'), `${where}.title`, WIRE_LIMITS.title)
  const author = r.bool(r.field(o, 'author'), `${where}.author`)
  if (rawGame !== undefined && game === undefined) return undefined
  const seatList = r.list(r.field(o, 'seats'), `${where}.seats`, WIRE_LIMITS.seats)
  const playerList = r.list(r.field(o, 'players'), `${where}.players`, WIRE_LIMITS.players)
  const claimList = r.list(r.field(o, 'claims'), `${where}.claims`, WIRE_LIMITS.seats)
  if (title === undefined || author === undefined) return undefined
  if (seatList === undefined || playerList === undefined || claimList === undefined) {
    return undefined
  }
  if (seatList.length === 0 || playerList.length === 0) {
    r.problem(where, 'should hold a seat and a player at least')
    return undefined
  }
  const seats: string[] = []
  for (let i = 0; i < seatList.length; i++) {
    const name = r.text(seatList[i], `${where}.seats[${i}]`, WIRE_LIMITS.seatName)
    if (name === undefined) return undefined
    seats.push(name)
  }
  const players = readNames(r, playerList, `${where}.players`)
  if (players === undefined) return undefined
  if (claimList.length !== seats.length) {
    r.problem(`${where}.claims`, `should hold one for each of the ${seats.length} seats`)
    return undefined
  }
  const claims: number[] = []
  for (let i = 0; i < claimList.length; i++) {
    const c = r.whole(claimList[i], `${where}.claims[${i}]`, { min: -1, max: players.length - 1 })
    if (c === undefined) return undefined
    claims.push(c)
  }
  if (game === 'dive' && author) {
    r.problem(`${where}.author`, 'should be false: a dive’s table has no Author')
    return undefined
  }
  return { ...(game === undefined ? {} : { game }), title, seats, players, claims, author }
}

/** Players' names, each as a scenario's names are read. */
export function readNames(r: Reader, list: unknown[], where: string): string[] | undefined {
  const names: string[] = []
  for (let i = 0; i < list.length; i++) {
    const name = r.text(list[i], `${where}[${i}]`, WIRE_LIMITS.playerName)
    if (name === undefined) return undefined
    names.push(name)
  }
  return names
}

export function readPresent(
  r: EnvelopeReader,
  value: unknown,
  where: string,
): boolean[] | undefined {
  const list = r.list(value, where, WIRE_LIMITS.players)
  if (list === undefined) return undefined
  const out: boolean[] = []
  for (let i = 0; i < list.length; i++) {
    const b = r.bool(list[i], `${where}[${i}]`)
    if (b === undefined) return undefined
    out.push(b)
  }
  return out
}

/**
 * A checkpoint from untrusted data (lockstep 3): its entry's number and print
 * read, its state carried unread (`opaque`), for its game to read strictly.
 */
export function readCheckpoint(
  r: EnvelopeReader,
  value: unknown,
  where: string,
): TableCheckpoint | undefined {
  const o = r.shape(value, where, ['seq', 'state', 'fp'])
  if (o === undefined) return undefined
  const seq = r.whole(r.field(o, 'seq'), `${where}.seq`, ENTRY_NUMBER)
  const fp = r.print(r.field(o, 'fp'), `${where}.fp`)
  const state = r.opaque(r.field(o, 'state'), `${where}.state`)
  return seq === undefined || fp === undefined || r.problems.length > 0
    ? undefined
    : { seq, state, fp }
}

/** Any JSON value, as `opaque` reads one, its text at most `most` characters: carried unread. */
function measured(r: EnvelopeReader, value: unknown, where: string, most: number): Opaque {
  const read = r.opaque(value, where)
  if (r.problems.length > 0) return undefined
  const text = JSON.stringify(read)
  if (text === undefined || text.length > most) {
    r.problem(where, `should be JSON of at most ${most} characters`)
    return undefined
  }
  return read
}

/**
 * A mark's place from untrusted data (`point`, lockstep 3): any JSON value, as
 * `opaque` reads one, its text at most `WIRE_LIMITS.point` characters. What it
 * marks is the game's to read (MP7 draws it): no rule ever does.
 */
export function readMark(r: EnvelopeReader, value: unknown, where: string): Opaque {
  return measured(r, value, where, WIRE_LIMITS.point)
}

/**
 * A player's part from untrusted data (`bring` and `brought`, lockstep 4): any
 * JSON value, as `opaque` reads one, its text at most `WIRE_LIMITS.part`
 * characters, carried unread to the host. What it holds is the game's to read,
 * strictly (a dive's: their heroes and their own, `readDivePart`, MP7b).
 */
export function readPart(r: EnvelopeReader, value: unknown, where: string): Opaque {
  return measured(r, value, where, WIRE_LIMITS.part)
}

/** The envelope's `v`, `build` and `room`, and the message's type among `types`. */
export function readEnvelope<T extends string>(
  r: EnvelopeReader,
  value: unknown,
  types: readonly T[],
): { o: Record<string, unknown>; env: Envelope; t: T } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    r.problem('', 'should be an object')
    return undefined
  }
  const raw = value as Record<string, unknown>
  if (r.field(raw, 'v') !== LOCKSTEP_PROTOCOL) {
    r.problem('v', `should be ${LOCKSTEP_PROTOCOL}: another version of the app`)
    return undefined
  }
  const build = r.text(r.field(raw, 'build'), 'build', WIRE_LIMITS.build)
  const room = r.field(raw, 'room')
  if (typeof room !== 'string' || !isRoomCode(room)) r.problem('room', 'should be a room code')
  const t = r.oneOf(r.field(raw, 't'), 't', types)
  if (build === undefined || t === undefined || r.problems.length > 0) return undefined
  return { o: raw, env: { v: LOCKSTEP_PROTOCOL, build, room: room as string }, t }
}

export const ENVELOPE = ['v', 'build', 'room', 't'] as const

/** A message's problems, past a stop or a throw: never throws. */
export function guarded<T, R extends Reader>(
  make: () => R,
  read: (r: R) => T | undefined,
): WireResult<T> {
  const r = make()
  try {
    const out = read(r)
    if (out !== undefined && r.problems.length === 0) return { ok: out }
  } catch (error) {
    if (!(error instanceof Stop)) r.problems.push('It can’t be read')
    else r.problems.push('… and maybe more')
  }
  return { problems: r.problems.length === 0 ? ['It can’t be read'] : r.problems }
}

/**
 * A message to a relay from untrusted data, as a relay reads it: the
 * envelope, the counts and names a relay needs, the payloads opaque. Never
 * throws. A phone's own messages are read whole elsewhere (`readToRelay`).
 */
export function readRelayIn(value: unknown): WireResult<RelayIn> {
  return guarded(
    () => new EnvelopeReader(),
    (r) => {
      const e = readEnvelope(r, value, [
        'gather',
        'sit',
        'claim',
        'bring',
        'open',
        'join',
        'propose',
        'print',
        'want',
        'bye',
        'checkpoint',
        'point',
        'idle',
      ] as const)
      if (e === undefined) return undefined
      const { o, env, t } = e
      switch (t) {
        case 'gather': {
          if (r.shape(o, '', [...ENVELOPE, 'lobby']) === undefined) return undefined
          const lobby = readLobby(r, r.field(o, 'lobby'), 'lobby')
          return lobby === undefined ? undefined : { ...env, t, lobby }
        }
        case 'bring': {
          // A player's part (lockstep 4), carried unread to the host, measured as a setup is.
          if (r.shape(o, '', [...ENVELOPE, 'part']) === undefined) return undefined
          const part = readPart(r, r.field(o, 'part'), 'part')
          return r.problems.length > 0 ? undefined : { ...env, t, part }
        }
        case 'sit': {
          if (r.shape(o, '', [...ENVELOPE, 'name']) === undefined) return undefined
          const name = r.text(r.field(o, 'name'), 'name', WIRE_LIMITS.playerName)
          return name === undefined ? undefined : { ...env, t, name }
        }
        case 'claim': {
          if (r.shape(o, '', [...ENVELOPE, 'seat', 'take']) === undefined) return undefined
          const seat = r.whole(r.field(o, 'seat'), 'seat', { min: 0, max: WIRE_LIMITS.seats - 1 })
          const take = r.bool(r.field(o, 'take'), 'take')
          return seat === undefined || take === undefined ? undefined : { ...env, t, seat, take }
        }
        case 'checkpoint': {
          if (r.shape(o, '', [...ENVELOPE, 'seq', 'state', 'fp']) === undefined) return undefined
          const seq = r.whole(r.field(o, 'seq'), 'seq', ENTRY_NUMBER)
          const fp = r.print(r.field(o, 'fp'), 'fp')
          // The state carried unread, measured as a setup is: its game reads it.
          const state = r.opaque(r.field(o, 'state'), 'state')
          return seq === undefined || fp === undefined || r.problems.length > 0
            ? undefined
            : { ...env, t, seq, state, fp }
        }
        case 'point': {
          if (r.shape(o, '', [...ENVELOPE, 'at']) === undefined) return undefined
          const at = readMark(r, r.field(o, 'at'), 'at')
          return r.problems.length > 0 ? undefined : { ...env, t, at }
        }
        case 'idle': {
          if (r.shape(o, '', [...ENVELOPE, 'player']) === undefined) return undefined
          const player = r.whole(r.field(o, 'player'), 'player', {
            min: 0,
            max: WIRE_LIMITS.players - 1,
          })
          return player === undefined ? undefined : { ...env, t, player }
        }
        case 'open': {
          if (r.shape(o, '', [...ENVELOPE, 'setup']) === undefined) return undefined
          const raw = r.field(o, 'setup')
          // The players and the host: what the relay seats. The rest it carries unread.
          if (
            typeof raw !== 'object' ||
            raw === null ||
            Array.isArray(raw) ||
            Object.getPrototypeOf(raw) !== Object.prototype
          ) {
            r.problem('setup', 'should be an object')
            return undefined
          }
          const shell = raw as Record<string, unknown>
          const list = r.list(r.field(shell, 'players'), 'setup.players', WIRE_LIMITS.players)
          if (list === undefined) return undefined
          if (list.length === 0) {
            r.problem('setup.players', 'should hold a player at least')
            return undefined
          }
          const players = readNames(r, list, 'setup.players')
          if (players === undefined) return undefined
          const host = r.whole(r.field(shell, 'host'), 'setup.host', {
            min: 0,
            max: players.length - 1,
          })
          const setup = r.opaque(raw, 'setup')
          return host === undefined || r.problems.length > 0
            ? undefined
            : { ...env, t, setup, players, host }
        }
        case 'join': {
          if (r.shape(o, '', [...ENVELOPE, 'player', 'have']) === undefined) return undefined
          const player = r.whole(r.field(o, 'player'), 'player', {
            min: 0,
            max: WIRE_LIMITS.players - 1,
          })
          const have = r.whole(r.field(o, 'have'), 'have', ENTRY_COUNT)
          return player === undefined || have === undefined
            ? undefined
            : { ...env, t, player, have }
        }
        case 'propose': {
          if (r.shape(o, '', [...ENVELOPE, 'input']) === undefined) return undefined
          const input = r.opaque(r.field(o, 'input'), 'input')
          return r.problems.length > 0 ? undefined : { ...env, t, input }
        }
        case 'print': {
          if (r.shape(o, '', [...ENVELOPE, 'seq', 'fp']) === undefined) return undefined
          const seq = r.whole(r.field(o, 'seq'), 'seq', ENTRY_NUMBER)
          const fp = r.print(r.field(o, 'fp'), 'fp')
          return seq === undefined || fp === undefined ? undefined : { ...env, t, seq, fp }
        }
        case 'want': {
          if (r.shape(o, '', [...ENVELOPE, 'from']) === undefined) return undefined
          const from = r.whole(r.field(o, 'from'), 'from', ENTRY_COUNT)
          return from === undefined ? undefined : { ...env, t, from }
        }
        case 'bye':
          return r.shape(o, '', ENVELOPE) === undefined ? undefined : { ...env, t }
      }
    },
  )
}

/** A message as text on the wire. */
export function wireText(message: object): string {
  return JSON.stringify(message)
}

/**
 * A message's text parsed, size first (`WIRE_LIMITS.message`), then strict
 * JSON, then the reader for its direction. Never throws.
 */
export function parseWire<T>(
  text: unknown,
  read: (value: unknown) => WireResult<T>,
): WireResult<T> {
  if (typeof text !== 'string') return { problems: ['should be text'] }
  if (text.length > WIRE_LIMITS.message) return { problems: ['too long'] }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { problems: ['isn’t JSON'] }
  }
  return read(value)
}
