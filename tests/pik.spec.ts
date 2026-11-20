import { createHmac, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { token } from '../playwright.config'
import { monitorDefectPositions } from '../lib/defect-positions-schema.mjs'
import type { CountState, Counter, DefectReport, DefectTicket, Member, Summary } from '../lib/types'

function telegram(id: number, invite?: string) {
  const values = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id, first_name: 'Тест' }),
    ...(invite && { start_param: invite }),
  })
  values.sort()
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  values.set('hash', createHmac('sha256', secret)
    .update([...values].map(([key, value]) => `${key}=${value}`).join('\n')).digest('hex'))
  return values.toString()
}

async function open(page: Page, id: number, code?: string) {
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(initData => {
    window.Telegram = { WebApp: { initData, ready() {}, expand() {} } }
  }, telegram(id, code))
  await page.goto('/')
}

async function invite(admin: APIRequestContext, role: string) {
  const response = await admin.post('/api/invites', { data: { role } })
  expect(response.ok()).toBeTruthy()
  return new URL((await response.json()).url).searchParams.get('startapp')!
}

async function enroll(context: BrowserContext, admin: APIRequestContext, id: number, role: string, name: string) {
  const code = await invite(admin, role)
  expect((await context.request.post('/api/auth', { data: { initData: telegram(id, code) } })).ok()).toBeTruthy()
  expect((await context.request.post('/api/join', { data: { name, job: 'Смена 1' } })).ok()).toBeTruthy()
}

test('оператор считает, отмечает брак, восстанавливает очередь и закрывает партию', async ({ page, browser }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const bad = await page.request.post('/api/auth', { data: { initData: telegram(900100).replace('hash=', 'hash=0') } })
  expect(bad.status()).toBe(401)
  await open(page, 900100)
  await page.getByRole('button', { name: 'Новый счётчик' }).click()
  const title = 'Фасовка ' + randomUUID().slice(0, 8)
  await page.getByLabel('Название счётчика').fill(title)
  await page.getByLabel('Всего штук в партии').fill('3')
  await page.getByRole('button', { name: 'Создать счётчик' }).click()
  await expect(page.getByText('Партия №1', { exact: true })).toBeVisible()

  const watcher = await browser.newContext()
  const watcherPage = await watcher.newPage()
  const code = await invite(page.request, 'viewer')
  const watcherId = Date.now()
  await open(watcherPage, watcherId, code)
  await watcherPage.getByLabel('Имя').fill('Наблюдатель Анна')
  await watcherPage.getByLabel('Должность').fill('Мастер')
  await watcherPage.getByRole('button', { name: 'Войти в команду' }).click()
  await expect(watcherPage.getByRole('heading', { name: 'Сводка' })).toBeVisible()
  await watcherPage.getByLabel('Счётчик').selectOption({ label: title })
  await expect(watcherPage.getByRole('button', { name: 'Подсчёт', exact: true })).toHaveCount(0)
  const reuse = await browser.newContext()
  await reuse.request.post('/api/auth', { data: { initData: telegram(watcherId + 1, code) } })
  expect((await reuse.request.post('/api/join', { data: { name: 'Другой сотрудник', job: 'Мастер' } })).status()).toBe(403)
  await reuse.close()

  const send = '**/api/counters/*/actions'
  await page.route(send, route => route.abort())
  const tap = page.getByRole('button', { name: '1 штука' })
  await tap.click()
  await tap.click()
  await expect(page.locator('.score strong')).toHaveText('2')
  await expect(page.getByRole('status')).toContainText('Ожидают связи')
  expect((await watcherPage.request.get('/api/summary')).ok()).toBeTruthy()

  // The first server response is lost after PostgreSQL has saved it.
  await page.unroute(send)
  await page.route(send, async route => {
    const saved = await route.fetch()
    expect(saved.ok()).toBeTruthy()
    await route.abort()
  }, { times: 1 })
  await page.reload()
  await expect(page.locator('.score strong')).toHaveText('2', { timeout: 15000 })
  await expect(page.getByRole('status')).toHaveCount(0)
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await page.getByRole('button', { name: 'Отмена' }).click()
  await expect(page.locator('.score strong')).toHaveText('2')
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await page.getByLabel('Что забраковано').fill('Тестовая деталь')
  await page.getByLabel('Что не так').fill('Царапина')
  await page.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.locator('.score strong')).toHaveText('2')
  await expect(page.locator('.count-details')).toContainText('Годные 1')
  await expect(page.locator('.recent-defect strong')).toHaveText('Брак записан · Б-' + title + '-1')
  await expect(page.getByRole('button', { name: 'Брак', exact: true })).toBeDisabled()
  await tap.click()
  await expect(page.getByRole('progressbar', { name: 'Готовность партии' })).toHaveAttribute('value', '3')
  await expect(tap).toHaveCount(0)
  await page.getByRole('button', { name: 'Закрыть партию', exact: true }).click()
  const confirmation = page.getByRole('dialog')
  await confirmation.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(confirmation).toBeVisible()
  await confirmation.getByLabel('Тип брака').fill('Царапина на корпусе')
  await confirmation.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №2')).toBeVisible()
  await expect(page.locator('.score strong')).toHaveText('0')
  await expect(page.locator('.timer').filter({ hasText: 'Партии' }).locator('strong')).not.toHaveText('—')

  const closed = watcherPage.getByRole('article').filter({ hasText: title + ' · №1' })
  await expect(closed.getByText('Есть брак', { exact: true })).toBeVisible({ timeout: 10000 })
  await expect(closed.getByText('Неполная партия', { exact: true })).toHaveCount(0)
  await expect(closed.getByText('Брак при закрытии · Царапина на корпусе')).toBeVisible()
  await expect(watcherPage.locator('.stat').filter({ hasText: 'Всего штук' }).locator('strong')).toHaveText('3')
  await expect(watcherPage.locator('.stat').filter({ hasText: 'Закрыто партий' }).locator('strong')).toHaveText('1')
  await watcherPage.getByLabel('Период').selectOption('today')
  await expect(watcherPage.getByText(title + ' · №1')).toBeVisible()
  const counters = (await (await page.request.get('/api/bootstrap')).json()).counters as Counter[]
  const counter = counters.find(counter => counter.name === title)!
  const denied = await watcherPage.request.post(`/api/counters/${counter.id}/actions`, {
    data: { id: randomUUID(), batchId: randomUUID(), kind: 'unit', tappedAt: Date.now() },
  })
  expect(denied.status()).toBe(403)
  await watcherPage.getByLabel('Сотрудник').selectOption(String(watcherId))
  await expect(watcherPage.locator('.stat').filter({ hasText: 'Всего штук' }).locator('strong')).toHaveText('0')
  await watcherPage.getByLabel('Сотрудник').selectOption('900100')
  await expect(watcherPage.locator('.stat').filter({ hasText: 'Всего штук' }).locator('strong')).toHaveText('3')

  expect((await page.request.patch('/api/counters/' + counter.id, {
    data: { name: title + ' B', target: 5 },
  })).ok()).toBeTruthy()
  const history: Summary = await (await page.request.get('/api/summary?counter=' + counter.id)).json()
  expect(history.batches[0]).toMatchObject({ target: 3, good: 2, defects: 1, label: '' })
  expect(history.open[0]).toMatchObject({ target: 3, label: '' })

  const revoked = await page.request.patch('/api/members/' + watcherId, {
    data: { name: 'Наблюдатель Анна', job: 'Мастер', active: false, role: 'viewer' },
  })
  expect(revoked.ok()).toBeTruthy()
  await expect(watcherPage.getByText('Доступ к команде закрыт.')).toBeVisible({ timeout: 10000 })
  expect((await watcherPage.request.get('/api/summary')).status()).toBe(403)
  expect(errors).toEqual([])
  await watcher.close()
})

test('одновременные действия не переполняют и не закрывают партию дважды', async ({ browser }) => {
  const admin = await browser.newContext()
  const first = await browser.newContext()
  const second = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const firstId = Date.now()
  await enroll(first, admin.request, firstId, 'operator', 'Оператор 1')
  await enroll(second, admin.request, firstId + 1, 'operator', 'Оператор 2')
  const created = await admin.request.post('/api/counters', { data: { name: 'Параллельный подсчёт', target: 2 } })
  expect(created.status()).toBe(201)
  const counter: Counter = await created.json()
  const url = `/api/counters/${counter.id}`
  const state: CountState = await (await first.request.get(url)).json()
  const act = (kind: string, at = Date.now()) => ({ id: randomUUID(), batchId: state.batch.id, kind, tappedAt: at })
  const post = (context: BrowserContext, data: ReturnType<typeof act>) => context.request.post(url + '/actions', { data })
  const initial = act('unit', Date.now() - 3000)
  expect((await post(first, initial)).status()).toBe(200)
  const firstTap = act('unit')
  const secondTap = act('unit')
  const results = await Promise.all([post(first, firstTap), post(second, secondTap)])
  expect(results.map(result => result.status()).sort()).toEqual([200, 409])
  const timer1: CountState = await (await first.request.get(url)).json()
  const timer2: CountState = await (await second.request.get(url)).json()
  expect(timer1.unit.length + timer2.unit.length).toBe(2)
  const winner = results[0].ok() ? first : second
  const accepted = results[0].ok() ? firstTap : secondTap
  expect((await post(winner, accepted)).status()).toBe(200)
  const close1 = act('close')
  const close2 = act('close')
  const closed = await Promise.all([post(first, close1), post(second, close2)])
  expect(closed.map(result => result.status()).sort()).toEqual([200, 409])
  const [one, two] = await Promise.all([first.request.get(url), second.request.get(url)])
  const [a, b] = [await one.json(), await two.json()] as CountState[]
  expect(a.batch.number).toBe(2)
  expect(b.batch).toEqual(a.batch)
  expect(a.close.length + b.close.length).toBe(1)
  const stats: Summary = await (await admin.request.get('/api/summary?counter=' + counter.id)).json()
  expect([stats.total, stats.good, stats.defects, stats.closed]).toEqual([2, 2, 0, 1])
  const members: Member[] = await (await admin.request.get('/api/members')).json()
  expect(stats.batches[0].closerName).toBe(members.find(member => member.id === String(firstId + Number(!closed[0].ok())))?.name)
  await Promise.all([admin.close(), first.close(), second.close()])
})

test('личная смена, перерыв без связи и сводка наблюдателя', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const operatorId = Date.now()
  await enroll(page.context(), admin.request, operatorId, 'operator', 'Оператор смены')
  const watcher = await browser.newContext()
  await enroll(watcher, admin.request, operatorId + 1, 'viewer', 'Наблюдатель смены')
  await page.goto('/')
  const shift = page.getByRole('region', { name: 'Моя смена' })
  await shift.getByRole('button', { name: 'Начать смену' }).click()
  await expect(shift.getByText('Смена идёт')).toBeVisible()
  await expect(shift.getByText('Отметка ожидает сохранения')).toHaveCount(0)

  await page.route('**/api/shift/actions', route => route.abort())
  await shift.getByRole('button', { name: 'Начать перерыв' }).click()
  await expect(shift.getByText('Перерыв', { exact: true })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Ожидают связи')
  await shift.getByRole('button', { name: 'Продолжить' }).click()
  await shift.getByRole('button', { name: 'Начать перерыв' }).click()
  await shift.getByRole('button', { name: 'Завершить смену' }).click()
  await expect(page.getByRole('dialog')).toContainText('Текущий перерыв закончится вместе со сменой.')
  await page.getByRole('button', { name: 'Завершить', exact: true }).click()
  await expect(shift.getByText('Смена завершена')).toBeVisible()

  await page.unroute('**/api/shift/actions')
  await page.route('**/api/shift/actions', async route => {
    expect((await route.fetch()).ok()).toBeTruthy()
    await route.abort()
  }, { times: 1 })
  await page.reload()
  await expect(shift.getByText('Смена завершена')).toBeVisible({ timeout: 15000 })
  await expect(page.getByRole('status')).toHaveCount(0)
  const watcherPage = await watcher.newPage()
  await watcherPage.goto('/')
  await watcherPage.getByRole('button', { name: 'Смены', exact: true }).click()
  await watcherPage.getByLabel('Сотрудник').selectOption(String(operatorId))
  await expect(watcherPage.getByText('Оператор смены', { exact: true })).toBeVisible()
  await expect(watcherPage.getByText('Конец смены', { exact: true })).toBeVisible()
  await watcherPage.getByText('Перерывы (2)').click()
  await expect(watcherPage.locator('.shift-history details li')).toHaveCount(2)

  const stats: Summary = await (await watcher.request.get('/api/summary?actor=' + operatorId)).json()
  const [logged] = stats.shifts.history
  expect(logged.breaks).toHaveLength(2)
  expect(logged.breaks[1].endedAt).toBe(logged.endedAt)
  expect(stats.shifts.workMs + stats.shifts.breakMs).toBe(Date.parse(logged.endedAt!) - Date.parse(logged.startedAt))
  const denied = await watcher.request.post('/api/shift/actions', {
    data: { id: randomUUID(), kind: 'start', tappedAt: Date.now(), expected: null },
  })
  expect(denied.status()).toBe(403)
  await Promise.all([admin.close(), watcher.close()])
})

test('учитывает только время внутри периода и защищает от одновременных отметок', async ({ browser }) => {
  const admin = await browser.newContext()
  const operator = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const id = Date.now()
  await enroll(operator, admin.request, id, 'operator', 'Оператор отчёта')
  const begin = Date.now() - 600_000
  const mark = (id: string, kind: string, tappedAt: number, expected: string | null) =>
    operator.request.post('/api/shift/actions', { data: { id, kind, tappedAt, expected } })
  const starts = [randomUUID(), randomUUID()]
  const race = await Promise.all(starts.map(id => mark(id, 'start', begin, null)))
  expect(race.map(result => result.status()).sort()).toEqual([200, 409])
  const start = starts[race[0].ok() ? 0 : 1]
  const pause = randomUUID()
  const resume = randomUUID()
  expect((await mark(pause, 'pause', begin + 120_000, start)).ok()).toBeTruthy()
  expect((await mark(resume, 'resume', begin + 240_000, pause)).ok()).toBeTruthy()
  expect((await mark(randomUUID(), 'end', begin + 360_000, resume)).ok()).toBeTruthy()
  const params = new URLSearchParams({
    actor: String(id), from: new Date(begin + 180_000).toISOString(), to: new Date(begin + 300_000).toISOString(),
  })
  const result = await admin.request.get('/api/summary?' + params)
  expect(result.ok()).toBeTruthy()
  const report = (await result.json() as Summary).shifts
  expect([report.workMs, report.breakMs]).toEqual([60_000, 60_000])
  expect(report.history).toHaveLength(1)
  await Promise.all([admin.close(), operator.close()])
})

