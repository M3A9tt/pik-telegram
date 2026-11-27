import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { NextRequest } from 'next/server.js'
import { Pool } from 'pg'
import { GET } from '../app/api/telegram-login/[step]/route'
import { browserLoginTest } from '../playwright.config'

const origin = 'http://localhost:4387'
const start = origin + '/api/telegram-login/start'
const callback = browserLoginTest.TELEGRAM_LOGIN_REDIRECT_URI

test('страница браузера открывается без JavaScript и проверяет состояние входа', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false })
  const page = await context.newPage()
  await page.goto(origin + '/browser')
  await expect(page.getByRole('link', { name: 'Войти через Telegram' })).toBeVisible()

  const response = await context.request.get(start, { maxRedirects: 0 })
  const destination = new URL(response.headers().location)
  expect(destination.origin).toBe('https://oauth.telegram.org')
  expect(destination.searchParams.get('scope')).toBe('openid profile')
  expect(destination.searchParams.get('redirect_uri')).toBe(callback)
  expect(destination.searchParams.get('code_challenge_method')).toBe('S256')
  expect(response.headers()['set-cookie']).toContain('HttpOnly')
  expect(response.headers()['set-cookie']).toContain('SameSite=lax')
  expect((await context.request.get(callback + '?code=example&state=wrong', { maxRedirects: 0 })).headers().location)
    .toBe(origin + '/browser?login=failed')
  const retry = await context.request.get(start, { maxRedirects: 0 })
  const state = new URL(retry.headers().location).searchParams.get('state')
  expect((await context.request.get(callback + '?error=access_denied&state=' + state, { maxRedirects: 0 })).headers().location)
    .toBe(origin + '/browser?login=cancelled')
  expect((await context.request.get(callback + '?code=replay&state=' + state, { maxRedirects: 0 })).headers().location)
    .toBe(origin + '/browser?login=failed')
  await context.close()
})

test('подтверждённый Telegram ID получает свою роль, чужой токен и отключённая учётная запись отклоняются', async ({ browser }) => {
  const env = { ...browserLoginTest, DATABASE_URL: process.env.TEST_DATABASE_URL!,
    SESSION_SECRET: 'local-integration-only-session-secret-2026' }
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  const originalFetch = globalThis.fetch
  const db = new Pool({ connectionString: env.DATABASE_URL })
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key' }
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url')
  const admin = 910099
  const operator = 910100
  const disabled = 910101
  const context = await browser.newContext()
  try {
    Object.assign(process.env, env)
    await db.query(`INSERT INTO members(id,name,job,role,active)
      VALUES ($1,'Тестовый админ','Мастер','admin',true), ($2,'Тестовый оператор','Сборщик','operator',true),
      ($3,'Отключённый аккаунт','Сборщик','operator',false) ON CONFLICT (id) DO NOTHING`, [admin, operator, disabled])
    async function authorize(id: number, overrides: object = {}, tamper = false) {
      const response = await GET(new NextRequest(start), { params: Promise.resolve({ step: 'start' }) })
      const destination = new URL(response.headers.get('location')!)
      const cookie = response.cookies.get('pik_login')!.value
      const state = destination.searchParams.get('state')
      const challenge = destination.searchParams.get('code_challenge')
      const now = Math.floor(Date.now() / 1000)
      const claims = { iss: 'https://oauth.telegram.org', aud: env.TELEGRAM_LOGIN_CLIENT_ID, sub: String(admin),
        exp: now + 60, iat: now, id, ...overrides }
      const payload = encode({ alg: 'RS256', kid: key.kid }) + '.' + encode(claims)
      const signature = sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')
      const id_token = payload + '.' + (tamper ? Buffer.alloc(256).toString('base64url') : signature)
      globalThis.fetch = async (url, options) => {
        if (url === 'https://oauth.telegram.org/token') {
          const body = options?.body as URLSearchParams
          expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(challenge)
          expect(body.get('redirect_uri')).toBe(callback)
          return Response.json({ id_token })
        }
        if (url === 'https://oauth.telegram.org/.well-known/jwks.json') return Response.json({ keys: [key] })
        return originalFetch(url, options)
      }
      return GET(new NextRequest(callback + '?code=example&state=' + state, { headers: { cookie: 'pik_login=' + cookie } }),
        { params: Promise.resolve({ step: 'callback' }) })
    }

    for (const [id, role] of [[admin, 'admin'], [operator, 'operator']] as const) {
      const response = await authorize(id)
      expect(response.headers.get('location')).toBe(origin + '/?browser=1')
      expect(response.cookies.get('__Host-pik_web_session')).toBeUndefined()
      await context.addCookies([{ name: 'pik_session', value: response.cookies.get('pik_session')!.value,
        url: origin, httpOnly: true, sameSite: 'Lax' }])
      const bootstrap = await context.request.get(origin + '/api/bootstrap')
      expect(await bootstrap.json()).toMatchObject({ user: { id: String(id), role } })
    }
    for (const response of [await authorize(operator, { aud: 'wrong' }), await authorize(operator, { exp: 0 }),
      await authorize(operator, {}, true)]) {
      expect(response.headers.get('location')).toBe(origin + '/browser?login=failed')
      expect(response.cookies.get('pik_session')).toBeUndefined()
    }
    for (const id of [disabled, 910102]) {
      const response = await authorize(id)
      expect(response.headers.get('location')).toBe(origin + '/browser?login=access')
      expect(response.cookies.get('pik_session')).toBeUndefined()
    }
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await context.close()
    await db.end()
  }
})
