import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SESSION_MS = 12 * 60 * 60 * 1000
const CONFIRM_MS = 2 * 60 * 1000
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const COOKIE = 'vi_session'
const REQUESTS_PER_MINUTE = 600
const LOGIN_FAILS = 5
const LOGIN_LOCK_MS = 15 * 60 * 1000
export const CONFIRM_ACTIONS = ['import', 'delete-site', 'clear', 'remove']

export function makeCode() {
  let text = ''
  for (let i = 0; i < 10; i += 1) text += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
  return `${text.slice(0, 5)}-${text.slice(5)}`
}

function normalize(code) {
  return String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function hashCode(code, salt) {
  return crypto.scryptSync(normalize(code), salt, 32)
}

// The access code is shown once and only a salted hash is kept on disk.
export function loadAccess(dataDir, { reset = false } = {}) {
  const file = path.join(dataDir, 'access.json')
  if (!reset && fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (typeof saved.salt === 'string' && typeof saved.hash === 'string') {
        return { salt: Buffer.from(saved.salt, 'hex'), hash: Buffer.from(saved.hash, 'hex'), code: null }
      }
    } catch {
      // A damaged file is replaced with a new code below.
    }
  }
  const code = makeCode()
  const salt = crypto.randomBytes(16)
  const hash = hashCode(code, salt)
  fs.writeFileSync(file, JSON.stringify({ salt: salt.toString('hex'), hash: hash.toString('hex') }), { mode: 0o600 })
  return { salt, hash, code }
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim()
  }
  return out
}

