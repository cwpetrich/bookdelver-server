import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { crc32, crcHex, toBase64Url, utf8Encode } from './shared/codec.ts'
import { LOCKSTEP_PROTOCOL, TABLE_WAITS, WIRE_LIMITS } from './shared/relay-wire.ts'
import { type FromServer, decodeInvite, readFromServer } from './shared/session-wire.ts'
import { LIMITS, type RunningServer, startServer } from './server.ts'

/**
 * The conformance suite (docs/proposals/self-hosted-servers.md, section 2;
 * docs/server-protocol.md, "Conformance"), against the reference server
 * started in this process on a free port of this machine, with Node's own
 * WebSocket client as the phones' connection: hello (the owner, an invite,
 * refusals), a table gathered, opened and played by the protocol's messages
 * alone (its payloads opaque, as the server carries them), a reconnect
 * replayed, a seat kept for its person, a restart, a room closed when idle,
 * the caps and the WebSocket layer; lockstep 3's (a seat's going, the
 * lead phone's checkpoint, entries past 5,000, marks, the members' goings);
 * and lockstep 4's (a player's part brought to the host alone, a table listed
 * by the game its lobby named). It needs nothing of the game: it runs where
 * the server is published as well as in the Bookdelver repository.
 */

const BUILD = '0.1.0+conformance'
const dirs: string[] = []
const servers: RunningServer[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close()
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Phones played by bots decide far faster than people: the rate limits raised but for their own test. */
const FAST = { messagesPerSecond: 100_000, proposalsPerSecond: 100_000 }

async function server(
  data = mkdtempSync(join(tmpdir(), 'bd-server-')),
  now?: () => number,
  limits: object = FAST,
) {
  if (!dirs.includes(data)) dirs.push(data)
  const s = await startServer({
    port: 0,
    host: '127.0.0.1',
    data,
    name: 'The Lantern Table',
    limits,
    ...(now === undefined ? {} : { now }),
  })
  servers.push(s)
  return { s, data }
}

const secret = (n: number) => Buffer.alloc(32, n).toString('base64url')
const inviteOf = (code: string) => {
  const read = decodeInvite(code)
  if (!('ok' in read)) throw new Error(read.problems.join('; '))
  return read.ok.invite
}

/** A phone's connection: what came in, in order, and waiting for a message. */
class Client {
  readonly got: unknown[] = []
  readonly sent: unknown[] = []
  closed = false
  private waiters: (() => void)[] = []
  onTable: ((value: unknown) => void) | undefined
  readonly ws: WebSocket

  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`)
    sockets.push(this.ws)
    this.ws.onmessage = (e) => {
      const value = JSON.parse(String(e.data)) as unknown
      this.got.push(value)
      if (typeof value === 'object' && value !== null && 'v' in value) this.onTable?.(value)
      for (const w of this.waiters.splice(0)) w()
    }
    this.ws.onclose = () => {
      this.closed = true
      for (const w of this.waiters.splice(0)) w()
    }
  }

  async ready() {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve()
      this.ws.onerror = () => reject(new Error('no connection'))
    })
  }

  send(value: unknown) {
    this.sent.push(value)
    this.ws.send(typeof value === 'string' ? value : JSON.stringify(value))
  }

  /** The first message from `from` on that `pick` finds, waited for. */
  async next<T>(pick: (v: unknown) => T | undefined, from = 0, ms = 5_000): Promise<T> {
    const end = Date.now() + ms
    for (;;) {
      for (const v of this.got.slice(from)) {
        const found = pick(v)
        if (found !== undefined) return found
      }
      if (this.closed) throw new Error('closed')
      if (Date.now() > end) throw new Error(`nothing came: ${JSON.stringify(this.got).slice(-300)}`)
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
        setTimeout(resolve, 50)
      })
    }
  }

  /** A session message of type `t`, from the session layer's reader. */
  session<T extends FromServer['t']>(t: T, from = 0): Promise<Extract<FromServer, { t: T }>> {
    return this.next((v) => {
      const r = readFromServer(v)
      return 'ok' in r && r.ok.t === t ? (r.ok as Extract<FromServer, { t: T }>) : undefined
    }, from)
  }
}

async function hello(port: number, n: number, extra: object = {}) {
  const c = new Client(port)
  await c.ready()
  c.send({ sv: 1, t: 'hello', build: BUILD, secret: secret(n), ...extra })
  return c
}

describe('hello', () => {
  it('makes the owner by the owner invite, members by invites, and refuses the rest', async () => {
    const { s } = await server()
    const owner = s.ownerInvite()!
    expect(decodeInvite(owner)).toMatchObject({ ok: { name: 'The Lantern Table' } })
    const sam = await hello(s.port, 1, { invite: inviteOf(owner), name: 'Sam' })
    expect(await sam.session('server')).toMatchObject({
      name: 'The Lantern Table',
      owner: 'Sam',
      join: 'invite',
      you: { name: 'Sam', role: 'owner' },
    })
    expect(s.ownerInvite()).toBeUndefined()
    // The owner invite, spent; no invite on an invite-only server; a secret it doesn't know.
    const again = await hello(s.port, 2, { invite: inviteOf(owner), name: 'Mallory' })
    expect(await again.session('refuse')).toMatchObject({ reason: 'invite' })
    const none = await hello(s.port, 3, { name: 'Stranger' })
    expect(await none.session('refuse')).toMatchObject({ reason: 'invite' })
    const unknown = await hello(s.port, 4)
    expect(await unknown.session('refuse')).toMatchObject({ reason: 'secret' })
    // An invite made for two: two members, then no more; a name taken, in any case.
    const code = s.invite('author', 2)
    const kiku = await hello(s.port, 5, { invite: inviteOf(code), name: 'Kiku' })
    expect(await kiku.session('server')).toMatchObject({ you: { name: 'Kiku', role: 'author' } })
    const taken = await hello(s.port, 6, { invite: inviteOf(code), name: 'kiku' })
    expect(await taken.session('refuse')).toMatchObject({ reason: 'name' })
    const ana = await hello(s.port, 7, { invite: inviteOf(code), name: 'Ana' })
    expect(await ana.session('server')).toMatchObject({ you: { name: 'Ana' } })
    const late = await hello(s.port, 8, { invite: inviteOf(code), name: 'Bo' })
    expect(await late.session('refuse')).toMatchObject({ reason: 'invite' })
    // Back with the same secret, on another connection: the same member, no invite needed.
    const back = await hello(s.port, 5)
    expect(await back.session('server')).toMatchObject({ you: { name: 'Kiku' } })
    // Another version of the session protocol, and text that isn't JSON.
    const newer = new Client(s.port)
    await newer.ready()
    newer.send({ sv: 2, t: 'hello', build: BUILD, secret: secret(9) })
    expect(
      await newer.next((v) => ((v as { reason?: string }).reason === 'version' ? v : undefined)),
    ).toMatchObject({ want: 1 })
    newer.send('{"sv":1')
    expect(await newer.session('refuse', 1)).toMatchObject({ reason: 'garbled' })
    // Nothing of the table layer before hello.
    newer.send({ v: LOCKSTEP_PROTOCOL, build: BUILD, room: 'K7F2Q9', t: 'bye' })
    await new Promise((r) => setTimeout(r, 100))
    expect(newer.got.length).toBe(2)
  })

  it('renames, and forgets a member who asks', async () => {
    const { s } = await server()
    const sam = await hello(s.port, 1, { invite: inviteOf(s.ownerInvite()!), name: 'Sam' })
    await sam.session('server')
    sam.send({ sv: 1, t: 'rename', name: 'Samwise' })
    expect(await sam.session('you')).toMatchObject({ you: { name: 'Samwise' } })
    const kiku = await hello(s.port, 2, { invite: inviteOf(s.invite()), name: 'Kiku' })
    await kiku.session('server')
    kiku.send({ sv: 1, t: 'rename', name: 'SAMWISE' })
    expect(await kiku.session('refuse')).toMatchObject({ reason: 'name' })
    kiku.send({ sv: 1, t: 'leave', forget: true })
    await kiku.next(() => (kiku.closed ? true : undefined)).catch(() => true)
    const back = await hello(s.port, 2)
    expect(await back.session('refuse')).toMatchObject({ reason: 'secret' })
  })
})

describe('the caps', () => {
  it('closes a connection that floods, or sends a frame past the cap', async () => {
    const { s } = await server(undefined, undefined, {})
    const flood = await hello(s.port, 1, { invite: inviteOf(s.ownerInvite()!), name: 'Sam' })
    await flood.session('server')
    for (let i = 0; i < 120; i++) flood.send({ sv: 1, t: 'tables' })
    await flood.next(() => (flood.closed ? true : undefined)).catch(() => true)
    expect(flood.closed).toBe(true)
    const big = await hello(s.port, 1)
    await big.session('server')
    big.send({ sv: 1, t: 'rename', name: 'x'.repeat(1_000_001) })
    await big.next(() => (big.closed ? true : undefined)).catch(() => true)
    expect(big.closed).toBe(true)
  })
})

const env = (room: string) => ({ v: LOCKSTEP_PROTOCOL, build: BUILD, room })
/** A setup as the server sees it: players and a host it seats; the rest it carries unread. */
const SETUP = {
  players: ['Sam', 'Kiku'],
  host: 0,
  scenario: 'anything a newer app sends',
  heroes: [{ deep: [1, [2, [3]]] }],
  start: '00000000',
}
const LOBBY = {
  title: 'A table',
  seats: ['Mara', 'Tam'],
  players: ['Sam'],
  claims: [0, -1],
  author: false,
}
const typed =
  (t: string, extra: (v: Record<string, unknown>) => boolean = () => true) =>
  (v: unknown) => {
    const m = v as Record<string, unknown>
    return m.t === t && extra(m) ? m : undefined
  }

/** The owner and Kiku on a server, Kiku sat at a table Sam gathered, seat 1 Kiku's. */
async function gathered(s: RunningServer) {
  const sam = await hello(s.port, 1, { invite: inviteOf(s.ownerInvite()!), name: 'Sam' })
  await sam.session('server')
  const kiku = await hello(s.port, 2, { invite: inviteOf(s.invite('author', 3)), name: 'Kiku' })
  await kiku.session('server')
  sam.send({ sv: 1, t: 'table' })
  const { room } = await sam.session('room')
  sam.send({ ...env(room), t: 'gather', lobby: LOBBY })
  await sam.next(typed('lobby'))
  kiku.send({ ...env(room), t: 'sit', name: 'Kiku' })
  expect(await kiku.next(typed('lobby'))).toMatchObject({
    you: 1,
    lobby: { players: ['Sam', 'Kiku'] },
  })
  kiku.send({ ...env(room), t: 'claim', seat: 1, take: true })
  await sam.next(typed('lobby', (m) => (m.lobby as { claims: number[] }).claims[1] === 1))
  return { room, sam, kiku }
}

describe('a table, by the protocol alone', () => {
  it('gathers, opens, numbers and passes on, lists, and keeps a seat for its person', async () => {
    const { s } = await server()
    const { room, sam, kiku } = await gathered(s)
    sam.send({ sv: 1, t: 'tables' })
    expect((await sam.session('tables')).list).toEqual([
      {
        hostId: expect.stringMatching(/^[0-9A-Z]{8}$/),
        room,
        title: 'A table',
        host: 'Sam',
        players: 2,
        free: 0,
        build: BUILD,
        open: false,
      },
    ])
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    // The setup comes back to each as it was sent: carried, not read.
    expect(await kiku.next(typed('welcome'))).toMatchObject({ player: 1, setup: SETUP, log: [] })
    expect(await sam.next(typed('welcome'))).toMatchObject({ player: 0, setup: SETUP })
    sam.send({ ...env(room), t: 'propose', input: { kind: 'a-move-no-server-knows', n: 1 } })
    await kiku.next(typed('entry'))
    kiku.send({ ...env(room), t: 'propose', input: { kind: 'let-go', at: '0123abcd' } })
    const second = await sam.next(typed('entry', (m) => (m.entry as { seq: number }).seq === 1))
    expect(second.entry).toEqual({ seq: 1, from: 1, input: { kind: 'let-go', at: '0123abcd' } })
    expect(await kiku.next(typed('entry'))).toMatchObject({
      entry: { seq: 0, from: 0, input: { kind: 'a-move-no-server-knows', n: 1 } },
    })
    kiku.send({ ...env(room), t: 'print', seq: 0, fp: '0123abcd' })
    expect(await sam.next(typed('print'))).toMatchObject({ player: 1, seq: 0, fp: '0123abcd' })
    const from = sam.got.length
    sam.send({ sv: 1, t: 'tables' })
    expect((await sam.session('tables', from)).list[0]).toMatchObject({ open: true, you: 0 })
    // Another person can't take Kiku's place; Kiku, back on a new connection, can.
    const ana = await hello(s.port, 3, { invite: inviteOf(s.invite()), name: 'Ana' })
    await ana.session('server')
    ana.send({ ...env(room), t: 'join', player: 1, have: 0 })
    expect(await ana.next(typed('refuse'))).toMatchObject({ reason: 'taken' })
    kiku.ws.close()
    expect(
      await sam.next(typed('presence', (m) => (m.present as boolean[])[1] === false)),
    ).toBeDefined()
    const back = await hello(s.port, 2)
    await back.session('server')
    back.send({ ...env(room), t: 'join', player: 1, have: 1 })
    expect(await back.next(typed('welcome'))).toMatchObject({
      player: 1,
      from: 1,
      log: [{ seq: 1, from: 1 }],
    })
    // A message for a room that isn't there.
    back.send({ ...env('000000'), t: 'join', player: 0, have: 0 })
    expect(await back.next(typed('refuse', (m) => m.reason === 'no-room'))).toBeDefined()
  })

  it('keeps an open room over a restart, its members and their places', async () => {
    const { s, data } = await server()
    const { room, sam, kiku } = await gathered(s)
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    await kiku.next(typed('welcome'))
    sam.send({ ...env(room), t: 'propose', input: { kind: 'one' } })
    sam.send({ ...env(room), t: 'propose', input: { kind: 'two' } })
    await kiku.next(typed('entry', (m) => (m.entry as { seq: number }).seq === 1))
    expect(readdirSync(join(data, 'rooms'))).toEqual([`${room}.jsonl`])
    await s.close()
    servers.splice(servers.indexOf(s), 1)
    const { s: again } = await server(data)
    const k2 = await hello(again.port, 2)
    expect(await k2.session('server')).toMatchObject({ you: { name: 'Kiku' } })
    k2.send({ ...env(room), t: 'join', player: 1, have: 0 })
    const w = await k2.next(typed('welcome'))
    expect(w).toMatchObject({ player: 1, setup: SETUP })
    expect((w.log as { input: unknown }[]).map((e) => e.input)).toEqual([
      { kind: 'one' },
      { kind: 'two' },
    ])
    // Sam can't take Kiku's place after the restart either.
    const sam2 = await hello(again.port, 1)
    await sam2.session('server')
    sam2.send({ ...env(room), t: 'join', player: 1, have: 0 })
    expect(await sam2.next(typed('refuse'))).toMatchObject({ reason: 'taken' })
  })

  it('closes a room a day idle, and refuses what comes for it', async () => {
    let clock = 1_000_000
    const { s } = await server(undefined, () => clock)
    const { room, sam, kiku } = await gathered(s)
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    await kiku.next(typed('welcome'))
    clock += 25 * 60 * 60 * 1000
    s.sweep()
    await kiku.next(typed('refuse', (m) => m.reason === 'closed'))
    const from = kiku.got.length
    kiku.send({ ...env(room), t: 'join', player: 1, have: 0 })
    await kiku.next(
      typed('refuse', (m) => m.reason === 'no-room'),
      from,
    )
  })

  it('refuses proposals past the rate, as slow', async () => {
    const { s } = await server(undefined, undefined, {})
    const { room, sam, kiku } = await gathered(s)
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    await kiku.next(typed('welcome'))
    for (let i = 0; i < 30; i++) kiku.send({ ...env(room), t: 'propose', input: { i } })
    await kiku.next(typed('refuse', (m) => m.reason === 'slow'))
  })
})

/** An entry's number, from an `entry` message. */
const seqOf = (m: Record<string, unknown>) => (m.entry as { seq: number }).seq
/** A seat's going, from an `entry` message: its kind, or none for a proposal. */
const goneOf = (m: Record<string, unknown>) => (m.entry as { gone?: string }).gone

describe('lockstep 3, by the protocol alone', () => {
  it('writes a seat’s going: `left` at a bye, `lost` once the wait has passed, none for a phone back in time, none in a lobby', async () => {
    // The server's clock, moved by hand from now (a member's joining time reads as a date).
    let clock = Date.now()
    const { s, data } = await server(undefined, () => clock)
    const { room, sam, kiku } = await gathered(s)
    // In the lobby: Ana sits, then leaves. Nothing is written, nor once any wait is over.
    const ana = await hello(s.port, 3, { invite: inviteOf(s.invite()), name: 'Ana' })
    await ana.session('server')
    ana.send({ ...env(room), t: 'sit', name: 'Ana' })
    const players = (n: number) =>
      typed('lobby', (m) => (m.lobby as { players: string[] }).players.length === n)
    const sat = await sam.next(players(3))
    ana.send({ ...env(room), t: 'bye' })
    await sam.next(players(2), sam.got.indexOf(sat) + 1)
    clock += TABLE_WAITS.lost * 3
    s.goings()
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    expect(await kiku.next(typed('welcome'))).toMatchObject({ player: 1, log: [] })
    await sam.next(typed('welcome'))
    // Kiku's line closes, and a phone of hers is back within the wait: nothing is written.
    kiku.ws.close()
    await sam.next(typed('presence', (m) => (m.present as boolean[])[1] === false))
    clock += TABLE_WAITS.lost - 5_000
    const kiku2 = await hello(s.port, 2)
    await kiku2.session('server')
    kiku2.send({ ...env(room), t: 'join', player: 1, have: 0 })
    await kiku2.next(typed('welcome'))
    clock += TABLE_WAITS.lost * 3
    s.goings()
    sam.send({ ...env(room), t: 'propose', input: { kind: 'one' } })
    // The first entry anyone gets is Sam's: no going came before it.
    expect(await kiku2.next(typed('entry'))).toMatchObject({
      entry: { seq: 0, from: 0, input: { kind: 'one' } },
    })
    // Her line closes for good: `lost`, once the wait is over and not a moment before.
    let from = sam.got.length
    kiku2.ws.close()
    await sam.next(
      typed('presence', (m) => (m.present as boolean[])[1] === false),
      from,
    )
    clock += TABLE_WAITS.lost - 1
    s.goings()
    sam.send({ ...env(room), t: 'propose', input: { kind: 'two' } })
    from = sam.got.length
    expect(await sam.next(typed('entry', (m) => seqOf(m) === 1))).toMatchObject({
      entry: { from: 0, input: { kind: 'two' } },
    })
    clock += 1
    s.goings()
    expect(await sam.next(typed('entry', (m) => seqOf(m) === 2))).toMatchObject({
      entry: { seq: 2, from: 1, gone: 'lost' },
    })
    // Back, then leaving by a bye: `left`, at once.
    const kiku3 = await hello(s.port, 2)
    await kiku3.session('server')
    kiku3.send({ ...env(room), t: 'join', player: 1, have: 3 })
    await kiku3.next(typed('welcome'))
    kiku3.send({ ...env(room), t: 'bye' })
    expect(await sam.next(typed('entry', (m) => seqOf(m) === 3))).toMatchObject({
      entry: { seq: 3, from: 1, gone: 'left' },
    })
    // Every going is in the room's file in its place, and who was here kept with its start.
    const lines = readFileSync(join(data, 'rooms', `${room}.jsonl`), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines.slice(1).map((e) => e.gone ?? e.input)).toEqual([
      { kind: 'one' },
      { kind: 'two' },
      'lost',
      'left',
    ])
    expect(lines[0]).toMatchObject({ here: [true, false] })
    // Counted for each member: Kiku went twice, once each way; nobody else.
    from = sam.got.length
    sam.send({ sv: 1, t: 'members' })
    const list = (await sam.session('members', from)).list
    expect(list.map((m) => [m.name, m.left, m.lost, m.idle])).toEqual([
      ['Sam', 0, 0, 0],
      ['Kiku', 1, 1, 0],
      ['Ana', 0, 0, 0],
    ])
  })

  it('passes a mark to the other phones, takes `idle` from the lead alone, and counts no going a kick makes', async () => {
    let clock = Date.now()
    const { s } = await server(undefined, () => clock)
    const { room, sam, kiku } = await gathered(s)
    const kikuId = (await kiku.session('server')).you.id
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    await kiku.next(typed('welcome'))
    await sam.next(typed('welcome'))
    // A mark, to the others: never numbered, never back to its sender.
    kiku.send({ ...env(room), t: 'point', at: { floor: 2, cell: 341 } })
    expect(await sam.next(typed('point'))).toMatchObject({
      player: 1,
      at: { floor: 2, cell: 341 },
    })
    // `idle` from a phone not the lead: nothing; from the lead's: a going, Kiku's.
    kiku.send({ ...env(room), t: 'idle', player: 0 })
    sam.send({ ...env(room), t: 'idle', player: 1 })
    expect(await kiku.next(typed('entry'))).toMatchObject({
      entry: { seq: 0, from: 1, gone: 'idle' },
    })
    expect(kiku.got.some((m) => (m as { t?: string }).t === 'point')).toBe(false)
    // Kicked: let go as a line closed, `lost` once the wait is over, and not counted hers.
    sam.send({ sv: 1, t: 'kick', member: kikuId, room })
    await kiku.next(typed('refuse', (m) => m.reason === 'kicked'))
    await sam.next(typed('presence', (m) => (m.present as boolean[])[1] === false))
    clock += TABLE_WAITS.lost
    s.goings()
    expect(await sam.next(typed('entry', (m) => goneOf(m) === 'lost'))).toMatchObject({
      entry: { seq: 1, from: 1, gone: 'lost' },
    })
    const from = sam.got.length
    sam.send({ sv: 1, t: 'members' })
    const list = (await sam.session('members', from)).list
    expect(list.find((m) => m.id === kikuId)).toMatchObject({ left: 0, lost: 0, idle: 1 })
  })

  it('keeps the lead’s checkpoint unread, lets go of the log before it, welcomes a late phone from it, and keeps it over a restart', async () => {
    const { s, data } = await server()
    const { room, sam, kiku } = await gathered(s)
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    await kiku.next(typed('welcome'))
    for (let n = 0; n < 6; n++) sam.send({ ...env(room), t: 'propose', input: { n } })
    await kiku.next(typed('entry', (m) => seqOf(m) === 5))
    const fp = '0123abcd'
    const state = { bookmark: 'bdbm14.nothing-a-server-reads', deep: [1, [2, [3]]] }
    // From a phone not the lead's (Sam's is here): nothing kept. From Sam's: kept.
    kiku.send({ ...env(room), t: 'checkpoint', seq: 4, state: 'not the lead', fp })
    sam.send({ ...env(room), t: 'checkpoint', seq: 3, state, fp })
    sam.send({ ...env(room), t: 'propose', input: { n: 6 } })
    await kiku.next(typed('entry', (m) => seqOf(m) === 6))
    const file = () =>
      readFileSync(join(data, 'rooms', `${room}.jsonl`), 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    // The file: its start, the checkpoint as it came, and the entries since.
    expect(file().slice(1)).toEqual([
      { checkpoint: { seq: 3, state, fp } },
      { seq: 4, from: 0, input: { n: 4 } },
      { seq: 5, from: 0, input: { n: 5 } },
      { seq: 6, from: 0, input: { n: 6 } },
    ])
    // Kiku, late on a new phone holding nothing: from the checkpoint, with it.
    const late = await hello(s.port, 2)
    await late.session('server')
    late.send({ ...env(room), t: 'join', player: 1, have: 0 })
    const welcome = await late.next(typed('welcome'))
    expect(welcome).toMatchObject({
      player: 1,
      setup: SETUP,
      from: 4,
      checkpoint: { seq: 3, state, fp },
    })
    expect((welcome.log as { seq: number }[]).map((e) => e.seq)).toEqual([4, 5, 6])
    // Holding entries past it: from what it holds, no checkpoint.
    let from = late.got.length
    late.send({ ...env(room), t: 'join', player: 1, have: 6 })
    const goesOn = await late.next(typed('welcome'), from)
    expect(goesOn).toMatchObject({ from: 6, log: [{ seq: 6 }] })
    expect(goesOn).not.toHaveProperty('checkpoint')
    // Asking for entries let go: the checkpoint again.
    from = late.got.length
    late.send({ ...env(room), t: 'want', from: 0 })
    expect(await late.next(typed('sync'), from)).toMatchObject({
      from: 4,
      checkpoint: { seq: 3, state, fp },
    })
    // Over a restart: the checkpoint and the entries since, and the numbers running on.
    await s.close()
    servers.splice(servers.indexOf(s), 1)
    const { s: again } = await server(data)
    const k = await hello(again.port, 2)
    await k.session('server')
    k.send({ ...env(room), t: 'join', player: 1, have: 0 })
    const back = await k.next(typed('welcome'))
    expect(back).toMatchObject({ from: 4, checkpoint: { seq: 3, state, fp } })
    expect((back.log as { seq: number }[]).map((e) => e.seq)).toEqual([4, 5, 6])
    k.send({ ...env(room), t: 'propose', input: { n: 7 } })
    expect(await k.next(typed('entry'))).toMatchObject({ entry: { seq: 7, from: 1 } })
  })

  it(
    'numbers entries past 5,000, and counts `full` from the checkpoint',
    { timeout: 60_000 },
    async () => {
      // A clock that stands still: no going falls due meanwhile.
      const { s } = await server(undefined, () => 1_000_000)
      const { room, sam, kiku } = await gathered(s)
      sam.send({ ...env(room), t: 'open', setup: SETUP })
      await kiku.next(typed('welcome'))
      // Sam's phone alone at the table: half the messages.
      kiku.ws.close()
      await sam.next(typed('presence', (m) => (m.present as boolean[])[1] === false))
      for (let n = 0; n < 5_000; n++) sam.send({ ...env(room), t: 'propose', input: { n } })
      sam.send({ ...env(room), t: 'propose', input: { n: 'one too many' } })
      await sam.next(typed('refuse', (m) => m.reason === 'full'))
      sam.send({ ...env(room), t: 'checkpoint', seq: 4_999, state: 'kept', fp: '0123abcd' })
      for (let n = 5_000; n < 5_010; n++) sam.send({ ...env(room), t: 'propose', input: { n } })
      expect(await sam.next(typed('entry', (m) => seqOf(m) === 5_009))).toMatchObject({
        entry: { from: 0, input: { n: 5_009 } },
      })
    },
  )
})

describe('lockstep 4, by the protocol alone', () => {
  /** A dive's lobby: what a phone gathers a dive's table with. */
  const DIVE_LOBBY = { ...LOBBY, game: 'dive', title: 'A book of level 5 · Normal', claims: [0, 0] }
  /** A player's part: what the server carries to the host and never reads. */
  const PART = {
    seats: [{ code: 'bdhero4.nothing-a-server-reads', xp: 120, choices: { sheet: { deep: [1] } } }],
    own: { cards: [], pace: 'slow', march: 'sturdy' },
  }
  /** Every message of type `t` a connection got. */
  const all = (c: Client, t: string) => c.got.filter((m) => (m as { t?: string }).t === t)

  it('passes a part a player brings to the host alone, refuses one once the table opens, and lists a table by its game', async () => {
    const { s, data } = await server()
    const sam = await hello(s.port, 1, { invite: inviteOf(s.ownerInvite()!), name: 'Sam' })
    await sam.session('server')
    const kiku = await hello(s.port, 2, { invite: inviteOf(s.invite('author', 3)), name: 'Kiku' })
    await kiku.session('server')
    const ana = await hello(s.port, 3, { invite: inviteOf(s.invite()), name: 'Ana' })
    await ana.session('server')
    sam.send({ sv: 1, t: 'table' })
    const { room } = await sam.session('room')
    sam.send({ ...env(room), t: 'gather', lobby: DIVE_LOBBY })
    expect(await sam.next(typed('lobby'))).toMatchObject({ lobby: { game: 'dive' } })
    kiku.send({ ...env(room), t: 'sit', name: 'Kiku' })
    expect(await kiku.next(typed('lobby'))).toMatchObject({ you: 1, lobby: { game: 'dive' } })
    ana.send({ ...env(room), t: 'sit', name: 'Ana' })
    await sam.next(typed('lobby', (m) => (m.lobby as { players: string[] }).players.length === 3))
    // Listed by its lobby's game, as it gathers.
    let from = sam.got.length
    sam.send({ sv: 1, t: 'tables' })
    expect((await sam.session('tables', from)).list).toEqual([
      {
        hostId: expect.stringMatching(/^[0-9A-Z]{8}$/),
        room,
        game: 'dive',
        title: 'A book of level 5 · Normal',
        host: 'Sam',
        players: 3,
        free: 0,
        build: BUILD,
        open: false,
      },
    ])
    // Kiku brings her part: to Sam alone, as it came, with her place at the table.
    kiku.send({ ...env(room), t: 'bring', part: PART })
    expect(await sam.next(typed('brought'))).toEqual({
      ...env(room),
      t: 'brought',
      player: 1,
      part: PART,
    })
    // Ana's past a part's cap doesn't read; the host's own goes nowhere.
    ana.send({ ...env(room), t: 'bring', part: 'x'.repeat(WIRE_LIMITS.part) })
    expect(await ana.next(typed('refuse'))).toMatchObject({ reason: 'garbled' })
    sam.send({ ...env(room), t: 'bring', part: PART })
    ana.send({ ...env(room), t: 'bring', part: { changed: true } })
    expect(await sam.next(typed('brought', (m) => m.player === 2))).toMatchObject({
      part: { changed: true },
    })
    // Opened: listed open with its game; a part brought now is refused as any lobby's message is.
    sam.send({ ...env(room), t: 'open', setup: { ...SETUP, players: ['Sam', 'Kiku', 'Ana'] } })
    for (const c of [sam, kiku, ana]) await c.next(typed('welcome'))
    kiku.send({ ...env(room), t: 'bring', part: PART })
    expect(await kiku.next(typed('refuse'))).toMatchObject({ reason: 'open' })
    from = sam.got.length
    sam.send({ sv: 1, t: 'tables' })
    expect((await sam.session('tables', from)).list).toEqual([
      expect.objectContaining({ room, game: 'dive', open: true, you: 0 }),
    ])
    // Nobody but the host was brought a part, and the host just the two, each once.
    expect(all(sam, 'brought').map((m) => (m as { player: number }).player)).toEqual([1, 2])
    expect([all(kiku, 'brought'), all(ana, 'brought')]).toEqual([[], []])
    // The room's file keeps its game with its start, and no part.
    const start = readFileSync(join(data, 'rooms', `${room}.jsonl`), 'utf8').split('\n')[0]!
    expect(JSON.parse(start)).toMatchObject({ room, game: 'dive' })
    expect(readFileSync(join(data, 'rooms', `${room}.jsonl`), 'utf8')).not.toContain(
      'nothing-a-server-reads',
    )
    // Over a restart, listed by its game still; a scenario's table beside it lists none.
    await s.close()
    servers.splice(servers.indexOf(s), 1)
    const { s: again } = await server(data)
    const sam2 = await hello(again.port, 1)
    await sam2.session('server')
    sam2.send({ sv: 1, t: 'table' })
    const { room: other } = await sam2.session('room')
    sam2.send({ ...env(other), t: 'gather', lobby: LOBBY })
    await sam2.next(typed('lobby'))
    from = sam2.got.length
    sam2.send({ sv: 1, t: 'tables' })
    const listed = (await sam2.session('tables', from)).list
    expect(listed.find((t) => t.room === room)).toMatchObject({ game: 'dive', open: true })
    expect(listed.find((t) => t.room === other)).not.toHaveProperty('game')
  })
})

describe('the host’s tools (SH2)', () => {
  /** The owner, and a member by an invite the owner made in the app. */
  async function hosted() {
    const { s } = await server()
    const sam = await hello(s.port, 1, { invite: inviteOf(s.ownerInvite()!), name: 'Sam' })
    await sam.session('server')
    sam.send({ sv: 1, t: 'invite', role: 'author', uses: 2, hours: 24 })
    const made = await sam.session('invite')
    expect(made).toMatchObject({ role: 'author', uses: 2 })
    expect(made.expires).toBeGreaterThan(Date.now())
    const kiku = await hello(s.port, 2, { invite: made.secret, name: 'Kiku' })
    expect(await kiku.session('server')).toMatchObject({ you: { name: 'Kiku', role: 'author' } })
    return { s, sam, kiku, made }
  }

  it('makes, lists and revokes invites, and keeps the tools for owners and moderators', async () => {
    const { s, sam, kiku, made } = await hosted()
    let from = sam.got.length
    sam.send({ sv: 1, t: 'invites' })
    expect((await sam.session('invites', from)).list).toEqual([
      { id: made.id, role: 'author', uses: 1, expires: made.expires, by: 'Sam' },
    ])
    sam.send({ sv: 1, t: 'revoke', invite: made.id })
    from = sam.got.length
    expect((await sam.session('invites', from)).list).toEqual([])
    const late = await hello(s.port, 3, { invite: made.secret, name: 'Ana' })
    expect(await late.session('refuse')).toMatchObject({ reason: 'invite' })
    // An author has no tools; a moderator has some, and makes no moderators.
    kiku.send({ sv: 1, t: 'members' })
    expect(await kiku.session('refuse')).toMatchObject({ reason: 'forbidden' })
    const kikuId = (await kiku.session('server')).you.id
    sam.send({ sv: 1, t: 'role', member: kikuId, role: 'moderator' })
    from = sam.got.length
    expect((await sam.session('members', from)).list.map((m) => [m.name, m.role])).toEqual([
      ['Sam', 'owner'],
      ['Kiku', 'moderator'],
    ])
    from = kiku.got.length
    kiku.send({ sv: 1, t: 'invite', role: 'moderator', uses: 1 })
    expect(await kiku.session('refuse', from)).toMatchObject({ reason: 'forbidden' })
    kiku.send({ sv: 1, t: 'invite', role: 'member', uses: 1 })
    expect(await kiku.session('invite')).toMatchObject({ role: 'member' })
    // A moderator can't touch the owner, nor change roles or settings.
    const samId = (await sam.session('server')).you.id
    from = kiku.got.length
    kiku.send({ sv: 1, t: 'ban', member: samId })
    expect(await kiku.session('refuse', from)).toMatchObject({ reason: 'forbidden' })
    from = kiku.got.length
    kiku.send({ sv: 1, t: 'settings', notice: 'Mine now' })
    expect(await kiku.session('refuse', from)).toMatchObject({ reason: 'forbidden' })
  })

  it('takes reports, lists them for the host, and dismisses them', async () => {
    const { sam, kiku } = await hosted()
    const samId = (await sam.session('server')).you.id
    kiku.send({ sv: 1, t: 'report', member: samId, reason: 'offensive' })
    await kiku.session('reported')
    kiku.send({ sv: 1, t: 'report', room: 'K7F2Q9', reason: 'cheating' })
    await kiku.next(typed('reported'), kiku.got.length)
    let from = sam.got.length
    sam.send({ sv: 1, t: 'reports' })
    let list = (await sam.session('reports', from)).list
    for (let i = 0; i < 20 && list.length < 2; i++) {
      from = sam.got.length
      sam.send({ sv: 1, t: 'reports' })
      list = (await sam.session('reports', from)).list
    }
    expect(list.map((r) => [r.by, r.member?.name ?? r.room, r.reason])).toEqual([
      ['Kiku', 'Sam', 'offensive'],
      ['Kiku', 'K7F2Q9', 'cheating'],
    ])
    from = sam.got.length
    sam.send({ sv: 1, t: 'dismiss', report: list[0]!.id })
    expect((await sam.session('reports', from)).list.length).toBe(1)
  })

  it('kicks from a table, removes, bans and unbans', async () => {
    const { s, sam, kiku } = await hosted()
    const kikuId = (await kiku.session('server')).you.id
    // A table, Kiku at it: kicked, the host sees them gone, and they can't come back to it.
    sam.send({ sv: 1, t: 'table' })
    const { room } = await sam.session('room')
    sam.send({ ...env(room), t: 'gather', lobby: LOBBY })
    await sam.next(typed('lobby'))
    kiku.send({ ...env(room), t: 'sit', name: 'Kiku' })
    await kiku.next(typed('lobby'))
    sam.send({ ...env(room), t: 'open', setup: SETUP })
    await kiku.next(typed('welcome'))
    sam.send({ sv: 1, t: 'kick', member: kikuId, room })
    expect(await kiku.next(typed('refuse', (m) => m.reason === 'kicked'))).toBeDefined()
    expect(
      await sam.next(typed('presence', (m) => (m.present as boolean[])[1] === false)),
    ).toBeDefined()
    let from = kiku.got.length
    kiku.send({ ...env(room), t: 'join', player: 1, have: 0 })
    expect(
      await kiku.next(
        typed('refuse', (m) => m.reason === 'kicked'),
        from,
      ),
    ).toBeDefined()
    // Banned: closed, refused on hello, its invites gone; unbanned: back.
    sam.send({ sv: 1, t: 'role', member: kikuId, role: 'moderator' })
    await sam.session('members', sam.got.length)
    kiku.send({ sv: 1, t: 'invite', role: 'member', uses: 5 })
    const theirs = await kiku.session('invite')
    from = sam.got.length
    sam.send({ sv: 1, t: 'role', member: kikuId, role: 'author' })
    await sam.session('members', from)
    sam.send({ sv: 1, t: 'ban', member: kikuId })
    expect(await kiku.session('refuse')).toBeDefined()
    await kiku.next(() => (kiku.closed ? true : undefined)).catch(() => true)
    expect(kiku.closed).toBe(true)
    const banned = await hello(s.port, 2)
    expect(await banned.session('refuse')).toMatchObject({ reason: 'banned' })
    const viaTheirs = await hello(s.port, 4, { invite: theirs.secret, name: 'Bo' })
    expect(await viaTheirs.session('refuse')).toMatchObject({ reason: 'invite' })
    from = sam.got.length
    sam.send({ sv: 1, t: 'members' })
    expect((await sam.session('members', from)).list.find((m) => m.id === kikuId)?.banned).toBe(
      true,
    )
    sam.send({ sv: 1, t: 'unban', member: kikuId })
    await sam.session('members', from + 1)
    const back = await hello(s.port, 2)
    expect(await back.session('server')).toMatchObject({ you: { name: 'Kiku' } })
    // Removed: closed, and their secret no longer works.
    sam.send({ sv: 1, t: 'remove', member: kikuId })
    expect(await back.session('refuse')).toMatchObject({ reason: 'removed' })
    const gone = await hello(s.port, 2)
    expect(await gone.session('refuse')).toMatchObject({ reason: 'secret' })
  })

  it('lets the owner change the name, the notice and who may join', async () => {
    const { s, sam } = await hosted()
    const from = sam.got.length
    sam.send({ sv: 1, t: 'settings', name: 'Crypt Club', notice: 'Fridays.', join: 'open' })
    expect(await sam.session('server', from)).toMatchObject({
      name: 'Crypt Club',
      notice: 'Fridays.',
      join: 'open',
    })
    const walkIn = await hello(s.port, 9, { name: 'Walk-in' })
    expect(await walkIn.session('server')).toMatchObject({
      name: 'Crypt Club',
      you: { role: 'author' },
    })
  })
})

/** A code as an app makes one: its JSON, base64url, its CRC-32 (the library reads no more). */
function code(prefix: string, value: object): string {
  const bytes = utf8Encode(JSON.stringify(value))
  return `${prefix}.${crcHex(crc32(bytes))}.${toBase64Url(bytes)}`
}
const scenarioCode = (title: string, extra: object = {}) =>
  code('bdsc1', {
    format: 'bookdelver-scenario',
    title,
    intro: 'A toll bridge, and bandits.',
    author: 'Sam',
    board: { cols: 9, rows: 7, cells: '.' },
    party: { size: { min: 1, max: 3 } },
    monsters: [{ hidden: true }],
    ...extra,
  })
const pieceCode = (name: string) =>
  code('bdhb1', { kind: 'item', name, flavour: 'Cold to the touch.', author: 'Kiku', body: {} })

describe('the library (SH3)', () => {
  async function authors(now?: () => number) {
    const { s, data } = await server(undefined, now)
    const sam = await hello(s.port, 1, { invite: inviteOf(s.ownerInvite()!), name: 'Sam' })
    const samId = (await sam.session('server')).you.id
    const kiku = await hello(s.port, 2, { invite: inviteOf(s.invite('author', 3)), name: 'Kiku' })
    const kikuId = (await kiku.session('server')).you.id
    const bo = await hello(s.port, 3, { invite: inviteOf(s.invite('member', 1)), name: 'Bo' })
    await bo.session('server')
    return { s, data, sam, samId, kiku, kikuId, bo }
  }
  const entryOf = (c: Client, from = 0) => c.session('lib.entry', from)

  it('publishes, lists, gives back the code, and keeps versions', async () => {
    let clock = Date.now()
    const { sam, samId, kiku, bo } = await authors(() => clock)
    sam.send({ sv: 1, t: 'lib.publish', code: scenarioCode('The Bandits’ Toll') })
    const first = (await entryOf(sam)).entry
    expect(first).toMatchObject({
      kind: 'scenario',
      sort: 'scenario',
      title: 'The Bandits’ Toll',
      intro: 'A toll bridge, and bandits.',
      author: 'Sam',
      by: samId,
      byName: 'Sam',
      version: 1,
      versions: 1,
      cols: 9,
      rows: 7,
      seats: 3,
    })
    // Its listing names no monster, nor how many: a scenario's hidden ones stay so.
    expect(Object.keys(first)).not.toContain('monsters')
    kiku.send({ sv: 1, t: 'lib.publish', code: pieceCode('Frost Ring') })
    await entryOf(kiku)
    bo.send({ sv: 1, t: 'lib.list' })
    const page = (await bo.session('lib.page')).entries
    expect(page.map((e) => e.title).sort()).toEqual(['Frost Ring', 'The Bandits’ Toll'])
    bo.send({ sv: 1, t: 'lib.get', entry: first.id })
    expect(await bo.session('lib.code')).toMatchObject({
      entry: first.id,
      version: 1,
      code: scenarioCode('The Bandits’ Toll'),
    })
    // The same code again is the same version; a changed one, the next.
    let from = sam.got.length
    sam.send({ sv: 1, t: 'lib.publish', entry: first.id, code: scenarioCode('The Bandits’ Toll') })
    expect((await entryOf(sam, from)).entry.version).toBe(1)
    for (let n = 2; n <= 11; n++) {
      clock += 7 * 60_000
      from = sam.got.length
      sam.send({
        sv: 1,
        t: 'lib.publish',
        entry: first.id,
        code: scenarioCode(`The Bandits’ Toll ${n}`),
      })
      expect((await entryOf(sam, from)).entry).toMatchObject({
        version: n,
        versions: Math.min(n, 10),
      })
    }
    // Ten kept: the first version is gone, the second and the newest are there.
    from = bo.got.length
    bo.send({ sv: 1, t: 'lib.get', entry: first.id, version: 1 })
    expect(await bo.session('lib.gone', from)).toMatchObject({ entry: first.id })
    from = bo.got.length
    bo.send({ sv: 1, t: 'lib.get', entry: first.id, version: 2 })
    expect((await bo.session('lib.code', from)).version).toBe(2)
  })

  it('lists by kind, by member, by title, a page at a time', async () => {
    let clock = Date.now()
    const { sam, samId, kiku } = await authors(() => clock)
    for (let n = 0; n < 56; n++) {
      clock += 7 * 60_000
      const c = n % 2 === 0 ? sam : kiku
      const from = c.got.length
      c.send({
        sv: 1,
        t: 'lib.publish',
        code: n % 3 === 0 ? pieceCode(`Ring ${n}`) : scenarioCode(`Room ${n}`),
      })
      await entryOf(c, from)
    }
    let from = sam.got.length
    sam.send({ sv: 1, t: 'lib.list', kind: 'piece' })
    expect((await sam.session('lib.page', from)).entries.every((e) => e.kind === 'piece')).toBe(
      true,
    )
    from = sam.got.length
    sam.send({ sv: 1, t: 'lib.list', by: samId })
    expect((await sam.session('lib.page', from)).entries.every((e) => e.by === samId)).toBe(true)
    from = sam.got.length
    sam.send({ sv: 1, t: 'lib.list', q: 'room 2' })
    expect((await sam.session('lib.page', from)).entries.map((e) => e.title)).toEqual([
      'Room 29',
      'Room 28',
      'Room 26',
      'Room 25',
      'Room 23',
      'Room 22',
      'Room 20',
      'Room 2',
    ])
    // Newest first, and a page's `next` picks up where it stopped.
    from = sam.got.length
    sam.send({ sv: 1, t: 'lib.list' })
    const one = await sam.session('lib.page', from)
    expect(one.entries.length).toBe(50)
    expect(one.entries[0]!.title).toBe('Room 55')
    expect(one.next).toBe(one.entries[49]!.id)
    from = sam.got.length
    sam.send({ sv: 1, t: 'lib.list', after: one.next! })
    const two = await sam.session('lib.page', from)
    expect(two.entries.map((e) => e.title)).toEqual([
      'Room 5',
      'Room 4',
      'Ring 3',
      'Room 2',
      'Room 1',
      'Ring 0',
    ])
    expect(two.next).toBeUndefined()
  })

  it('keeps publishing to authors, versions to their own, and holds the rate', async () => {
    const { sam, kiku, bo } = await authors()
    bo.send({ sv: 1, t: 'lib.publish', code: scenarioCode('Mine') })
    expect(await bo.session('refuse')).toMatchObject({ reason: 'forbidden' })
    sam.send({ sv: 1, t: 'lib.publish', code: scenarioCode('Sam’s') })
    const theirs = (await entryOf(sam)).entry
    kiku.send({ sv: 1, t: 'lib.publish', entry: theirs.id, code: scenarioCode('Not Kiku’s') })
    expect(await kiku.session('refuse')).toMatchObject({ reason: 'forbidden' })
    // A piece can't be a scenario's next version.
    let from = sam.got.length
    sam.send({ sv: 1, t: 'lib.publish', entry: theirs.id, code: pieceCode('A ring') })
    expect(await sam.session('refuse', from)).toMatchObject({ reason: 'forbidden' })
    // Ten an hour.
    for (let n = 0; n < 9; n++) {
      from = sam.got.length
      sam.send({ sv: 1, t: 'lib.publish', code: scenarioCode(`More ${n}`) })
      await entryOf(sam, from)
    }
    from = sam.got.length
    sam.send({ sv: 1, t: 'lib.publish', code: scenarioCode('One too many') })
    expect(await sam.session('refuse', from)).toMatchObject({ reason: 'slow' })
  })

  it('reads a code’s envelope only, and refuses one that doesn’t hold', async () => {
    const { sam } = await authors()
    const good = scenarioCode('Fine')
    const bad = [
      good.replace(/\.[0-9a-f]{8}\./, '.00000000.'),
      `bdsc1.${'0'.repeat(8)}.${'A'.repeat(16_400)}`,
      code('bdhb1', { kind: 'item', flavour: 'no name' }),
      code('bdsc1', { intro: 'no title' }),
      'bdsc1.00000000.!!',
    ]
    for (const c of bad) {
      const from = sam.got.length
      sam.send({ sv: 1, t: 'lib.publish', code: c })
      expect(await sam.session('refuse', from)).toMatchObject({ reason: 'garbled' })
    }
    // A newer code version, with a field no build knows: taken, read as far as its listing.
    let from = sam.got.length
    sam.send({
      sv: 1,
      t: 'lib.publish',
      code: code('bdsc7', { title: 'From the future', comets: [1, 2] }),
    })
    expect((await entryOf(sam, from)).entry).toMatchObject({ title: 'From the future', version: 1 })
    from = sam.got.length
    sam.send({ sv: 1, t: 'lib.publish', code: good })
    expect((await entryOf(sam, from)).entry.title).toBe('Fine')
  })

  it('withdraws, takes reports on entries, survives a restart, and forgets a leaver’s', async () => {
    const { s, data, sam, kiku, bo } = await authors()
    kiku.send({ sv: 1, t: 'lib.publish', code: pieceCode('Frost Ring') })
    const ring = (await entryOf(kiku)).entry
    const before = kiku.got.length
    kiku.send({ sv: 1, t: 'lib.publish', code: pieceCode('Ember Edge') })
    const edge = (await entryOf(kiku, before)).entry
    bo.send({ sv: 1, t: 'lib.withdraw', entry: ring.id })
    expect(await bo.session('refuse')).toMatchObject({ reason: 'forbidden' })
    bo.send({
      sv: 1,
      t: 'report',
      entry: ring.id,
      member: kiku ? ring.by : ring.by,
      reason: 'offensive',
    })
    await bo.session('reported')
    sam.send({ sv: 1, t: 'reports' })
    expect((await sam.session('reports')).list[0]).toMatchObject({
      entry: { id: ring.id, title: 'Frost Ring' },
    })
    // The host withdraws it; it's gone for everyone.
    sam.send({ sv: 1, t: 'lib.withdraw', entry: ring.id })
    expect(await sam.session('lib.gone')).toMatchObject({ entry: ring.id })
    // A restart keeps the rest.
    await s.close()
    servers.splice(servers.indexOf(s), 1)
    const { s: again } = await server(data)
    const k2 = await hello(again.port, 2)
    await k2.session('server')
    k2.send({ sv: 1, t: 'lib.list' })
    expect((await k2.session('lib.page')).entries.map((e) => e.id)).toEqual([edge.id])
    // Kiku leaves, asking to be forgotten: their entries go too.
    k2.send({ sv: 1, t: 'leave', forget: true })
    await k2.next(() => (k2.closed ? true : undefined)).catch(() => true)
    const s2 = await hello(again.port, 1)
    await s2.session('server')
    s2.send({ sv: 1, t: 'lib.list' })
    expect((await s2.session('lib.page')).entries).toEqual([])
  })
})

describe('the server stands alone', () => {
  it('imports only Node, ws, its own modules and the shared five', () => {
    const dir = new URL('.', import.meta.url)
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts') || name.includes('.test.')) continue
      const text = readFileSync(new URL(name, dir), 'utf8')
      for (const m of text.matchAll(/from '([^']+)'/g)) {
        const spec = m[1]!
        expect(
          spec.startsWith('node:') || spec === 'ws' || /^\.\/(shared\/)?[a-z-]+\.ts$/.test(spec),
          `${name}: ${spec}`,
        ).toBe(true)
      }
    }
    expect(readdirSync(new URL('./shared/', dir)).sort()).toEqual([
      'codec.ts',
      'library-wire.ts',
      'reader.ts',
      'relay-wire.ts',
      'relay.ts',
      'session-wire.ts',
    ])
  })
})

/**
 * A raw TCP connection that does the WebSocket handshake by hand, so a test
 * can send frames no client library would: what the server's socket does
 * then (its close frame's code, or the socket ending).
 */
async function raw(port: number, frame: Buffer): Promise<{ code: number | undefined }> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    let got = Buffer.alloc(0)
    let upgraded = false
    socket.on('connect', () => {
      socket.write(
        'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      )
    })
    socket.on('data', (chunk: Buffer) => {
      got = Buffer.concat([got, chunk])
      if (!upgraded) {
        const end = got.indexOf('\r\n\r\n')
        if (end < 0) return
        upgraded = true
        got = got.subarray(end + 4)
        socket.write(frame)
      }
      // A close frame from the server: opcode 8, its code in the first two bytes.
      if (got.length >= 4 && (got[0]! & 0x0f) === 0x8) {
        resolve({ code: got.readUInt16BE(2) })
        socket.destroy()
      }
    })
    socket.on('close', () => resolve({ code: undefined }))
  })
}

/** A client frame: text unless `opcode` says, masked unless `masked` is false. */
function frame(payload: Buffer, opts: { opcode?: number; masked?: boolean } = {}): Buffer {
  const masked = opts.masked ?? true
  const len = payload.length
  const head =
    len < 126
      ? Buffer.from([0x80 | (opts.opcode ?? 1), (masked ? 0x80 : 0) | len])
      : (() => {
          const b = Buffer.alloc(10)
          b[0] = 0x80 | (opts.opcode ?? 1)
          b[1] = (masked ? 0x80 : 0) | 127
          b.writeBigUInt64BE(BigInt(len), 2)
          return b
        })()
  if (!masked) return Buffer.concat([head, payload])
  const mask = Buffer.from([1, 2, 3, 4])
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]!))
  return Buffer.concat([head, mask, body])
}

describe('the WebSocket layer (`ws`)', () => {
  it('closes on an unmasked client frame, a binary frame, and one past the size cap', async () => {
    const { s } = await server()
    const hello = Buffer.from(JSON.stringify({ sv: 1, t: 'tables' }))
    // Unmasked: a protocol error (1002).
    expect(await raw(s.port, frame(hello, { masked: false }))).toEqual({ code: 1002 })
    // Binary: text only (1003).
    expect(await raw(s.port, frame(hello, { opcode: 2 }))).toEqual({ code: 1003 })
    // A length past `maxPayload`, declared in a 64-bit length: closed before it's read (1009).
    const head = Buffer.alloc(14)
    head[0] = 0x81
    head[1] = 0x80 | 127
    head.writeBigUInt64BE(BigInt(LIMITS.frameBytes + 1), 2)
    expect(await raw(s.port, head)).toEqual({ code: 1009 })
    // Text that isn't UTF-8 (1007).
    expect(await raw(s.port, frame(Buffer.from([0xc3, 0x28])))).toEqual({ code: 1007 })
  })

  it('lets go a connection that never says hello', async () => {
    const data = mkdtempSync(join(tmpdir(), 'bd-server-'))
    dirs.push(data)
    const s = await startServer({ port: 0, host: '127.0.0.1', data, limits: { helloMs: 200 } })
    servers.push(s)
    const quiet = new Client(s.port)
    await quiet.ready()
    await new Promise((r) => setTimeout(r, 500))
    expect(quiet.closed).toBe(true)
  })
})
