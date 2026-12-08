#!/usr/bin/env node
/**
 * lots: one command line for every LotsTech app (task 85a4d04a, founder decisions 29 Nov 2026).
 *
 * It is a thin client of the LotsTech API gateway: every command is an MCP call (tools/list, tools/call) to
 * https://api.<app>/mcp, so the commands always match what the app offers and what this sign-in may do.
 * Sign-in always happens in the browser (OAuth with PKCE, the app's own approval screen, where the person can
 * also choose an agent seat); scripts can use a key instead (LOTS_API_KEY, or `lots login <app> --key`).
 * Built for agents: JSON output, stable exit codes, and --confirm before anything that sends, moves money or deletes.
 * No dependencies; Node 18 or later.
 */
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const VERSION = '0.1.1'
export const APPS = {
  invoice: { key: 'lotsinvoice', name: 'LotsInvoice', domain: 'api.lotsinvoice.com' },
  crm: { key: 'lotscrm', name: 'LotsCRM', domain: 'api.lotscrm.com' },
  social: { key: 'lotssocial', name: 'LotsSocial', domain: 'api.lots.social' },
  blog: { key: 'lotsblog', name: 'LotsBlog', domain: 'api.lots.blog' },
  link: { key: 'lotslink', name: 'LotsLink', domain: 'api.lots.link' },
  mail: { key: 'lotsmail', name: 'LotsMail', domain: 'api.lotsmail.to' },
  notes: { key: 'lotsnotes', name: 'LotsNotes', domain: 'api.lotsnotes.com' },
  team: { key: 'lotsteam', name: 'LotsTeam', domain: 'api.lots.team' },
  business: { key: 'lotsbusiness', name: 'LotsBusiness', domain: 'api.lots.business' },
  // Gateway key lotsstore since the rename; 0.1.0 saved sign-ins under lotscommerce and read LOTS_COMMERCE_KEY.
  store: { key: 'lotsstore', legacyKey: 'lotscommerce', name: 'LotsStore', domain: 'api.lotsstore.app' },
  directory: { key: 'lotsdirectory', name: 'LotsDirectory', domain: 'api.lots.directory' },
}

// Exit codes: 0 ok, 1 error, 2 usage, 3 needs --confirm, 4 not signed in, 5 refused (permission, role, not allowed).
const EXIT = { OK: 0, ERROR: 1, USAGE: 2, CONFIRM: 3, AUTH: 4, REFUSED: 5 }
const RISKY = new Set(['send', 'money', 'delete'])

const CONFIG_DIR = process.env.LOTS_CONFIG_DIR || join(homedir(), '.config', 'lots')
const CREDENTIALS = join(CONFIG_DIR, 'credentials.json')

function out(value, code = EXIT.OK) {
  process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value, null, process.stdout.isTTY ? 2 : 0)) + '\n')
  process.exit(code)
}
function fail(message, code = EXIT.ERROR, extra = {}) {
  process.stderr.write(JSON.stringify({ error: { message, ...extra } }) + '\n')
  process.exit(code)
}

function readCredentials() {
  let all
  try { all = JSON.parse(readFileSync(CREDENTIALS, 'utf8')) } catch { return {} }
  // A sign-in saved under an app's old key counts as the new one (rewritten on the next save).
  for (const app of Object.values(APPS)) {
    if (app.legacyKey && all[app.legacyKey]) {
      all[app.key] ??= all[app.legacyKey]
      delete all[app.legacyKey]
    }
  }
  return all
}
function writeCredentials(all) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(CREDENTIALS, JSON.stringify(all, null, 2), { mode: 0o600 })
  chmodSync(CREDENTIALS, 0o600)
}

export function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s)
      if (inline !== undefined) flags[k] = inline
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[k] = argv[++i]
      else flags[k] = true
    } else positional.push(a)
  }
  return { positional, flags }
}

