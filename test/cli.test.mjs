import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APPS, parseArgs, rpcResult, toolArguments } from '../bin/lots.mjs'

const bin = new URL('../bin/lots.mjs', import.meta.url).pathname
const run = (args, env = {}) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: { ...process.env, LOTS_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'lots-')), LOTS_API_KEY: '', ...env } })

test('flags become tool arguments: kebab to snake, numbers, booleans, JSON', () => {
  const { positional, flags } = parseArgs(['invoice', 'list_documents', '--business-id', 'abc', '--limit', '5', '--paid=false', '--json', '{"q":"x"}', '--confirm'])
  assert.deepEqual(positional, ['invoice', 'list_documents'])
  assert.deepEqual(toolArguments(flags), { q: 'x', business_id: 'abc', limit: 5, paid: false })
})

test('ids with leading zeros stay text', () => {
  assert.deepEqual(toolArguments({ number: '007' }), { number: '007' })
})

test('reads JSON and event-stream answers', () => {
  assert.deepEqual(rpcResult('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}').result, { ok: true })
  assert.deepEqual(rpcResult('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":1}}\n\n').result, { ok: 1 })
})

test('every app has an API host', () => {
  for (const a of Object.values(APPS)) assert.match(a.domain, /^api\./)
})

test('usage errors and not-signed-in have their own exit codes', () => {
  assert.equal(run(['nope', 'x']).status, 2)
  const r = run(['invoice', 'list_businesses'])
  assert.equal(r.status, 4)
  assert.match(r.stderr, /Not signed in to LotsInvoice/)
  assert.equal(run(['apps']).status, 0)
  assert.match(run(['init', 'invoice']).stdout, /claude mcp add --transport http lotsinvoice https:\/\/api.lotsinvoice.com\/mcp/)
})

test('LotsStore uses the gateway key lotsstore and still reads a 0.1.0 sign-in saved as lotscommerce', async () => {
  assert.equal(APPS.store.key, 'lotsstore')
  assert.match(run(['init', 'store']).stdout, /claude mcp add --transport http lotsstore https:\/\/api.lotsstore.app\/mcp/)
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'lots-'))
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ lotscommerce: { type: 'key', key: 'k', saved_at: 'then' } }))
  const r = spawnSync(process.execPath, [bin, 'whoami'], { encoding: 'utf8', env: { ...process.env, LOTS_CONFIG_DIR: dir, LOTS_API_KEY: '' } })
  assert.match(r.stdout, /LotsStore/)
})
