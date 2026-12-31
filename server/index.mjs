import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createSecurity, loadAccess } from './security.mjs'
import {
  HttpError,
  backupBeforeChange,
  backupDir,
  createSite,
  dataDir,
  dbPath,
  listSites,
  listVendors,
  clearInventory,
  deleteSite,
  exportData,
  importData,
  jsonPath,
  saveDataFiles,
  sheetPath,
  renameSite,
  inventoryCsv,
  removeInventory,
  report,
  reportCsv,
  scan,
  setTicket,
  siteView,
  undo,
  updateItem,
} from './db.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const build = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version
const buildName = `Vendor Inventory v${build}`
const prod = process.argv.includes('--prod')
// 8787 is Readarr's port; this app uses 8788 unless PORT says otherwise.
const requestedPort = process.env.PORT == null || process.env.PORT === '' ? 8788 : Number(process.env.PORT)
const lan = process.argv.includes('--lan')
let port = requestedPort
const access = lan ? loadAccess(dataDir, { reset: process.argv.includes('--new-code') }) : null
const security = createSecurity({ dataDir, lan, access, getPort: () => port })

// Backs up, checks the one-time confirmation, and writes the audit entry for changes that remove or replace data.
function destructive(action, detail, target = () => undefined) {
  return (req, res, next) => {
    if (!security.consumeConfirm(req, action, target(req))) {
      res.status(403).json({ error: 'That change needs to be confirmed again. Try it again.', code: 'confirm_required' })
      return
    }
    let backup
    try {
      backup = backupBeforeChange(action)
    } catch (err) {
      console.error(err)
      security.audit({ action, ip: security.clientIp(req), detail: detail(req), status: 500, backup: null })
      res.status(500).json({ error: 'A backup could not be made, so nothing was changed.' })
      return
    }
    res.on('finish', () => {
      security.audit({ action, ip: security.clientIp(req), detail: detail(req), status: res.statusCode, backup: path.basename(backup) })
    })
    next()
  }
}

function send(handler, options = {}) {
  return (req, res) => {
    try {
      const result = handler(req, res)
      if (options.persist) {
        try {
          saveDataFiles()
        } catch (err) {
          console.error('The Excel copy was not updated.')
          console.error(err)
        }
      }
      if (!res.headersSent) res.json(result ?? null)
    } catch (err) {
      if (err instanceof HttpError) {
        const payload = { error: err.message, ...err.extra }
        if (err.code) payload.code = err.code
        res.status(err.status).json(payload)
        return
      }
      console.error(err)
      res.status(500).json({ error: 'Something went wrong. The scan was not saved.' })
    }
  }
}

function scopeQuery(req) {
  const siteId = req.query.siteId
  return {
    siteId: siteId == null || siteId === '' ? null : siteId,
    sort: req.query.sort,
  }
}

function monthQuery(req) {
  return {
    month: req.query.month,
    ...scopeQuery(req),
  }
}

const app = express()
app.disable('x-powered-by')
app.use(security.headers)
app.use(security.hostGuard)
app.use(security.rateLimit)
app.use(security.requestGuard)
app.use((req, res, next) => {
  const portable = req.path.startsWith('/vendor-inventory-v')
  res.setHeader('Content-Security-Policy', security.contentPolicy({ strict: prod, inlineScript: portable }))
  next()
})
app.use(security.requireSignIn)
app.use(express.json({ limit: '4mb' }))

app.get('/api/status', security.status)
app.post('/api/login', security.login)
app.post('/api/confirm', security.issueConfirm)

app.get('/api/share', send(() => ({ urls: lan ? shareUrls(port).filter((url) => !url.includes('127.0.0.1')) : [] })))

app.get('/api/sites', send(() => listSites()))

app.get('/api/vendors', send(() => listVendors()))

app.get('/api/data-file', send(() => ({ folder: path.dirname(sheetPath), json: jsonPath, sheet: sheetPath })))

app.post('/api/sites', send((req) => createSite(req.body?.name), { persist: true }))

app.patch('/api/sites/:id', send((req) => renameSite(req.params.id, req.body?.name), { persist: true }))

app.delete(
  '/api/sites/:id',
  destructive('delete-site', (req) => `site ${req.params.id}`, (req) => req.params.id),
  send((req) => deleteSite(req.params.id), { persist: true }),
)

app.post(
  '/api/sites/:id/clear',
  destructive('clear', (req) => `site ${req.params.id}`, (req) => req.params.id),
  send((req) => clearInventory(req.params.id), { persist: true }),
)

