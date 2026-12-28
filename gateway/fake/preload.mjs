// Loaded before index.mjs in tests only: trust the fake server, stay off the internet, and make
// waits of 3 s and more twenty times shorter. While the file STOP_WHILE_SAVING exists, the next save of
// the session is slow and the stop of an update arrives in the middle of it (Windows has no SIGTERM to send).
import { existsSync, rmSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { DEFAULT_CONNECTION_CONFIG, WA_CERT_DETAILS } from '@whiskeysockets/baileys'

DEFAULT_CONNECTION_CONFIG.waWebSocketUrl = process.env.WA_URL
WA_CERT_DETAILS.PUBLIC_KEY = Buffer.from(process.env.FAKE_ROOT, 'hex')

const realWrite = fs.writeFile
fs.writeFile = async (file, ...rest) => {
  if (/creds\.json(\.tmp)?$/.test(file) && existsSync(process.env.STOP_WHILE_SAVING)) {
    rmSync(process.env.STOP_WHILE_SAVING)
    process.emit('SIGTERM')
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return realWrite(file, ...rest)
}
syncBuiltinESMExports()

const realFetch = globalThis.fetch
globalThis.fetch = (url, init) => String(url).startsWith('https://web.whatsapp.com/')
  ? Promise.resolve(new Response('"client_revision":1099999999'))
  : realFetch(url, init)

for (const name of ['setTimeout', 'setInterval']) {
  const real = globalThis[name]
  globalThis[name] = (fn, ms, ...rest) => real(fn, ms >= 3000 ? ms / 20 : ms, ...rest)
}
