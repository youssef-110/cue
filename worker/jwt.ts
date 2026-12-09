// RS256 token checks with WebCrypto: Firebase ID tokens (people) and Vercel OIDC tokens (the team server).

const b64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0))
const part = (s: string) => JSON.parse(new TextDecoder().decode(b64u(s))) as Record<string, unknown>

type KeySet = { until: number; fetched: number; keys: Map<string, CryptoKey> }
const sets = new Map<string, KeySet>()

async function keyFor(url: string, kid: string) {
  let s = sets.get(url)
  // refetch when stale, or for an unknown key id (rotation), at most once a minute
  if (!s || s.until < Date.now() || (!s.keys.has(kid) && s.fetched < Date.now() - 60_000)) {
    const body = (await (await fetch(url)).json()) as { keys: (JsonWebKey & { kid: string })[] }
    const keys = new Map<string, CryptoKey>()
    for (const k of body.keys) keys.set(k.kid, await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']))
    s = { until: Date.now() + 3_600_000, fetched: Date.now(), keys }
    sets.set(url, s)
  }
  return s.keys.get(kid)
}

export async function verifyJwt(token: string, jwksUrl: string, check: (c: Record<string, unknown>) => boolean) {
  const [h, p, sig] = token.split('.')
  if (!sig) throw new Error('malformed token')
  const head = part(h)
  if (head.alg !== 'RS256') throw new Error('unexpected algorithm')
  const key = await keyFor(jwksUrl, String(head.kid))
  if (!key) throw new Error('unknown key')
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(sig), new TextEncoder().encode(h + '.' + p)))) throw new Error('bad signature')
  const c = part(p)
  const now = Date.now() / 1000
  if (!(Number(c.exp) > now) || Number(c.iat ?? 0) > now + 300) throw new Error('expired')
  if (!check(c)) throw new Error('wrong audience')
  return c
}

export type Who = { uid: string; email?: string }
const GOOGLE_KEYS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'

/** A signed-in person. With EMULATOR=1 (local `wrangler dev` only) the Auth emulator's unsigned tokens pass. */
export async function verifyFirebase(token: string, env: { FIREBASE_PROJECT: string; EMULATOR?: string }): Promise<Who> {
  const project = env.FIREBASE_PROJECT
  const emu = env.EMULATOR === '1' && part(token.split('.')[0] ?? '').alg === 'none'
  const c = emu ? part(token.split('.')[1]) : await verifyJwt(token, GOOGLE_KEYS, (c) => c.aud === project && c.iss === `https://securetoken.google.com/${project}`)
  if (typeof c.sub !== 'string' || !c.sub) throw new Error('no user')
  // an unverified address proves nothing: anyone can sign up with someone else's email
  const verified = c.email_verified === true || emu
  return { uid: c.sub, email: verified && typeof c.email === 'string' ? c.email.toLowerCase() : undefined }
}

/** The team server on Vercel: its per-request OIDC token, the same one Google workload identity trusts. */
export const verifyVercel = (token: string, env: { VERCEL_ISS: string; VERCEL_AUD: string; VERCEL_SUB: string }) =>
  verifyJwt(token, `${env.VERCEL_ISS}/.well-known/jwks`, (c) => c.iss === env.VERCEL_ISS && c.aud === env.VERCEL_AUD && c.sub === env.VERCEL_SUB)

// the Firebase CLI's OAuth client: the owner's CLI sign-in may run migrations, nothing else does
const FIREBASE_CLI = '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com'

/** The workspace owner's Google sign-in from the Firebase CLI (used to copy data in and check it). */
export async function isOwnerCli(token: string, owner: string) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo', { method: 'POST', body: new URLSearchParams({ access_token: token }) })
  if (!r.ok) return false
  const i = (await r.json()) as { email?: string; email_verified?: string; azp?: string }
  return !!owner && i.email?.toLowerCase() === owner.toLowerCase() && i.email_verified === 'true' && i.azp === FIREBASE_CLI
}
