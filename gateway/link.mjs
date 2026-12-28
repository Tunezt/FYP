// Keeps one WhatsApp link alive. Everything that can come back by itself is retried for ever,
// inside this process: Railway stops restarting a service after 10 crashes. Only when WhatsApp
// itself has ended the link does it stop and wait for a person (state "needs_link").
import { afterClose, STABLE_MS } from './lib.mjs'

const SILENT_MS = 150_000 // WhatsApp is pinged every 30 s, so this long without a byte = a dead line
const OPENING_MS = 90_000 // a connection that is neither let in nor refused by then is stuck
const TURNED_OUT = 8 // let in and logged out at once this often (half an hour): the session is over

export function createLink ({
  loadAuth, repair, setAside, keepGoodCopy, makeSocket, getVersion, number, onMessages,
  log = console, wait = (ms, fn) => setTimeout(fn, ms), now = Date.now
}) {
  const s = { state: 'starting', since: now(), lastConnectedAt: null, lastCode: null, code: null, codeAt: null }
  let sock = null
  let turn = 0 // the current attempt; anything from an older one is ignored
  let startedAt = now()
  let openedAt = null
  let heardAt = null
  let failures = 0
  let logouts = 0
  let turnedOut = 0 // logged out right after being let in, since the link last held a minute
  let paired = false
  let timer = null
  let stopped = false

  function set (state) {
    if (s.state === state) return
    s.state = state
    s.since = now()
  }

  function held () {
    if (!openedAt || now() - openedAt < STABLE_MS) return false
    failures = turnedOut = 0
    return true
  }

  function drop () {
    const old = sock
    turn++
    sock = null
    openedAt = null
    clearTimeout(timer)
    timer = null
    s.code = s.codeAt = null
    // Baileys waits for the far side to say goodbye; nobody here waits for that.
    if (old) Promise.resolve().then(() => old.end(undefined)).catch(() => {})
  }

  function again (ms) {
    clearTimeout(timer)
    timer = wait(ms, () => { timer = null; connect() })
  }

  async function connect ({ askCode = false } = {}) {
    if (stopped) return
    drop()
    const mine = turn
    startedAt = now()
    try {
      const saved = await repair()
      if (saved === 'restored') log.error('The saved session was unreadable; restored the last good copy.')
      if (saved === 'unreadable') log.error(`The saved session could not be read and there is no good copy. It is kept in ${await setAside()}; the phone must be linked again.`)
      let auth = await loadAuth()
      paired = !!(auth.state.creds.account || auth.state.creds.registered)
      if (!paired) {
        set('needs_link')
        if (!askCode) return
        await setAside() // a code that was asked and never typed leaves a half session behind
        auth = await loadAuth()
      }
      const version = await getVersion()
      if (mine !== turn || stopped) return
      const me = sock = makeSocket({ auth: auth.state, version })
      startedAt = heardAt = now()
      me.ws?.on?.('message', () => { if (mine === turn) heardAt = now() })
      // Baileys hears an HTTP refusal (503 and the like) and does nothing with it: no error, no close,
      // a connection that hangs for ever. No status is passed on: an HTTP 401 is not a logout.
      me.ws?.on?.('unexpected-response', (_, res) => {
        log.error(`WhatsApp refused the connection: HTTP ${res?.statusCode}`)
        me.end(new Error('refused'))
      })
      me.ev.on('creds.update', () => {
        if (mine === turn) auth.saveCreds().catch(e => log.error('Could not save the session:', e.message))
      })
      me.ev.on('messages.upsert', up => { if (mine === turn) onMessages(up, me) })
      me.ev.on('connection.update', u => { if (mine === turn) onUpdate(u, me, mine, auth) })
    } catch (e) {
      if (mine !== turn) return
      log.error('Could not start a connection:', e.message)
      if (paired) set('reconnecting')
      if (paired || s.state === 'starting') again(afterClose({ failures: failures++, paired: true }).wait)
    }
  }

  async function onUpdate ({ connection, lastDisconnect, qr }, me, mine, auth) {
    if (qr && !paired && !s.code) {
      s.code = '…' // one request per connection
      try {
        const code = await me.requestPairingCode(number)
        if (mine !== turn) return
        s.code = `${code.slice(0, 4)}-${code.slice(4)}`
        s.codeAt = now()
        log.log(`PAIRING CODE for ${number}: ${s.code}`)
        log.log('On that phone: WhatsApp > Linked devices > Link a device > Link with phone number instead > type the code.')
      } catch (e) {
        if (mine === turn) s.code = null
        log.error('Could not get a pairing code:', e.message)
      }
    }
    if (connection === 'open') {
      openedAt = s.lastConnectedAt = heardAt = now()
      paired = true
      logouts = 0
      s.lastCode = s.code = s.codeAt = null
      set('connected')
      log.log(`WhatsApp connected as ${me.user?.id}`)
      keepGoodCopy().catch(e => log.error('Could not copy the session:', e.message))
    }
    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode ?? null
      s.lastCode = status
      paired = paired || !!(auth.state.creds.account || auth.state.creds.registered) // a code was just typed
      if (!held() && openedAt && status === 401 && ++turnedOut >= TURNED_OUT) logouts = Infinity
      const next = afterClose({ status, paired, failures: failures++, logouts: status === 401 ? logouts++ : logouts })
      if (status === 401 && turnedOut) next.wait = Math.min(20_000 * 2 ** (turnedOut - 1), 600_000)
      drop()
      set(next.state)
      if (!next.end) {
        log.log(`Connection closed (${status ?? 'no code'}), reconnecting in ${next.wait / 1000} s.`)
        return again(next.wait)
      }
      if (!paired) return log.error('The pairing code was not used. Ask for a new one in the dashboard, or restart this service.')
      log.error('WhatsApp ended this link (logged out). The old session is set aside; the phone must be linked again.')
      failures = logouts = turnedOut = 0
      paired = false
      await setAside().catch(e => log.error('Could not set the session aside:', e.message))
      connect({ askCode: true })
    }
  }

  return {
    get socket () { return s.state === 'connected' ? sock : null },
    start: () => connect({ askCode: true }),
    // One look at the clock, called every 30 s: a line that died without a word is replaced.
    check () {
      if (stopped || timer) return
      const dead = openedAt ? now() - heardAt > SILENT_MS : paired && now() - startedAt > OPENING_MS
      if (!dead) return
      log.error(openedAt ? 'No sign of life from WhatsApp; connecting again.' : 'The connection attempt is stuck; trying again.')
      held()
      drop()
      set('reconnecting')
      again(afterClose({ paired: true, failures: failures++ }).wait)
    },
    // A person is holding the bot's phone and wants a code. `force` gives up a session that still
    // exists on disk but that WhatsApp no longer accepts.
    async pair ({ force = false } = {}) {
      if (s.state === 'connected') return { error: 'connected' }
      if (paired && !force) return { error: 'still_linked' }
      if (s.codeAt && now() - s.codeAt < 100_000) return { ok: true }
      if (paired) { drop(); await setAside(); paired = false }
      failures = logouts = turnedOut = 0
      await connect({ askCode: true })
      return { ok: true }
    },
    status: () => ({
      connected: s.state === 'connected',
      state: s.state,
      since: new Date(s.since).toISOString(),
      last_connected_at: s.lastConnectedAt && new Date(s.lastConnectedAt).toISOString(),
      last_code: s.lastCode,
      attempts: failures,
      pairing_code: s.codeAt ? s.code : null,
      pairing_code_at: s.codeAt && new Date(s.codeAt).toISOString()
    }),
    stop () { stopped = true; drop() }
  }
}
