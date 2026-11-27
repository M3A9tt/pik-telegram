import { NextRequest, NextResponse } from 'next/server.js'
import { matches, setSession } from '../../../../lib/auth'
import { database, member } from '../../../../lib/db'
import { browserPath } from '../../../../lib/site'
import { beginTelegramLogin, loginLifetime, telegramLoginConfig, telegramLoginIdentity } from '../../../../lib/telegram-login'

export const runtime = 'nodejs'

function redirect(url: URL | string) {
  return NextResponse.redirect(url, {
    status: 303,
    headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  })
}

export async function GET(request: NextRequest, context: { params: Promise<{ step: string }> }) {
  const { step } = await context.params
  if (step !== 'start' && step !== 'callback') return new NextResponse(null, { status: 404 })
  const config = telegramLoginConfig()
  if (!config || request.nextUrl.host !== config.callback.host) {
    return redirect(new URL(browserPath + '?login=unavailable', request.url))
  }

  const cookie = config.secure ? '__Host-pik_login' : 'pik_login'
  const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: config.secure, path: '/' } as const
  if (step === 'start') {
    const { destination, state, verifier } = beginTelegramLogin(config)
    const response = redirect(destination)
    response.cookies.set(cookie, state + '.' + verifier, { ...cookieOptions, maxAge: loginLifetime })
    return response
  }

  const finish = (path: string) => {
    const response = redirect(new URL(path, config.callback))
    response.cookies.set(cookie, '', { ...cookieOptions, maxAge: 0 })
    return response
  }
  const params = request.nextUrl.searchParams
  const stored = /^([\w-]{43})\.([\w-]{43})$/.exec(request.cookies.get(cookie)?.value ?? '')
  const state = params.get('state') ?? ''
  const code = params.get('code') ?? ''
  const iss = params.get('iss')
  const invalid = () => finish(browserPath + '?login=failed')
  if (!stored || params.getAll('state').length !== 1 || !matches(state, stored[1]) ||
      (iss !== null && iss !== 'https://oauth.telegram.org')) return invalid()
  if (params.has('error')) return finish(browserPath + '?login=cancelled')
  if (!code || code.length > 4096 || params.getAll('code').length !== 1) return invalid()
  try {
    const id = await telegramLoginIdentity(config, code, stored[2])
    if (!id) return invalid()
    const user = await member(database(), id)
    if (!user?.active) return finish(browserPath + '?login=access')
    const response = finish('/?browser=1')
    setSession(response, { id, name: user.name, invite: null }, false)
    return response
  } catch {
    return finish(browserPath + '?login=unavailable')
  }
}
