// Cue's team server, deployed as a Vercel serverless function. Callers send their Firebase ID token.
// Admins: create logins, reset passwords, remove people (browsers can't touch other accounts).
// Everyone: notification emails and the confirmation code that connects an address.
// Team data lives on Cue's Cloudflare Worker (worker/team.ts); this server reads and writes it through
// WORKER_URL/api/srv, which trusts this project's Vercel OIDC token (no shared secret).
// Keyless: the same OIDC token is exchanged for Google credentials via
// workload identity federation (pool "vercel" -> service account cue-team-api). No key file exists.
// Env: ALLOWED_ORIGINS (comma list). Email (optional), either:
//   RESEND_API_KEY + MAIL_FROM, e.g. "Cue <cue@your-domain.com>" once the domain is verified in Resend, or
//   SMTP_USER + SMTP_PASS (a Gmail address and an app password work), SMTP_HOST, SMTP_PORT.
// Resend without MAIL_FROM sends from its test address, which only reaches the Resend account's owner,
// so SMTP wins over it when both are set.
// APP_URL: the app's address, used for links in emails.
// WORKER_URL: the Cue Worker, e.g. https://cue.mark-348.workers.dev
// People connect an address by confirming a 6-digit code; only confirmed addresses (members/{uid}.notifyEmail,
// written by the Worker) ever receive mail. Pending codes stay inside the Worker.
import { writeFileSync } from 'node:fs'
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import nodemailer from 'nodemailer'

type Req = { method?: string; headers: Record<string, string | string[] | undefined>; body?: unknown }
type Res = { status(code: number): Res; json(body: unknown): void; setHeader(k: string, v: string): void; end(): void }

const ROLES = ['admin', 'member', 'viewer'] as const
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/
const LOGIN_DOMAIN = 'cue.invalid'
const COLORS = ['#2F5BEA', '#0F9D6E', '#C2410C', '#7C3AED', '#BE185D', '#0E7490', '#A16207', '#4D7C0F']

const PROJECT_ID = 'tideline-97832'
const PROJECT_NUMBER = '1030913862428'
const SERVICE_ACCOUNT = 'cue-team-api@tideline-97832.iam.gserviceaccount.com'
const TOKEN_FILE = '/tmp/vercel-oidc.jwt'
const CRED_FILE = '/tmp/gcp-external-account.json'