test('поштучный счётчик считает без нормы и не создаёт партии', async ({ page }) => {
  await open(page, 900100)
  await page.getByRole('button', { name: 'Новый счётчик' }).click()
  await page.getByLabel('Режим подсчёта').selectOption('piece')
  await expect(page.getByLabel('Всего штук в партии')).toHaveCount(0)
  const title = 'Поштучный ' + randomUUID().slice(0, 8)
  await page.getByLabel('Название счётчика').fill(title)
  await page.getByRole('button', { name: 'Создать счётчик' }).click()
  await expect(page.getByText('Поштучный подсчёт', { exact: true })).toBeVisible()
  await expect(page.getByRole('progressbar')).toHaveCount(0)
  await expect(page.locator('.timer').filter({ hasText: 'Партии' })).toHaveCount(0)
  const tap = page.getByRole('button', { name: '1 штука' })
  for (let count = 0; count < 5; count++) await tap.click()
  await expect(page.locator('.score strong')).toHaveText('5')
  await expect(page.locator('.timer strong')).not.toHaveText('—')
  await expect(page.getByRole('button', { name: 'Закрыть партию' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await page.getByLabel('Что забраковано').fill('Тестовая деталь')
  await page.getByLabel('Что не так').fill('Царапина')
  await page.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.locator('.score strong')).toHaveText('4')
  await expect(page.getByRole('status')).toHaveCount(0)
  await page.getByRole('button', { name: 'Настройки счётчика' }).click()
  const renamed = title + ' B'
  await page.getByLabel('Название счётчика').fill(renamed)
  await expect(page.getByLabel('Всего штук в партии')).toHaveCount(0)
  await page.getByRole('button', { name: 'Сохранить' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const counters: Counter[] = (await (await page.request.get('/api/bootstrap')).json()).counters
  const counter = counters.find(item => item.name === renamed)!
  expect(counter.target).toBeNull()
  const path = '/api/counters/' + counter.id
  const state: CountState = await (await page.request.get(path)).json()
  expect((await page.request.post(path + '/actions', {
    data: { id: randomUUID(), batchId: state.batch.id, kind: 'close', tappedAt: Date.now() },
  })).status()).toBe(409)
  const report: Summary = await (await page.request.get('/api/summary?counter=' + counter.id)).json()
  expect([report.total, report.good, report.defects, report.closed]).toEqual([5, 4, 1, 0])
  expect(report.open).toEqual([])
  expect(report.batches).toEqual([])
  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  await expect(page.getByLabel('Счётчик')).toHaveValue(counter.id)
  await expect(page.locator('.stat').filter({ hasText: 'Всего штук' }).locator('strong')).toHaveText('5')
  await expect(page.getByRole('heading', { name: 'Открытые партии' })).toHaveCount(0)
})

test('владелец выдаёт админку и доверенную правку, каждая правка попадает в историю смены', async ({ page, browser }) => {
  await open(page, 900100)
  await expect(page.getByRole('button', { name: 'Команда' })).toBeVisible()
  const trusted = await browser.newContext()
  const delegate = await browser.newContext()
  const id = Date.now()
  const name = 'Доверенный ' + id
  const adminName = 'Админ ' + id
  await enroll(trusted, page.request, id, 'operator', name)
  await enroll(delegate, page.request, id + 1, 'operator', adminName)
  await page.getByRole('button', { name: 'Команда' }).click()
  await page.getByRole('button', { name: new RegExp(adminName) }).click()
  await page.getByRole('dialog').getByLabel('Роль').selectOption('admin')
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByRole('button', { name: new RegExp(adminName + '.*Администратор') })).toBeVisible()
  expect((await delegate.request.post('/api/invites', { data: { role: 'admin' } })).status()).toBe(403)
  expect((await delegate.request.patch('/api/members/' + id, {
    data: { name, job: 'Смена 1', active: true, role: 'admin' },
  })).status()).toBe(403)

  const create = async (name: string, target: number | null): Promise<Counter> =>
    (await page.request.post('/api/counters', { data: { name, target } })).json()
  const pieces = await create('Детали ' + id, null)
  const batches = await create('Партии ' + id, 2)
  const count = async (counter: Counter): Promise<CountState> =>
    (await (await trusted.request.get('/api/counters/' + counter.id)).json())
  const postAction = (counter: Counter, batchId: string, kind: string, itemId?: string) =>
    trusted.request.post('/api/counters/' + counter.id + '/actions',
      { data: { id: randomUUID(), batchId, kind, itemId, tappedAt: Date.now() } })
  const editPiece = () => {
    const values = { good: 0, defects: 1, label: '', target: null }
    return { expected: { ...values, good: 1, defects: 0, closed: false }, values, reason: 'Сверка остатков' }
  }
  const privilegedEdit = () => ({ ...editPiece(), action: 'mode', mode: 'set', reset: false })
  const piece = (await count(pieces)).batch
  expect((await postAction(pieces, piece.id, 'unit')).ok()).toBeTruthy()
  const route = '/api/batches/' + piece.id
  expect((await trusted.request.patch(route, { data: privilegedEdit() })).status()).toBe(403)
  expect((await page.request.patch(route, { data: editPiece() })).status()).toBe(409)
  await page.getByRole('button', { name: new RegExp(name) }).click()
  await page.getByLabel('Расширенные права на партии').check()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByRole('button', { name: new RegExp(name + '.*Расширенные права на партии') })).toBeVisible()
  expect((await trusted.request.patch(route, { data: editPiece() })).status()).toBe(409)
  const granted = (await (await trusted.request.get('/api/bootstrap')).json()).user as Member
  expect(Math.abs(Date.parse(granted.count_edit_until!) - (Date.now() + 86_400_000))).toBeLessThan(10000)

  const operator = await trusted.newPage()
  await operator.goto('/')
  await operator.getByRole('button', { name: 'Начать смену' }).click()
  await expect(operator.getByText('Отметка ожидает сохранения')).toHaveCount(0)
  await operator.getByLabel('Счётчик').selectOption(pieces.id)
  const prior = await count(pieces)
  await operator.getByRole('button', { name: 'Исправить подсчёт' }).click()
  const form = operator.getByRole('dialog')
  await form.getByLabel('Годные').fill('0')
  await form.getByLabel('Брак').fill('1')
  await form.getByLabel('Что забраковано').fill('Тестовая деталь')
  await form.getByLabel('Что не так').fill('Царапина')
  await form.getByLabel('Причина правки').fill('Сверка остатков')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(form).toHaveCount(0)
  await expect(operator.locator('.score strong')).toHaveText('0')
  await expect(operator.getByRole('button', { name: 'Брак', exact: true })).toBeDisabled()
  expect((await count(pieces)).unit).toEqual(prior.unit)
  expect((await trusted.request.patch(route, { data: editPiece() })).status()).toBe(409)

  await operator.getByLabel('Счётчик').selectOption(batches.id)
  await operator.getByRole('button', { name: 'Редактировать партию', exact: true }).click()
  await form.getByLabel('Название партии').fill('Проверка')
  await form.getByLabel('Годные').fill('2')
  await form.getByLabel('Причина правки').fill('Ручная сверка партии')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await operator.getByRole('button', { name: 'Закрыть партию' }).click()
  await expect(operator.getByText('Партия №2', { exact: true })).toBeVisible()
  await operator.getByRole('button', { name: 'Сводка', exact: true }).click()
  await operator.getByLabel('Счётчик').selectOption(batches.id)
  await operator.getByRole('article').filter({ hasText: batches.name })
    .getByRole('button', { name: 'Редактировать партию №1', exact: true }).click()
  await form.getByLabel('Название партии').fill('Проверка после смены')
  await form.getByLabel('Годные').fill('3')
  await form.getByLabel('Причина правки').fill('Дополнительная штука')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(operator.getByText(batches.name + ' · №1 · Проверка после смены')).toBeVisible()

  const getSummary = async (query: string): Promise<Summary> =>
    (await (await page.request.get('/api/summary?' + query)).json())
  const batchSummary = await getSummary('counter=' + batches.id)
  expect([batchSummary.good, batchSummary.closed, batchSummary.batches[0].target]).toEqual([3, 1, 2])
  expect((await getSummary('counter=' + pieces.id + '&actor=' + id)).defects).toBe(1)
  const audit = (await getSummary('actor=' + id)).shifts.history[0].corrections
  expect(audit.map(item => item.reason)).toEqual(['Дополнительная штука', 'Ручная сверка партии', 'Сверка остатков'])
  expect(audit[2]).toMatchObject({ before: { good: 1, defects: 0 }, after: { good: 0, defects: 1 } })

  const expiry = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try {
    await expiry.query("UPDATE members SET count_edit_until=now() - interval '1 second' WHERE id=$1", [String(id)])
    expect((await trusted.request.patch(route, { data: privilegedEdit() })).status()).toBe(403)
  } finally { await expiry.end() }
  expect((await delegate.request.post('/api/shift/actions', {
    data: { id: randomUUID(), kind: 'start', expected: null, tappedAt: Date.now() },
  })).ok()).toBeTruthy()
  const adminEdit = await delegate.request.patch(route, {
    data: { expected: { good: 0, defects: 1, label: '', target: null, closed: false },
      values: { good: 2, defects: 1, label: '', target: null }, reason: 'Административная сверка' },
  })
  expect(adminEdit.ok(), await adminEdit.text()).toBeTruthy()

  await page.getByRole('button', { name: new RegExp(name) }).click()
  await page.getByLabel('Расширенные права на партии').uncheck()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect((await trusted.request.patch(route, { data: privilegedEdit() })).status()).toBe(403)
  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  await page.getByRole('button', { name: 'Смены', exact: true }).click()
  await page.getByLabel('Сотрудник').selectOption(String(id))
  await page.getByText('Правки подсчёта (3)').click()
  await expect(page.getByText('Причина · Сверка остатков')).toBeVisible()
  await Promise.all([trusted.close(), delegate.close()])
})

test('во время перерыва тап и закрытие блокируются лично, включая задержанный запрос', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const id = Date.now()
  await enroll(page.context(), admin.request, id, 'operator', 'На перерыве')
  const counter: Counter = await (await admin.request.post('/api/counters', { data: { name: 'Пауза ' + id, target: 1 } })).json()
  const endpoint = '/api/counters/' + counter.id
  const state: CountState = await (await page.request.get(endpoint)).json()
  const act = (who: APIRequestContext, kind: string, tappedAt = Date.now()) => who.post(endpoint + '/actions', {
    data: { kind, tappedAt, batchId: state.batch.id, id: randomUUID() },
  })
  await page.goto('/')
  await page.getByLabel('Счётчик').selectOption(counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: 'Начать перерыв' }).click()
  await expect(page.getByRole('button', { name: 'Подсчёт на паузе' })).toBeDisabled()
  await expect(page.getByRole('status')).toHaveCount(0)
  const during = Date.now()
  expect((await act(page.request, 'unit', during)).status()).toBe(409)
  expect((await act(admin.request, 'unit')).ok()).toBeTruthy()
  expect((await act(page.request, 'close')).status()).toBe(409)
  await page.getByRole('button', { name: 'Продолжить' }).click()
  await expect(page.getByRole('status')).toHaveCount(0)
  expect((await act(page.request, 'close', during)).status()).toBe(409)
  await page.getByRole('button', { name: 'Закрыть партию' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()
  await admin.close()
})

test('на перерыве можно сменить тип с сохранением или обнулением и удалить партию с подтверждением', async ({ page }) => {
  await open(page, 900100)
  await expect(page.getByRole('button', { name: 'Новый счётчик' })).toBeVisible()
  const initial = await page.request.post('/api/counters', { data: { name: 'Тип ' + randomUUID().slice(0, 8), target: 4 } })
  expect(initial.status()).toBe(201)
  const counter: Counter = await initial.json()
  await page.reload()
  await page.locator('.counter-select select').selectOption(counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(page.locator('.score strong')).toHaveText('1')
  await page.getByRole('button', { name: 'Начать перерыв' }).click()
  await expect(page.getByRole('button', { name: 'Подсчёт на паузе' })).toBeDisabled()
  await expect(page.getByRole('status')).toHaveCount(0)
  const endpoint = '/api/counters/' + counter.id
  const editButton = () => page.getByRole('button', { name: 'Редактировать партию', exact: true })
  const load = async (): Promise<CountState> => (await (await page.request.get(endpoint)).json())
  const getSummary = async (): Promise<Summary> =>
    (await (await page.request.get('/api/summary?counter=' + counter.id)).json())
  const original = (await load()).batch
  const edit = page.getByRole('dialog')
  await editButton().click()
  await edit.getByLabel('Тип подсчёта').selectOption('set')
  await expect(edit.getByText('Обнулить текущий подсчёт?')).toBeVisible()
  await edit.getByLabel('Причина правки').fill('Перешли на комплекты')
  await edit.getByRole('button', { name: 'Изменить тип подсчёта' }).click()
  await expect(edit).toBeVisible()
  await edit.getByLabel('Сохранить числа в новом типе').check()
  await edit.getByRole('button', { name: 'Изменить тип подсчёта' }).click()
  await expect(page.getByText('Подсчёт комплектов')).toBeVisible()
  await expect(page.locator('.score strong')).toHaveText('1')
  expect((await getSummary()).sets).toEqual({ total: 1, good: 1, defects: 0 })
  expect((await getSummary()).total).toBe(0)

  await page.getByRole('button', { name: 'Продолжить' }).click()
  await expect(page.getByRole('status')).toHaveCount(0)
  const stale = await page.request.post(endpoint + '/actions', {
    data: { id: randomUUID(), batchId: original.id, modeVersion: original.modeVersion, kind: 'unit', tappedAt: Date.now() },
  })
  expect(stale.status()).toBe(409)
  await page.getByRole('button', { name: '1 комплект' }).click()
  await expect(page.locator('.score strong')).toHaveText('2')
  await expect(page.getByRole('status')).toHaveCount(0)

  await page.getByRole('button', { name: 'Исправить подсчёт' }).click()
  await edit.getByLabel('Тип подсчёта').selectOption('batch')
  await edit.getByLabel('Норма партии').fill('1')
  await edit.getByLabel('Обнулить годные и брак').check()
  await edit.getByLabel('Причина правки').fill('Начинаем партию с нуля')
  await edit.getByRole('button', { name: 'Изменить тип подсчёта' }).click()
  await expect(page.locator('.score strong')).toHaveText('0')
  await expect(page.getByRole('progressbar')).toBeVisible()
  const reset = (await load()).batch
  expect(reset.mode).toBe('batch')
  expect((await getSummary()).sets.total).toBe(0)

  await page.getByRole('button', { name: '1 штука' }).click()
  await page.getByRole('button', { name: 'Закрыть партию' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  await page.getByLabel('Счётчик').selectOption(counter.id)
  await page.getByRole('article').filter({ hasText: counter.name })
    .getByRole('button', { name: 'Редактировать партию №1', exact: true }).click()
  await expect(edit.getByLabel('Тип подсчёта')).toHaveCount(0)
  await edit.getByRole('button', { name: 'Удалить партию', exact: true }).click()
  await edit.getByLabel('Причина правки').fill('Ошибочная партия')
  await edit.getByLabel('Подтверждаю удаление партии').check()
  await edit.getByRole('button', { name: 'Удалить окончательно из сводки' }).click()
  await expect(edit).toHaveCount(0)
  expect((await getSummary()).batches).toEqual([])
  expect((await getSummary()).closed).toBe(0)

  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()
  await editButton().click()
  await edit.getByRole('button', { name: 'Удалить партию', exact: true }).click()
  await edit.getByLabel('Причина правки').fill('Замена открытой партии')
  await edit.getByLabel('Подтверждаю удаление партии').check()
  await edit.getByRole('button', { name: 'Удалить окончательно из сводки' }).click()
  await expect(page.getByText('Партия №3', { exact: true })).toBeVisible()
  const audit = (await getSummary()).shifts.history.find(shift => shift.corrections.some(item => item.reason === 'Ошибочная партия'))!.corrections
  expect(audit).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: 'mode', before: expect.objectContaining({ mode: 'batch', good: 1 }), after: expect.objectContaining({ mode: 'set', good: 1 }) }),
    expect.objectContaining({ action: 'mode', before: expect.objectContaining({ mode: 'set', good: 2 }), after: expect.objectContaining({ mode: 'batch', good: 0 }) }),
    expect.objectContaining({ action: 'delete', reason: 'Ошибочная партия', before: expect.objectContaining({ good: 1 }) }),
  ]))
})

