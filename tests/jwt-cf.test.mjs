// Run: node --test tests/jwt-cf.test.mjs
// Token checks of the Cloudflare backend (worker/jwt.ts), with a local RSA key standing in for Google's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyFirebase, verifyVercel } from '../worker/jwt.ts'

const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
)
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }))
const sign = async (claims, head = { alg: 'RS256', kid: 'k1' }) => {
  const data = `${enc(head)}.${enc(claims)}`
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(data))
  return `${data}.${Buffer.from(sig).toString('base64url')}`
}
const now = Math.floor(Date.now() / 1000)
const env = { FIREBASE_PROJECT: 'proj' }
const person = { sub: 'u1', email: 'Ann@Team.test', email_verified: true, aud: 'proj', iss: 'https://securetoken.google.com/proj', iat: now, exp: now + 3600 }

test('a Firebase ID token for this project passes, email lowercased', async () => {
  assert.deepEqual(await verifyFirebase(await sign(person), env), { uid: 'u1', email: 'ann@team.test' })
})

test('an unverified email is dropped', async () => {
  assert.deepEqual(await verifyFirebase(await sign({ ...person, email_verified: false }), env), { uid: 'u1', email: undefined })
})

test('wrong project, expired, tampered or unsigned tokens fail', async () => {
  await assert.rejects(verifyFirebase(await sign({ ...person, aud: 'other' }), env))
  await assert.rejects(verifyFirebase(await sign({ ...person, exp: now - 10 }), env))
  const [h, , s] = (await sign(person)).split('.')
  await assert.rejects(verifyFirebase(`${h}.${enc({ ...person, sub: 'admin' })}.${s}`, env))
  await assert.rejects(verifyFirebase(`${enc({ alg: 'none' })}.${enc(person)}.`, env))
  await assert.rejects(verifyFirebase(await sign(person, { alg: 'RS256', kid: 'nope' }), env))
})

test('unsigned emulator tokens pass only with EMULATOR=1', async () => {
  const t = `${enc({ alg: 'none' })}.${enc(person)}.`
  assert.equal((await verifyFirebase(t, { ...env, EMULATOR: '1' })).uid, 'u1')
})

test('the team server token must match issuer, audience and project', async () => {
  const v = { VERCEL_ISS: 'https://oidc.vercel.com/t', VERCEL_AUD: 'https://vercel.com/t', VERCEL_SUB: 'owner:t:project:p:environment:production' }
  const claims = { iss: v.VERCEL_ISS, aud: v.VERCEL_AUD, sub: v.VERCEL_SUB, iat: now, exp: now + 600 }
  assert.equal((await verifyVercel(await sign(claims), v)).sub, v.VERCEL_SUB)
  await assert.rejects(verifyVercel(await sign({ ...claims, sub: 'owner:t:project:other:environment:production' }), v))
  await assert.rejects(verifyVercel(await sign({ ...claims, sub: 'owner:t:project:p:environment:preview' }), v))
})