/** Refresh the OIDC token file Google's credential loader reads, then init once. */
function app(oidcToken: string) {
  if (!oidcToken) throw new Error('Vercel OIDC token missing (enable OIDC on the project)')
  writeFileSync(TOKEN_FILE, oidcToken)
  if (!getApps().length) {
    writeFileSync(
      CRED_FILE,
      JSON.stringify({
        type: 'external_account',
        audience: `//iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/vercel/providers/vercel`,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        token_url: 'https://sts.googleapis.com/v1/token',
        service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SERVICE_ACCOUNT}:generateAccessToken`,
        credential_source: { file: TOKEN_FILE, format: { type: 'text' } },
      }),
    )
    process.env.GOOGLE_APPLICATION_CREDENTIALS = CRED_FILE
    process.env.GOOGLE_CLOUD_PROJECT = PROJECT_ID
    initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID })
  }
  return getApps()[0]
}

class HttpError extends Error {
  code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}
const fail = (code: number, msg: string): never => {
  throw new HttpError(code, msg)
}
const str = (v: unknown, name: string, max = 200) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : fail(400, `Invalid ${name}`))
const password = (v: unknown) => (typeof v === 'string' && v.length >= 8 && v.length <= 128 ? v : fail(400, 'Password must be 8 to 128 characters'))
const role = (v: unknown) => ((ROLES as readonly string[]).includes(v as string) ? (v as (typeof ROLES)[number]) : fail(400, 'Invalid role'))

// ---------- email ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const APP_URL = process.env.APP_URL || 'https://youssef-110.github.io/cue/app.html'
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
type Mail = { to: string; subject: string; html: string; text: string }
let mailer: nodemailer.Transporter | null = null
/** Resend from a verified domain, else SMTP, else Resend's test sender (reaches only the Resend account owner). */
async function send(m: Mail) {
  const key = process.env.RESEND_API_KEY
  const from = process.env.MAIL_FROM
  const user = process.env.SMTP_USER
  const pass = process.env.SMTP_PASS
  if (key && (from || !user || !pass)) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: from || 'Cue <onboarding@resend.dev>', ...m }),
    })
    if (!r.ok) {
      const e = (await r.json().catch(() => ({}))) as { message?: string }
      const msg = String(e.message ?? r.status)
      if (!from && /testing emails|verify a domain/i.test(msg))
        fail(502, 'The team server can only email its own admin for now. Ask your admin to connect Gmail (SMTP) or a sending domain on the team server.')
      fail(502, `The email service refused the message: ${msg.slice(0, 160)}`)
    }
    return
  }
  if (!user || !pass) fail(503, 'Email is not set up on the team server yet. Ask your admin.')
  mailer ??= nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    auth: { user, pass },
  })
  await mailer.sendMail({ from: `"Cue" <${user}>`, ...m }).catch((e: Error) => fail(502, 'The mail server refused the message: ' + e.message.slice(0, 120)))
}
function render(headline: string, body: string, link: string, code?: string) {
  const html = `<!doctype html><html><body style="margin:0;background:#ecebe6;font-family:Helvetica,Arial,sans-serif;color:#121211">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e3e2db">
<tr><td style="background:#f6d11f;color:#121211;padding:14px 20px;font-family:Menlo,Consolas,monospace;font-weight:500;font-size:15px;letter-spacing:.14em">CUE</td></tr>
<tr><td style="padding:22px 20px 8px;font-size:17px;font-weight:700;line-height:1.35">${esc(headline)}</td></tr>
<tr><td style="padding:0 20px 18px;font-size:15px;line-height:1.5;color:#55554f">${esc(body)}</td></tr>
${code ? `<tr><td style="padding:0 20px 24px"><span style="display:inline-block;font-family:Menlo,Consolas,monospace;font-size:30px;font-weight:700;letter-spacing:.3em;background:#121211;color:#f6d11f;padding:12px 18px;border-radius:4px">${esc(code)}</span></td></tr>`
  : `<tr><td style="padding:0 20px 24px"><a href="${esc(link)}" style="display:inline-block;background:#121211;color:#ecebe6;text-decoration:none;font-family:Menlo,Consolas,monospace;font-weight:500;font-size:12px;letter-spacing:.08em;text-transform:uppercase;padding:11px 18px;border-radius:999px">Open in Cue</a></td></tr>`}
<tr><td style="border-top:1px solid #e3e2db;padding:12px 20px;font-size:12px;color:#74746e">${code ? 'If you did not ask for this code, ignore this email.' : 'You get these because email notifications are on in your Cue profile. Click your name in Cue to turn them off.'}</td></tr>
</table></td></tr></table></body></html>`
  return { html, text: code ? `${headline}\n\n${body}\n\n${code}\n\nIf you did not ask for this code, ignore this email.` : `${headline}\n\n${body}\n\nOpen in Cue: ${link}\n\nTurn these off from your profile in Cue.` }
}
const canSeeBoard = (readers: unknown, uid: string, admin: boolean) => admin || !Array.isArray(readers) || readers.includes('*') || readers.includes(uid)

type Doc = Record<string, unknown>
const WORKER_URL = process.env.WORKER_URL || 'https://cue.mark-348.workers.dev'
/** One call to the team's data on the Worker. */
async function srv<T = Record<string, unknown>>(oidc: string, body: Record<string, unknown>): Promise<T> {
  const r = await fetch(`${WORKER_URL}/api/srv`, { method: 'POST', headers: { Authorization: `Bearer ${oidc}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const j = (await r.json().catch(() => ({}))) as T & { error?: string }
  if (!r.ok) fail(r.status === 401 ? 500 : r.status, j.error ?? 'The team data service did not answer')
  return j
}
const get = async (oidc: string, ...refs: [string, string][]) => (await srv<{ docs: (Doc | null)[] }>(oidc, { op: 'get', refs })).docs
const write = (oidc: string, ...ops: Record<string, unknown>[]) => srv(oidc, { op: 'write', ops })

export default async function handler(req: Req, res: Res) {
  const origin = String(req.headers.origin ?? '')
  const allowed = (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  }
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' })

  try {
    const oidc = String(req.headers['x-vercel-oidc-token'] ?? process.env.VERCEL_OIDC_TOKEN ?? '')
    const auth = getAuth(app(oidc))

    // caller must be signed in and on the team; team management needs an admin
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
    if (!token) fail(401, 'Not signed in')
    const caller = await auth.verifyIdToken(token).catch(() => fail(401, 'Your session expired. Sign in again.'))
    const [me] = await get(oidc, ['members', caller.uid])
    if (!me) fail(403, 'You are not on this team')
    const isAdmin = me!.role === 'admin'

    const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body ?? {}) as Record<string, unknown>
    if (['create', 'reset', 'remove'].includes(String(body.action)) && !isAdmin) fail(403, 'Only admins can manage the team')
    const target = () => {
      const uid = str(body.uid, 'person', 128)
      if (uid === caller.uid) fail(400, 'You cannot change your own access here')
      return uid
    }

    switch (body.action) {
      case 'create': {
        const username = str(body.username, 'username', 32).toLowerCase()
        if (!USERNAME_RE.test(username)) fail(400, 'Usernames use 2–32 lowercase letters, digits, dots, dashes or underscores')
        const name = str(body.name, 'name', 80)
        const r = role(body.role)
        const user = await auth
          .createUser({ email: `${username}@${LOGIN_DOMAIN}`, emailVerified: true, password: password(body.password), displayName: name })
          .catch((e: { code?: string }) => fail(e.code === 'auth/email-already-exists' ? 409 : 400, e.code === 'auth/email-already-exists' ? 'That username is taken' : 'Could not create the account'))
        await write(
          oidc,
          { kind: 'members', id: user.uid, set: { uid: user.uid, username, name, role: r, addedBy: caller.uid, addedAt: Date.now(), mustChangePassword: true } },
          { kind: 'user', id: user.uid, merge: { id: user.uid, name, color: COLORS[Math.floor(Math.random() * COLORS.length)], username } },
        )
        return res.status(200).json({ uid: user.uid })
      }
      case 'reset': {
        const uid = target()
        await auth.updateUser(uid, { password: password(body.password) })
        await auth.revokeRefreshTokens(uid) // sign them out everywhere
        await write(oidc, { kind: 'members', id: uid, merge: { mustChangePassword: true } })
        await srv(oidc, { op: 'kick', uid })
        return res.status(200).json({ ok: true })
      }
      case 'remove': {
        const uid = target()
        // keep their profile so their name still shows on old items
        await write(oidc, { kind: 'members', id: uid, del: true }, { kind: 'user', id: uid, merge: { removedAt: Date.now() } })
        await auth.deleteUser(uid).catch(() => undefined)
        return res.status(200).json({ ok: true })
      }
      case 'notify': {
        const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).filter((x): x is string => typeof x === 'string' && /^n_[\w-]{4,40}$/.test(x)).slice(0, 25) : []
        if (!ids.length) return res.status(200).json({ sent: 0 })
        const [actorDoc, ...notes] = await get(oidc, ['user', caller.uid], ...ids.map((id): [string, string] => ['notification', id]))
        const actor = String(actorDoc?.name ?? 'A teammate')
        let sent = 0
        let failed = 0
        for (const n of notes) {
          // only the sender may trigger, once, and only for something that just happened
          const age = Date.now() - Number(n?.at)
          if (!n || n.actorId !== caller.uid || n.emailedAt || !(age >= -60_000 && age <= 15 * 60_000)) continue
          if (typeof n.itemId !== 'string' || typeof n.boardId !== 'string') continue // email only about real items
          const [profile, member, item, b] = await get(oidc, ['user', String(n.userId)], ['members', String(n.userId)], ['item', n.itemId], ['board', n.boardId])
          const to = member?.notifyEmail as string | undefined // only ever a confirmed address
          if (!member || !profile?.emailNotify || !to || !EMAIL_RE.test(to)) continue
          if (!item || !b || item.boardId !== n.boardId) continue
          if (!canSeeBoard(b.readers, String(n.userId), member.role === 'admin')) continue
          // The wording comes from the server and the stored item, never from the client's notification text,
          // so the team's mailbox can't be used to send arbitrary messages.
          const itemName = String(item.name ?? 'an item').slice(0, 120)
          const boardName = String(b.name ?? 'a board').slice(0, 80)
          const link = `${APP_URL}#/board/${encodeURIComponent(n.boardId)}`
          const headline = `${actor} updated “${itemName}”`.slice(0, 160)
          const { html, text } = render(headline, `There is something new for you on “${itemName}” in ${boardName}. Open Cue to see it and reply.`, link)
          await write(oidc, { kind: 'notification', id: String(n.id), merge: { emailedAt: Date.now() } }) // mark first so a retry never sends twice
          // one refused address must not stop the others in this batch
          try {
            await send({ to, subject: headline, html, text })
            sent++
          } catch (e) {
            failed++
            console.error('notify: email to', n.userId, 'failed:', (e as Error).message)
          }
        }
        return res.status(200).json({ sent, failed })
      }
      case 'test': {
        const to = me!.notifyEmail as string | undefined
        if (!to) fail(400, 'Connect your email first')
        const { html, text } = render('Email notifications are working', 'You will get an email when someone assigns you, mentions you or replies to you in Cue.', APP_URL)
        await send({ to: to!, subject: 'Cue: email notifications are on', html, text })
        return res.status(200).json({ to })
      }
      case 'email-start': {
        const email = str(body.email, 'email', 254).toLowerCase()
        if (!EMAIL_RE.test(email)) fail(400, 'That does not look like an email address')
        // the Worker keeps the code (hashed), the cooldown and the daily caps
        const { code } = await srv<{ code: string }>(oidc, { op: 'emailStart', uid: caller.uid, email })
        const { html, text } = render('Your Cue confirmation code', 'Type this code in Cue to connect this email address. It works for 15 minutes.', APP_URL, code)
        await send({ to: email, subject: `${code} is your Cue confirmation code`, html, text })
        return res.status(200).json({ ok: true })
      }
      default:
        fail(400, 'Unknown action')
    }
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.code).json({ error: e.message })
    console.error(e)
    return res.status(500).json({ error: (e as Error).message.includes('OIDC') ? (e as Error).message : 'Server error' })
  }
}