test('таймеры тапов и партий стоят на перерыве и вычитают его из интервалов', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Таймер перерыва')
  const counter: Counter = await (await admin.request.post('/api/counters', {
    data: { name: 'Таймер ' + actor, target: 1 },
  })).json()
  const endpoint = '/api/counters/' + counter.id
  const state = async (): Promise<CountState> => (await (await page.request.get(endpoint)).json())
  const now = Date.now()
  const mark = async (kind: string, offset: number, expected: string | null) => {
    const id = randomUUID()
    const response = await page.request.post('/api/shift/actions', { data: { id, kind, expected, tappedAt: now + offset } })
    expect(response.ok(), await response.text()).toBeTruthy()
    return id
  }
  const act = async (kind: string, offset: number) => {
    const { batch } = await state()
    const response = await page.request.post(endpoint + '/actions', {
      data: { kind, tappedAt: now + offset, batchId: batch.id, id: randomUUID() },
    })
    expect(response.ok(), await response.text()).toBeTruthy()
  }
  const shift = await mark('start', -60_000, null)
  await act('unit', -50_000)
  await act('close', -48_000)
  const pause = await mark('pause', -45_000, shift)

  await page.clock.install({ time: new Date(now) })
  await page.goto('/')
  await page.getByLabel('Счётчик').selectOption(counter.id)
  const taps = page.locator('.timer').filter({ hasText: 'Тапы' })
  const batches = page.locator('.timer').filter({ hasText: 'Партии' })
  await expect(taps.getByText('На паузе')).toBeVisible()
  await expect(batches.getByText('На паузе')).toBeVisible()
  await expect(taps.locator('strong')).toHaveText('5 с')
  await expect(batches.locator('strong')).toHaveText('3 с')
  await page.clock.fastForward(5000)
  await expect(taps.locator('strong')).toHaveText('5 с')
  await expect(batches.locator('strong')).toHaveText('3 с')

  await mark('resume', -15_000, pause)
  await act('unit', -10_000)
  await act('close', -8_000)
  await page.reload()
  await expect(taps.getByText('Между: 10 с')).toBeVisible()
  await expect(batches.getByText('Между: 10 с')).toBeVisible()
  await expect(taps.getByText('На паузе')).toHaveCount(0)
  const before = await taps.locator('strong').textContent()
  await page.clock.fastForward(5000)
  await expect(taps.locator('strong')).not.toHaveText(before!)
  await admin.close()
})

test('счётчик оператора виден всей команде и доступен для общего подсчёта', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const other = await browser.newContext()
  const viewer = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Владелец счётчика')
  await enroll(other, admin.request, actor + 1, 'operator', 'Другой оператор')
  await enroll(viewer, admin.request, actor + 2, 'viewer', 'Наблюдатель счётчика')
  const common: Counter = await (await admin.request.post('/api/counters', {
    data: { name: 'Общий ' + actor, target: 2 },
  })).json()
  expect(common.owner_id).toBeNull()

  await page.goto('/')
  await page.getByRole('button', { name: 'Новый счётчик' }).click()
  const form = page.getByRole('dialog', { name: 'Новый счётчик' })
  const name = 'Комплекты ' + actor
  await form.getByLabel('Название счётчика').fill(name)
  await form.getByLabel('Режим подсчёта').selectOption('set')
  await form.getByRole('button', { name: 'Создать счётчик' }).click()
  await expect(page.getByText('Подсчёт комплектов')).toBeVisible()
  await expect(page.locator('.counter-select optgroup')).toHaveCount(0)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 комплект' }).click()
  await expect(page.locator('.score strong')).toHaveText('1')
  await expect(page.getByRole('status')).toHaveCount(0)

  const list = async (request: APIRequestContext): Promise<Counter[]> => (await (await request.get('/api/bootstrap')).json()).counters
  const own = (await list(page.request)).find(item => item.name === name)!
  expect(own.owner_id).toBe(String(actor))
  for (const request of [other.request, viewer.request, admin.request]) {
    expect((await list(request)).map(item => item.id)).toEqual(expect.arrayContaining([common.id, own.id]))
  }

  const path = '/api/counters/' + own.id
  const state: CountState = await (await page.request.get(path)).json()
  for (const request of [other.request, viewer.request, admin.request]) {
    expect((await request.get(path)).ok()).toBeTruthy()
  }
  const tap = (request: APIRequestContext) => request.post(path + '/actions', {
    data: { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() },
  })
  expect((await tap(other.request)).ok()).toBeTruthy()
  expect((await tap(admin.request)).ok()).toBeTruthy()
  expect((await tap(viewer.request)).status()).toBe(403)
  expect((await other.request.patch(path, { data: { name: 'Х', target: null } })).status()).toBe(404)
  expect((await page.request.patch('/api/counters/' + common.id, { data: { name: 'Х', target: 2 } })).status()).toBe(404)
  expect((await viewer.request.post('/api/counters', { data: { name: 'Попытка', target: null } })).status()).toBe(403)

  expect((await admin.request.patch('/api/members/' + (actor + 1), {
    data: { name: 'Другой оператор', job: 'Смена 1', active: true, role: 'operator', canEditCounts: true },
  })).ok()).toBeTruthy()
  expect((await other.request.post('/api/shift/actions', {
    data: { id: randomUUID(), kind: 'start', expected: null, tappedAt: Date.now() },
  })).ok()).toBeTruthy()
  const values = { label: '', target: null, good: 3, defects: 0 }
  const edit = (request: APIRequestContext, before: number, after: number) => request.patch('/api/batches/' + state.batch.id, {
    data: { expected: { ...values, good: before, closed: false }, values: { ...values, good: after }, reason: 'Сверка общего подсчёта' },
  })
  expect((await edit(viewer.request, 3, 1)).status()).toBe(403)
  expect((await edit(page.request, 3, 1)).ok()).toBeTruthy()
  expect((await edit(other.request, 1, 4)).ok()).toBeTruthy()

  const stats = async (request: APIRequestContext): Promise<Summary> =>
    (await (await request.get('/api/summary?counter=' + own.id)).json())
  for (const request of [page.request, admin.request, other.request, viewer.request]) {
    expect((await stats(request)).sets.total).toBe(4)
  }
  const observer = await viewer.newPage()
  await observer.goto('/')
  await observer.getByLabel('Счётчик', { exact: true }).selectOption(own.id)
  await expect(observer.locator('.stat').filter({ hasText: 'Всего комплектов' }).locator('strong')).toHaveText('4')

  await page.getByRole('button', { name: 'Настройки счётчика' }).click()
  await page.getByLabel('Название счётчика').fill(name + ' Б')
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.locator('.counter-select select option:checked')).toHaveText(name + ' Б')
  await Promise.all([admin.close(), other.close(), viewer.close()])
})

