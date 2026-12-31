
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'

// Use throwaway folders so no real inventory is touched.
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-inventory-db-test-'))
process.env.VENDOR_INVENTORY_DATA_DIR = path.join(base, 'data')
process.env.VENDOR_INVENTORY_DOCS_DIR = path.join(base, 'docs')

const db = await import('./db.mjs')

after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))

function sample(overrides = {}) {
  return {
    app: 'Vendor Inventory',
    sites: [{ id: 1, name: 'Main', createdAt: '2026-12-01T08:00:00' }],
    items: [{ id: 1, barcode: '012345', description: 'Filter', vendor: 'Acme', model: 'F1', unit: 'each', createdAt: '2026-12-01T08:00:00' }],
    movements: [{ id: 1, siteId: 1, itemId: 1, direction: 'in', qty: 3, scannedAt: '2026-12-02T09:30:00', ticket: '' }],
    ...overrides,
  }
}

function dataLines(csv) {
  return csv.replace(/^\uFEFF/, '').trim().split('\r\n').slice(1)
}

describe('CSV export', () => {
  test('neutralizes cells that a spreadsheet would run as a formula', () => {
    // Leading tabs/CRs are already removed when text is saved, but csvText still guards against them.
    const evil = ['=HYPERLINK("http://x")', '+1+1', '-2+3', '@SUM(A1)']
    db.importData(sample({
      sites: [{ id: 1, name: '=1+1' }],
      items: evil.map((text, i) => ({ id: i + 1, barcode: 'B' + i, description: text, vendor: '@vendor', model: '-model', unit: 'each' })),
      movements: evil.map((_, i) => ({ id: i + 1, siteId: 1, itemId: i + 1, direction: 'in', qty: 1, scannedAt: '2026-12-02T09:30:00' })),
    }))
    for (const csv of [db.inventoryCsv({}).csv, db.reportCsv({ month: '2026-12' })]) {
      const lines = dataLines(csv)
      assert.equal(lines.length, evil.length)
      for (const line of lines) {
        assert.ok(line.startsWith('"\'=1+1"'), 'site not neutralized: ' + line)
        assert.ok(line.includes('"\'@vendor"'), 'vendor not neutralized: ' + line)
        assert.ok(line.includes('"\'-model"'), 'model not neutralized: ' + line)
      }
      // description is the last text cell; check each dangerous value is quoted with a leading apostrophe
      for (const text of evil) {
        const escaped = text.replaceAll('"', '""')
        assert.ok(csv.includes('"\'' + escaped + '"'), 'description not neutralized: ' + JSON.stringify(text))
      }
      assert.ok(!/(^|,)"[=+\-@\t\r]/.test(csv.replace(/"=""[^"]*"""/g, '')), 'no text cell starts with a formula character')
    }
  })

  test('leaves ordinary text alone and keeps barcodes as text', () => {
    db.importData(sample())
    const csv = db.inventoryCsv({}).csv
    assert.match(csv, /"Main","Acme","F1","=""012345""","Filter",3/)
  })

  test('negative on-hand counts stay numbers', () => {
    db.importData(sample({
      movements: [
        { id: 1, siteId: 1, itemId: 1, direction: 'in', qty: 1, scannedAt: '2026-12-02T09:30:00' },
        { id: 2, siteId: 1, itemId: 1, direction: 'out', qty: 3, scannedAt: '2026-12-03T09:30:00' },
      ],
    }))
    assert.match(db.inventoryCsv({}).csv, /"Filter",-2/)
  })
})

describe('import limits', () => {
  test('round-trips a normal export', () => {
    db.importData(sample())
    const exported = db.exportData()
    const result = db.importData(exported)
    assert.deepEqual(result, { sites: 1, items: 1, movements: 1 })
  })

  test('rejects too many rows', () => {
    const sites = Array.from({ length: db.IMPORT_LIMITS.sites + 1 }, (_, i) => ({ id: i + 1, name: 'Site ' + i }))
    assert.throws(() => db.importData(sample({ sites })), /too big/)
    const movements = Array.from({ length: db.IMPORT_LIMITS.movements + 1 }, (_, i) => ({ id: i + 1, siteId: 1, itemId: 1, direction: 'in', qty: 1, scannedAt: '2026-12-02T09:30:00' }))
    assert.throws(() => db.importData(sample({ movements })), /too big/)
  })

  test('rejects absurd quantities and ids', () => {
    const big = sample()
    big.movements[0].qty = db.IMPORT_LIMITS.qty + 1
    assert.throws(() => db.importData(big), /scan that cannot be read/)
    const huge = sample()
    huge.movements[0].qty = 1e300
    assert.throws(() => db.importData(huge), /scan that cannot be read/)
    const badId = sample()
    badId.sites[0].id = 1e20
    assert.throws(() => db.importData(badId), /site that cannot be read/)
  })

  test('rejects timestamps that are not real dates', () => {
    for (const stamp of ['2026-13-02T09:30:00', '2026-02-30T09:30:00', '2026-12-02T25:00:00', '2026-12-02T09:30:00 OR 1=1', '2026-12-02 09:30:00']) {
      const bad = sample()
      bad.movements[0].scannedAt = stamp
      assert.throws(() => db.importData(bad), /scan that cannot be read/, stamp)
    }
    const badSite = sample()
    badSite.sites[0].createdAt = 'yesterday'
    assert.throws(() => db.importData(badSite), /site that cannot be read/)
  })

  test('a rejected import leaves the inventory unchanged', () => {
    db.importData(sample())
    const bad = sample({ sites: [{ id: 1, name: 'Replaced' }] })
    bad.movements[0].qty = -5
    assert.throws(() => db.importData(bad))
    assert.equal(db.exportData().sites[0].name, 'Main')
  })
})
