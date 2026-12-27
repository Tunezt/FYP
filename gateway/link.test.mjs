// The link's life without WhatsApp: a fake socket and a hand-driven clock.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { afterClose, createForwarder, STABLE_MS, wanted } from './lib.mjs'
import { createLink } from './link.mjs'
import { keepGoodCopy, repairCreds, setAside, writeCreds } from './session.mjs'

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)) }

function rig ({ linked = true, ...over } = {}) {
  const r = { clock: 1_000_000, timers: [], socks: [], aside: 0, copies: 0, disk: linked ? { account: {} } : {}, got: [] }
  r.link = createLink({
    number: '628000',
    log: { log () {}, error () {} },
    now: () => r.clock,
    wait: (ms, fn) => { const t = { ms, fn }; r.timers.push(t); return t },
    repair: async () => 'ok',
    setAside: async () => { r.aside++; r.disk = {} },
    keepGoodCopy: async () => { r.copies++ },
    loadAuth: async () => ({ state: { creds: r.disk }, saveCreds: async () => {} }),
    getVersion: async () => [2, 3000, 1],
    onMessages: up => r.got.push(up),
    makeSocket: () => {
      const s = { ev: new EventEmitter(), ws: new EventEmitter(), ended: 0, end () { s.ended++ }, requestPairingCode: async () => 'ABCD1234' }
      r.socks.push(s)
      return s
    },
    ...over
  })
  r.last = () => r.socks.at(-1)
  r.update = async u => { r.last().ev.emit('connection.update', u); await settle() }
  r.open = () => r.update({ connection: 'open' })
  r.close = code => r.update({ connection: 'close', lastDisconnect: { error: code && { output: { statusCode: code } } } })
  r.fire = async () => { const t = r.timers.at(-1); r.clock += t.ms; t.fn(); await settle(); return t.ms }
  r.start = async () => { r.link.start(); await settle() }
  return r
}

test('a dropped line comes back by itself, and nothing is sent through a dead one', async () => {
  const r = rig()
  await r.start()
  assert.equal(r.link.socket, null)
  await r.open()
  assert.equal(r.link.status().connected, true)
  assert.equal(r.copies, 1)
  await r.close(428)
  assert.equal(r.link.socket, null)
  assert.equal(r.link.status().state, 'reconnecting')
  assert.equal(await r.fire(), 3000)
  await r.open()
  assert.equal(r.link.status().connected, true)
  assert.equal(r.socks.length, 2)
})

test('a line that opens and falls at once is slowed down; one that held starts short again', async () => {
  const r = rig()
  await r.start()
  const waits = []
  for (let i = 0; i < 4; i++) { await r.open(); await r.close(408); waits.push(await r.fire()) }
  assert.deepEqual(waits, [3000, 6000, 12000, 24000])
  await r.open()
  r.clock += STABLE_MS
  await r.close(408)
  assert.equal(await r.fire(), 3000)
})

test('version refused (405) is retried for ever with a freshly read version', async () => {
  let asked = 0
  const r = rig({ getVersion: async () => { asked++; return [2] } })
  await r.start()
  for (let i = 0; i < 30; i++) { await r.close(405); await r.fire() }
  assert.equal(asked, 31)
  assert.equal(r.aside, 0)
  await r.open()
  assert.equal(r.link.status().connected, true)
})

test('logged out: asked twice more, then the session is set aside and a code is shown', async () => {
  const r = rig()
  await r.start()
  await r.open()
  await r.close(401); assert.equal(r.aside, 0); await r.fire()
  await r.close(401); assert.equal(r.aside, 0); await r.fire()
  await r.close(401)
  assert.equal(r.link.status().state, 'needs_link')
  assert.ok(r.aside >= 1)
  await r.update({ qr: 'x' })
  assert.equal(r.link.status().pairing_code, 'ABCD-1234')
  await r.update({ qr: 'y' })
  assert.equal(r.link.status().pairing_code, 'ABCD-1234')
})

test('a single 401 that was a mistake costs nothing', async () => {
  const r = rig()
  await r.start()
  await r.open()
  for (let i = 0; i < 5; i++) { await r.close(401); await r.fire(); await r.open() }
  assert.equal(r.aside, 0)
  assert.equal(r.link.status().connected, true)
})

test('let in and logged out every time: slower and slower, then a person is asked', async () => {
  const r = rig()
  await r.start()
  const from = r.clock
  const waits = []
  while (r.link.status().state !== 'needs_link' && waits.length < 30) {
    await r.open(); await r.close(401)
    if (r.link.status().state !== 'needs_link') waits.push(await r.fire())
  }
  assert.deepEqual(waits, [20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000])
  assert.ok(r.clock - from < 3600_000) // within the hour somebody hears of it
  assert.ok(r.aside >= 1)
  await r.update({ qr: 'x' })
  assert.equal(r.link.status().pairing_code, 'ABCD-1234')
})

