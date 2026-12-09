// Cue on Cloudflare: the built app (static assets) plus /api/* for live team data.
//   /api/sync     WebSocket to the team's Durable Object (people sign in with Firebase Auth)
//   /api/srv      the team server on Vercel (Firebase admin work, email) and the owner's migration scripts
//   /api/forgot   "Forgot password": Firebase emails a reset link to the login's real address
//   /api/resolve  sign in by username after a login moved to a real email (password checked first)
//   /api/claude   list or disconnect the Claude connections a person made
//   /mcp          Cue's MCP server for Claude, behind OAuth (/authorize asks for consent in the app)
import { AuthorizationError, CimdFetchError, OAuthProvider, type OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { isOwnerCli, verifyFirebase, verifyVercel } from './jwt'
import type { Env } from './team'
import { INSTRUCTIONS, TOOLS, type ToolResult } from './tools'

export { Team } from './team'

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Firebase Auth's public REST API, called the way the web app would (public web key). */
const identity = (env: Env, method: string, body: unknown) =>
  fetch(`https://identitytoolkit.googleapis.com/v1/accounts:${method}?key=${env.FIREBASE_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: env.APP_URL },
    body: JSON.stringify(body),
  })

type OAuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers }
const teamOf = (env: Env) => env.TEAM.get(env.TEAM.idFromName('team'))
const isMember = async (env: Env, uid: string) => !!((await teamOf(env).srv({ op: 'get', refs: [['members', uid]] })) as { docs?: unknown[] }).docs?.[0]

/** /authorize: Claude asks for access. The consent screen is part of the app (it knows who is signed in). */
async function authorize(req: Request, env: OAuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER
  try {
    if (req.method === 'GET') {
      const ar = await oauth.parseAuthRequest(req)
      const d = await oauth.describeConsent(ar)
      const consent = await oauth.beginConsent(ar) // the handle only works in this browser, once, for ten minutes
      const q = new URLSearchParams({ handle: consent.handle, name: d.clientName, host: d.redirectHost })
      if (d.clientDomain) q.set('domain', d.clientDomain)
      if (d.redirectIsLoopback) q.set('local', '1')
      consent.headers.set('Location', `/app#/connect?${q}`)
      return new Response(null, { status: 302, headers: consent.headers })
    }
    if (req.method !== 'POST') return json({ error: 'Use GET or POST' }, 405)
    // the app's consent screen answers with fetch(): { handle, allow, token }
    const body = (await req.json().catch(() => ({}))) as { handle?: string; allow?: boolean; token?: string }
    const handle = String(body.handle ?? '')
    if (!body.allow) {
      const denied = await oauth.denyConsent(req, handle)
      return Response.json({ redirectTo: denied.redirectTo }, { headers: denied.headers })
    }
    const who = await verifyFirebase(String(body.token ?? ''), env).catch(() => null)
    if (!who) return json({ error: 'Your session expired. Sign in again.' }, 401)
    if (!(await isMember(env, who.uid))) return json({ error: 'Only people on the Cue team can connect Claude.' }, 403)
    const approved = await oauth.approveConsent(req, handle)
    const client = await oauth.lookupClient(approved.request.clientId)
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: who.uid,
      metadata: { client: client?.clientName ?? approved.request.clientId, at: Date.now() },
      scope: approved.request.scope,
      props: { uid: who.uid },
    })
    return Response.json({ redirectTo }, { headers: approved.headers })
  } catch (e) {
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302)
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
      const message = e instanceof AuthorizationError ? e.description : 'This app could not be verified.'
      return req.method === 'GET' ? new Response(`Cue could not connect: ${message}`, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }) : json({ error: message }, 400)
    }
    throw e
  }
}

/** /api/claude: the Claude connections this person made, and disconnecting one. */
async function claudeGrants(body: Record<string, unknown>, env: OAuthEnv) {
  const who = await verifyFirebase(String(body.token ?? ''), env).catch(() => null)
  if (!who) return json({ error: 'Your session expired. Sign in again.' }, 401)
  const oauth = env.OAUTH_PROVIDER
  if (body.op === 'revoke') {
    await oauth.revokeGrant(String(body.id ?? ''), who.uid)
    return json({ ok: true })
  }
  const grants = (await oauth.listUserGrants(who.uid)).items
  return json({ grants: grants.map((g) => ({ id: g.id, client: (g.metadata as { client?: string })?.client ?? 'Claude', createdAt: g.createdAt })) })
}

// ---------- MCP (streamable HTTP, stateless: every request is one JSON-RPC message, answered as JSON) ----------
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const rpc = (id: unknown, body: Record<string, unknown>) => Response.json({ jsonrpc: '2.0', id, ...body })
const mcp: ExportedHandler<Env> = {
  async fetch(req, env, ctx) {
    if (req.method !== 'POST') return new Response('Cue MCP: POST JSON-RPC here.', { status: 405, headers: { Allow: 'POST' } })
    const uid = String(((ctx as unknown as { props?: { uid?: string } }).props ?? {}).uid ?? '')
    const m = (await req.json().catch(() => null)) as { id?: unknown; method?: string; params?: Record<string, unknown> } | null
    if (!m || typeof m !== 'object' || Array.isArray(m)) return rpc(null, { error: { code: -32700, message: 'Send one JSON-RPC message' } })
    if (m.id === undefined) return new Response(null, { status: 202 }) // a notification, e.g. notifications/initialized
    switch (m.method) {
      case 'initialize': {
        const asked = String(m.params?.protocolVersion ?? '')
        return rpc(m.id, {
          result: {
            protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'cue', title: 'Cue', version: '1.0.0' },
            instructions: INSTRUCTIONS,
          },
        })
      }
      case 'ping':
        return rpc(m.id, { result: {} })
      case 'tools/list':
        return rpc(m.id, { result: { tools: TOOLS } })
      case 'tools/call': {
        const r = (await teamOf(env).mcp(uid, String(m.params?.name ?? ''), m.params?.arguments ?? {})) as ToolResult
        if (!r.ok) return rpc(m.id, { result: { content: [{ type: 'text', text: r.error }], isError: true } })
        const out = Array.isArray(r.result) ? { results: r.result } : (r.result as Record<string, unknown>)
        return rpc(m.id, { result: { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out } })
      }
      default:
        return rpc(m.id, { error: { code: -32601, message: `Unknown method ${m.method}` } })
    }
  },
}

