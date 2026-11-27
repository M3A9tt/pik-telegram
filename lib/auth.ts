import { createHmac, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server.js'

const sessionAge = 7 * 24 * 60 * 60
const embeddedSessionCookie = '__Host-pik_web_session'
export const browserSessionCookie = 'pik_session'

export function matches(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function telegramIdentity(initData: string) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN
  if (!botToken || !initData || initData.length > 8192) return null
  const fields = new URLSearchParams(initData)
  if (new Set(fields.keys()).size !== [...fields].length) return null
  const hash = fields.get('hash')
  fields.delete('hash')
  fields.sort()
  const data = [...fields].map(([key, value]) => `${key}=${value}`).join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expected = createHmac('sha256', secret).update(data).digest('hex')
  const age = Math.floor(Date.now() / 1000) - Number(fields.get('auth_date'))
  if (!hash || !matches(hash, expected) || !Number.isFinite(age) || age < -60 || age > 3600) return null
  try {
    const user = JSON.parse(fields.get('user') ?? 'null')
    if (!Number.isSafeInteger(user?.id) || user.id < 1) return null
    const name = [user.first_name, user.last_name].filter(value => typeof value === 'string').join(' ').trim().slice(0, 80)
    return { id: String(user.id), name: name || 'Сотрудник', invite: fields.get('start_param') }
  } catch {
    return null
  }
}

function sign(payload: string) {
  const secret = process.env.SESSION_SECRET
  if (!secret || secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters')
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

export function setSession(response: NextResponse, identity: { id: string; invite: string | null; name: string }, embedded = true) {
  const payload = Buffer.from(JSON.stringify({ ...identity, exp: Date.now() + sessionAge * 1000 })).toString('base64url')
  const value = `${payload}.${sign(payload)}`
  const options = { httpOnly: true, path: '/', maxAge: sessionAge }
  response.cookies.set(browserSessionCookie, value, {
    ...options, secure: process.env.PIK_LOCAL_HTTP !== '1', sameSite: 'lax',
  })
  // Telegram Web embeds the app under a different site. Keep that session scoped to the embedding site.
  if (embedded) response.cookies.set(embeddedSessionCookie, value, {
    ...options, secure: true, sameSite: 'none', partitioned: true,
  })
}

export function session(request: NextRequest) {
  return readSession(request.cookies.get(browserSessionCookie)?.value) ??
    readSession(request.cookies.get(embeddedSessionCookie)?.value)
}

export function readSession(value?: string): { id: string; invite: string | null; name?: string } | null {
  if (!value) return null
  const [payload, signature, extra] = value.split('.')
  if (!payload || !signature || extra || !matches(signature, sign(payload))) return null
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString())
    return data.exp > Date.now() ? data : null
  } catch {
    return null
  }
}
