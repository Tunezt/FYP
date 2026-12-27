// The saved WhatsApp session on disk. Losing it means somebody must link the bot's phone again,
// so: it is written whole or not at all, a copy of the last one that worked is kept beside it,
// and a session WhatsApp has ended is moved aside instead of deleted.
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BufferJSON } from '@whiskeysockets/baileys'

const CREDS = 'creds.json'
const GOOD = 'creds.good.json'

const read = async file => {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}
const readable = async file => !!(await read(file))?.noiseKey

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

// 'ok' | 'restored' | 'none'
export async function repairCreds (dir) {
  await written()
  if (await readable(join(dir, CREDS))) return 'ok'
  if (!await readable(join(dir, GOOD))) return 'none'
  await copyFile(join(dir, GOOD), join(dir, CREDS))
  return 'restored'
}

export async function setAside (dir) {
  await written()
  // Only a session that was once linked is worth keeping, never a half one from an unused code.
  if (!(await read(join(dir, CREDS)))?.account) return rm(dir, { recursive: true, force: true })
  const old = dir.replace(/[\\/]+$/, '') + '.old'
  await rm(old, { recursive: true, force: true })
  try {
    await rename(dir, old)
  } catch (e) {
    if (e.code !== 'ENOENT') await rm(dir, { recursive: true, force: true }) // e.g. the folder is itself the mount
  }
}