test('вход без загрузки SDK Telegram и внесение готового подсчёта без дублей', async ({ page, browser }) => {
  const owner = await browser.newContext()
  const setup = await browser.newContext()
  expect((await owner.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const adminId = Date.now()
  await enroll(setup, owner.request, adminId, 'admin', 'Администратор подсчёта')
  await setup.close()
  const created = await owner.request.post('/api/counters', { data: { name: 'Готовый подсчёт ' + adminId, target: 8 } })
  expect(created.status()).toBe(201)
  const counter: Counter = await created.json()
  const endpoint = '/api/counters/' + counter.id

  let releaseSdk!: () => void
  let requestedSdk!: () => void
  const blocked = new Promise<void>(done => { releaseSdk = done })
  const requested = new Promise<void>(done => { requestedSdk = done })
  await page.route('https://telegram.org/**', async route => {
    requestedSdk()
    await blocked
    await route.abort().catch(() => {})
  })
  await page.addInitScript(() => {
    window.TelegramWebviewProxy = { postEvent: (name, payload) => {
      if (name === 'web_app_ready' && payload === JSON.stringify('')) document.documentElement?.setAttribute('data-telegram-ready', 'yes')
    } }
  })
  try {
    const fragment = new URLSearchParams({ tgWebAppData: telegram(adminId), tgWebAppPlatform: 'android' })
    await page.goto('/#' + fragment, { waitUntil: 'domcontentloaded' })
    await requested
    await expect(page.getByText('Администратор подсчёта', { exact: true })).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-telegram-ready', 'yes')
    await page.locator('.counter-select select').selectOption(counter.id)
    await page.getByRole('button', { name: 'Начать смену' }).click()
    await expect(page.getByRole('status')).toHaveCount(0)
    await page.getByRole('button', { name: 'Добавить подсчитанное' }).click()
    const form = page.getByRole('dialog')
    await form.getByLabel('Годных добавить').fill('4')
    await form.getByLabel('Брака добавить').fill('1')
    await form.getByLabel('Что забраковано').fill('Тестовая деталь')
    await form.getByLabel('Что не так').fill('Царапина')
    await form.getByLabel('Причина записи').fill('Утренний пересчёт')
    const current: CountState = await (await (await owner.request.get(endpoint)).json())
    expect((await owner.request.post(endpoint + '/actions', {
      data: { id: randomUUID(), batchId: current.batch.id, kind: 'unit', tappedAt: Date.now() },
    })).ok()).toBeTruthy()
    await page.route('**/api/batches/*', async route => {
      expect((await route.fetch()).ok()).toBeTruthy()
      await route.abort()
    }, { times: 1 })
    const submit = form.getByRole('button', { name: 'Добавить к итогу' })
    await submit.click()
    await expect(form.getByRole('alert')).toBeVisible()
    await submit.click()
    await expect(form).toHaveCount(0)
    await expect(page.locator('.score strong')).toHaveText('6')

    await page.getByRole('button', { name: 'Добавить подсчитанное' }).click()
    await form.getByLabel('Годных добавить').fill('4')
    await form.getByLabel('Причина записи').fill('Переполнение партии')
    await submit.click()
    await expect(form.getByRole('alert')).toContainText('В этой партии осталось 2 шт. до нормы.')
    const summary: Summary = await (await owner.request.get('/api/summary?counter=' + counter.id + '&actor=' + adminId)).json()
    expect([summary.good, summary.defects, summary.total]).toEqual([4, 1, 5])
    expect(summary.shifts.history[0].corrections).toEqual([
      expect.objectContaining({ action: 'add', reason: 'Утренний пересчёт', before: expect.objectContaining({ good: 1 }), after: expect.objectContaining({ good: 5, defects: 1 }) }),
    ])
  } finally {
    releaseSdk()
    await owner.close()
  }
})

test('страница показывает диагностику через Telegram даже при недоступных файлах приложения', async ({ page }) => {
  await page.clock.install()
  await page.route(/\/_next\/static\/[^?]+\.js(?:\?|$)/, route => route.abort())
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(() => {
    window.TelegramWebviewProxy = { postEvent: (name, data) => {
      if (name === 'web_app_ready' && data === JSON.stringify('')) {
        document.documentElement?.setAttribute('data-native-ready', 'yes')
      }
    } }
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('html')).toHaveAttribute('data-native-ready', 'yes')
  await expect(page.getByText('«Пик» долго загружается')).toBeHidden()
  await page.clock.fastForward(13000)
  await expect(page.getByText('«Пик» долго загружается')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Проверить соединение' })).toHaveAttribute('href', '/connection')
})

test('обычный оператор исправляет общий подсчёт, включая закрытую партию', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const id = Date.now()
  await enroll(page.context(), admin.request, id, 'operator', 'Оператор ручного подсчёта')
  const counter: Counter = await (await admin.request.post('/api/counters', {
    data: { name: 'Командный ' + id, target: 10 },
  })).json()
  const path = '/api/counters/' + counter.id
  const state: CountState = await (await admin.request.get(path)).json()
  const adminMember: Member = (await (await admin.request.get('/api/bootstrap')).json()).user
  expect(state.lastAddition).toBeNull()
  for (let n = 0; n < 2; n++) {
    expect((await admin.request.post(path + '/actions', {
      data: { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() },
    })).ok()).toBeTruthy()
  }

  await page.goto('/')
  await page.locator('.counter-select select').selectOption(counter.id)
  const lastAddition = page.locator('.last-addition')
  await expect(lastAddition).toContainText(adminMember.name)
  await expect(lastAddition.locator('time')).toHaveText(/\d{2}:\d{2}:\d{2}/)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(lastAddition).toContainText('Оператор ручного подсчёта')
  const tappedAt = await lastAddition.locator('time').getAttribute('datetime')
  await page.getByRole('button', { name: 'Добавить подсчитанное' }).click()
  const form = page.getByRole('dialog')
  await form.getByLabel('Годных добавить').fill('3')
  await form.getByLabel('Брака добавить').fill('1')
  await form.getByLabel('Что забраковано').fill('Тестовая деталь')
  await form.getByLabel('Что не так').fill('Царапина')
  await form.getByLabel('Причина записи').fill('Подсчёт до открытия приложения')
  await form.getByRole('button', { name: 'Добавить к итогу' }).click()
  await expect(page.locator('.score strong')).toHaveText('7')
  const added: CountState = await (await admin.request.get(path)).json()
  expect(added.lastAddition?.name).toBe('Оператор ручного подсчёта')
  expect(Date.parse(added.lastAddition!.at)).toBeGreaterThan(Date.parse(tappedAt!))

  await page.getByRole('button', { name: 'Исправить подсчёт' }).click()
  await expect(form.getByLabel('Тип подсчёта')).toHaveCount(0)
  await expect(form.getByRole('button', { name: 'Удалить партию' })).toHaveCount(0)
  await form.getByLabel('Годные').fill('4')
  await form.getByLabel('Причина правки').fill('Две мои штуки посчитаны повторно')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(page.locator('.score strong')).toHaveText('5')
  const reduced: CountState = await (await admin.request.get(path)).json()
  expect(reduced.lastAddition).toEqual(added.lastAddition)

  await page.getByRole('button', { name: 'Исправить подсчёт' }).click()
  await form.getByLabel('Годные').fill('1')
  await form.getByLabel('Причина правки').fill('Сверили подсчёт с коллегой')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(form).toHaveCount(0)
  await expect(page.locator('.score strong')).toHaveText('2')
  const report = async (actor: number): Promise<Summary> =>
    (await (await admin.request.get('/api/summary?counter=' + counter.id + '&actor=' + actor)).json())
  const own = await report(id)
  expect([own.good, own.defects, own.total]).toEqual([0, 1, 1])
  expect((await report(900100)).good).toBe(1)
  expect(own.shifts.history[0].corrections.map(item => item.action)).toEqual(['edit', 'edit', 'add'])

  await page.getByRole('button', { name: 'Закрыть партию досрочно' }).click()
  await form.getByLabel('Тип брака').fill('Царапина')
  await form.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  await page.getByRole('button', { name: 'Редактировать партию №1', exact: true }).click()
  await expect(form.getByLabel('Норма партии')).toHaveCount(0)
  await form.getByLabel('Годные').fill('2')
  await form.getByLabel('Причина правки').fill('Сверка после закрытия')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(form).toHaveCount(0)
  await page.getByRole('button', { name: 'Правки подсчёта', exact: true }).click()
  const last = page.getByRole('article').filter({ hasText: 'Сверка после закрытия' })
  await expect(last).toContainText('Исправил · Оператор ручного подсчёта')
  await expect(last).toContainText('Также участвовали · ' + adminMember.name)
  await expect(last).toContainText('Стало · Партии · Норма 10 · Годные 2 · брак 1')

  const viewer = await browser.newContext()
  await enroll(viewer, admin.request, id + 1, 'viewer', 'Наблюдатель правок')
  const history: Summary = await (await viewer.request.get('/api/summary?detail=corrections&counter=' + counter.id)).json()
  expect(history.correctionReport?.history[0]).toMatchObject({
    editorName: 'Оператор ручного подсчёта', otherParticipants: [adminMember.name],
    reason: 'Сверка после закрытия', before: { good: 1 }, after: { good: 2 },
  })
  await Promise.all([admin.close(), viewer.close()])
})

test('оператор создаёт несколько счётчиков, заполняет партии и видит детали брака и сумму годных', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Оператор массового ввода')
  const name = 'Готовое ' + actor
  await page.goto('/')
  await page.getByRole('button', { name: 'Новый счётчик' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Создать несколько счётчиков').check()
  await dialog.getByLabel('Названия счётчиков').fill(name + '\nРезерв ' + actor)
  await dialog.getByLabel('Всего штук в партии').fill('3')
  const creation = page.waitForRequest('**/api/counters/bulk')
  await dialog.getByRole('button', { name: 'Создать счётчики' }).click()
  const created = (await creation).postDataJSON()
  await expect(dialog).toHaveCount(0)
  expect((await page.request.post('/api/counters/bulk', { data: created })).status()).toBe(201)
  const counters = (await (await page.request.get('/api/bootstrap')).json()).counters as Counter[]
  const own = counters.filter(item => item.owner_id === String(actor))
  expect(own).toHaveLength(2)
  const counter = own.find(item => item.name === name)!

  await page.getByRole('button', { name: 'Начать смену' }).click()
  const tap = page.getByRole('button', { name: '1 штука' })
  await tap.click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await dialog.getByLabel('Что забраковано').fill('Кожух KP-01')
  await dialog.getByLabel('Что не так').fill('Трещина у крепления')
  await dialog.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.locator('.pending')).toHaveCount(0)
  await expect(page.locator('.score strong')).toHaveText('1')

  const openBulk = () => page.getByRole('button', { name: 'Массовый ввод партий' }).click()
  await openBulk()
  await expect(dialog.getByText('В текущей партии осталось 2 шт. до нормы.')).toBeVisible()
  await dialog.getByLabel('Что сделать').selectOption('close')
  await dialog.getByLabel('Количество партий').fill('2')
  await dialog.getByLabel('Тип уже записанного брака в текущей партии').fill('Трещина у крепления')
  await dialog.getByLabel('Новых единиц брака на партию').fill('1')
  await dialog.getByLabel('Что забраковано').fill('Кожух KP-02')
  await dialog.getByLabel('Что не так').fill('Деформация кромки')
  const filling = page.waitForRequest('**/api/counters/*/fill')
  await dialog.getByRole('button', { name: 'Заполнить и закрыть' }).click()
  const request = await filling
  await expect(page.getByText('Партия №3', { exact: true })).toBeVisible()
  expect((await page.request.post(request.url(), { data: request.postDataJSON() })).status()).toBe(200)
  await tap.click()
  await expect(page.locator('.pending')).toHaveCount(0)

  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  await page.getByRole('button', { name: 'Итоги партий' }).click()
  await expect(page.getByLabel('Счётчик', { exact: true })).toHaveValue(counter.id)
  await expect(page.locator('.batch-total strong')).toHaveText('4')
  await expect(page.locator('.stat').filter({ hasText: 'Годные в закрытых партиях' }).locator('strong')).toHaveText('3')
  await page.getByRole('button', { name: 'Отчёт о браке' }).click()
  await expect(page.getByText('Кожух KP-01')).toBeVisible()
  const ids = await page.locator('.defect-number').allTextContents()
  expect(new Set(ids).size).toBe(3)
  await expect(page.getByText('Трещина у крепления')).toBeVisible()
  await expect(page.getByText('Кожух KP-02')).toHaveCount(2)
  const report: Summary = await (await page.request.get('/api/summary?detail=defects&counter=' + counter.id)).json()
  expect(report.batchTotals).toEqual({ good: 4, open: 1, closed: 3 })
  expect([report.closed, report.defects, report.defectReports.length]).toEqual([2, 3, 3])
  expect(report.batches.find(batch => batch.number === 1)?.closeDefectNote).toBe('Трещина у крепления · Деформация кромки')
  expect(report.batches.find(batch => batch.number === 2)?.closeDefectNote).toBe('Деформация кромки')
  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()
  await openBulk()
  await dialog.getByLabel('Новых единиц брака', { exact: true }).fill('1')
  await dialog.getByLabel('Что забраковано').fill('Кожух KP-03')
  await dialog.getByLabel('Что не так').fill('Скол')
  await dialog.getByRole('button', { name: 'Заполнить до нормы' }).click()
  await expect(page.locator('.score strong')).toHaveText('3')
  await expect(page.locator('.count-details')).toContainText('Годные 2')
  await expect(page.locator('.count-details')).toContainText('Брак 1')
  await expect(page.getByRole('button', { name: 'Закрыть партию', exact: true })).toBeVisible()
  await admin.close()
})

test('общая ссылка принимает несколько заявок, доступ и имя подтверждает администратор', async ({ page, browser }) => {
  await open(page, 900100)
  await page.getByRole('button', { name: 'Команда' }).click()
  await page.getByLabel('Тип ссылки').selectOption('mass')
  await page.getByRole('button', { name: 'Создать ссылку' }).click()
  const link = await page.getByLabel('Общая ссылка').inputValue()
  const code = new URL(link).searchParams.get('startapp')!
  const first = await browser.newContext()
  const second = await browser.newContext()
  const delegated = await browser.newContext()
  const firstPage = await first.newPage()
  const secondPage = await second.newPage()
  const actor = Date.now()
  await enroll(delegated, page.request, actor + 2, 'admin', 'Делегированный администратор')
  const apply = async (applicant: Page, id: number, name: string) => {
    await open(applicant, id, code)
    await applicant.getByLabel('Имя', { exact: true }).fill(name)
    await applicant.getByLabel('Должность').fill('Сборщик')
    await applicant.getByRole('button', { name: 'Отправить заявку' }).click()
    await expect(applicant.getByRole('heading', { name: 'Заявка отправлена' })).toBeVisible()
  }
  await Promise.all([apply(firstPage, actor, 'Имя до проверки'), apply(secondPage, actor + 1, 'Другая заявка')])
  expect((await first.request.get('/api/summary')).status()).toBe(403)
  expect((await second.request.get('/api/join-requests')).status()).toBe(403)
  expect((await delegated.request.patch('/api/join-requests/' + actor, {
    data: { decision: 'approve', name: 'Попытка назначить', job: 'Сотрудник', role: 'admin' },
  })).status()).toBe(403)

  expect((await first.request.post('/api/auth', { data: { initData: telegram(actor) } })).ok()).toBeTruthy()
  expect(await (await first.request.get('/api/bootstrap')).json()).toEqual({ user: null, requestStatus: 'pending' })
  await page.getByRole('button', { name: /Имя до проверки/ }).click()
  const review = page.getByRole('dialog', { name: 'Рассмотреть заявку' })
  await expect(review.getByText('Имя в Telegram · Тест')).toBeVisible()
  await review.getByLabel('Имя в команде').fill('Анна Проверенная')
  await review.getByLabel('Роль сотрудника').selectOption('viewer')
  await review.getByRole('button', { name: 'Одобрить заявку' }).click()
  await expect(review).toHaveCount(0)
  await firstPage.getByRole('button', { name: 'Проверить статус' }).click()
  await expect(firstPage.getByRole('heading', { name: 'Сводка' })).toBeVisible()
  await expect(firstPage.getByText('Анна Проверенная', { exact: true })).toBeVisible()
  expect((await first.request.get('/api/summary')).ok()).toBeTruthy()

  await page.getByRole('button', { name: /Другая заявка/ }).click()
  await review.getByRole('button', { name: 'Отклонить' }).click()
  await expect(review).toHaveCount(0)
  await secondPage.getByRole('button', { name: 'Проверить статус' }).click()
  await expect(secondPage.getByRole('heading', { name: 'Заявку отклонили' })).toBeVisible()
  expect((await second.request.get('/api/summary')).status()).toBe(403)
  expect((await second.request.post('/api/join', { data: { name: 'Повтор', job: 'Сборщик' } })).status()).toBe(403)
  await Promise.all([first.close(), second.close(), delegated.close()])
})

test('диагностика различает доступ к API и блокировку файлов приложения', async ({ page }) => {
  await page.route(/\/_next\/static\/[^?]+\.js(?:\?|$)/, route => route.abort())
  await page.route('https://telegram.org/**', route => route.abort())
  await page.goto('/connection')
  await expect(page.locator('#home')).toHaveText('Открывается')
  await expect(page.locator('#api')).toHaveText('Работают')
  await expect(page.locator('#files')).toContainText('Не загрузились')
  await expect(page.locator('#telegram')).toHaveText('Соединение не установлено')
  await expect(page.locator('#reference')).toContainText('Время проверки UTC')
})

test('массовое закрытие 20 партий записывает один раз и сразу возвращает следующую', async ({ browser }) => {
  const admin = await browser.newContext()
  const operator = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await enroll(operator, admin.request, Date.now(), 'operator', 'Проверка двадцати партий')
  const request = operator.request
  const created = await request.post('/api/counters', { data: { name: 'Большой ввод', mode: 'batch', target: 5 } })
  expect(created.status()).toBe(201)
  const counter: Counter = await created.json()
  expect((await request.post('/api/shift/actions', {
    data: { id: randomUUID(), kind: 'start', expected: null, tappedAt: Date.now() },
  })).ok()).toBeTruthy()
  const current: CountState = await (await request.get('/api/counters/' + counter.id)).json()
  const payload = { id: randomUUID(), batchId: current.batch.id, modeVersion: current.batch.modeVersion,
    close: true, count: 20, defects: 1, reason: 'Массовая сверка', report: { subject: 'Кожух', detail: 'Трещина' } }
  const path = '/api/counters/' + counter.id + '/fill'
  for (const result of await Promise.all([request.post(path, { data: payload }), request.post(path, { data: payload })])) {
    expect(result.ok(), await result.text()).toBeTruthy()
    expect(await result.json()).toMatchObject({ closed: 20, state: { batch: { number: 21, good: 0 } } })
  }
  const stats: Summary = await (await request.get('/api/summary?detail=defects&counter=' + counter.id)).json()
  expect(stats.batchTotals).toEqual({ good: 80, open: 0, closed: 80 })
  expect([stats.closed, stats.defects, stats.defectReports.length]).toEqual([20, 20, 20])
  await Promise.all([admin.close(), operator.close()])
})

test('напоминание о сканере срабатывает при каждом тапе только у включённого счётчика', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await enroll(page.context(), admin.request, Date.now(), 'operator', 'Оператор со сканером')
  await page.goto('/')
  await page.getByRole('button', { name: 'Новый счётчик' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Название счётчика').fill('Сканирование')
  await dialog.getByLabel('Режим подсчёта').selectOption('piece')
  const checkbox = dialog.getByLabel('Напоминать о штрихкоде при каждом тапе')
  await checkbox.check()
  await dialog.getByRole('button', { name: 'Создать счётчик' }).click()
  await expect(page.locator('.scan-reminder')).toHaveText('Считайте штрихкод сканером')
  const tap = page.getByRole('button', { name: '1 штука' })
  await tap.click()
  await expect(page.locator('.scan-reminder')).toHaveClass(/scan-pulse/)
  await expect(page.getByText('Годных 1. Считайте штрихкод сканером.', { exact: true })).toHaveCount(1)
  await tap.click()
  await expect(page.getByText('Годных 2. Считайте штрихкод сканером.', { exact: true })).toHaveCount(1)
  await expect(page.locator('.pending')).toHaveCount(0)

  await page.getByRole('button', { name: 'Настройки счётчика' }).click()
  await expect(checkbox).toBeChecked()
  await checkbox.uncheck()
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.locator('.scan-reminder')).toHaveCount(0)
  await tap.click()
  await expect(page.locator('.score strong')).toHaveText('3')
  await expect(page.locator('.scan-reminder')).toHaveCount(0)
  await admin.close()
})

test('оператор включает напоминание в правке и видит свои действия в профиле', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const name = 'Оператор профиля ' + actor
  await enroll(page.context(), admin.request, actor, 'operator', name)
  const counter: Counter = await (await page.request.post('/api/counters', {
    data: { name: 'Штрихкоды ' + actor, target: null },
  })).json()
  await page.goto('/')
  await page.locator('.counter-select select').selectOption(counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(page.getByRole('status')).toHaveCount(0)
  await page.getByRole('button', { name: 'Исправить подсчёт' }).click()
  const form = page.getByRole('dialog')
  const reminder = form.getByRole('checkbox', { name: 'Напоминать о штрихкоде при каждом тапе' })
  await expect(reminder).not.toBeChecked()
  await reminder.check()
  await expect(form.getByText('Считайте штрихкод сканером при каждом тапе.')).toBeVisible()
  await form.getByLabel('Причина правки').fill('Нужно сканировать каждую этикетку')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(form).toHaveCount(0)
  const state: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  expect(state.scanReminder).toBe(true)
  expect(state.batch.good).toBe(1)
  expect(state.lastAddition?.name).toBe(name)

  await page.getByRole('button', { name: 'Профиль', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Мой профиль' })).toBeVisible()
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await expect(page.getByText('Начало смены', { exact: true })).toBeVisible()
  await expect(page.getByText('Добавление единицы')).toBeVisible()
  await expect(page.getByText('Напоминание о штрихкоде включено')).toBeVisible()
  expect((await page.request.get('/api/profiles/900100')).status()).toBe(404)

  const adminPage = await admin.newPage()
  await adminPage.goto('/')
  await adminPage.getByRole('button', { name: 'Команда', exact: true }).click()
  await adminPage.locator('.team-person').filter({ hasText: name })
    .getByRole('button', { name: 'Профиль сотрудника', exact: true }).click()
  await expect(adminPage.getByRole('heading', { name: 'Профиль сотрудника' })).toBeVisible()
  await expect(adminPage.getByRole('heading', { name })).toBeVisible()
  await expect(adminPage.getByText('Напоминание о штрихкоде включено')).toBeVisible()
  await admin.close()
})

test('брак получает номер, а после снятия с учёта отчёт по номеру остаётся доступен', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await enroll(page.context(), admin.request, Date.now(), 'operator', 'Оператор маркировки')
  const counter: Counter = await (await page.request.post('/api/counters', {
    data: { name: 'Счётчик маркировки', target: null },
  })).json()
  const path = '/api/counters/' + counter.id
  await page.goto('/')
  await page.getByLabel('Счётчик').selectOption(counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(page.locator('.pending')).toHaveCount(0)
  const state: CountState = await (await page.request.get(path)).json()
  const defect = { id: randomUUID(), kind: 'defect', batchId: state.batch.id, itemId: state.batch.lastItem, tappedAt: Date.now() }
  expect((await page.request.post(path + '/actions', { data: defect })).status()).toBe(400)
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  const form = page.getByRole('dialog')
  await form.getByLabel('Что забраковано').fill('Плата S12')
  await form.getByLabel('Что не так').fill('Сломан разъём')
  await form.getByRole('button', { name: 'Подтвердить' }).click()
  const saved = page.locator('.recent-defect')
  await expect(saved).toContainText(/Брак записан · Б-.+-\d+/)
  const singleCode = (await saved.locator('strong').innerText()).split(' · ')[1]

  const editPath = '/api/batches/' + state.batch.id
  const values = { good: 0, defects: 1, label: '', target: null }
  const addition = {
    expected: { ...values, closed: false }, action: 'add', requestId: randomUUID(),
    amounts: { good: 0, defects: 3 }, reason: 'Входной контроль',
  }
  expect((await page.request.patch(editPath, { data: addition })).status()).toBe(400)
  const report = { subject: 'Платы S13', detail: 'Царапина на контакте' }
  for (let i = 0; i < 2; i++) {
    expect((await page.request.patch(editPath, { data: { ...addition, report } })).ok()).toBeTruthy()
  }

  await saved.getByRole('button', { name: 'Отчёт о браке' }).click()
  await expect(page.getByLabel('Счётчик')).toHaveValue(counter.id)
  const cards = page.getByRole('article').filter({ hasText: report.subject })
  await expect(cards).toHaveCount(3)
  const [first, , third] = (await cards.locator('.defect-number').allTextContents()).map(text => text.replace('№ ', ''))
  expect(first).toMatch(/^Б-.+-\d+$/)
  expect([first, third]).toEqual(['Б-' + counter.name + '-2', 'Б-' + counter.name + '-4'])
  const lookup = (code: string) => '/api/defects/' + encodeURIComponent(code)
  expect(await (await admin.request.get(lookup(first))).json()).toMatchObject({ code: first, quantity: 1, removed: false })
  expect(await (await admin.request.get(lookup(third))).json()).toMatchObject({ code: third, quantity: 1, removed: false })

  const reduction = await page.request.patch(editPath, { data: {
    expected: { ...values, defects: 4, closed: false }, values: { ...values, defects: 3 }, reason: 'Сверка количества',
  } })
  expect(reduction.ok(), await reduction.text()).toBeTruthy()
  expect(await (await admin.request.get(lookup(first))).json()).toMatchObject({ removed: false })
  const removed: DefectReport = await (await admin.request.get(lookup(third))).json()
  expect(removed).toMatchObject({ code: third, removed: true, subject: report.subject })
  expect((await admin.request.get(lookup('Б-' + counter.name + '-5'))).status()).toBe(404)

  await page.getByLabel('Номер брака').fill(singleCode)
  await page.getByRole('button', { name: 'Найти брак' }).click()
  await expect(page.getByLabel('Результат поиска')).toContainText('Сломан разъём')
  await page.getByLabel('Номер брака').fill(third)
  await page.getByRole('button', { name: 'Найти брак' }).click()
  await expect(page.getByLabel('Результат поиска')).toContainText('Снято с учёта правкой')

  const colleague = await browser.newContext()
  await enroll(colleague, admin.request, Date.now(), 'operator', 'Другой оператор')
  expect((await colleague.request.get(lookup(singleCode))).ok()).toBeTruthy()
  expect((await colleague.request.patch(lookup(singleCode), { data: {
    subject: 'Плата S12', detail: 'Сломан разъём', closed: true, revision: 0,
  } })).ok()).toBeTruthy()
  await Promise.all([admin.close(), colleague.close()])
})

test('оператор закрывает неполную партию с браком и видит обе отметки в сводке', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await enroll(page.context(), admin.request, Date.now(), 'operator', 'Оператор закрытия')
  const counter: Counter = await (await page.request.post('/api/counters', {
    data: { name: 'Неполные партии', target: 3 },
  })).json()
  const path = '/api/counters/' + counter.id
  const state: CountState = await (await page.request.get(path)).json()
  const close = (good: number, defects: number, defectType?: string) => page.request.post(path + '/actions', {
    data: { id: randomUUID(), batchId: state.batch.id, kind: 'close', tappedAt: Date.now(), closure: { good, defects, defectType } },
  })
  expect((await close(0, 0)).status()).toBe(409)
  await page.goto('/')
  await page.locator('.counter-select select').selectOption(counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  const tap = page.getByRole('button', { name: '1 штука' })
  await tap.click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Что забраковано').fill('Корпус А1')
  await dialog.getByLabel('Что не так').fill('Скол у разъёма')
  await dialog.getByRole('button', { name: 'Подтвердить', exact: true }).click()
  await tap.click()
  await expect(page.locator('.pending')).toHaveCount(0)
  expect((await close(1, 1)).status()).toBe(400)
  expect((await close(0, 1, 'Скол')).status()).toBe(409)

  const closeEarly = page.getByRole('button', { name: 'Закрыть партию досрочно' })
  await closeEarly.click()
  await expect(dialog.getByText('Партия №1 · Всего 2 из 3 · Годные 1 · Брак 1')).toBeVisible()
  await dialog.getByRole('button', { name: 'Отмена' }).click()
  await expect(page.getByText('Партия №1', { exact: true })).toBeVisible()
  await closeEarly.click()
  await dialog.getByLabel('Тип брака').fill('Скол у разъёма')
  await dialog.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()

  await tap.click()
  await closeEarly.click()
  await expect(dialog.getByLabel('Тип брака')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №3', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  const first = page.getByRole('article').filter({ hasText: counter.name + ' · №1' })
  const second = page.getByRole('article').filter({ hasText: counter.name + ' · №2' })
  await expect(first.getByText('Неполная партия', { exact: true })).toBeVisible()
  await expect(first.getByText('Есть брак', { exact: true })).toHaveCSS('background-color', 'rgb(255, 226, 138)')
  await expect(first.getByText('Брак при закрытии · Скол у разъёма')).toBeVisible()
  await expect(second.getByText('Неполная партия', { exact: true })).toBeVisible()
  await expect(second.getByText('Есть брак', { exact: true })).toHaveCount(0)
  const stats: Summary = await (await admin.request.get('/api/summary?counter=' + counter.id)).json()
  expect([stats.good, stats.defects, stats.closed]).toEqual([2, 1, 2])
  await admin.close()
})

test('старый брак редактируется по номеру с отдельным статусом и историей', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const colleague = await browser.newContext()
  const viewer = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const author = 'Автор записи о браке'
  await enroll(page.context(), admin.request, actor, 'operator', author)
  const colleagueName = 'Другой оператор брака'
  await enroll(colleague, admin.request, actor + 1, 'operator', colleagueName)
  await enroll(viewer, admin.request, actor + 2, 'viewer', 'Наблюдатель брака')
  const counter: Counter = await (await admin.request.post('/api/counters', {
    data: { name: 'Правки старого брака', target: null },
  })).json()
  const path = '/api/counters/' + counter.id
  const state: CountState = await (await page.request.get(path)).json()
  expect((await page.request.post('/api/shift/actions', {
    data: { id: randomUUID(), kind: 'start', expected: null, tappedAt: Date.now() },
  })).ok()).toBeTruthy()
  const correctionId = randomUUID()
  expect((await page.request.patch('/api/batches/' + state.batch.id, { data: {
    expected: { good: 0, defects: 0, label: '', target: null, closed: false },
    action: 'add', requestId: correctionId, amounts: { good: 0, defects: 5 }, reason: 'Входной контроль',
    report: { subject: 'Корпуса', detail: 'Скол' },
  } })).ok()).toBeTruthy()
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  const newNumber = 16n
  const prefix = 'Б-' + counter.name + '-'
  const newCode = prefix + newNumber
  try {
    await db.query(`UPDATE count_corrections SET defect_subject=NULL,defect_detail=NULL,recorded_at=now()-interval '30 days'
      WHERE id=$1`, [correctionId])
  } finally { await db.end() }

  const summaryPath = '/api/summary?detail=defects&counter=' + counter.id
  const original: Summary = await (await page.request.get(summaryPath)).json()
  expect(original.defectReports).toHaveLength(5)
  const [first, second] = original.defectReports
  expect(first).toMatchObject({ quantity: 1, closed: false, subject: null })
  const ticketPath = '/api/defects/' + encodeURIComponent(first.code)
  const data = { subject: 'Корпус К1', detail: 'Скол крепления', closed: true, revision: 0 }
  expect(await (await colleague.request.get(ticketPath)).json()).toMatchObject({ canEdit: true })
  expect(await (await viewer.request.get(ticketPath)).json()).toMatchObject({ canEdit: false })
  expect((await viewer.request.patch(ticketPath, { data })).status()).toBe(403)

  await page.goto('/')
  await page.locator('.counter-select select').selectOption(counter.id)
  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  await page.getByRole('button', { name: 'Отчёт о браке' }).click()
  const cards = page.getByRole('article')
  await expect(cards).toHaveCount(5)
  await expect(cards.locator('.defect-number')).toHaveText(original.defectReports.map(item => '№ ' + item.code))
  const firstCard = cards.filter({ has: page.getByText('№ ' + first.code, { exact: true }) })
  const match = cards.filter({ has: page.getByText('№ ' + newCode, { exact: true }) })
  const otherCard = cards.filter({ has: page.getByText('№ ' + second.code, { exact: true }) })
  await expect(firstCard.getByText('Открыт', { exact: true })).toBeVisible()
  await firstCard.getByRole('button', { name: 'Редактировать' }).click()
  const editor = page.getByRole('dialog')
  await editor.getByLabel('Номер брака').fill(newCode)
  await editor.getByLabel('Серийный номер').fill('SN-GROUP0001')
  await editor.getByLabel('Что забраковано').fill(data.subject)
  await editor.getByLabel('Что не так').fill(data.detail)
  await editor.getByLabel('Статус').selectOption('closed')
  await editor.getByRole('button', { name: 'Сохранить запись' }).click()
  await expect(match.getByText('Закрыт', { exact: true })).toBeVisible()
  await expect(match.getByText(data.detail)).toBeVisible()
  await expect(match).toContainText('SN-GROUP0001')
  await expect(otherCard.getByText('Открыт', { exact: true })).toBeVisible()

  const closed: DefectTicket = await (await admin.request.get(ticketPath)).json()
  expect(closed).toMatchObject({
    code: newCode, originalCode: first.code, memberName: author, subject: data.subject, serial: 'SN-GROUP0001', closed: true, revision: 1,
    history: [{ editorName: author, before: { subject: null, closed: false, code: first.code }, after: { detail: data.detail, closed: true, code: newCode, serial: 'SN-GROUP0001' } }],
  })
  const other: DefectTicket = await (await page.request.get('/api/defects/' + encodeURIComponent(second.code))).json()
  expect(other).toMatchObject({ code: second.code, subject: null, serial: null, closed: false, revision: 0, history: [] })
  const duplicateSerial = await admin.request.patch('/api/defects/' + encodeURIComponent(second.code), {
    data: { ...data, serial: 'sn-group0001' },
  })
  expect(duplicateSerial.status()).toBe(409)
  const duplicateTap = await page.request.post(path + '/actions', { data: {
    id: randomUUID(), batchId: state.batch.id, kind: 'unit', serial: 'SN-GROUP0001', tappedAt: Date.now(),
  } })
  expect(duplicateTap.status()).toBe(409)
  const newPath = '/api/defects/' + encodeURIComponent(newCode)
  expect(await (await admin.request.get(newPath)).json()).toEqual(closed)
  expect(await (await admin.request.get('/api/defects/' + encodeURIComponent(newCode.toLowerCase()))).json()).toEqual(closed)
  expect((await admin.request.patch(ticketPath, {
    data: { ...data, revision: 1, code: 'Б-Другой счётчик-16' },
  })).status()).toBe(400)
  for (const code of [first.code, newCode]) {
    expect((await admin.request.patch('/api/defects/' + encodeURIComponent(second.code), { data: { ...data, code } })).status()).toBe(409)
  }
  expect((await admin.request.patch(ticketPath, { data: { ...data, closed: false } })).status()).toBe(409)
  const reopened = await colleague.request.patch(ticketPath, { data: { ...data, closed: false, revision: 1 } })
  expect(reopened.ok(), await reopened.text()).toBeTruthy()
  expect(await reopened.json()).toMatchObject({ closed: false, revision: 2 })
  await match.getByRole('button', { name: 'Редактировать' }).click()
  await editor.getByText('История изменений', { exact: true }).click()
  await expect(editor.getByText('Запись открыта повторно')).toBeVisible()
  await expect(editor.locator('.defect-history').getByText(colleagueName, { exact: true })).toBeVisible()
  await expect(editor.getByText('Запись закрыта', { exact: true })).toBeVisible()
  await expect(editor.getByText('Серийный номер · Не указан → SN-GROUP0001')).toBeVisible()
  await expect(editor.getByText('Номер брака · ' + first.code + ' → ' + newCode)).toBeVisible()
  await editor.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.getByLabel('Номер брака').fill(first.code)
  await page.getByRole('button', { name: 'Найти брак' }).click()
  await expect(page.getByLabel('Результат поиска')).toContainText(newCode)
  const totals: Summary = await (await page.request.get(summaryPath)).json()
  expect([totals.good, totals.defects, totals.total]).toEqual([original.good, original.defects, original.total])
  const large = await page.request.patch('/api/batches/' + state.batch.id, { data: {
    expected: { good: 0, defects: 5, label: '', target: null, closed: false },
    action: 'add', requestId: randomUUID(), amounts: { good: 0, defects: 2_147_483_640 }, reason: 'Большая группа',
    report: { subject: 'Корпуса', detail: 'Скол' },
  } })
  expect(large.ok(), await large.text()).toBeTruthy()
  for (const offset of [0, 30]) {
    const result: Summary = await (await page.request.get(summaryPath + '&offset=' + offset)).json()
    expect(result.defectReports).toHaveLength(30)
    expect(result.defectReports[0].code).toBe(prefix + (newNumber + BigInt(offset + 1)))
    expect(result.defectReports[29].code).toBe(prefix + (newNumber + BigInt(offset + 30)))
    expect(result.defectMore).toBe(true)
  }
  await Promise.all([admin.close(), colleague.close(), viewer.close()])
})

test('брак может отметить только автор последнего тапа, даже если имена совпадают', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const colleague = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Одинаковое имя')
  await enroll(colleague, admin.request, actor + 1, 'operator', 'Одинаковое имя')
  const created: Counter = await (await admin.request.post('/api/counters', {
    data: { name: 'Проверка авторства тапа', target: 5 },
  })).json()
  const path = '/api/counters/' + created.id
  const { batch }: CountState = await (await page.request.get(path)).json()
  const first = randomUUID()
  const second = randomUUID()
  const action = (request: APIRequestContext, data: object) =>
    request.post(path + '/actions', { data: { id: randomUUID(), tappedAt: Date.now(), batchId: batch.id, ...data } })
  const mark = (request: APIRequestContext, itemId: string) =>
    action(request, { kind: 'defect', itemId, report: { subject: 'Деталь', detail: 'Царапина' } })
  expect((await action(page.request, { id: first, kind: 'unit' })).ok()).toBeTruthy()
  expect((await mark(colleague.request, first)).status()).toBe(409)
  expect((await action(colleague.request, { id: second, kind: 'unit' })).ok()).toBeTruthy()
  expect((await mark(page.request, first)).status()).toBe(409)
  expect((await mark(page.request, second)).status()).toBe(409)

  await page.goto('/')
  await page.locator('.counter-select select').selectOption(created.id)
  await expect(page.getByRole('button', { name: 'Брак', exact: true })).toBeDisabled()
  const report = await mark(colleague.request, second)
  expect(report.ok(), await report.text()).toBeTruthy()
  expect(await report.json()).toMatchObject({ batch: { good: 1, defects: 1 }, defectCode: expect.stringMatching(/^Б-.+-\d+$/) })
  await Promise.all([admin.close(), colleague.close()])
})

test('старый пик можно выбрать вручную, а отчёт открывается по выбранному счётчику', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const colleague = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Автор выбранного пика')
  await enroll(colleague, admin.request, actor + 1, 'operator', 'Коллега с другим счётчиком')
  const counters: Counter[] = []
  for (const name of ['Выбор сохранённого пика', 'Другой счётчик для отчёта']) {
    const created = await admin.request.post('/api/counters', { data: { name, target: null } })
    expect(created.ok()).toBeTruthy()
    counters.push(await created.json())
  }
  const [first, second] = counters
  async function addTap(request: APIRequestContext, counter: Counter) {
    const { batch }: CountState = await (await request.get('/api/counters/' + counter.id)).json()
    const id = randomUUID()
    expect((await request.post('/api/counters/' + counter.id + '/actions', {
      data: { id, kind: 'unit', batchId: batch.id, tappedAt: Date.now() },
    })).ok()).toBeTruthy()
    return id
  }
  const chosen = await addTap(page.request, first)
  const newer = await addTap(colleague.request, first)
  const other = await addTap(colleague.request, second)
  const ticket = { id: randomUUID(), subject: 'Деталь соседнего счётчика', detail: 'Смята кромка' }
  const forbidden = await colleague.request.post('/api/items/' + chosen + '/defect', { data: ticket })
  expect(forbidden.status()).toBe(403)
  const recorded = await colleague.request.post('/api/items/' + other + '/defect', { data: ticket })
  expect(recorded.ok()).toBeTruthy()
  expect(await recorded.json()).toMatchObject({ defectCode: 'Б-' + second.name + '-1' })

  await page.goto('/')
  await page.locator('.counter-select select').selectOption(first.id)
  await page.getByRole('button', { name: 'Брак из сохранённых пиков' }).click()
  const history = page.getByRole('dialog')
  await expect(history.getByRole('article').first()).toContainText('Коллега с другим счётчиком')
  await expect(history.getByRole('article').first().getByRole('button')).toHaveCount(0)
  await history.getByRole('button', { name: 'Отметить этот пик как брак' }).click()
  await history.getByLabel('Что забраковано').fill('Выбранная деталь')
  await history.getByLabel('Что не так').fill('Трещина')
  await history.getByRole('button', { name: 'Оформить брак' }).click()
  await expect(page.locator('.recent-defect')).toContainText('Б-' + first.name + '-1')
  const { items }: { items: { id: string; defects: string[] }[] } =
    await (await page.request.get('/api/items?counter=' + first.id)).json()
  expect(items.map(item => [item.id, item.defects.length])).toEqual([[newer, 0], [chosen, 1]])
  const { batch }: CountState = await (await page.request.get('/api/counters/' + first.id)).json()
  expect(batch).toMatchObject({ good: 1, defects: 1 })

  const otherPage = await colleague.newPage()
  await otherPage.goto('/')
  await otherPage.locator('.counter-select select').selectOption(second.id)
  for (const [person, counter, subject, excluded] of [
    [page, first, 'Выбранная деталь', ticket.subject],
    [otherPage, second, ticket.subject, 'Выбранная деталь'],
  ] as const) {
    await person.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Сводка' }).click()
    await person.getByRole('button', { name: 'Отчёт о браке' }).click()
    await expect(person.getByLabel('Счётчик', { exact: true })).toHaveValue(counter.id)
    await expect(person.getByText(subject, { exact: true })).toBeVisible()
    await expect(person.getByText(excluded, { exact: true })).toHaveCount(0)
  }
  await otherPage.getByLabel('Счётчик', { exact: true }).selectOption(first.id)
  await expect(otherPage.getByText('Выбранная деталь', { exact: true })).toBeVisible()
  expect(await page.locator('.defect-number').allTextContents()).toEqual(await otherPage.locator('.defect-number').allTextContents())
  await Promise.all([admin.close(), colleague.close()])
})

test('группа Мониторы 2–6 реверсируется один раз, стрелки сохраняют обмен, итог за смену доступен из подсчёта', async ({ page }) => {
  await open(page, 900100)
  await expect(page.getByRole('button', { name: 'Новый счётчик' })).toBeVisible()
  const shift = await (await page.request.get('/api/shift')).json()
  if (!shift.last || shift.last.endedAt) {
    expect((await page.request.post('/api/shift/actions', {
      data: { id: randomUUID(), kind: 'start', expected: null, tappedAt: Date.now() },
    })).ok()).toBeTruthy()
  }
  const created = await page.request.post('/api/counters', { data: { name: 'Мониторы', target: null } })
  expect(created.ok()).toBeTruthy()
  const counter: Counter = await created.json()
  const { batch }: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  for (const [index, amount] of [1, 5, 1].entries()) {
    const response = await page.request.patch('/api/batches/' + batch.id, { data: {
      action: 'add', requestId: randomUUID(), amounts: { good: 0, defects: amount },
      expected: { label: '', target: null, good: 0, defects: 0, closed: false },
      reason: 'Исходная запись', report: { subject: 'Экран', detail: 'Группа ' + index },
    } })
    expect(response.ok(), await response.text()).toBeTruthy()
  }
  const prefix = 'Б-Мониторы-'
  const ticket = (number: number) => '/api/defects/' + encodeURIComponent(prefix + number)
  for (const i of [2, 3, 4, 5, 6]) {
    const response = await page.request.patch(ticket(i), { data: {
      code: prefix + i, subject: 'Экран', detail: 'Исходный №' + i, revision: 0, closed: false,
    } })
    expect(response.ok(), await response.text()).toBeTruthy()
  }
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try {
    expect((await db.query(monitorDefectPositions)).rowCount).toBe(5)
    expect((await db.query(monitorDefectPositions)).rowCount).toBe(0)
  } finally {
    await db.end()
  }
  for (const i of [2, 3, 4, 5, 6]) {
    expect(await (await page.request.get(ticket(i))).json()).toMatchObject({ code: prefix + i, detail: 'Исходный №' + (8 - i) })
  }
  expect(await (await page.request.get(ticket(1))).json()).toMatchObject({ detail: 'Группа 0' })
  expect(await (await page.request.get(ticket(7))).json()).toMatchObject({ detail: 'Группа 2' })
  await page.reload()
  await page.locator('.counter-select select').selectOption(counter.id)
  await expect(page.getByRole('group', { name: 'За смену' })).toContainText('Брак 7')
  await page.getByRole('navigation').getByRole('button', { name: 'Сводка' }).click()
  await page.getByLabel('Период').selectOption('day')
  await expect(page.getByLabel('Счётчик')).toHaveValue(counter.id)
  await expect(page.locator('.stat').filter({ hasText: 'Брак' }).locator('strong')).toHaveText('7')
  await page.getByRole('button', { name: 'Отчёт о браке' }).click()
  await page.getByRole('button', { name: 'Поменять номера' }).click()
  const row = page.getByRole('article').filter({ hasText: 'Исходный №6' })
  await row.getByRole('button', { name: 'Обменять номер с карточкой выше' }).click()
  await expect(row).toContainText('№ ' + prefix + '3')
  expect(await (await page.request.get(ticket(2))).json()).toMatchObject({
    detail: 'Исходный №5',
    history: [expect.objectContaining({ before: expect.objectContaining({ code: prefix + '3' }), after: expect.objectContaining({ code: prefix + '2' }) }),
      expect.anything()],
  })
  expect(await (await page.request.get(ticket(3))).json()).toMatchObject({ detail: 'Исходный №6' })
})

test('итог за смену учитывает обе границы, смену единиц и правку', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  await open(page, 900100)
  await expect(page.getByRole('button', { name: 'Новый счётчик' })).toBeVisible()
  const shift = await (await page.request.get('/api/shift')).json()
  let expected = shift.version
  if (shift.last && !shift.last.endedAt) {
    expected = randomUUID()
    expect((await page.request.post('/api/shift/actions', {
      data: { id: expected, kind: 'end', expected: shift.version, tappedAt: Date.now() },
    })).ok()).toBeTruthy()
  }
  const shiftId = randomUUID()
  const started = await page.request.post('/api/shift/actions', {
    data: { id: shiftId, kind: 'start', expected, tappedAt: Date.now() },
  })
  expect(started.ok(), await started.text()).toBeTruthy()
  const startedAt = (await started.json()).last.startedAt
  const create = async (name: string, target: number | null): Promise<Counter> => {
    const result = await page.request.post('/api/counters', { data: { name, target } })
    expect(result.ok()).toBeTruthy()
    return result.json()
  }
  const counter = await create('Смена со сменой единиц', 2)
  const empty = await create('Пустой итог смены', null)
  const endpoint = '/api/counters/' + counter.id
  const load = async (): Promise<CountState> => (await page.request.get(endpoint)).json()
  const first = (await load()).batch
  const oldTap = randomUUID()
  for (const id of [oldTap, randomUUID()]) {
    const response = await page.request.post(endpoint + '/actions', { data: {
      id, batchId: first.id, kind: 'unit', tappedAt: Date.now(),
    } })
    expect(response.ok(), await response.text()).toBeTruthy()
  }
  expect((await page.request.post(endpoint + '/actions', { data: {
    id: randomUUID(), batchId: first.id, kind: 'close', tappedAt: Date.now(),
  } })).ok()).toBeTruthy()
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try {
    await db.query("UPDATE events SET recorded_at=$2::timestamptz-interval '1 second' WHERE id=$1", [oldTap, startedAt])
  } finally { await db.end() }

  const second = (await load()).batch
  const editPath = '/api/batches/' + second.id
  const switched = await page.request.patch(editPath, { data: {
    action: 'mode', mode: 'set', reset: false, reason: 'Перешли на комплекты',
    expected: { mode: 'batch', modeVersion: second.modeVersion, closed: false, label: '', target: 2, good: 0, defects: 0 },
    values: { label: '', target: null, good: 0, defects: 0 },
  } })
  expect(switched.ok(), await switched.text()).toBeTruthy()
  const add = await page.request.patch(editPath, { data: {
    action: 'add', requestId: randomUUID(), reason: 'Правка готовых комплектов',
    expected: { mode: 'set', modeVersion: second.modeVersion + 1, closed: false, label: '', target: null, good: 0, defects: 0 },
    amounts: { good: 1_000_000, defects: 25 }, report: { subject: 'Комплект', detail: 'Не хватает детали' },
  } })
  expect(add.ok(), await add.text()).toBeTruthy()

  const shiftSummary: Summary = await (await page.request.get('/api/summary?' + new URLSearchParams({
    counter: counter.id, from: startedAt,
  }))).json()
  const current = await load()
  expect(current.shiftTotals).toEqual({
    shiftId, pieces: { good: shiftSummary.good, defects: shiftSummary.defects, total: shiftSummary.total },
    sets: shiftSummary.sets,
  })
  expect(current.shiftTotals).toEqual({
    shiftId, pieces: { good: 1, defects: 0, total: 1 },
    sets: { good: 1_000_000, defects: 25, total: 1_000_025 },
  })

  await page.reload()
  await page.locator('.counter-select select').selectOption(counter.id)
  const panel = page.locator('.count-card').getByRole('group', { name: 'За смену' })
  await expect(panel).toBeVisible()
  await expect(panel.locator('.shift-total-row').filter({ hasText: 'Штуки' })).toContainText('Годные 1')
  await expect(panel.locator('.shift-total-row').filter({ hasText: 'Комплекты' })).toContainText('Годные 1 000 000')
  await expect(page.getByRole('button', { name: 'Итог за сутки' })).toHaveCount(0)
  const layout = await panel.evaluate(el => {
    const timers = el.closest('.count-card')?.nextElementSibling
    return {
      aboveTimers: Boolean(timers?.textContent?.includes('Тапы')) && el.getBoundingClientRect().bottom < timers!.getBoundingClientRect().top,
      fits: el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= window.innerWidth,
    }
  })
  expect(layout).toEqual({ aboveTimers: true, fits: true })
  await page.locator('.counter-select select').selectOption(empty.id)
  await expect(panel).toContainText('Годные 0')
  await expect(panel).toContainText('Брак 0')
  await expect(panel).not.toContainText('Комплекты')

  const endId = randomUUID()
  const ended = await page.request.post('/api/shift/actions', {
    data: { id: endId, kind: 'end', expected: shiftId, tappedAt: Date.now() },
  })
  expect(ended.ok(), await ended.text()).toBeTruthy()
  await expect(page.getByRole('button', { name: 'Начать смену' })).toBeVisible()
  const afterShift = await page.request.post(endpoint + '/actions', { data: {
    id: randomUUID(), batchId: second.id, kind: 'unit', modeVersion: second.modeVersion + 1, tappedAt: Date.now(),
  } })
  expect(afterShift.ok(), await afterShift.text()).toBeTruthy()
  expect((await load()).shiftTotals).toEqual(current.shiftTotals)
  await page.locator('.counter-select select').selectOption(counter.id)
  await expect(panel).toContainText('Брак 25')
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await expect(panel).toContainText('Годные 0')
  await expect(panel).toContainText('Брак 0')

})

test('камера и фото считывают короткие наклонные полосы Code 128, номер сохраняется в подсчёте и браке', async ({ page }) => {
  const serial = 'SN-4726L00012816'
  // Code 128 for the serial above. Uppercase letters are bars and lowercase letters are spaces.
  const pattern = 'BaAbAdBaCaAcAaCcBaAbBaCbBbAbCaCaBaCaBbCbAaBbCaAbAcBaCaAaCaDaBaBbBbBbBaBbCbBaAbAbCaBbAaBbAdBcCaAaB'
  await page.addInitScript(({ bars, serial }) => {
    const canvas = document.createElement('canvas')
    canvas.width = 960
    canvas.height = 1280
    const context = canvas.getContext('2d')!
    const draw = () => {
      context.fillStyle = '#666'
      context.fillRect(0, 0, canvas.width, canvas.height)
      for (const top of [290, 385]) {
        context.save()
        context.translate(150, top)
        context.rotate(Math.PI * 8 / 180)
        context.fillStyle = '#eee'
        context.fillRect(0, 0, 520, 76)
        context.fillStyle = '#151515'
        let left = 27
        for (const bar of bars) {
          const width = 2.55 * (bar.toLowerCase().charCodeAt(0) - 96)
          if (bar === bar.toUpperCase()) context.fillRect(left, 8, width, 28)
          left += width
        }
        context.font = 'bold 24px sans-serif'
        context.fillText(serial, 100, 67)
        context.restore()
      }
    }
    draw()
    let opens = 0
    Object.defineProperty(window, 'ImageCapture', { value: class {
      takePhoto() {
        return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9))
      }
    } })
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: async () => {
        document.documentElement.dataset.barcodePhoto = canvas.toDataURL('image/jpeg', 0.85)
        opens++
        const live = opens === 1 ? canvas : document.createElement('canvas')
        const context = live.getContext('2d')!
        const stream = live.captureStream(10)
        const interval = setInterval(() => {
          if (stream.getVideoTracks()[0].readyState === 'ended') clearInterval(interval)
          else if (live === canvas) draw()
          else context.fillRect(0, 0, live.width, live.height)
        }, 100)
        return stream
      },
    })
  }, { bars: pattern, serial })
  await open(page, 900100)
  await expect(page.getByRole('button', { name: 'Новый счётчик' })).toBeVisible()
  const created = await page.request.post('/api/counters', {
    data: { name: 'Подсчёт с серийным номером', target: null },
  })
  expect(created.ok(), await created.text()).toBeTruthy()
  const counter: Counter = await created.json()
  await page.reload()
  await page.locator('.counter-select select').selectOption(counter.id)
  const path = '/api/counters/' + counter.id
  await page.getByRole('button', { name: 'Добавить по штрихкоду' }).click()
  const form = page.getByRole('dialog')
  await form.getByRole('button', { name: 'Открыть камеру' }).click()
  await form.getByRole('button', { name: 'Сфотографировать и распознать' }).click()
  await expect(form.getByLabel('Серийный номер')).toHaveValue(serial)
  await expect(form.locator('video')).toHaveCount(0)
  await form.getByLabel('Серийный номер').clear()
  const photo = await page.locator('html').getAttribute('data-barcode-photo')
  const chooser = page.waitForEvent('filechooser')
  await form.getByRole('button', { name: 'Выбрать фото' }).click()
  await (await chooser).setFiles({ name: 'label.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(photo!.split(',')[1], 'base64') })
  await expect(form.getByLabel('Серийный номер')).toHaveValue(serial)
  await form.getByLabel('Серийный номер').clear()
  await expect(form.locator('input[type="file"][capture]')).toHaveAttribute('capture', 'environment')
  const capture = page.waitForEvent('filechooser')
  await form.getByRole('button', { name: 'Штатная камера' }).click()
  await (await capture).setFiles({ name: 'capture.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(photo!.split(',')[1], 'base64') })
  await expect(form.getByLabel('Серийный номер')).toHaveValue(serial)
  await form.getByLabel('Серийный номер').clear()
  await form.getByRole('button', { name: 'Открыть камеру' }).click()
  await form.getByRole('button', { name: 'Сфотографировать и распознать' }).click()
  await expect(form.getByLabel('Серийный номер')).toHaveValue(serial)
  await expect(form.locator('video')).toHaveCount(0)
  await form.getByRole('button', { name: 'Добавить штуку' }).click()
  await expect(page.locator('.pending')).toHaveCount(0)
  const { batch }: CountState = await (await page.request.get(path)).json()
  expect(batch).toMatchObject({ good: 1, lastItemSerial: serial })
  expect((await page.request.post(path + '/actions', { data: {
    id: randomUUID(), batchId: batch.id, kind: 'unit', serial: serial.toLowerCase(), tappedAt: Date.now(),
  } })).status()).toBe(409)

  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await expect(form.getByLabel('Серийный номер')).toHaveValue(serial)
  await form.getByLabel('Что забраковано').fill('Экран')
  await form.getByLabel('Что не так').fill('Скол')
  await form.getByRole('button', { name: 'Подтвердить', exact: true }).click()
  const notice = page.locator('.recent-defect')
  await expect(notice).toBeVisible()
  await notice.getByRole('button', { name: 'Отчёт о браке' }).click()
  await expect(page.getByRole('article').filter({ hasText: 'Экран' })).toContainText(serial)
  const counts: Summary = await (await page.request.get('/api/summary?detail=defects&counter=' + counter.id)).json()
  expect([counts.total, counts.good, counts.defects]).toEqual([1, 0, 1])
  expect(counts.defectReports[0].serial).toBe(serial)
})

test('снимок из видоискателя распознаёт печатный номер, а сохранённый штрихкод можно исправить', async ({ page }) => {
  const printed = 'SN-4726L00012816'
  const corrected = 'SN-4726L00012818'
  await page.addInitScript(serial => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 16) Telegram-Android' })
    window.TelegramWebviewProxy = { postEvent() {} }
    Object.defineProperty(window, 'ImageCapture', { value: undefined })
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 1280
      canvas.height = 720
      const context = canvas.getContext('2d')!
      const draw = () => {
        context.fillStyle = 'white'
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.font = 'bold 62px monospace'
        context.fillStyle = 'black'
        context.fillText(serial, 225, 370)
      }
      draw()
      const stream = canvas.captureStream(10)
      const repaint = setInterval(() => {
        if (stream.getVideoTracks()[0].readyState === 'ended') clearInterval(repaint)
        else draw()
      }, 100)
      return stream
    } })
  }, printed)
  await open(page, 900100)
  await expect(page.getByRole('button', { name: 'Новый счётчик' })).toBeVisible()
  const response = await page.request.post('/api/counters', { data: { name: 'OCR с исправлением штрихкода', target: null } })
  expect(response.ok()).toBeTruthy()
  const counter: Counter = await response.json()
  await page.reload()
  await page.locator('.counter-select select').selectOption(counter.id)
  await page.getByRole('button', { name: 'Добавить по штрихкоду' }).click()
  const form = page.getByRole('dialog')
  await expect(form.getByRole('button', { name: 'Штатная камера' })).toHaveCount(0)
  await expect(form.getByRole('button', { name: 'Выбрать фото' })).toBeVisible()
  await expect(form.locator('input[type="file"][capture]')).toHaveCount(0)
  await form.getByRole('button', { name: 'Открыть камеру' }).click()
  await form.getByRole('button', { name: 'Сфотографировать и распознать' }).click()
  const serialInput = form.getByLabel('Серийный номер')
  await expect(serialInput).toHaveValue(printed, { timeout: 18_000 })
  await expect(form.getByText('Номер распознан с текста.', { exact: false })).toBeVisible()
  const path = '/api/counters/' + counter.id
  expect((await (await page.request.get(path)).json()).batch.good).toBe(0)
  await form.getByRole('button', { name: 'Добавить штуку' }).click()
  await expect(page.locator('.pending')).toHaveCount(0)
  const { batch }: CountState = await (await page.request.get(path)).json()
  expect(batch).toMatchObject({ good: 1, lastItemSerial: printed })

  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await form.getByLabel('Что забраковано').fill('Монитор')
  await form.getByLabel('Что не так').fill('Скол')
  await form.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.locator('.recent-defect')).toBeVisible()
  const duplicate = 'SN-OTHER001'
  expect((await page.request.post(path + '/actions', { data: {
    kind: 'unit', id: randomUUID(), batchId: batch.id, serial: duplicate, tappedAt: Date.now(),
  } })).ok()).toBeTruthy()
  const editPath = '/api/items/' + batch.lastItem + '/serial'
  const rejected = await page.request.patch(editPath, { data: { expected: printed, serial: duplicate.toLowerCase() } })
  expect(rejected.status()).toBe(409)

  await page.getByRole('button', { name: 'Сводка', exact: true }).click()
  await page.getByRole('button', { name: 'Поиск изделия' }).click()
  await page.getByLabel('Серийный номер').fill(printed)
  await page.getByRole('button', { name: 'Найти изделие' }).click()
  await page.getByRole('article').filter({ hasText: counter.name })
    .getByRole('button', { name: 'Изменить штрихкод' }).click()
  await expect(serialInput).toHaveValue(printed)
  await serialInput.fill(corrected)
  await form.getByRole('button', { name: 'Сохранить штрихкод' }).click()
  const card = page.getByRole('article').filter({ hasText: corrected })
  await expect(card).toBeVisible()
  await card.getByText('История штрихкода').click()
  await expect(card).toContainText(printed + ' → ' + corrected)
  const report: Summary = await (await page.request.get('/api/summary?detail=defects&counter=' + counter.id)).json()
  expect(report.defectReports[0].serial).toBe(corrected)
  expect([report.good, report.defects]).toEqual([1, 1])
  const previous = await (await page.request.get('/api/items?serial=' + printed)).json()
  expect(previous.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: batch.lastItem })]))

  const defectCode = report.defectReports[0].code
  await card.getByRole('button', { name: defectCode }).click()
  const finalSerial = 'SN-4726L00012819'
  await expect(form.getByLabel('Серийный номер')).toHaveValue(corrected)
  await form.getByLabel('Серийный номер').fill(finalSerial)
  await form.getByRole('button', { name: 'Сохранить запись' }).click()
  await expect(form).toHaveCount(0)
  const ticket = await (await page.request.get('/api/defects/' + encodeURIComponent(defectCode))).json()
  expect(ticket).toMatchObject({ serial: finalSerial, history: [
    expect.objectContaining({ before: expect.objectContaining({ serial: corrected }), after: expect.objectContaining({ serial: finalSerial }) }),
  ] })
  const found = await (await page.request.get('/api/items?serial=' + finalSerial)).json()
  expect(found.items).toMatchObject([expect.objectContaining({ id: batch.lastItem, serial: finalSerial })])
})

