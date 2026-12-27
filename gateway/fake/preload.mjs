// Loaded before index.mjs in tests only: trust the fake server, stay off the internet, and make
// waits of 3 s and more twenty times shorter.
import { DEFAULT_CONNECTION_CONFIG, WA_CERT_DETAILS } from '@whiskeysockets/baileys'

DEFAULT_CONNECTION_CONFIG.waWebSocketUrl = process.env.WA_URL
WA_CERT_DETAILS.PUBLIC_KEY = Buffer.from(process.env.FAKE_ROOT, 'hex')

const realFetch = globalThis.fetch
globalThis.fetch = (url, init) => String(url).startsWith('https://web.whatsapp.com/')
  ? Promise.resolve(new Response('"client_revision":1099999999'))
  : realFetch(url, init)

for (const name of ['setTimeout', 'setInterval']) {
  const real = globalThis[name]
  globalThis[name] = (fn, ms, ...rest) => real(fn, ms >= 3000 ? ms / 20 : ms, ...rest)
}
