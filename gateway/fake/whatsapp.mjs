// A stand-in for WhatsApp's server, for tests on this computer only. It speaks the real opening
// handshake, so the real library logs in to it; it knows no phones and delivers nothing.
import { createHash } from 'node:crypto'
import http from 'node:http'
import {
  aesDecryptGCM, aesEncryptGCM, Curve, decodeBinaryNode, encodeBinaryNode, hkdf, NOISE_MODE, NOISE_WA_HEADER, proto
} from '@whiskeysockets/baileys'
import { WebSocketServer } from 'ws'

const sha = b => createHash('sha256').update(b).digest()
const iv = n => { const b = Buffer.alloc(12); b.writeUInt32BE(n, 8); return b }
const none = Buffer.alloc(0)

// The certificate root the gateway under test is told to trust (fake/preload.mjs).
export const ROOT = Curve.generateKeyPair()

function certificate (serverKey) {
  const { Details } = proto.CertChain.NoiseCertificate
  const mid = Curve.generateKeyPair()
  const sign = (by, d) => {
    const details = Details.encode(d).finish()
    return { details, signature: Curve.sign(by.private, details) }
  }
  return proto.CertChain.encode({
    intermediate: sign(ROOT, { serial: 1, issuerSerial: 0, key: mid.public }),
    leaf: sign(mid, { serial: 2, issuerSerial: 1, key: serverKey.public })
  }).finish()
}

// `mode` decides what the next connection meets:
//   ok | hang (opens, never answers) | refuse (HTTP 503) | {failure: 405} (told no after login)
export function startFakeWhatsApp () {
  const self = { mode: 'ok', logins: 0, tries: 0, codes: [], line: null, silent: false }
  const server = http.createServer((_, res) => res.end())
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    self.tries++
    if (self.mode === 'refuse') return socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
    wss.handleUpgrade(req, socket, head, ws => talk(ws))
  })

  function talk (ws) {
    ws.on('error', () => {})
    if (self.mode === 'hang') return
    const eph = Curve.generateKeyPair()
    const stat = Curve.generateKeyPair()
    let hash = Buffer.from(NOISE_MODE)
    let salt = hash
    let key = hash
    let n = 0
    let stage = 0
    let inbox = none
    let toClient, toServer
    let sent = 0
    let got = 0
    const auth = d => { hash = sha(Buffer.concat([hash, d])) }
    const mix = d => { const k = hkdf(Buffer.from(d), 64, { salt, info: '' }); salt = k.subarray(0, 32); key = k.subarray(32); n = 0 }
    const enc = d => { const r = aesEncryptGCM(d, key, iv(n++), hash); auth(r); return r }
    const dec = d => { const r = aesDecryptGCM(d, key, iv(n++), hash); auth(d); return r }
    const frame = d => { const h = Buffer.alloc(3); h.writeUIntBE(d.length, 0, 3); ws.send(Buffer.concat([h, d])) }
    const node = x => { if (!self.silent) frame(aesEncryptGCM(encodeBinaryNode(x), toClient, iv(sent++), none)) }

    let queue = Promise.resolve()
    ws.on('message', data => { queue = queue.then(() => read(data)).catch(e => console.error('fake whatsapp:', e)) })

    async function read (data) {
      inbox = Buffer.concat([inbox, data])
      if (stage === 0 && inbox.subarray(0, 4).equals(NOISE_WA_HEADER)) inbox = inbox.subarray(4)
      while (inbox.length >= 3 && inbox.length >= 3 + inbox.readUIntBE(0, 3)) {
        const size = inbox.readUIntBE(0, 3)
        const body = inbox.subarray(3, 3 + size)
        inbox = inbox.subarray(3 + size)
        await take(body)
      }
    }

    async function take (body) {
      if (stage === 0) {
        const theirs = proto.HandshakeMessage.decode(body).clientHello.ephemeral
        self.theirs = theirs
        auth(NOISE_WA_HEADER); auth(theirs); auth(eph.public)
        mix(Curve.sharedKey(eph.private, theirs))
        const st = enc(stat.public)
        mix(Curve.sharedKey(stat.private, theirs))
        const payload = enc(certificate(stat))
        frame(Buffer.from(proto.HandshakeMessage.encode({ serverHello: { ephemeral: eph.public, static: st, payload } }).finish()))
        stage = 1
        return
      }
      if (stage === 1) {
        const { clientFinish } = proto.HandshakeMessage.decode(body)
        const noiseKey = dec(clientFinish.static)
        mix(Curve.sharedKey(eph.private, noiseKey))
        const who = proto.ClientPayload.decode(dec(clientFinish.payload))
        const k = hkdf(none, 64, { salt, info: '' })
        toServer = k.subarray(0, 32); toClient = k.subarray(32)
        stage = 2
        self.line = { node, drop: () => ws.terminate() }
        if (self.mode.failure) return node({ tag: 'failure', attrs: { reason: String(self.mode.failure) } })
        if (who.username) {
          self.logins++
          node({ tag: 'success', attrs: { t: String(Math.floor(Date.now() / 1000)), lid: '999:1@lid' } })
        } else {
          node({ tag: 'iq', attrs: { type: 'set', id: 'p1', from: '@s.whatsapp.net' }, content: [{ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-1') }] }] })
        }
        return
      }
      const x = await decodeBinaryNode(aesDecryptGCM(body, toServer, iv(got++), none))
      if (x.tag !== 'iq' || x.attrs.type === 'result') return
      const first = Array.isArray(x.content) ? x.content[0] : null
      if (first?.tag === 'link_code_companion_reg') self.codes.push(first.attrs.jid)
      const content = first?.tag === 'count' ? [{ tag: 'count', attrs: { value: '100' } }] : []
      node({ tag: 'iq', attrs: { type: 'result', id: x.attrs.id, from: '@s.whatsapp.net' }, content })
    }
  }

  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    self.url = `ws://127.0.0.1:${server.address().port}/ws/chat`
    self.kick = code => self.line.node({ tag: 'stream:error', attrs: { code: String(code) } })
    self.stop = () => { for (const c of wss.clients) c.terminate(); server.closeAllConnections(); server.close() }
    resolve(self)
  }))
}