test('поздний брак по серийному номеру возвращается из ремонта один раз', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const operator = await browser.newContext()
  expect((await admin.request.post('/api/auth',{ data:{initData:telegram(900100)} })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(),admin.request,actor,'operator','Автор позднего брака')
  await enroll(operator,admin.request,actor+1,'operator','Ответственный за ремонт')
  const serial = '000' + actor
  const first: Counter = await (await admin.request.post('/api/counters',{data:{name:'Закрываемая партия',target:1}})).json()
  const second: Counter = await (await admin.request.post('/api/counters',{data:{name:'Контроль того же номера',target:null}})).json()
  const itemId = randomUUID()
  let repairShift = ''
  for (const request of [page.request,operator.request]) {
    const id = randomUUID()
    expect((await request.post('/api/shift/actions',{data:{id,kind:'start',expected:null,tappedAt:Date.now()}})).ok()).toBeTruthy()
    repairShift = id
  }
  for (const counter of [first,second]) {
    const path = '/api/counters/'+counter.id
    const { batch }: CountState = await (await page.request.get(path)).json()
    expect((await page.request.post(path+'/actions',{data:{id:counter.id===first.id?itemId:randomUUID(),
      kind:'unit',batchId:batch.id,serial,tappedAt:Date.now()}})).ok()).toBeTruthy()
    if (counter.id===first.id) expect((await page.request.post(path+'/actions',{data:{
      id:randomUUID(),kind:'close',batchId:batch.id,tappedAt:Date.now(),
    }})).ok()).toBeTruthy()
  }
  const search = await page.request.get('/api/items?serial='+serial)
  expect(await search.json()).toMatchObject({items:expect.arrayContaining([expect.objectContaining({id:itemId,serial,canReport:true,
    operator:'Автор позднего брака',counter:first.name,batch:1,removed:false,defects:[],corrections:[]})])})
  const data = {id:randomUUID(),subject:'Экран',detail:'Скол после проверки'}
  const mutation='/api/items/'+itemId+'/defect'
  expect((await operator.request.post(mutation,{data})).status()).toBe(403)
  const accepted=await page.request.post(mutation,{data})
  expect(accepted.ok(),await accepted.text()).toBeTruthy()
  expect((await page.request.post(mutation,{data})).ok()).toBeTruthy()
  const summaryPath='/api/summary?detail=defects&counter='+first.id
  const before: Summary = await (await page.request.get(summaryPath)).json()
  expect([before.good,before.defects,before.total]).toEqual([0,1,1])
  const workflow='/api/defects/'+encodeURIComponent(before.defectReports[0].code)+'/workflow'
  const start=await page.request.post(workflow,{data:{ id:randomUUID(),revision:0,status:'repair',
    assignee:String(actor+1),comment:'Ремонт корпуса' }})
  expect(start.ok(),await start.text()).toBeTruthy()
  const inspect=await operator.request.post(workflow,{data:{ id:randomUUID(),revision:1,status:'inspection',comment:'Корпус заменён' }})
  expect(inspect.ok(),await inspect.text()).toBeTruthy()
  const result={id:randomUUID(),revision:2,status:'good',comment:'Проверка пройдена'}
  expect((await page.request.post(workflow,{data:result})).status()).toBe(403)
  for(let attempt=0;attempt<2;attempt++) {
    const response=await operator.request.post(workflow,{data:result})
    expect(response.ok(),await response.text()).toBeTruthy()
    expect(await response.json()).toMatchObject({status:'good',workflowVersion:3})
  }
  const after: Summary = await (await page.request.get(summaryPath)).json()
  expect([after.good,after.defects,after.total]).toEqual([1,0,1])
  expect(after.defectReports[0]).toMatchObject({status:'good',removed:false,serial})
  for(const file of ['defects','corrections']) {
    const response=await operator.request.get('/api/shifts/'+repairShift+'/export?file='+file+'&counter='+first.id)
    expect(response.ok(),await response.text()).toBeTruthy()
    expect(await response.text()).toContain('Возврат')
  }
  const list=await page.request.get('/api/summary?actor='+actor)
  const own: Summary=await list.json()
  const output=await page.request.get('/api/shifts/'+own.shifts.history[0].id+'/export?file=output&counter='+first.id)
  expect(output.ok(),await output.text()).toBeTruthy()
  expect(await output.text()).toContain("'" + serial)
  await Promise.all([admin.close(),operator.close()])
})