const app: ExportedHandler<OAuthEnv> = {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname === '/authorize') return authorize(req, env)
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req)
    const team = teamOf(env)
    const ip = req.headers.get('CF-Connecting-IP') ?? 'local'

    if (url.pathname === '/api/sync') {
      if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'WebSocket only' }, 426)
      return team.fetch(req)
    }
    if (req.method !== 'POST') return json({ error: 'Use POST' }, 405)
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    if (url.pathname === '/api/claude') return claudeGrants(body, env)

    if (url.pathname === '/api/srv') {
      const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '')
      const trusted =
        (env.EMULATOR === '1' && token === 'emulator') || // local `wrangler dev` tests only
        (token && ((await verifyVercel(token, env).then(() => true, () => false)) || (await isOwnerCli(token, env.OWNER_EMAIL))))
      if (!trusted) return json({ error: 'Not allowed' }, 401)
      const r = await team.srv(body)
      if (r.ok && body.op === 'kick') {
        // signed out everywhere means Claude too: drop every connection this person made
        const uid = String(body.uid ?? '')
        const ids: string[] = []
        let cursor: string | undefined
        if (uid)
          do {
            const page = await env.OAUTH_PROVIDER.listUserGrants(uid, { cursor })
            ids.push(...page.items.map((g) => g.id))
            cursor = page.cursor
          } while (cursor) // every page first: revoking while paging could skip some
        for (const id of ids) await env.OAUTH_PROVIDER.revokeGrant(id, uid)
      }
      return json(r, r.ok ? 200 : r.code)
    }

    if (url.pathname === '/api/forgot') {
      const id = String(body.id ?? '').trim().toLowerCase()
      if (!id || id.length > 254) return json({ error: 'Type your username or email.' }, 400)
      const allowed = async (key: string, perDay: number) => ((await team.srv({ op: 'allow', key, perDay })) as { allowed?: boolean }).allowed
      if (!(await allowed('forgot_ip_' + ip, 20)) || !(await allowed('forgot_id_' + id, 5))) return json({ error: 'Too many reset requests. Try again tomorrow, or ask an admin.' }, 429)
      let email = EMAIL_RE.test(id) ? id : undefined
      if (!email && USERNAME_RE.test(id)) email = ((await team.srv({ op: 'byUsername', username: id })) as { loginEmail?: string }).loginEmail
      // same answer whether or not the login exists or has an address: nobody can probe for accounts
      if (email) await identity(env, 'sendOobCode', { requestType: 'PASSWORD_RESET', email, continueUrl: env.APP_URL })
      return json({ ok: true })
    }

    if (url.pathname === '/api/resolve') {
      const username = String(body.username ?? '').trim().toLowerCase()
      const password = String(body.password ?? '')
      if (!USERNAME_RE.test(username) || !password) return json({ error: 'Wrong username or password.' }, 400)
      const r = (await team.srv({ op: 'allow', key: 'resolve_ip_' + ip, perDay: 60 })) as { allowed?: boolean }
      if (!r.allowed) return json({ error: 'Too many attempts. Try again tomorrow.' }, 429)
      const { loginEmail } = (await team.srv({ op: 'byUsername', username })) as { loginEmail?: string }
      // the address is only given out to someone who knows the password
      if (!loginEmail || !(await identity(env, 'signInWithPassword', { email: loginEmail, password, returnSecureToken: false })).ok)
        return json({ error: 'Wrong username or password.' }, 401)
      return json({ email: loginEmail })
    }
    return json({ error: 'Not found' }, 404)
  },
}

/** The OAuth library's KV, backed by the team's Durable Object (no separate KV namespace to manage). */
function teamKv(env: Env) {
  const t = teamOf(env)
  type PutOpts = { expiration?: number; expirationTtl?: number; metadata?: unknown }
  return {
    async get(key: string, opt?: string | { type?: string }) {
      const v = await t.kvGet(key)
      return v === null ? null : (typeof opt === 'string' ? opt : opt?.type) === 'json' ? JSON.parse(v) : v
    },
    put: (key: string, value: string, o: PutOpts = {}) =>
      t.kvPut(key, String(value), o.expiration ? o.expiration * 1000 : o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : null, o.metadata ?? null),
    delete: (key: string) => t.kvDelete(key),
    list: (o: { prefix?: string; limit?: number; cursor?: string } = {}) => t.kvList(o.prefix ?? '', Math.min(o.limit ?? 1000, 1000), o.cursor ?? null),
  }
}

// one OAuth provider per origin (the address comes from APP_URL, so local `wrangler dev` works too)
let provider: OAuthProvider<Env> | undefined
export default {
  fetch(req, env, ctx) {
    const origin = new URL(env.APP_URL).origin
    provider ??= new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcp as never,
      defaultHandler: app as never,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: 'Cue' },
      accessTokenTTL: 3600,
      refreshTokenIdleTTL: 60 * 24 * 3600, // stays connected while used; drops after 60 idle days
    })
    return provider.fetch(req, { ...env, OAUTH_KV: teamKv(env) } as Env, ctx)
  },
} satisfies ExportedHandler<Env>