/** --name value pairs to tool arguments: numbers and true/false and JSON values are understood; --json '{...}' merges. */
export function toolArguments(flags) {
  const skip = new Set(['json', 'confirm', 'pretty'])
  const args = {}
  if (typeof flags.json === 'string') {
    try { Object.assign(args, JSON.parse(flags.json)) } catch { fail('--json is not valid JSON.', EXIT.USAGE) }
  }
  for (const [k, v] of Object.entries(flags)) {
    if (skip.has(k)) continue
    const name = k.replace(/-/g, '_')
    if (v === true) { args[name] = true; continue }
    const s = String(v)
    if (/^(true|false)$/.test(s)) args[name] = s === 'true'
    else if (/^-?\d+(\.\d+)?$/.test(s) && !/^0\d/.test(s)) args[name] = Number(s)
    else if (/^[[{]/.test(s)) { try { args[name] = JSON.parse(s) } catch { args[name] = s } }
    else args[name] = s
  }
  return args
}

function appOf(name) {
  const app = APPS[name]
  if (!app) fail(`Unknown app "${name}". Apps: ${Object.keys(APPS).join(', ')}.`, EXIT.USAGE)
  return app
}

// ---------------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------------

function openBrowser(url) {
  const cmd = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'cmd' : 'xdg-open'
  const args = platform() === 'win32' ? ['/c', 'start', '', url] : [url]
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref() } catch { /* the URL is printed too */ }
}

async function login(app, flags) {
  const all = readCredentials()
  if (flags.key) {
    const key = typeof flags.key === 'string' ? flags.key : process.env.LOTS_API_KEY || readFileSync(0, 'utf8').trim()
    if (!/^sk_(live|agent|proj)_/.test(key || '')) fail('That is not a LotsTech key (sk_live_, sk_agent_ or sk_proj_).', EXIT.USAGE)
    all[app.key] = { type: 'key', key, saved_at: new Date().toISOString() }
    writeCredentials(all)
    return out({ signed_in: app.name, with: 'key' })
  }
  const base = `https://${app.domain}`
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(16).toString('base64url')

  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const redirectUri = `http://127.0.0.1:${port}/callback`

  const reg = await fetch(`${base}/api/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'LotsTech CLI', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  }).then((r) => r.json()).catch(() => null)
  if (!reg?.client_id) { server.close(); fail('Could not start the sign-in. Try again.') }

  const auth = new URL(`${base}/api/oauth/authorize`)
  auth.search = new URLSearchParams({
    response_type: 'code', client_id: reg.client_id, redirect_uri: redirectUri, state,
    code_challenge: challenge, code_challenge_method: 'S256', resource: `${base}/mcp`,
    scope: 'mcp:read mcp:write mcp:send mcp:money mcp:delete offline_access',
  }).toString()

  process.stderr.write(`Opening your browser to sign in to ${app.name}. If it does not open, visit:\n${auth}\n`)
  openBrowser(auth.toString())

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { server.close(); fail('Sign-in timed out after 5 minutes.', EXIT.AUTH) }, 300_000)
    server.on('request', (req, res) => {
      const url = new URL(req.url, redirectUri)
      if (url.pathname !== '/callback') { res.writeHead(404).end(); return }
      const ok = url.searchParams.get('state') === state && url.searchParams.get('code')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(ok ? '<p style="font:16px system-ui">Signed in. You can close this tab and go back to the terminal.</p>' : '<p style="font:16px system-ui">Sign-in was not completed.</p>')
      clearTimeout(timer)
      server.close()
      if (!ok) fail(url.searchParams.get('error_description') || 'Sign-in was not completed.', EXIT.AUTH)
      resolve(url.searchParams.get('code'))
    })
  })

  const token = await fetch(`${base}/api/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: reg.client_id, code_verifier: verifier, resource: `${base}/mcp` }),
  }).then((r) => r.json()).catch(() => null)
  if (!token?.access_token) fail(token?.error_description || 'Could not finish the sign-in.', EXIT.AUTH)
  all[app.key] = {
    type: 'oauth', client_id: reg.client_id, access_token: token.access_token, refresh_token: token.refresh_token || null,
    expires_at: Date.now() + (Number(token.expires_in) || 3600) * 1000, scope: token.scope || null, saved_at: new Date().toISOString(),
  }
  writeCredentials(all)
  out({ signed_in: app.name, with: 'browser', can: (token.scope || '').split(' ').filter((s) => s.startsWith('mcp:')).map((s) => s.slice(4)) })
}

async function bearer(app) {
  const envName = (key) => `LOTS_${key.replace(/^lots/, '').toUpperCase()}_KEY`
  const envKey = process.env[envName(app.key)] || (app.legacyKey && process.env[envName(app.legacyKey)]) || process.env.LOTS_API_KEY
  if (envKey) return envKey
  const all = readCredentials()
  const c = all[app.key]
  if (!c) fail(`Not signed in to ${app.name}. Run: lots login ${Object.keys(APPS).find((k) => APPS[k] === app)}`, EXIT.AUTH)
  if (c.type === 'key') return c.key
  if (c.expires_at > Date.now() + 30_000) return c.access_token
  if (!c.refresh_token) fail(`Your ${app.name} sign-in ended. Run lots login again.`, EXIT.AUTH)
  const token = await fetch(`https://${app.domain}/api/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id, resource: `https://${app.domain}/mcp` }),
  }).then((r) => r.json()).catch(() => null)
  if (!token?.access_token) fail(`Your ${app.name} sign-in ended. Run lots login again.`, EXIT.AUTH)
  all[app.key] = { ...c, access_token: token.access_token, refresh_token: token.refresh_token || c.refresh_token, expires_at: Date.now() + (Number(token.expires_in) || 3600) * 1000 }
  writeCredentials(all)
  return token.access_token
}

// ---------------------------------------------------------------------------------------------
// MCP calls
// ---------------------------------------------------------------------------------------------

/** One JSON-RPC message from a JSON or event-stream answer. */
export function rpcResult(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  const data = trimmed.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
  return JSON.parse(data)
}