test('a link that held a minute in between starts that count again', async () => {
  const r = rig()
  await r.start()
  for (let i = 0; i < 20; i++) {
    await r.open()
    if (i % 5 === 4) r.clock += STABLE_MS
    await r.close(401)
    await r.fire()
  }
  assert.equal(r.aside, 0)
  await r.open()
  r.clock += STABLE_MS
  await r.close(401)
  assert.equal(await r.fire(), 20_000)
})

test('a session that cannot be read is set aside before anything else, and said', async () => {
  const said = []
  const order = []
  const r = rig({
    log: { log () {}, error: (...x) => said.push(x.join(' ')) },
    repair: async () => { order.push('repair'); return order.length === 1 ? 'unreadable' : 'none' },
    setAside: async () => { order.push('aside'); r.disk = {}; return '/data/auth.old' }
  })
  await r.start()
  assert.deepEqual(order.slice(0, 2), ['repair', 'aside'])
  assert.match(said.join('\n'), /could not be read.*\/data\/auth\.old/)
  assert.equal(r.link.status().state, 'needs_link')
})

test('a code nobody typed does not start a loop of new codes; asking again gives a new one', async () => {
  const r = rig({ linked: false })
  await r.start()
  await r.update({ qr: 'x' })
  const timers = r.timers.length
  await r.close(408)
  assert.equal(r.timers.length, timers)
  assert.equal(r.link.status().state, 'needs_link')
  assert.equal(r.link.status().pairing_code, null)
  const before = r.socks.length
  assert.deepEqual(await r.link.pair(), { ok: true })
  assert.equal(r.socks.length, before + 1)
  await r.update({ qr: 'x' })
  assert.equal(r.link.status().pairing_code, 'ABCD-1234')
  await r.link.pair() // pressed twice: the code on screen stays the one that works
  assert.equal(r.socks.length, before + 1)
})

test('typing the code: WhatsApp closes with 515 and the link opens', async () => {
  const r = rig({ linked: false })
  await r.start()
  await r.update({ qr: 'x' })
  r.disk.account = {}
  await r.close(515)
  assert.equal(await r.fire(), 1000)
  await r.open()
  assert.equal(r.link.status().connected, true)
})

test('asking for a code never throws away a session that may still work', async () => {
  const r = rig()
  await r.start()
  await r.open()
  assert.deepEqual(await r.link.pair({ force: true }), { error: 'connected' })
  await r.close(428)
  assert.deepEqual(await r.link.pair(), { error: 'still_linked' })
  assert.equal(r.aside, 0)
  assert.deepEqual(await r.link.pair({ force: true }), { ok: true })
  assert.ok(r.aside >= 1)
})

test('replaced by another session: waits longer each time instead of a tug of war', async () => {
  const r = rig()
  await r.start()
  const waits = []
  for (let i = 0; i < 7; i++) { await r.open(); await r.close(440); waits.push(await r.fire()) }
  assert.deepEqual(waits, [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000])
  assert.equal(r.link.status().last_code, 440)
})

test('the process lives but the line is dead: replaced after 2.5 silent minutes', async () => {
  const r = rig()
  await r.start()
  await r.open()
  r.clock += 120_000; r.last().ws.emit('message'); r.clock += 120_000
  r.link.check()
  assert.equal(r.link.status().connected, true)
  r.clock += 60_000
  r.link.check(); await settle()
  assert.equal(r.link.status().connected, false)
  assert.equal(r.socks[0].ended, 1)
  await r.fire(); await r.open()
  assert.equal(r.link.status().connected, true)
  r.socks[0].ev.emit('connection.update', { connection: 'close' }); await settle() // the old one speaks late
  assert.equal(r.link.status().connected, true)
})

test('a connection attempt that hangs is given up and tried again', async () => {
  const r = rig()
  await r.start()
  r.clock += 91_000
  r.link.check(); await settle()
  assert.equal(await r.fire(), 3000)
  assert.equal(r.socks.length, 2)
})

test('an error while connecting is retried, not a crash', async () => {
  let bad = 3
  const r = rig({ getVersion: async () => { if (bad-- > 0) throw new Error('no network'); return [2] } })
  await r.start()
  await r.fire(); await r.fire(); await r.fire()
  await r.open()
  assert.equal(r.link.status().connected, true)
})

test('what to do per close code', () => {
  assert.deepEqual(afterClose({ status: 401, paired: false }), { state: 'needs_link', end: true })
  assert.equal(afterClose({ status: 403, paired: true, failures: 9 }).wait, 3_600_000)
  assert.equal(afterClose({ status: 503, paired: true, failures: 0 }).wait, 3000)
})

test('messages reach the backend in order, and wait while it restarts', async () => {
  let clock = 0
  const seen = []
  let down = 3
  const f = createForwarder({
    log: { error () {} }, now: () => clock, sleep: async ms => { clock += ms },
    post: async b => {
      if (down-- > 0) { if (down === 1) throw new Error('refused'); return { ok: false, status: 502, text: async () => 'bad gateway' } }
      seen.push(b.id); return { ok: true }
    }
  })
  f.push({ id: 'photo' }); f.push({ id: 'ya' })
  await settle()
  assert.deepEqual(seen, ['photo', 'ya'])
  assert.equal(f.waiting, 0)
})