test('отказ со старой партией сохраняется в журнале после перезапуска', async ({page})=>{
  await open(page,900100)
  await expect(page.getByRole('button',{name:'Новый счётчик'})).toBeVisible()
  const counter: Counter=await (await page.request.post('/api/counters',{data:{name:'Журнал отказов',target:2}})).json()
  const entry={id:randomUUID(),batchId:randomUUID(),batchNumber:42,counter:counter.id,kind:'unit',tappedAt:Date.now(),serial:'SN-JOURNAL'}
  await page.evaluate(entry=>localStorage.setItem('pik-taps:v1:900100:'+entry.id,JSON.stringify(entry)),entry)
  await page.reload()
  await expect(page.getByRole('button',{name:/Несохранённые действия · 1/})).toBeVisible()
  await page.reload()
  await page.getByRole('button',{name:/Несохранённые действия · 1/}).click()
  const journal=page.getByRole('dialog',{name:'Несохранённые действия'})
  await expect(journal).toContainText('SN-JOURNAL')
  await expect(journal).toContainText('Партия · 42')
  await expect(journal).toContainText('Подсчёт изменился')
  await journal.getByRole('button',{name:'Отметить разобранным'}).click()
  await expect(journal.getByText('Разобрано',{exact:true})).toBeVisible()
})

