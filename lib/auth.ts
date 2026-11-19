import { createHmac, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'

const sessionAge = 7 * 24 * 60 * 60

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

export function setSession(response: NextResponse, identity: { id: string; invite: string | null; name: string }) {
  const payload = Buffer.from(JSON.stringify({ ...identity, exp: Date.now() + sessionAge * 1000 })).toString('base64url')
  response.cookies.set('pik_session', `${payload}.${sign(payload)}`, {
    httpOnly: true, secure: process.env.PIK_LOCAL_HTTP !== '1', sameSite: 'lax',
    path: '/', maxAge: sessionAge,
  })
}

export function session(request: NextRequest): { id: string; invite: string | null; name?: string } | null {
  const value = request.cookies.get('pik_session')?.value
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