app.post(
  '/api/inventory/remove',
  destructive('remove', (req) => `site ${req.body?.siteId}, ${Array.isArray(req.body?.itemIds) ? req.body.itemIds.length : 0} items`, (req) => req.body?.siteId),
  send((req) => removeInventory(req.body?.siteId, req.body?.itemIds), { persist: true }),
)

app.get('/api/export', send((_req, res) => {
  const data = exportData()
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${buildName}.json"`)
  res.send(`${JSON.stringify(data, null, 2)}\n`)
}))

app.post(
  '/api/import',
  destructive('import', () => 'replace all inventory'),
  send((req) => importData(req.body), { persist: true }),
)

app.get('/api/site-view', send((req) => siteView(req.query.siteId)))

app.post('/api/scan', send((req) => scan(req.body ?? {}), { persist: true }))

app.post('/api/undo', send((req) => undo(req.body?.movementId), { persist: true }))

app.patch('/api/movements/:id', send((req) => setTicket(req.params.id, req.body?.ticket), { persist: true }))

app.patch('/api/items/:id', send((req) => updateItem(req.params.id, req.body ?? {}), { persist: true }))

const portableName = `${buildName}.html`
const portablePath = path.join(root, portableName)

function sendPortableApp(_req, res) {
  if (!existsSync(portablePath)) {
    res.status(404).type('text/plain').send(`The app file ${portableName} is not in the project folder.`)
    return
  }
  res.setHeader('Content-Disposition', `inline; filename="${portableName}"`)
  res.sendFile(portablePath)
}

app.get(`/vendor-inventory-v${build}.html`, sendPortableApp)
app.get('/vendor-inventory-v1.html', sendPortableApp)

app.get('/api/inventory.csv', send((req, res) => {
  const data = inventoryCsv(scopeQuery(req))
  const slug = data.siteName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site'
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="vendor-inventory-v1-${slug}.csv"`)
  res.send(data.csv)
}))

app.get('/api/report', send((req) => report(monthQuery(req))))

app.get('/api/report.csv', send((req, res) => {
  const query = monthQuery(req)
  const csv = reportCsv(query)
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="vendor-inventory-v1-${query.month}.csv"`)
  res.send(csv)
}))

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

app.use((err, req, res, next) => {
  if (res.headersSent) {
    next(err)
    return
  }
  if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
    res.status(err.status ?? 400).json({ error: 'The request could not be read.' })
    return
  }
  console.error(err)
  res.status(500).json({ error: 'Something went wrong.' })
})

if (prod) {
  const dist = path.join(root, 'dist')
  app.use(express.static(dist))
  app.get('*', (_req, res) => {
    res.sendFile(path.join(dist, 'index.html'))
  })
} else {
  const { createServer } = await import('vite')
  const vite = await createServer({
    root,
    server: { middlewareMode: true },
    appType: 'spa',
  })
  app.use(vite.middlewares)
}

function shareUrls(listenPort) {
  const urls = [`http://127.0.0.1:${listenPort}`]
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|WSL|Virtual|Loopback|Bluetooth|OpenVPN|Surfshark|Hyper-V/i.test(name)) continue
    for (const entry of entries ?? []) {
      const ipv4 = entry.family === 4 || entry.family === 'IPv4'
      if (!ipv4 || entry.internal) continue
      if (entry.address.startsWith('169.254.')) continue
      urls.push(`http://${entry.address}:${listenPort}`)
    }
  }
  return urls
}

// Only this computer can open the app unless it is started with --lan.
const server = app.listen(requestedPort, lan ? '0.0.0.0' : '127.0.0.1', () => {
  port = server.address().port
  console.log(buildName)
  if (lan) {
    for (const url of shareUrls(port)) console.log(`  ${url}`)
    console.log('WARNING: sharing uses plain HTTP. The access code and sign-in travel unencrypted,')
    console.log('         so use this only on a Wi-Fi network you trust, and never forward this port to the internet.')
    if (access.code) {
      console.log(`Access code            ${access.code}`)
      console.log('                       Write it down. It is shown only this once. Start with --new-code to make a new one.')
    } else {
      console.log('Access code            already set (start with --new-code to make a new one)')
    }
  } else {
    console.log(`  http://127.0.0.1:${port}`)
    console.log('Only this computer can open the app. Start with "npm run lan" to let others open it.')
  }
  console.log(`Database               ${dbPath}`)
  console.log(`Excel copy             ${sheetPath}`)
  console.log(`Backups                ${backupDir}`)
})

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use.`)
    process.exit(1)
  }
  throw err
})