test('ремонт одной единицы группового брака не затрагивает соседние номера',async ({page})=>{
  await open(page,900100)
  await expect(page.getByRole('button',{name:'Новый счётчик'})).toBeVisible()
  const counter: Counter=await (await page.request.post('/api/counters',{data:{name:'Групповой ремонт',target:null}})).json()
  const shift=await (await page.request.get('/api/shift')).json()
  if (!shift.last || shift.last.endedAt) expect((await page.request.post('/api/shift/actions',{data:{
    id:randomUUID(),kind:'start',expected:shift.version,tappedAt:Date.now(),
  }})).ok()).toBeTruthy()
  const {batch}: CountState=await (await page.request.get('/api/counters/'+counter.id)).json()
  const correction='/api/batches/'+batch.id
  const added=await page.request.patch(correction,{data:{
    expected:{good:0,defects:0,target:null,label:'',closed:false},action:'add',requestId:randomUUID(),
    amounts:{good:0,defects:3},reason:'Запись группы',report:{subject:'Корпус',detail:'Скол'},
  }})
  expect(added.ok(),await added.text()).toBeTruthy()
  const path='/api/summary?detail=defects&counter='+counter.id
  const initial: Summary=await (await page.request.get(path)).json()
  const [first,second,third]=initial.defectReports
  const endpoint='/api/defects/'+encodeURIComponent(first.code)+'/workflow'
  for(const [revision,status] of ['repair','inspection','good'].entries()) {
    const response=await page.request.post(endpoint,{data:{id:randomUUID(),revision,status,comment:'Проверка группы'}})
    expect(response.ok(),await response.text()).toBeTruthy()
  }
  const correctionResponse=await page.request.patch(correction,{data:{
    expected:{good:1,defects:2,target:null,label:'',closed:false},values:{good:1,defects:1,target:null,label:''},
    reason:'Убрали последнюю единицу',
  }})
  expect(correctionResponse.ok(),await correctionResponse.text()).toBeTruthy()
  const final: Summary=await (await page.request.get(path)).json()
  expect([final.good,final.defects,final.total]).toEqual([1,1,2])
  expect(final.defectReports.map(x=>[x.code,x.status])).toEqual([[first.code,'good'],[second.code,'new']])
  expect(await (await page.request.get('/api/defects/'+encodeURIComponent(third.code))).json()).toMatchObject({removed:true})
})

