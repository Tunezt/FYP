// The saved WhatsApp session on disk. Losing it means somebody must link the bot's phone again,
// so: it is written whole or not at all, a copy of the last one that worked is kept beside it,
// and a session that WhatsApp has ended, or that cannot be read, is moved aside and never deleted.
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BufferJSON } from '@whiskeysockets/baileys'

const CREDS = 'creds.json'
const GOOD = 'creds.good.json'

// null = not there, or damaged. A disk that gives an error says nothing about the file: that is thrown.
const read = async file => {
  const text = await readFile(file, 'utf8').catch(e => { if (e.code !== 'ENOENT') throw e })
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
const readable = async file => !!(await read(file))?.noiseKey
// What belongs to the current session; `old…` holds earlier ones when the folder itself cannot be moved.
const files = async dir => (await readdir(dir).catch(() => [])).filter(n => !/^(old(-\d+)?|lost\+found)$/.test(n))

let writing = Promise.resolve()

// Baileys writes creds.json in place: a stop halfway leaves half a file, which it then reads as
// "no session" and starts an empty one. Here the new file replaces the old one in a single step.
export function writeCreds (dir, creds) {
  const text = JSON.stringify(creds, BufferJSON.replacer)
  writing = writing.catch(() => {}).then(async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, CREDS + '.tmp'), text)
    await rename(join(dir, CREDS + '.tmp'), join(dir, CREDS))
  })
  return writing
}

export const written = () => writing.catch(() => {})

// Called once WhatsApp has let this session in.
export async function keepGoodCopy (dir) {
  await written()
  if (await readable(join(dir, CREDS))) await copyFile(join(dir, CREDS), join(dir, GOOD))
}

// 'ok' | 'restored' | 'none' (never linked) | 'unreadable' (something is there, and no good copy)
export async function repairCreds (dir) {
  await written()
  if (await readable(join(dir, CREDS))) return 'ok'
  if (!await readable(join(dir, GOOD))) return (await files(dir)).length ? 'unreadable' : 'none'
  await copyFile(join(dir, GOOD), join(dir, CREDS))
  return 'restored'
}

async function free (path) {
  for (let n = 1; ; n++) {
    const name = n === 1 ? path : `${path}-${n}`
    if (!await stat(name).catch(() => null)) return name
  }
}

// Returns where the session is now, or null when there was nothing worth keeping.
export async function setAside (dir, move = rename) {
  await written()
  const names = await files(dir)
  if (!names.length) return null
  const creds = await read(join(dir, CREDS)).catch(() => null)
  if (creds?.noiseKey && !creds.account && !creds.registered) {
    for (const n of names) await rm(join(dir, n), { recursive: true, force: true }) // a code nobody typed: never linked
    return null
  }
  try {
    const old = await free(dir.replace(/[\\/]+$/, '') + '.old')
    await move(dir, old)
    return old
  } catch { // e.g. the folder is itself the mount
    const old = await free(join(dir, 'old'))
    await mkdir(old)
    for (const n of names) await rename(join(dir, n), join(old, n))
    return old
  }
}
