import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'index.mjs')

// Starts the real server against throwaway folders so no real inventory is touched.
async function start(extraArgs) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-inventory-test-'))
  const child = spawn(process.execPath, [entry, '--prod', ...extraArgs], {
    env: {
      ...process.env,
      PORT: '0',
      VENDOR_INVENTORY_DATA_DIR: path.join(base, 'data'),
      VENDOR_INVENTORY_DOCS_DIR: path.join(base, 'docs'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 20000)
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('Backups')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('exit', () => reject(new Error(`Server stopped:\n${output}`)))
  })
  await ready
  const port = Number(/127\.0\.0\.1:(\d+)|:(\d+)\s*\n/.exec(output)?.slice(1).find(Boolean))
  const code = /Access code\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(output)?.[1] ?? null
  const origin = `http://127.0.0.1:${port}`
  return {
    base,
    code,
    origin,
    output: () => output,
    stop: async () => {
      const closed = new Promise((resolve) => child.once('exit', resolve))
      child.kill()
      await closed
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    },
  }
}

const json = { 'Content-Type': 'application/json' }

async function call(server, method, route, { body, headers = {} } = {}) {
  const response = await fetch(`${server.origin}${route}`, {
    method,
    headers: { ...(method === 'GET' ? {} : json), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null }
}

describe('this computer only (default)', () => {
  let server
  before(async () => { server = await start([]) })
  after(() => server.stop())

  test('listens on loopback and does not ask for a code', async () => {
    assert.equal(server.code, null)
    const res = await call(server, 'GET', '/api/sites')
    assert.equal(res.status, 200)
  })

  test('rejects an unknown Host header (DNS rebinding)', async () => {
    // fetch() will not let a script set Host, so use a raw http request.
    const status = await new Promise((resolve, reject) => {
      const url = new URL(server.origin)
      http.get({ host: url.hostname, port: url.port, path: '/api/sites', headers: { Host: 'evil.example:80' } }, (res) => {
        res.resume()
        resolve(res.statusCode)
      }).on('error', reject)
    })
    assert.equal(status, 421)
  })

  test('rejects a cross-site Origin and non-JSON writes', async () => {
    const cross = await call(server, 'POST', '/api/sites', { body: { name: 'A' }, headers: { Origin: 'http://evil.example' } })
    assert.equal(cross.status, 403)
    const text = await fetch(`${server.origin}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"name":"A"}',
    })
    assert.equal(text.status, 415)
  })

  test('sends security headers', async () => {
    const res = await call(server, 'GET', '/api/status')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    assert.equal(res.headers.get('x-powered-by'), null)
  })

  test('destructive routes need a confirmation token, make a backup first, and are logged', async () => {
    const made = await call(server, 'POST', '/api/sites', { body: { name: 'Test site' } })
    assert.equal(made.status, 200)
    const id = made.body.id

    const bare = await call(server, 'DELETE', `/api/sites/${id}`)
    assert.equal(bare.status, 403)
    assert.equal(bare.body.code, 'confirm_required')

    const wrong = await call(server, 'POST', '/api/confirm', { body: { action: 'clear', target: id } })
    const mismatch = await call(server, 'DELETE', `/api/sites/${id}`, { headers: { 'X-Confirm-Token': wrong.body.token } })
    assert.equal(mismatch.status, 403)

    const backups = path.join(server.base, 'data', 'backups')
    assert.equal(fs.existsSync(backups) ? fs.readdirSync(backups).length : 0, 0)

    // A site change must name its site, and a token for one site cannot be used on another.
    const noTarget = await call(server, 'POST', '/api/confirm', { body: { action: 'delete-site' } })
    assert.equal(noTarget.status, 400)
    const other = await call(server, 'POST', '/api/sites', { body: { name: 'Other site' } })
    const otherToken = await call(server, 'POST', '/api/confirm', { body: { action: 'delete-site', target: other.body.id } })
    const crossSite = await call(server, 'DELETE', `/api/sites/${id}`, { headers: { 'X-Confirm-Token': otherToken.body.token } })
    assert.equal(crossSite.status, 403)

    const token = await call(server, 'POST', '/api/confirm', { body: { action: 'delete-site', target: id } })
    const done = await call(server, 'DELETE', `/api/sites/${id}`, { headers: { 'X-Confirm-Token': token.body.token } })
    assert.equal(done.status, 200)

    const names = fs.readdirSync(backups)
    assert.ok(names.some((name) => name.endsWith('-delete-site.db')), 'database backup exists')
    assert.ok(names.some((name) => name.endsWith('-delete-site.xls')), 'Excel backup exists')

    const reuse = await call(server, 'DELETE', `/api/sites/${id}`, { headers: { 'X-Confirm-Token': token.body.token } })
    assert.equal(reuse.status, 403)

    const log = fs.readFileSync(path.join(server.base, 'data', 'audit.log'), 'utf8')
    assert.match(log, /"action":"delete-site"/)
    assert.match(log, new RegExp(`"detail":"site ${id}"`))
  })
})

describe('shared on the network (--lan)', () => {
  let server
  before(async () => { server = await start(['--lan']) })
  after(() => server.stop())

  test('needs the access code for every /api route', async () => {
    assert.ok(server.code, 'a code is printed once at first start')
    const res = await call(server, 'GET', '/api/sites')
    assert.equal(res.status, 401)
    assert.equal(res.body.code, 'login_required')
    const status = await call(server, 'GET', '/api/status')
    assert.equal(status.body.signedIn, false)
  })

  test('stores only a hash of the code', () => {
    const saved = fs.readFileSync(path.join(server.base, 'data', 'access.json'), 'utf8')
    assert.ok(!saved.includes(server.code))
    assert.ok(!saved.includes(server.code.replace('-', '')))
  })

  test('signs in with the right code (cookie or Authorization header)', async () => {
    const res = await fetch(`${server.origin}/api/login`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ code: server.code.toLowerCase() }),
    })
    assert.equal(res.status, 200)
    const cookie = res.headers.get('set-cookie')
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Strict/)
    const { token } = await res.json()

    const viaCookie = await call(server, 'GET', '/api/sites', { headers: { Cookie: cookie.split(';')[0] } })
    assert.equal(viaCookie.status, 200)
    const viaHeader = await call(server, 'GET', '/api/sites', { headers: { Authorization: `Bearer ${token}` } })
    assert.equal(viaHeader.status, 200)
  })

  test('locks out after repeated wrong codes', async () => {
    let last
    for (let i = 0; i < 6; i += 1) last = await call(server, 'POST', '/api/login', { body: { code: 'WRONG-CODE0' } })
    assert.equal(last.status, 429)
    const right = await call(server, 'POST', '/api/login', { body: { code: server.code } })
    assert.equal(right.status, 429)
  })
})

describe('confirmation tokens are tied to the signed-in session (--lan)', () => {
  let server
  before(async () => { server = await start(['--lan']) })
  after(() => server.stop())

  async function signIn() {
    const res = await fetch(`${server.origin}/api/login`, { method: 'POST', headers: json, body: JSON.stringify({ code: server.code }) })
    assert.equal(res.status, 200)
    return (await res.json()).token
  }

  test('a token handed to one session cannot be used by another session', async () => {
    const a = { Authorization: `Bearer ${await signIn()}` }
    const b = { Authorization: `Bearer ${await signIn()}` }
    const made = await call(server, 'POST', '/api/sites', { body: { name: 'Shared site' }, headers: a })
    assert.equal(made.status, 200)
    const id = made.body.id

    const issued = await call(server, 'POST', '/api/confirm', { body: { action: 'delete-site', target: id }, headers: a })
    assert.equal(issued.status, 200)
    const stolen = await call(server, 'DELETE', `/api/sites/${id}`, { headers: { ...b, 'X-Confirm-Token': issued.body.token } })
    assert.equal(stolen.status, 403)

    const again = await call(server, 'POST', '/api/confirm', { body: { action: 'delete-site', target: id }, headers: a })
    const own = await call(server, 'DELETE', `/api/sites/${id}`, { headers: { ...a, 'X-Confirm-Token': again.body.token } })
    assert.equal(own.status, 200)
  })

  test('prints a plain-HTTP warning when sharing is on', () => {
    assert.match(server.output(), /plain HTTP/)
  })
})