test('a message the backend refuses, or never takes, does not hold up the next', async () => {
  let clock = 0
  const seen = []
  const f = createForwarder({
    log: { error () {} }, now: () => clock, sleep: async ms => { clock += ms },
    post: async b => {
      seen.push(b.id)
      return b.id === 'good' ? { ok: true } : { ok: false, status: b.id === 'refused' ? 401 : 500, text: async () => '' }
    }
  })
  f.push({ id: 'refused' }); f.push({ id: 'stuck' }); f.push({ id: 'good' })
  for (let i = 0; i < 30; i++) await settle()
  assert.equal(seen.filter(x => x === 'refused').length, 1)
  assert.equal(seen.at(-1), 'good')
  assert.ok(clock > 600_000 && clock < 660_000)
})

test('messages sent while the gateway was away are read, history is not', () => {
  const now = 2_000_000_000_000
  assert.equal(wanted('notify', {}, now), true)
  assert.equal(wanted('append', { messageTimestamp: now / 1000 - 3600 }, now), true)
  assert.equal(wanted('append', { messageTimestamp: now / 1000 - 90_000 }, now), false)
  assert.equal(wanted('append', {}, now), false)
})

test('the saved session survives a half-written file, and is moved aside instead of deleted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'poernama-gw-'))
  const dir = join(root, 'auth')
  try {
    assert.equal(await repairCreds(dir), 'none')
    await writeCreds(dir, { noiseKey: { private: Buffer.from('a') }, account: {}, n: 1 })
    await keepGoodCopy(dir)
    assert.equal(await repairCreds(dir), 'ok')
    await writeFile(join(dir, 'creds.json'), '{"noiseKey":{"priv')
    assert.equal(await repairCreds(dir), 'restored')
    assert.equal(JSON.parse(await readFile(join(dir, 'creds.json'), 'utf8')).n, 1)
    await setAside(dir)
    assert.equal(await repairCreds(dir), 'none')
    await writeCreds(dir, { noiseKey: {}, me: {} }) // a code that nobody typed
    await setAside(dir)
    assert.equal(await repairCreds(dir), 'none')
    assert.equal(JSON.parse(await readFile(join(root, 'auth.old', 'creds.json'), 'utf8')).n, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a save puts a new whole file in the place of the old one, never writes into it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'poernama-gw-'))
  const id = async () => (await stat(join(dir, 'creds.json'), { bigint: true })).ino
  try {
    await writeCreds(dir, { noiseKey: {}, n: 1 })
    const first = await id()
    await writeCreds(dir, { noiseKey: {}, n: 2 })
    assert.notEqual(await id(), first)
    assert.deepEqual(await readdir(dir), ['creds.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

for (const [what, bytes] of [['half a file', '{"noiseKey":{"priv'], ['an empty file', ''], ['a file without keys', '{}'], ['no creds.json at all', null]]) {
  test(`a session folder with ${what} is kept aside whole, never deleted`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'poernama-gw-'))
    const dir = join(root, 'auth')
    try {
      const keep = async n => {
        await mkdir(dir)
        if (bytes !== null) await writeFile(join(dir, 'creds.json'), bytes)
        await writeFile(join(dir, 'session-1.json'), `{"n":${n}}`)
        assert.equal(await repairCreds(dir), 'unreadable')
        return setAside(dir)
      }
      const [first, second] = [await keep(1), await keep(2)] // the second does not push the first out
      assert.notEqual(first, second)
      for (const [where, n] of [[first, 1], [second, 2]]) {
        assert.equal(JSON.parse(await readFile(join(where, 'session-1.json'), 'utf8')).n, n)
        if (bytes !== null) assert.equal(await readFile(join(where, 'creds.json'), 'utf8'), bytes)
      }
      assert.equal(await repairCreds(dir), 'none')
      assert.equal(await setAside(dir), null) // nothing there: nothing to keep
      assert.deepEqual((await readdir(root)).sort(), ['auth.old', 'auth.old-2'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('a session folder that cannot be moved (it is the mounted disk itself) keeps its files inside', async () => {
  const root = await mkdtemp(join(tmpdir(), 'poernama-gw-'))
  const dir = join(root, 'auth')
  try {
    await mkdir(dir)
    await writeFile(join(dir, 'creds.json'), '{"noi')
    const stuck = async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) }
    const where = await setAside(dir, stuck)
    assert.equal(where, join(dir, 'old'))
    assert.equal(await readFile(join(where, 'creds.json'), 'utf8'), '{"noi')
    assert.equal(await repairCreds(dir), 'none') // what is set aside is not found again
    await writeFile(join(dir, 'creds.json'), '')
    assert.equal(await setAside(dir, stuck), join(dir, 'old-2'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
