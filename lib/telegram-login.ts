import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'

const issuer = 'https://oauth.telegram.org'
export const loginCallbackPath = '/api/telegram-login/callback'
export const loginLifetime = 10 * 60

export function telegramLoginConfig() {
  const clientId = process.env.TELEGRAM_LOGIN_CLIENT_ID
  const clientSecret = process.env.TELEGRAM_LOGIN_CLIENT_SECRET
  if (!clientId || !/^\d+$/.test(clientId) || !clientSecret) return
  try {
    const callback = new URL(process.env.TELEGRAM_LOGIN_REDIRECT_URI ?? '')
    const local = process.env.PIK_LOCAL_HTTP === '1' && callback.protocol === 'http:' && callback.hostname === 'localhost'
    if (callback.pathname !== loginCallbackPath || callback.search || callback.hash ||
        callback.username || callback.password || (callback.protocol !== 'https:' && !local)) return
    return { clientId, clientSecret, callback, secure: !local }
  } catch { return }
}

type Config = NonNullable<ReturnType<typeof telegramLoginConfig>>

export function beginTelegramLogin(config: Config) {
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const destination = new URL('/auth', issuer)
  destination.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.callback.href,
    response_type: 'code',
    scope: 'openid profile',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString()
  return { state, verifier, destination }
}

export async function telegramLoginIdentity(config: Config, code: string, verifier: string, request = fetch) {
  const options = { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000) } as const
  const tokens = await request(issuer + '/token', {
    ...options,
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(config.clientId + ':' + config.clientSecret).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: config.callback.href, code_verifier: verifier,
    }),
  })
  if (!tokens.ok) return
  const { id_token: token } = await tokens.json()
  if (typeof token !== 'string' || token.length > 12000 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return
  const [header, payload, signature] = token.split('.')
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString())
  if (alg !== 'RS256' || typeof kid !== 'string') return
  const keyResponse = await request(issuer + '/.well-known/jwks.json', options)
  if (!keyResponse.ok) return
  const { keys } = await keyResponse.json()
  const key = keys.find((entry: { kid: string; kty: string; alg?: string; use?: string }) =>
    entry.kid === kid && entry.kty === 'RSA' && (!entry.alg || entry.alg === alg) && (!entry.use || entry.use === 'sig'))
  if (!key || !verify('RSA-SHA256', Buffer.from(header + '.' + payload),
    createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'))) return

  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
  const now = Math.floor(Date.now() / 1000)
  if (claims.iss !== issuer || claims.aud !== config.clientId || typeof claims.sub !== 'string' || !claims.sub ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= now || !Number.isSafeInteger(claims.iat) ||
      claims.iat < now - loginLifetime || claims.iat > now + 60 ||
      !Number.isSafeInteger(claims.id) || claims.id < 1) return
  return String(claims.id)
}
