import { useEffect, useState } from 'react'
import { auth } from './sync'
import { cloud } from './cloud'

// Team members live on Cue's Cloudflare backend (worker/team.ts), which enforces access.
// Accounts are username + password. Firebase Auth needs an email, so each
// username maps to `<username>@cue.invalid` (a reserved domain: no mail is ever sent).
export type Role = 'admin' | 'member' | 'viewer'
export interface Member {
  uid: string
  username: string
  name: string
  role: Role
  addedBy: string
  addedAt: number
  mustChangePassword?: boolean
  notifyEmail?: string // confirmed by code; only the team server writes it
}

export const LOGIN_DOMAIN = 'cue.invalid'
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/
export const normalizeUsername = (u: string) => u.trim().toLowerCase()
export const loginEmail = (username: string) => `${normalizeUsername(username)}@${LOGIN_DOMAIN}`
export const usernameOf = (email?: string | null) => (email ?? '').replace(`@${LOGIN_DOMAIN}`, '')
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** What people type at sign-in: a username, or the real email a login was switched to. */
export const loginFor = (id: string) => (id.includes('@') ? id.trim().toLowerCase() : loginEmail(id))
/** A login that can receive mail (Firebase can send it a reset link); username logins live on the reserved domain. */
export const hasRealEmail = (email?: string | null) => !!email && !email.endsWith('@' + LOGIN_DOMAIN)

/** The owner login (set on the server) claims an empty workspace once and becomes admin. */
export const claimWorkspace = (name: string) => cloud()!.call('claim', { name })

const sorted = () => [...(cloud()?.members.values() ?? [])].sort((a, b) => a.addedAt - b.addedAt)
export function useMembers() {
  const [list, setList] = useState<Member[]>(sorted)
  useEffect(() => cloud()?.onMembers(() => setList(sorted())), [])
  return list
}

/** Ask the team server to email these notifications (it checks each recipient's settings). */
export const emailNotifications = (ids: string[]) => (ids.length ? call<{ sent: number }>({ action: 'notify', ids }) : Promise.resolve({ sent: 0 }))
export const sendTestEmail = () => call<{ to: string }>({ action: 'test' })
/** Connect an email: the server mails a 6-digit code, then confirms it. */
export const startEmail = (email: string) => call<{ ok: true }>({ action: 'email-start', email })
export const confirmEmail = (code: string) => cloud()!.call<{ email: string }>('emailConfirm', { code })
export const disconnectEmail = () => cloud()!.call('emailRemove')
/** Restamp a board and everything on it with new readers (server side, so nothing is missed). */
export const saveBoardAccess = (boardId: string, readers: string[]) => cloud()!.call('access', { boardId, readers })

export const clearPasswordFlag = () => cloud()!.call('clearFlag')

// ---------- admin server (creates accounts, resets passwords) ----------
const API = (import.meta.env.VITE_ADMIN_API as string | undefined) ?? '/api/team'

/** "Forgot password": the server finds the login's real address (by username or email) and Firebase mails a link. */
export async function forgotPassword(id: string) {
  const res = await fetch('/api/forgot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'Could not send the link. Try again.')
}
/** A username whose login moved to a real email: the server gives the address back to someone who knows the password. */
export async function resolveLogin(username: string, password: string) {
  const res = await fetch('/api/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })
  return res.ok ? ((await res.json()) as { email: string }).email : null
}

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const token = await auth!.currentUser!.getIdToken()
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error('The team server is not reachable. Check your connection and try again.')
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? `Team server error (${res.status})`)
  return data as T
}

export const createAccount = (p: { username: string; name: string; password: string; role: Role }) => call<{ uid: string }>({ action: 'create', ...p })
export const resetPassword = (uid: string, password: string) => call<{ ok: true }>({ action: 'reset', uid, password })
export const setRole = (uid: string, role: Role) => cloud()!.call('role', { uid, role })
export const removeAccount = (uid: string) => call<{ ok: true }>({ action: 'remove', uid })

/** Temporary password: 16 random characters (~79 bits) in groups of 4, no look-alike characters. */
export function tempPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789' // 31 symbols, no 0/o/1/l/i
  const out: string[] = []
  const buf = new Uint8Array(1)
  while (out.length < 16) {
    crypto.getRandomValues(buf)
    if (buf[0] < 248) out.push(alphabet[buf[0] % 31]) // reject to avoid modulo bias (248 = 8 * 31)
  }
  return out.join('').match(/.{4}/g)!.join('-')
}
