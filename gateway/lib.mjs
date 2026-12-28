// Pure helpers for the gateway, kept apart from the socket so node:test can check them.
import { timingSafeEqual } from 'node:crypto'
import { getContentType, isPnUser, jidDecode, jidNormalizedUser, normalizeMessageContent } from '@whiskeysockets/baileys'

const UNSUPPORTED = new Set([
  'audioMessage', 'videoMessage', 'ptvMessage', 'stickerMessage',
  'contactMessage', 'contactsArrayMessage', 'locationMessage', 'liveLocationMessage',
])

// One incoming WhatsApp message -> the flat body the backend's /webhooks/gateway takes,
// or null for anything that is not a person writing to us (own messages, groups, status,
// channels, reactions, edits, receipts). `size` is the attachment size, dropped before posting.
export function describe (m) {
  const key = m?.key ?? {}
  const chat = key.remoteJid ?? ''
  if (key.fromMe || !key.id || !chat.endsWith('@s.whatsapp.net') && !chat.endsWith('@lid')) return null

  // WhatsApp may hide the number behind a private id (@lid); the alt jid then carries it.
  const pn = [key.remoteJidAlt, chat].find(j => isPnUser(j))
  const from = pn ? jidDecode(pn).user : jidNormalizedUser(chat)

  const content = normalizeMessageContent(m.message)
  const kind = getContentType(content)
  // When it was sent: a message that waited must not be carried out as if it came now.
  const sent = Number(m.messageTimestamp ?? 0)
  const base = { id: key.id, from, ...(sent > 0 && { sent_at: sent }) }
  if (kind === 'conversation') return { ...base, type: 'text', text: content.conversation }
  if (kind === 'extendedTextMessage') return { ...base, type: 'text', text: content.extendedTextMessage.text ?? '' }
  if (kind === 'imageMessage') {
    const img = content.imageMessage
    return { ...base, type: 'image', caption: img.caption ?? '', mime_type: img.mimetype ?? 'image/jpeg', size: Number(img.fileLength ?? 0) }
  }
  if (kind === 'documentMessage') {
    const doc = content.documentMessage
    return { ...base, type: 'document', filename: doc.fileName ?? '', mime_type: doc.mimetype ?? 'application/octet-stream', size: Number(doc.fileLength ?? 0) }
  }
  if (UNSUPPORTED.has(kind)) return { ...base, type: 'unsupported' }
  return null
}

export function bearerOk (header, token) {
  const given = Buffer.from(String(header ?? ''))
  const want = Buffer.from(`Bearer ${token}`)
  return given.length === want.length && timingSafeEqual(given, want)
}

// Wait before reconnect number `failures` (0 = first) in a row that WhatsApp refused:
// 3 s, doubling, at most 60 s, so a refusal that lasts days is not hammered every 3 s.
export function retryDelay (failures) {
  return Math.min(3000 * 2 ** Math.max(0, failures), 60_000)
}

// A link that held this long was a real one: the next failure starts from a short wait again.
export const STABLE_MS = 60_000

// What to do after a connection closed. `failures` and `logouts` count the ones in a row before it.
// `end` = only a person can bring it back (link the phone again).
export function afterClose ({ status, paired, failures = 0, logouts = 0 }) {
  if (!paired) return { state: 'needs_link', end: true } // the code was not typed in time
  const slow = (first, most) => Math.min(first * 2 ** failures, most)
  switch (status) {
    case 401: // logged out. Asked twice more before the session is given up: it cannot be got back.
      return logouts < 2 ? { state: 'reconnecting', wait: 20_000 } : { state: 'needs_link', end: true }
    case 440: // another program uses the same session; a quick retry would throw each other out for ever
      return { state: 'replaced', wait: slow(30_000, 600_000) }
    case 403: // WhatsApp blocks the number
      return { state: 'blocked', wait: slow(300_000, 3_600_000) }
    case 515: // asked to connect again, right after linking
      return { state: 'reconnecting', wait: 1000 }
    default:
      return { state: 'reconnecting', wait: retryDelay(failures) }
  }
}

// Messages for the backend, one at a time and in the order they came. While the backend is away
// (an update takes a minute or two) they wait here, at most `keepMs` each.
export function createForwarder ({ post, log = console, now = Date.now, sleep, keepMs = 600_000, most = 200 }) {
  const queue = []
  let busy = false

  async function run () {
    if (busy) return
    busy = true
    while (queue.length) {
      const { body, at } = queue[0]
      for (let attempt = 1; ; attempt++) {
        let problem
        try {
          const r = await post(body)
          if (r.ok) break
          problem = `${r.status} ${(await r.text()).slice(0, 300)}`
          if (r.status < 500) { log.error(`Backend refused ${body.id}: ${problem}`); break }
        } catch (e) {
          problem = e.message
        }
        if (now() - at > keepMs) { log.error(`Gave up forwarding ${body.id}: ${problem}`); break }
        log.error(`Backend did not take ${body.id} (try ${attempt}): ${problem}`)
        await sleep(Math.min(2000 * attempt, 30_000))
      }
      queue.shift()
    }
    busy = false
  }

  return {
    push (body) {
      if (queue.length >= most) return log.error(`Too many messages waiting; dropped ${body.id}`)
      queue.push({ body, at: now() })
      run()
    },
    get waiting () { return queue.length }
  }
}

// Live messages, and the ones sent while the gateway was away (WhatsApp hands those over as
// "append" on return). Older than a day is history, not a question waiting for an answer.
export function wanted (type, m, now = Date.now()) {
  if (type === 'notify') return true
  const sent = Number(m?.messageTimestamp ?? 0) * 1000
  return type === 'append' && now - sent < 86_400_000
}

// Digits -> a phone jid; a full jid (e.g. "…@lid") is used as given.
export function toJid (to) {
  return to.includes('@') ? to : `${to.replace(/\D/g, '')}@s.whatsapp.net`
}