test('управление камерой поддерживает повторный фокус, переключение объектива и фонарик', async ({page})=>{
  await page.addInitScript(()=>{
    Object.defineProperty(navigator.mediaDevices,'getSupportedConstraints',{value:()=>({pointsOfInterest:true})})
    Object.defineProperty(navigator.mediaDevices,'enumerateDevices',{value:async()=>[
      {kind:'videoinput',deviceId:'wide',label:'Широкоугольная'},
      {kind:'videoinput',deviceId:'main',label:'Основная'},
    ]})
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async({video}:MediaStreamConstraints)=>{
      const requested = typeof video === 'object' && typeof video.deviceId === 'object' && 'exact' in video.deviceId
        ? String(video.deviceId.exact) : 'auto'
      document.documentElement.dataset.cameraDevice = requested
      const canvas=document.createElement('canvas')
      canvas.width=320
      canvas.height=240
      const stream=canvas.captureStream(10)
      const track=stream.getVideoTracks()[0]
      const context=canvas.getContext('2d')!
      const painting=setInterval(()=>{
        if(track.readyState==='ended') clearInterval(painting)
        else context.fillRect(0,0,320,240)
      },100)
      let settings={}
      Object.defineProperties(track,{
        getCapabilities:{value:()=>({
          focusMode:['continuous','single-shot','manual'],focusDistance:{min:0,max:5,step:1},torch:true,
        })},
        getConstraints:{value:()=>settings},
        getSettings:{value:()=>settings},
        applyConstraints:{value:async ({advanced, pointsOfInterest: _ignored, ...value}: MediaTrackConstraints & {pointsOfInterest?: object})=>{
          // This camera accepts the focus point only in an advanced constraint set.
          settings={...value,...advanced?.[0]}
          const data=document.documentElement.dataset
          data.cameraSettings=JSON.stringify(settings)
          const mode = (settings as {focusMode?: string}).focusMode
          if (mode) data.cameraModes=(data.cameraModes ?? '') + ' ' + mode
        }},
        stop:{value:()=>{
          document.documentElement.dataset.cameraStopped=requested
          MediaStreamTrack.prototype.stop.call(track)
        }},
      })
      return stream
    }})
  })
  await open(page,900100)
  await expect(page.getByRole('button',{name:'Новый счётчик'})).toBeVisible()
  const counter: Counter=await (await page.request.post('/api/counters',{data:{name:'Проверка фонарика',target:null}})).json()
  await page.reload()
  await page.locator('.counter-select select').selectOption(counter.id)
  await page.getByRole('button',{name:'Добавить по штрихкоду'}).click()
  const scanner = page.getByRole('group', { name: 'Сканер штрихкода' })
  await scanner.getByRole('button',{name:'Открыть камеру'}).click()
  await expect(page.locator('html')).toHaveAttribute('data-camera-settings',/focusMode.*continuous/)
  await expect(scanner.getByRole('button', { name: 'Выключить камеру' })).toBeVisible()
  await expect(scanner.getByRole('button', { name: 'Штатная камера' })).toBeVisible()
  await expect(scanner.getByRole('button', { name: 'Выбрать фото' })).toBeVisible()
  await expect(scanner.getByRole('slider')).toHaveCount(0)
  const guide = await scanner.locator('.serial-guide').boundingBox()
  const view = await scanner.locator('.serial-view').boundingBox()
  expect(guide?.width).toBeCloseTo(Math.min(view!.width * 0.46, 172) - 10, 0)
  await scanner.getByRole('button',{name:'Фонарик'}).click()
  await expect(scanner.getByRole('button',{name:'Фонарик'})).toHaveAttribute('aria-pressed','true')
  await scanner.getByRole('button',{name:'Автофокус'}).click()
  await expect(page.locator('html')).toHaveAttribute('data-camera-settings',/focusMode.*single-shot.*torch.*true.*pointsOfInterest/)
  await scanner.getByRole('button',{name:'Автофокус'}).click()
  await expect(page.locator('html')).toHaveAttribute('data-camera-modes',/single-shot continuous continuous single-shot/)
  await expect(page.locator('html')).not.toHaveAttribute('data-camera-settings',/focusDistance|manual/)
  await scanner.getByRole('combobox',{name:'Камера',exact:true}).selectOption('main')
  await expect(page.locator('html')).toHaveAttribute('data-camera-stopped','auto')
  await expect(page.locator('html')).toHaveAttribute('data-camera-device','main')
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{configurable:true,value:true})
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.locator('video')).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-camera-stopped','main')
})