export function createSecurity({ dataDir, lan, access, getPort }) {
  const sessions = new Map()
  const confirms = new Map()
  const hits = new Map()
  const failures = new Map()
  const auditFile = path.join(dataDir, 'audit.log')
  let hostCache = { at: 0, set: new Set() }

  function clientIp(req) {
    return req.socket.remoteAddress ?? 'unknown'
  }

  function audit(entry) {
    try {
      fs.appendFileSync(auditFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
    } catch (err) {
      console.error('The audit log was not written.')
      console.error(err)
    }
  }

  function allowedHosts() {
    const now = Date.now()
    if (now - hostCache.at < 5000 && hostCache.set.size > 0) return hostCache.set
    const names = ['localhost', '127.0.0.1', '[::1]']
    if (lan) {
      names.push(os.hostname().toLowerCase())
      for (const entries of Object.values(os.networkInterfaces())) {
        for (const entry of entries ?? []) {
          if (entry.family === 4 || entry.family === 'IPv4') names.push(entry.address)
        }
      }
    }
    hostCache = { at: now, set: new Set(names.map((name) => `${name}:${getPort()}`)) }
    return hostCache.set
  }

  function headers(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()')
    if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store')
    next()
  }

  function contentPolicy({ strict, inlineScript }) {
    const script = inlineScript ? "'self' 'unsafe-inline'" : strict ? "'self'" : "'self' 'unsafe-inline'"
    return [
      "default-src 'self'",
      `script-src ${script}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      strict ? "connect-src 'self'" : "connect-src 'self' ws: wss:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  }

  function hostGuard(req, res, next) {
    const host = String(req.headers.host ?? '').toLowerCase()
    if (!allowedHosts().has(host)) {
      res.status(421).json({ error: 'This address is not allowed. Open the app from the address shown on the computer running it.' })
      return
    }
    next()
  }

  function rateLimit(req, res, next) {
    const ip = clientIp(req)
    const now = Date.now()
    let entry = hits.get(ip)
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + 60000 }
      hits.set(ip, entry)
    }
    entry.count += 1
    if (hits.size > 5000) for (const [key, value] of hits) if (value.reset <= now) hits.delete(key)
    if (entry.count > REQUESTS_PER_MINUTE) {
      res.status(429).json({ error: 'Too many requests. Wait a minute and try again.' })
      return
    }
    next()
  }

  function requestGuard(req, res, next) {
    if (!req.path.startsWith('/api')) {
      next()
      return
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      res.status(403).json({ error: 'That request came from another website.' })
      return
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin
      if (origin && origin !== `http://${req.headers.host}`) {
        res.status(403).json({ error: 'That request came from another website.' })
        return
      }
      const type = String(req.headers['content-type'] ?? '').toLowerCase()
      if (!type.startsWith('application/json')) {
        res.status(415).json({ error: 'The request must be JSON.' })
        return
      }
    }
    next()
  }

  function sessionToken(req) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))
    return bearer?.[1] ?? parseCookies(req.headers.cookie)[COOKIE] ?? ''
  }

  function isSignedIn(req) {
    const token = sessionToken(req)
    const session = token ? sessions.get(token) : null
    if (!session) return false
    if (session.expires <= Date.now()) {
      sessions.delete(token)
      return false
    }
    return true
  }

  function requireSignIn(req, res, next) {
    if (!lan || !req.path.startsWith('/api') || req.path === '/api/login' || req.path === '/api/status') {
      next()
      return
    }
    if (isSignedIn(req)) {
      next()
      return
    }
    res.status(401).json({ error: 'Enter the access code to open the inventory.', code: 'login_required' })
  }

  function login(req, res) {
    const ip = clientIp(req)
    const now = Date.now()
    const failed = failures.get(ip)
    if (failed && failed.until > now) {
      res.status(429).json({ error: 'Too many wrong codes. Wait 15 minutes and try again.' })
      return
    }
    const given = hashCode(req.body?.code, access.salt)
    if (!crypto.timingSafeEqual(given, access.hash)) {
      const count = (failed && failed.until === 0 ? failed.count : 0) + 1
      failures.set(ip, { count, until: count >= LOGIN_FAILS ? now + LOGIN_LOCK_MS : 0 })
      audit({ action: 'login-failed', ip })
      res.status(401).json({ error: 'That code is not right.', code: 'bad_code' })
      return
    }
    failures.delete(ip)
    const token = crypto.randomBytes(32).toString('hex')
    sessions.set(token, { expires: now + SESSION_MS })
    for (const [key, value] of sessions) if (value.expires <= now) sessions.delete(key)
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`)
    audit({ action: 'login', ip })
    res.json({ token })
  }

  function status(req, res) {
    res.json({ lan, signedIn: !lan || isSignedIn(req) })
  }

  // A confirmation is tied to the browser session that asked for it (hashed, never stored in clear)
  // and, for site changes, to the site it was asked for.
  function sessionKey(req) {
    if (!lan) return 'local'
    return crypto.createHash('sha256').update(sessionToken(req)).digest('hex')
  }

  function cleanTarget(value) {
    const id = Number(value)
    return Number.isInteger(id) && id > 0 ? String(id) : null
  }

  function issueConfirm(req, res) {
    const action = req.body?.action
    if (!CONFIRM_ACTIONS.includes(action)) {
      res.status(400).json({ error: 'Unknown action.' })
      return
    }
    let target = null
    if (action !== 'import') {
      target = cleanTarget(req.body?.target)
      if (target == null) {
        res.status(400).json({ error: 'That change needs to be confirmed again. Try it again.' })
        return
      }
    }
    const now = Date.now()
    for (const [key, value] of confirms) if (value.expires <= now) confirms.delete(key)
    const token = crypto.randomBytes(24).toString('hex')
    confirms.set(token, { action, target, session: sessionKey(req), expires: now + CONFIRM_MS })
    res.json({ token })
  }

  function consumeConfirm(req, action, target) {
    const token = String(req.headers['x-confirm-token'] ?? '')
    const saved = confirms.get(token)
    if (!saved) return false
    confirms.delete(token)
    if (saved.action !== action || saved.expires <= Date.now()) return false
    if (saved.session !== sessionKey(req)) return false
    if (action !== 'import' && saved.target !== cleanTarget(target)) return false
    return true
  }

  return {
    audit,
    clientIp,
    consumeConfirm,
    contentPolicy,
    headers,
    hostGuard,
    issueConfirm,
    login,
    rateLimit,
    requestGuard,
    requireSignIn,
    status,
  }
}
