// Poernama WhatsApp gateway (wa-gw-2): links one WhatsApp number as a "linked device"
// (WhatsApp Web, via Baileys) and bridges it to the backend.
//   inbound:  each message -> POST BACKEND_WEBHOOK_URL with header X-Gateway-Token
//   outbound: POST /send {to, text} with "Authorization: Bearer <GATEWAY_TOKEN>"
//   GET /status and POST /pair (same token): how the link is doing, and a code to link it again.
// link.mjs keeps the connection alive, session.mjs keeps the saved session safe.
// Unofficial: WhatsApp may ban a number that uses it. Meta's Cloud API stays the
// backend's default; this runs only while WHATSAPP_PROVIDER=gateway.
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import makeWASocket, { downloadMediaMessage, fetchLatestWaWebVersion, jidDecode, useMultiFileAuthState } from '@whiskeysockets/baileys'
import pino from 'pino'
import { bearerOk, createForwarder, describe, toJid, wanted } from './lib.mjs'
import { createLink } from './link.mjs'
import { keepGoodCopy, repairCreds, setAside, writeCreds, written } from './session.mjs'

const { PORT = '8080', GATEWAY_TOKEN = '', BACKEND_WEBHOOK_URL = '', WA_NUMBER = '', AUTH_DIR = '/data/auth' } = process.env
const NUMBER = WA_NUMBER.replace(/\D/g, '')
const MAX_MEDIA = 15 * 1024 * 1024

if (GATEWAY_TOKEN.length < 24 || !BACKEND_WEBHOOK_URL.startsWith('http') || NUMBER.length < 8) {
  console.error('Set GATEWAY_TOKEN (24+ characters), BACKEND_WEBHOOK_URL and WA_NUMBER (e.g. 6281234567890).')
  process.exit(1)
}

const logger = pino({ level: 'warn' })

const link = createLink({
  number: NUMBER,
  repair: () => repairCreds(AUTH_DIR),
  setAside: () => setAside(AUTH_DIR),
  keepGoodCopy: () => keepGoodCopy(AUTH_DIR),
  async loadAuth () {
    const { state } = await useMultiFileAuthState(AUTH_DIR)
    return { state, saveCreds: () => writeCreds(AUTH_DIR, state.creds) }
  },
  // WhatsApp refuses (405) a WhatsApp Web version it has retired, and the one bundled with
  // Baileys goes stale (1 Dec 2026: every connect refused). So announce the version
  // web.whatsapp.com serves right now; if that lookup fails, Baileys returns its bundled one.
  async getVersion () {
    const { version, isLatest } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) })
    if (!isLatest) console.error(`Could not read the live WhatsApp Web version; using the bundled ${version.join('.')}.`)
    return version
  },
  // markOnlineOnConnect false: the phone keeps getting its notifications.
  makeSocket: ({ auth, version }) => makeWASocket({
    auth, logger, version, markOnlineOnConnect: false, syncFullHistory: false
  }),
  onMessages ({ messages, type }, me) {
    for (const m of messages) if (wanted(type, m)) inbox = inbox.then(() => take(m, me)).catch(e => console.error('Could not read a message:', e.message))
  }
})

const forwarder = createForwarder({
  sleep,
  post: body => fetch(BACKEND_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateway-token': GATEWAY_TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000)
  })
})

// One after the other, so a photo stays ahead of the "YA" typed after it.
let inbox = Promise.resolve()

async function take (m, me) {
  const body = describe(m)
  if (!body) return
  if (body.from.endsWith('@lid')) {
    // WhatsApp hid the number; the backend knows the owner by it, so look it up.
    const pn = await me.signalRepository?.lidMapping?.getPNForLID(body.from).catch(() => null)
    if (pn) body.from = jidDecode(pn).user
  }
  if (body.type === 'image' || body.type === 'document') {
    try {
      if (body.size > MAX_MEDIA) throw new Error(`too large (${body.size} bytes)`)
      const buf = await Promise.race([
        downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: me.updateMediaMessage }),
        sleep(60_000, null, { ref: false }).then(() => { throw new Error('took over a minute') })
      ])
      body.media_b64 = buf.toString('base64')
    } catch (e) {
      // Forwarded without bytes: the backend answers that it could not read it.
      console.error(`Media download failed for ${body.id}: ${e.message}`)
    }
  }
  delete body.size
  me.readMessages([m.key]).catch(() => {})
  forwarder.push(body)
}

function reply (res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

http.createServer(async (req, res) => {
  const route = `${req.method} ${req.url}`
  if (route === 'GET /health') {
    const { connected, state } = link.status()
    return reply(res, 200, { ok: true, connected, state })
  }
  if (!['POST /send', 'GET /status', 'POST /pair'].includes(route)) return reply(res, 404, { error: 'not found' })
  if (!bearerOk(req.headers.authorization, GATEWAY_TOKEN)) return reply(res, 401, { error: 'unauthorized' })
  if (route === 'GET /status') return reply(res, 200, { ...link.status(), waiting: forwarder.waiting })

  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 64 * 1024) return reply(res, 413, { error: 'too large' })
  }
  let to, text, force
  try { ({ to, text, force } = JSON.parse(raw || '{}')) } catch { return reply(res, 400, { error: 'bad json' }) }
  if (route === 'POST /pair') {
    const done = await link.pair({ force: force === true })
    if (done.error) return reply(res, 409, done)
    for (let i = 0; i < 40 && !link.status().pairing_code; i++) await sleep(500)
    const st = link.status()
    return reply(res, st.pairing_code ? 200 : 504, st)
  }
  if (typeof to !== 'string' || typeof text !== 'string' || !to || !text) return reply(res, 400, { error: 'to and text required' })
  const sock = link.socket
  if (!sock) return reply(res, 503, { error: 'whatsapp not connected' })
  try {
    const sent = await sock.sendMessage(toJid(to), { text })
    reply(res, 200, { id: sent?.key?.id ?? null })
  } catch (e) {
    console.error(`Send to ${to} failed: ${e.message}`)
    reply(res, 502, { error: e.message })
  }
}).on('error', e => { console.error('Could not listen:', e.message); process.exit(1) })
  .listen(Number(PORT), () => console.log(`Gateway listening on ${PORT}`))

// Kept running on purpose: Railway gives up on a service after 10 crashes, and then nobody is
// there to reconnect. A line broken by the error is replaced by link.check().
process.on('uncaughtException', e => console.error('Unexpected error:', e))
process.on('unhandledRejection', e => console.error('Unexpected error:', e))

// An update of this service stops the old one with SIGTERM: finish writing the session first.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    link.stop()
    await written()
    process.exit(0)
  })
}

setInterval(() => link.check(), 30_000)
link.start()
