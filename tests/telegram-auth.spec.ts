import { createHmac } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import { token } from '../playwright.config'

function telegram(id: number, ageSeconds = 0) {
  const values = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000) - ageSeconds),
    user: JSON.stringify({ id, first_name: 'Тест' }),
  })
  values.sort()
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  values.set('hash', createHmac('sha256', secret)
    .update([...values].map(([key, value]) => `${key}=${value}`).join('\n')).digest('hex'))
  return values.toString()
}

async function openWithoutCookies(page: Page, initData: string) {
  await page.route('https://telegram.org/**', route => route.abort())
  // Встроенный браузер Telegram, который не сохраняет cookie: убираем Set-Cookie из ответа входа.
  await page.route('**/api/auth', async route => {
    const response = await route.fetch()
    const headers = { ...response.headers() }
    delete headers['set-cookie']
    await route.fulfill({ response, headers })
  })
  await page.addInitScript(data => {
    window.Telegram = { WebApp: { initData: data, ready() {}, expand() {} } }
  }, initData)
  await page.goto('/')
}

test('вход принимает данные запуска, открытые несколько часов назад', async ({ request }) => {
  expect((await request.post('/api/auth', { data: { initData: telegram(900100, 3 * 3600) } })).status()).toBe(200)
})

test('данные запуска старше суток продлевают только уже существующий вход того же человека', async ({ playwright }) => {
  const fresh = await playwright.request.newContext({ baseURL: 'http://localhost:4387' })
  expect((await fresh.post('/api/auth', { data: { initData: telegram(900100, 2 * 86400) } })).status()).toBe(401)
  expect((await fresh.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  expect((await fresh.post('/api/auth', { data: { initData: telegram(900100, 2 * 86400) } })).status()).toBe(200)
  expect((await fresh.post('/api/auth', { data: { initData: telegram(900199, 2 * 86400) } })).status()).toBe(401)
  await fresh.dispose()
})

test('вход работает заголовком, если браузер не хранит cookie', async ({ playwright }) => {
  const signIn = await playwright.request.newContext({ baseURL: 'http://localhost:4387' })
  const { token: session } = await (await signIn.post('/api/auth', { data: { initData: telegram(900100) } })).json()
  expect(typeof session).toBe('string')
  await signIn.dispose()
  const bare = await playwright.request.newContext({ baseURL: 'http://localhost:4387' })
  expect((await bare.get('/api/bootstrap')).status()).toBe(401)
  const boot = await bare.get('/api/bootstrap', { headers: { Authorization: 'Bearer ' + session } })
  expect(boot.status()).toBe(200)
  expect((await boot.json()).user.id).toBe('900100')
  expect((await bare.get('/api/bootstrap', { headers: { Authorization: 'Bearer ' + session.slice(0, -2) + 'xx' } })).status()).toBe(401)
  await bare.dispose()
})

test('мини-приложение открывается, когда Telegram не сохраняет cookie', async ({ page }) => {
  await openWithoutCookies(page, telegram(900100))
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Откройте «Пик»' })).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
})

test('давно открытое приложение со старыми данными запуска продолжает работать', async ({ page, context }) => {
  expect((await context.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(data => {
    window.Telegram = { WebApp: { initData: data, ready() {}, expand() {} } }
  }, telegram(900100, 3 * 86400))
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
})

test('вошедший однажды открывает «Пик» без данных запуска и без cookie — по сохранённому входу', async ({ page }) => {
  await openWithoutCookies(page, telegram(900100))
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
  // Тот же телефон, но «Пик» открыт значком или ссылкой: Telegram не прислал данные запуска.
  await page.addInitScript(() => { window.Telegram = { WebApp: { initData: '', ready() {}, expand() {} } } })
  await page.route('https://t.me/**', route => route.fulfill({ contentType: 'text/html', body: 'Telegram' }))
  await page.reload()
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
  expect(page.url()).toBe('http://localhost:4387/')
})

test('связь пропала на секунды: «Пик» сам подключается снова, а без связи пишет «Нет связи с сервером»', async ({ page }) => {
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(data => {
    window.Telegram = { WebApp: { initData: data, ready() {}, expand() {} } }
  }, telegram(900100))
  // Первые два запроса входа не доходят до сервера, третий проходит.
  let failures = 2
  await page.route('**/api/auth', route => failures-- > 0 ? route.abort('internetdisconnected') : route.continue())
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('heading', { name: 'Откройте «Пик»' })).toHaveCount(0)

  // Сервер недоступен совсем: после повторов — честный «Нет связи», а не «Откройте «Пик»».
  await page.unroute('**/api/auth')
  await page.route('**/api/auth', route => route.abort('internetdisconnected'))
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Нет связи с сервером' })).toBeVisible({ timeout: 20_000 })
  await page.unroute('**/api/auth')
  await page.getByRole('button', { name: 'Повторить' }).click()
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
})

test('старый встроенный браузер Android без новых функций открывает «Пик»', async ({ page }) => {
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(data => {
    // Как WebView, который давно не обновлялся: нет AbortSignal.timeout, crypto.randomUUID и findLast.
    Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(Array.prototype, 'findLast', { value: undefined, configurable: true, writable: true })
    window.Telegram = { WebApp: { initData: data, ready() {}, expand() {} } }
  }, telegram(900100))
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Нет связи с сервером' })).toHaveCount(0)
})

test('нажатие и удержание кнопки не выделяет её текст', async ({ page }) => {
  await openWithoutCookies(page, telegram(900100))
  const profile = page.getByRole('button', { name: 'Открыть мой профиль' })
  await expect(profile).toBeVisible()
  expect(await profile.evaluate(element => getComputedStyle(element).userSelect)).toBe('none')
  await profile.dblclick()
  expect(await page.evaluate(() => String(window.getSelection()))).toBe('')
})
