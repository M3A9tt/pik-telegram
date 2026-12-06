import { createHmac, randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { token } from '../playwright.config'

function telegram(id: number) {
  const values = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id, first_name: 'Тест' }),
  })
  values.sort()
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  values.set('hash', createHmac('sha256', secret)
    .update([...values].map(([key, value]) => `${key}=${value}`).join('\n')).digest('hex'))
  return values.toString()
}

test('станция поста: привязка по коду, почасовой ввод без Telegram и отключение', async ({ browser, request }) => {
  expect((await request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const counterName = `Корыта ${randomUUID().slice(0, 6)}`
  const counter = await request.post('/api/counters', { data: { name: counterName, target: null, mode: 'piece', zoneId: 'blanks' } })
  expect(counter.ok(), await counter.text()).toBeTruthy()
  const created = await request.post('/api/stations', { data: { name: 'ПК в чистой зоне', zoneId: 'blanks' } })
  expect(created.status(), await created.text()).toBe(201)
  const { id: stationId } = await created.json()
  const pairing = await (await request.post(`/api/stations/${stationId}/code`)).json()
  expect(pairing.code).toMatch(/^[A-Z2-9]{8}$/)

  const station = await browser.newContext()
  const page = await station.newPage()
  expect((await station.request.get('/api/station')).status()).toBe(401)
  await page.goto(`/station?code=${pairing.code}`)
  await expect(page.getByText('Станция: ПК в чистой зоне')).toBeVisible()
  await expect(page).toHaveURL(/\/station$/)
  // Станция не даёт доступа к остальному приложению.
  expect((await station.request.get('/api/bootstrap')).status()).toBe(401)

  await page.getByRole('radio', { name: counterName }).click()
  await page.getByLabel('Годных').fill('120')
  await page.getByLabel('Брак').fill('2')
  await page.getByLabel('Причина, если час просел (необязательно)').fill('стоял пресс 40 мин')
  await page.getByLabel('Брак').press('Enter')
  await expect(page.getByRole('status')).toContainText(`Записано: ${counterName}`)
  const today = page.getByRole('region', { name: 'Сегодня' })
  await expect(today).toContainText('120 шт. · брак 2')
  await expect(today).toContainText('стоял пресс 40 мин')

  const report = await (await request.get('/api/stations')).json()
  expect(report.entries.some((entry: { counterName: string; good: number; note: string }) =>
    entry.counterName === counterName && entry.good === 120 && entry.note === 'стоял пресс 40 мин')).toBeTruthy()

  // Код одноразовый, а будущие часы не принимаются.
  expect((await browser.newContext().then(other => other.request.post('/api/station/pair', { data: { code: pairing.code } }))).status()).toBe(400)
  const board = await (await station.request.get('/api/station')).json()
  const future = await station.request.post('/api/station/entries', {
    data: { id: randomUUID(), counterId: board.counters[0].id, hourStart: Date.now() + 3 * 60 * 60 * 1000, good: 5, defects: 0, note: '' },
  })
  expect(future.status()).toBe(400)

  await today.getByRole('button', { name: 'Удалить' }).click()
  await expect(today).not.toContainText('120 шт.')

  expect((await request.delete(`/api/stations/${stationId}`)).ok()).toBeTruthy()
  expect((await station.request.get('/api/station')).status()).toBe(401)
  await station.close()
})
