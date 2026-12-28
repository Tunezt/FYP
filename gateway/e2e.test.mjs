// The whole gateway as Railway starts it, against a fake WhatsApp server on this computer.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { BufferJSON, initAuthCreds } from '@whiskeysockets/baileys'
import { ROOT, startFakeWhatsApp } from './fake/whatsapp.mjs'

const TOKEN = 'test-token-test-token-test-token'
const auth = { authorization: `Bearer ${TOKEN}` }
const here = new URL('.', import.meta.url)

async function until (what, fn, ms = 20_000) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    last = await Promise.resolve().then(fn).catch(e => e.message)
    if (last === true) return
    await new Promise(r => setTimeout(r, 50))
  }
  assert.fail(`${what} did not happen: ${JSON.stringify(last)}`)
}

// A gateway with a session as the live one has it: linked, saved by the old version.
async function withGateway (port, body) {
  const wa = await startFakeWhatsApp()
  const root = await mkdtemp(join(tmpdir(), 'poernama-gw-'))
  const dir = join(root, 'auth')
  const base = `http://127.0.0.1:${port}`
  const g = { wa, root, dir, base, out: '' }
  g.status = async () => (await fetch(`${base}/status`, { headers: auth })).json()
  g.connected = async () => (await (await fetch(`${base}/health`)).json()).connected
  g.post = async (path, data) => {
    const r = await fetch(base + path, { method: 'POST', headers: auth, body: JSON.stringify(data ?? {}) })
    return [r.status, await r.json()]
  }
  g.start = () => {
    g.child = spawn(process.execPath, ['--import', new URL('fake/preload.mjs', here).href, 'index.mjs'], {
      cwd: here,
      env: { ...process.env, PORT: String(port), GATEWAY_TOKEN: TOKEN, WA_NUMBER: '628000000001', AUTH_DIR: dir, WA_URL: wa.url, BACKEND_WEBHOOK_URL: 'http://127.0.0.1:9/none', FAKE_ROOT: Buffer.from(ROOT.public).toString('hex'), STOP_WHILE_SAVING: join(root, 'stop') }
    })
    for (const s of [g.child.stdout, g.child.stderr]) s.on('data', d => { g.out += d })
  }
  g.stop = signal => new Promise(resolve => { g.child.once('exit', resolve); g.child.kill(signal) })
  const creds = { ...initAuthCreds(), registered: true, me: { id: '628000000001:5@s.whatsapp.net', name: 'bot' }, account: { details: Buffer.from('x') } }
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'creds.json'), JSON.stringify(creds, BufferJSON.replacer))
  try {
    g.start()
    await until('first login', g.connected)
    await body(g)
    assert.equal(g.child.exitCode, null) // never by crashing: Railway stops after 10
  } catch (e) {
    console.error(g.out.slice(-3000))
    throw e
  } finally {
    if (g.child.exitCode === null) await g.stop('SIGKILL')
    wa.stop()
    await rm(root, { recursive: true, force: true })
  }
}

const port = 20_000 + Math.floor(Math.random() * 20_000)

describe('gateway against a fake WhatsApp', { concurrency: true, timeout: 120_000 }, () => {
  test('the old session logs in without a scan; drop, stream error, HTTP refusal, retired version', () => withGateway(port, async g => {
    const { wa } = g
    assert.equal(wa.codes.length, 0)
    assert.deepEqual(await (await fetch(`${g.base}/health`)).json(), { ok: true, connected: true, state: 'connected' })
    assert.equal((await fetch(`${g.base}/status`)).status, 401)
    assert.equal((await fetch(`${g.base}/pair`, { method: 'POST' })).status, 401)
    assert.equal((await g.post('/pair'))[0], 409)
    wa.line.drop()
    await until('login after a drop', () => wa.logins === 2)
    wa.kick(503)
    await until('login after a stream error', () => wa.logins === 3)
    for (const mode of ['refuse', { failure: 405 }]) {
      await until('connected', g.connected)
      wa.mode = mode
      const tries = wa.tries
      wa.line.drop()
      await until('several tries', () => wa.tries >= tries + 3)
      assert.equal(await g.connected(), false)
      assert.equal((await g.post('/send', { to: '628111', text: 'x' }))[0], 503)
      wa.mode = 'ok'
      await until('connected again', g.connected)
    }
  }))

  test('the line goes silent while the process lives', () => withGateway(port + 1, async g => {
    g.wa.silent = true
    await until('noticed', async () => !(await g.connected()), 60_000)
    g.wa.silent = false
    await until('connected again', g.connected)
    assert.equal(g.wa.logins, 2)
  }))

  test('an update that stops it while the session is being saved', () => withGateway(port + 3, async g => {
    const file = join(g.dir, 'creds.json')
    await g.stop('SIGKILL')
    const { lid, ...me } = JSON.parse(await readFile(file, 'utf8')).me
    const before = JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), me })
    await writeFile(file, before)
    await writeFile(join(g.root, 'stop'), '')
    g.start()
    await new Promise(resolve => g.child.once('exit', resolve))
    const after = await readFile(file, 'utf8')
    assert.notEqual(after, before) // it waited for the save, and that is whole
    assert.ok(JSON.parse(after).noiseKey)
    g.start()
    await until('connected again', g.connected)
    assert.equal(g.wa.codes.length, 0)
  }))

  test('replaced, updated, half a session file, logged out on the phone', () => withGateway(port + 2, async g => {
    const { wa } = g
    wa.kick(440)
    await until('told apart', async () => (await g.status()).state === 'replaced')
    assert.equal((await g.post('/pair'))[1].error, 'still_linked')
    await until('connected again', g.connected)

    await g.stop('SIGTERM')
    JSON.parse(await readFile(join(g.dir, 'creds.json'), 'utf8'))
    await writeFile(join(g.dir, 'creds.json'), '{"noiseKey":{"private"')
    g.start()
    await until('login with the last good copy', g.connected)
    assert.match(g.out, /restored the last good copy/)
    assert.equal(wa.codes.length, 0)

    wa.mode = { failure: 401 }
    wa.kick(401)
    await until('gave up', async () => (await g.status()).state === 'needs_link')
    wa.mode = 'ok'
    const [code, body] = await g.post('/pair')
    assert.equal(code, 200)
    assert.match(body.pairing_code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/)
    assert.ok(wa.codes.length >= 1)
    assert.ok(!JSON.stringify(await (await fetch(`${g.base}/health`)).json()).includes(body.pairing_code))
    assert.ok(JSON.parse(await readFile(join(g.root, 'auth.old', 'creds.json'), 'utf8')).me)
  }))
})