async function rpc(app, method, params) {
  const token = await bearer(app)
  const res = await fetch(`https://${app.domain}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': `lots-cli/${VERSION}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).catch(() => null)
  if (!res) fail(`Could not reach ${app.name}. Check your connection.`)
  const text = await res.text()
  let msg
  try { msg = rpcResult(text) } catch { fail(`${app.name} answered ${res.status}.`) }
  if (res.status === 401) fail(msg?.error?.message || `Not signed in to ${app.name}.`, EXIT.AUTH)
  if (msg.error) fail(msg.error.message, res.status === 403 ? EXIT.REFUSED : EXIT.ERROR, { code: msg.error.data?.code ?? null })
  return msg.result
}

async function permissions(app) {
  const r = await fetch(`https://${app.domain}/tools.json`).then((x) => x.json()).catch(() => null)
  return new Map((r?.tools || []).map((t) => [t.name, t.permission_max || t.permission]))
}

async function callTool(app, tool, flags) {
  const perm = (await permissions(app)).get(tool)
  if (perm && RISKY.has(perm) && !flags.confirm) {
    fail(`${tool} can ${perm === 'money' ? 'move money' : perm === 'send' ? 'send or publish' : 'delete'}. Run it again with --confirm.`, EXIT.CONFIRM, { permission: perm })
  }
  const result = await rpc(app, 'tools/call', { name: tool, arguments: toolArguments(flags) })
  const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
  let body
  try { body = JSON.parse(text) } catch { body = text }
  if (result?.isError) {
    const code = body?.error?.code
    process.stderr.write(JSON.stringify({ error: body?.error || { message: String(body) } }) + '\n')
    process.exit(['INSUFFICIENT_SCOPE', 'ROLE_NOT_ALLOWED', 'AGENT_NOT_ALLOWED', 'NOT_AVAILABLE_IN_THIS_APP', 'FORBIDDEN'].includes(code) ? EXIT.REFUSED : EXIT.ERROR)
  }
  out(body)
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

const HELP = `lots ${VERSION}: every LotsTech app from the command line.

Usage
  lots apps                          The apps
  lots login <app>                   Sign in in the browser (you can choose an agent seat there)
  lots login <app> --key [sk_...]    Use a key instead (or LOTS_API_KEY; reads stdin when no value)
  lots logout <app>
  lots whoami                        Where you are signed in
  lots <app> tools                   What you can do (names, descriptions, inputs)
  lots <app> <tool> [--name value ...] [--json '{...}'] [--confirm]
  lots init <app>                    Commands to add the app's MCP server to Claude Code, Cursor and Codex

Examples
  lots login invoice
  lots invoice list_documents --business-id 7c... --limit 5
  lots invoice send_document --business-id 7c... --document-id 9d... --confirm

Output is JSON. Exit codes: 0 ok, 1 error, 2 usage, 3 needs --confirm, 4 not signed in, 5 refused.
Docs for agents: https://<app api host>/setup.md`

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const [first, second] = positional
  if (!first || first === 'help' || flags.help) out(HELP)
  if (first === 'version' || flags.version) out(VERSION)
  if (first === 'apps') out(Object.entries(APPS).map(([cmd, a]) => ({ command: cmd, app: a.name, mcp: `https://${a.domain}/mcp` })))
  if (first === 'whoami') {
    const all = readCredentials()
    out(Object.entries(APPS).filter(([, a]) => all[a.key]).map(([cmd, a]) => ({ app: a.name, command: cmd, with: all[a.key].type, since: all[a.key].saved_at })))
  }
  if (first === 'login') return login(appOf(second), flags)
  if (first === 'logout') {
    const app = appOf(second)
    const all = readCredentials()
    delete all[app.key]
    writeCredentials(all)
    out({ signed_out: app.name })
  }
  if (first === 'init') {
    const app = appOf(second)
    const mcp = `https://${app.domain}/mcp`
    out({
      claude_code: `claude mcp add --transport http ${app.key} ${mcp}`,
      codex: `codex mcp add ${app.key} --url ${mcp}`,
      cursor: `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(app.name)}&config=${encodeURIComponent(Buffer.from(JSON.stringify({ url: mcp })).toString('base64'))}`,
      setup: `https://${app.domain}/setup.md`,
    })
  }
  const app = appOf(first)
  if (!second) fail(`Say what to do: lots ${first} tools, or lots ${first} <tool> ...`, EXIT.USAGE)
  if (second === 'tools') {
    const result = await rpc(app, 'tools/list', {})
    out((result?.tools || []).map((t) => ({ name: t.name, description: t.description, inputs: t.inputSchema?.properties ? Object.keys(t.inputSchema.properties) : [], required: t.inputSchema?.required || [] })))
  }
  return callTool(app, second, flags)
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/lots') || process.argv[1]?.endsWith('lots.mjs')) {
  main().catch((error) => fail(error?.message || String(error)))
}
