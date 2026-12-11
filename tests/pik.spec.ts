import { createHmac, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Pool } from 'pg'
import { deliverWorkshopReport, reportWindow } from '../lib/workshop-delivery'
import { sampleWindow, sendSampleReports } from '../lib/sample-reports'
import { test, expect, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { token } from '../playwright.config'
import { monitorDefectPositions } from '../lib/defect-positions-schema.mjs'
import type { CountState, Counter, DefectReport, DefectTicket, Member, ShiftState, Summary, WorkshopReport, Zone } from '../lib/types'

/** Поле выбора «Пика»: кнопка открывает лист, в нём пункт по значению или по тексту. */
async function choose(target: Locator, option: string | { label: string }) {
  await target.click()
  const list = target.page().getByRole('listbox').last()
  await (typeof option === 'string' ? list.locator(`[data-value="${option}"]`) : list.getByRole('option', { name: option.label, exact: true })).click()
  await expect(list).toHaveCount(0)
}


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

async function countAction(page: Page, name: string) {
  const menu = page.getByRole('button', { name: 'Действия', exact: true })
  const action = page.getByRole('button', { name, exact: true })
  await expect(menu.or(action)).toBeVisible()
  if (await menu.isVisible()) await menu.click()
  await action.click()
}

async function countReady(page: Page) {
  await expect(page.getByRole('button', { name: 'Действия', exact: true }).or(
    page.getByRole('button', { name: 'Новый счётчик', exact: true }),
  )).toBeVisible()
}

/** Пики считаются только в смене: открывает смену, если её нет. */
async function shiftOn(request: APIRequestContext) {
  const state = await (await request.get('/api/shift')).json()
  const open = state.last?.endedAt === null
  if (open && !state.last.breaks.some((period: { endedAt: string | null }) => period.endedAt === null)) return
  const result = await request.post('/api/shift/actions', { data: { id: randomUUID(), kind: open ? 'resume' : 'start', expected: state.version, tappedAt: Date.now() } })
  expect(result.ok(), await result.text()).toBeTruthy()
}

/** Экран подсчёта: начать смену или вернуться с перерыва, если нужно. */
async function ensureWorking(page: Page) {
  const shift = page.getByRole('region', { name: 'Моя смена' })
  const start = shift.getByRole('button', { name: 'Начать смену' })
  const resume = shift.getByRole('button', { name: 'Закончить обед' })
  const end = shift.getByRole('button', { name: 'Завершить смену' })
  await expect(start.or(resume).or(end)).toBeVisible()
  if (await start.isVisible()) await start.click()
  else if (await resume.isVisible()) await resume.click()
  await expect(end).toBeVisible()
  await expect(resume).toHaveCount(0)
}

async function shiftOff(request: APIRequestContext) {
  const state = await (await request.get('/api/shift')).json()
  if (state.last?.endedAt !== null) return
  const result = await request.post('/api/shift/actions', { data: { id: randomUUID(), kind: 'end', expected: state.version, tappedAt: Date.now() } })
  expect(result.ok(), await result.text()).toBeTruthy()
}

async function fillDefect(scope: Page | Locator, subject: string, detail: string) {
  const field = scope.getByLabel('Что забраковано')
  const create = scope.getByRole('button', { name: 'Новый дефект', exact: true })
  await expect(field.or(create)).toBeVisible()
  if (!(await field.isVisible())) await create.click()
  await field.fill(subject)
  await scope.getByLabel('Что не так').fill(detail)
}

async function fillReason(scope: Locator, reason: string) {
  await choose(scope.getByLabel('Причина правки'), 'custom')
  await scope.getByLabel('Пояснение').fill(reason)
}

/** Выбор счётчика: кнопка над подсчётом открывает лист со списком. */
async function onlyProduct(page: Page, name: string) {
  await page.getByRole('button', { name: 'Фильтр', exact: true }).click()
  const sheet = page.getByRole('dialog', { name: 'Фильтры' })
  await sheet.getByRole('button', { name, exact: true }).click()
  await sheet.getByRole('button', { name: /^Показать/ }).click()
}

async function pickCounter(page: Page, id: string) {
  const trigger = page.locator('.counter-trigger')
  if (await trigger.getAttribute('data-counter-id') === id) return
  await trigger.click()
  await page.getByRole('dialog', { name: 'Счётчик' }).locator(`[data-counter-id="${id}"]`).click()
  await expect(trigger).toHaveAttribute('data-counter-id', id)
}

async function moveTo(page: Page, zoneId: string) {
  expect((await page.request.post('/api/shift/zone', { data: { zoneId } })).ok()).toBeTruthy()
}

/** Строка сотрудника в «Команде» открывает профиль, правка — кнопкой «Изменить» в профиле. */
async function editMember(page: Page, name: string) {
  const back = page.getByRole('button', { name: 'Назад' })
  if (await back.isVisible()) await back.click()
  await page.locator('.team-row').filter({ hasText: name }).click()
  await page.getByRole('button', { name: 'Изменить' }).click()
}

test('оператор считает, отмечает брак, восстанавливает очередь и закрывает партию', async ({ page, browser }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const bad = await page.request.post('/api/auth', { data: { initData: telegram(900100).replace('hash=', 'hash=0') } })
  expect(bad.status()).toBe(401)
  await open(page, 900100)
  await countAction(page, 'Новый счётчик')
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
  await expect(watcherPage.getByRole('heading', { name: 'Цех' })).toBeVisible()
  await watcherPage.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await watcherPage.getByRole('button', { name: 'Партии', exact: true }).click()
  await choose(watcherPage.getByLabel('Счётчик'), { label: title })
  await expect(watcherPage.getByRole('button', { name: 'Подсчёт', exact: true })).toHaveCount(0)
  const reuse = await browser.newContext()
  await reuse.request.post('/api/auth', { data: { initData: telegram(watcherId + 1, code) } })
  expect((await reuse.request.post('/api/join', { data: { name: 'Другой сотрудник', job: 'Мастер' } })).status()).toBe(403)
  await reuse.close()

  await shiftOn(page.request)
  await expect(page.getByRole('region', { name: 'Моя смена' })).toContainText('Смена идёт')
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
  await fillDefect(page, 'Тестовая деталь', 'Царапина')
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
  await expect(confirmation.getByLabel('Тип брака')).toHaveCount(0)
  await confirmation.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №2')).toBeVisible()
  await expect(page.locator('.score strong')).toHaveText('0')
  await expect(page.locator('.timer').filter({ hasText: 'Партии' }).locator('strong')).not.toHaveText('—')

  const closed = watcherPage.getByRole('article').filter({ hasText: title + ' · №1' })
  await expect(closed.getByText('Есть брак', { exact: true })).toBeVisible({ timeout: 10000 })
  await expect(closed.getByText('Неполная партия', { exact: true })).toHaveCount(0)
  await expect(watcherPage.locator('.stat').filter({ hasText: 'Всего штук' }).locator('strong')).toHaveText('3')
  await expect(watcherPage.locator('.stat').filter({ hasText: 'Закрыто партий' }).locator('strong')).toHaveText('1')
  await choose(watcherPage.getByLabel('Период'), 'today')
  await expect(watcherPage.getByText(title + ' · №1')).toBeVisible()
  const counters = (await (await page.request.get('/api/bootstrap')).json()).counters as Counter[]
  const counter = counters.find(counter => counter.name === title)!
  const denied = await watcherPage.request.post(`/api/counters/${counter.id}/actions`, {
    data: { id: randomUUID(), batchId: randomUUID(), kind: 'unit', tappedAt: Date.now() },
  })
  expect(denied.status()).toBe(403)
  await choose(watcherPage.getByLabel('Сотрудник'), String(watcherId))
  await expect(watcherPage.locator('.stat').filter({ hasText: 'Всего штук' }).locator('strong')).toHaveText('0')
  await choose(watcherPage.getByLabel('Сотрудник'), '900100')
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
  await Promise.all([shiftOn(first.request), shiftOn(second.request)])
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
  await shift.getByRole('button', { name: 'Начать обед' }).click()
  await expect(shift.getByText('Обед', { exact: true })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Ожидают связи')
  await shift.getByRole('button', { name: 'Закончить обед' }).click()
  // Обед один: после него кнопки обеда нет.
  await expect(shift.getByRole('button', { name: 'Начать обед' })).toHaveCount(0)
  await shift.getByRole('button', { name: 'Завершить смену' }).click()
  await expect(page.getByRole('dialog')).toContainText('Проверьте обед')
  await expect(page.getByRole('dialog').getByLabel('С', { exact: true })).not.toHaveValue('')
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
  await watcherPage.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await watcherPage.getByRole('button', { name: 'Смены', exact: true }).click()
  await choose(watcherPage.getByLabel('Сотрудник'), String(operatorId))
  await expect(watcherPage.getByText('Оператор смены', { exact: true })).toBeVisible()
  await expect(watcherPage.getByText('Конец смены', { exact: true })).toBeVisible()
  await watcherPage.getByText('Обед (1)').click()
  await expect(watcherPage.locator('.shift-history details li')).toHaveCount(1)

  const stats: Summary = await (await watcher.request.get('/api/summary?actor=' + operatorId)).json()
  const [logged] = stats.shifts.history
  expect(logged.breaks).toHaveLength(1)
  expect(logged.lunchConfirmed).toBe(true)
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
  await countReady(page)
  await shiftOn(page.request)
  await countAction(page, 'Новый счётчик')
  await choose(page.getByLabel('Режим подсчёта'), 'piece')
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
  // Долгое касание открывает ввод количества, даже если встроенный браузер Android прислал pointercancel без сдвига.
  await tap.evaluate(element => {
    const { x, y } = element.getBoundingClientRect()
    const at = { clientX: x + 20, clientY: y + 20, bubbles: true, pointerId: 1 }
    element.dispatchEvent(new PointerEvent('pointerdown', at))
    element.dispatchEvent(new PointerEvent('pointercancel', at))
    element.dispatchEvent(new PointerEvent('pointerout', { ...at, relatedTarget: document.body }))
    element.dispatchEvent(new PointerEvent('pointerleave', at))
  })
  await expect(page.getByRole('dialog', { name: /Сколько/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.score strong')).toHaveText('5')
  await expect(page.getByRole('button', { name: 'Закрыть партию' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await fillDefect(page, 'Тестовая деталь', 'Царапина')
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
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Партии', exact: true }).click()
  await expect(page.getByLabel('Счётчик')).toHaveAttribute('data-value', counter.id)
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
  await editMember(page, adminName)
  await choose(page.getByRole('dialog').getByLabel('Роль'), 'admin')
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await page.getByRole('button', { name: 'Назад' }).click()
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
  await shiftOn(trusted.request)
  const editPiece = () => {
    const values = { good: 0, defects: 1, label: '', target: null }
    return { expected: { ...values, good: 1, defects: 0, closed: false }, values, reason: 'Сверка остатков' }
  }
  const privilegedEdit = () => ({ ...editPiece(), action: 'mode', mode: 'set', reset: false })
  const piece = (await count(pieces)).batch
  expect((await postAction(pieces, piece.id, 'unit')).ok()).toBeTruthy()
  const route = '/api/batches/' + piece.id
  expect((await trusted.request.patch(route, { data: privilegedEdit() })).status()).toBe(403)
  await Promise.all([shiftOff(trusted.request), shiftOff(page.request)])
  expect((await page.request.patch(route, { data: editPiece() })).status()).toBe(409)
  await editMember(page, name)
  await page.getByLabel('Расширенные права на партии').check()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await page.getByRole('button', { name: 'Назад' }).click()
  await expect(page.getByRole('button', { name: new RegExp(name + '.*Расширенные права на партии') })).toBeVisible()
  expect((await trusted.request.patch(route, { data: editPiece() })).status()).toBe(409)
  const granted = (await (await trusted.request.get('/api/bootstrap')).json()).user as Member
  expect(Math.abs(Date.parse(granted.count_edit_until!) - (Date.now() + 86_400_000))).toBeLessThan(10000)

  const operator = await trusted.newPage()
  await operator.goto('/')
  await operator.getByRole('button', { name: 'Начать смену' }).click()
  await expect(operator.getByText('Отметка ожидает сохранения')).toHaveCount(0)
  await pickCounter(operator, pieces.id)
  const prior = await count(pieces)
  await countAction(operator, 'Исправить подсчёт')
  const form = operator.getByRole('dialog')
  await form.getByLabel('Годные').fill('0')
  await form.getByLabel('Брак').fill('1')
  await fillDefect(form, 'Тестовая деталь', 'Царапина')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(form).toHaveCount(0)
  await expect(operator.locator('.score strong')).toHaveText('0')
  await expect(operator.getByRole('button', { name: 'Брак', exact: true })).toBeDisabled()
  expect((await count(pieces)).unit).toEqual(prior.unit)
  expect((await trusted.request.patch(route, { data: editPiece() })).status()).toBe(409)

  await pickCounter(operator, batches.id)
  await countAction(operator, 'Редактировать партию')
  await form.getByLabel('Название партии').fill('Проверка')
  await form.getByLabel('Годные').fill('2')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await operator.getByRole('button', { name: 'Закрыть партию' }).click()
  await expect(operator.getByText('Партия №2', { exact: true })).toBeVisible()
  await operator.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await operator.getByRole('button', { name: 'Партии', exact: true }).click()
  await choose(operator.getByLabel('Счётчик'), batches.id)
  await operator.getByRole('article').filter({ hasText: batches.name })
    .getByRole('button', { name: 'Редактировать партию №1', exact: true }).click()
  await form.getByLabel('Название партии').fill('Проверка после смены')
  await form.getByLabel('Годные').fill('3')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(operator.getByText(batches.name + ' · №1 · Проверка после смены')).toBeVisible()

  const getSummary = async (query: string): Promise<Summary> =>
    (await (await page.request.get('/api/summary?' + query)).json())
  const batchSummary = await getSummary('counter=' + batches.id)
  expect([batchSummary.good, batchSummary.closed, batchSummary.batches[0].target]).toEqual([3, 1, 2])
  expect((await getSummary('counter=' + pieces.id + '&actor=' + id)).defects).toBe(1)
  const audit = (await getSummary('actor=' + id)).shifts.history[0].corrections
  expect(audit.map(item => item.reason)).toEqual(['Исправлен подсчёт', 'Исправлен подсчёт', 'Исправлен подсчёт'])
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

  await editMember(page, name)
  await page.getByLabel('Расширенные права на партии').uncheck()
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect((await trusted.request.patch(route, { data: privilegedEdit() })).status()).toBe(403)
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Смены', exact: true }).click()
  await choose(page.getByLabel('Сотрудник'), String(id))
  await page.getByText('Правки подсчёта (3)').click()
  await expect(page.getByText('Причина · Исправлен подсчёт')).toHaveCount(3)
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
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: 'Начать обед' }).click()
  await expect(page.getByRole('button', { name: 'Подсчёт на паузе' })).toBeDisabled()
  await expect(page.getByRole('status')).toHaveCount(0)
  const during = Date.now()
  expect((await act(page.request, 'unit', during)).status()).toBe(409)
  await shiftOn(admin.request)
  expect((await act(admin.request, 'unit')).ok()).toBeTruthy()
  expect((await act(page.request, 'close')).status()).toBe(409)
  await page.getByRole('button', { name: 'Закончить обед' }).click()
  await expect(page.getByRole('status')).toHaveCount(0)
  expect((await act(page.request, 'close', during)).status()).toBe(409)
  await page.getByRole('button', { name: 'Закрыть партию' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()
  await admin.close()
})

test('на перерыве можно сменить тип с сохранением или обнулением и удалить партию с подтверждением', async ({ page }) => {
  await open(page, 900100)
  await countReady(page)
  const initial = await page.request.post('/api/counters', { data: { name: 'Тип ' + randomUUID().slice(0, 8), target: 4 } })
  expect(initial.status()).toBe(201)
  const counter: Counter = await initial.json()
  await page.reload()
  await pickCounter(page, counter.id)
  await ensureWorking(page)
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(page.locator('.score strong')).toHaveText('1')
  await page.getByRole('button', { name: 'Начать обед' }).click()
  await expect(page.getByRole('button', { name: 'Подсчёт на паузе' })).toBeDisabled()
  await expect(page.getByRole('status')).toHaveCount(0)
  const endpoint = '/api/counters/' + counter.id
  const editButton = () => countAction(page, 'Редактировать партию')
  const load = async (): Promise<CountState> => (await (await page.request.get(endpoint)).json())
  const getSummary = async (): Promise<Summary> =>
    (await (await page.request.get('/api/summary?counter=' + counter.id)).json())
  const original = (await load()).batch
  const edit = page.getByRole('dialog')
  await editButton()
  await choose(edit.getByLabel('Тип подсчёта'), 'set')
  await expect(edit.getByText('Обнулить текущий подсчёт?')).toBeVisible()
  await edit.getByRole('button', { name: 'Изменить тип подсчёта' }).click()
  await expect(edit).toBeVisible()
  await edit.getByLabel('Сохранить числа в новом типе').check()
  await edit.getByRole('button', { name: 'Изменить тип подсчёта' }).click()
  await expect(page.getByText('Подсчёт комплектов')).toBeVisible()
  await expect(page.locator('.score strong')).toHaveText('1')
  expect((await getSummary()).sets).toEqual({ total: 1, good: 1, defects: 0 })
  expect((await getSummary()).total).toBe(0)

  await page.getByRole('button', { name: 'Закончить обед' }).click()
  await expect(page.getByRole('status')).toHaveCount(0)
  const stale = await page.request.post(endpoint + '/actions', {
    data: { id: randomUUID(), batchId: original.id, modeVersion: original.modeVersion, kind: 'unit', tappedAt: Date.now() },
  })
  expect(stale.status()).toBe(409)
  await page.getByRole('button', { name: '1 комплект' }).click()
  await expect(page.locator('.score strong')).toHaveText('2')
  await expect(page.getByRole('status')).toHaveCount(0)

  await countAction(page, 'Исправить подсчёт')
  await choose(edit.getByLabel('Тип подсчёта'), 'batch')
  await edit.getByLabel('Норма партии').fill('1')
  await edit.getByLabel('Обнулить годные и брак').check()
  await fillReason(edit, 'Начинаем партию с нуля')
  await edit.getByRole('button', { name: 'Изменить тип подсчёта' }).click()
  await expect(page.locator('.score strong')).toHaveText('0')
  await expect(page.getByRole('progressbar')).toBeVisible()
  const reset = (await load()).batch
  expect(reset.mode).toBe('batch')
  expect((await getSummary()).sets.total).toBe(0)

  await page.getByRole('button', { name: '1 штука' }).click()
  await page.getByRole('button', { name: 'Закрыть партию' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Партии', exact: true }).click()
  await choose(page.getByLabel('Счётчик'), counter.id)
  await page.getByRole('article').filter({ hasText: counter.name })
    .getByRole('button', { name: 'Редактировать партию №1', exact: true }).click()
  await expect(edit.getByLabel('Тип подсчёта')).toHaveCount(0)
  await edit.getByRole('button', { name: 'Удалить партию', exact: true }).click()
  await fillReason(edit, 'Ошибочная партия')
  await edit.getByLabel('Подтверждаю удаление партии').check()
  await edit.getByRole('button', { name: 'Удалить окончательно из сводки' }).click()
  await expect(edit).toHaveCount(0)
  expect((await getSummary()).batches).toEqual([])
  expect((await getSummary()).closed).toBe(0)

  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()
  await editButton()
  await edit.getByRole('button', { name: 'Удалить партию', exact: true }).click()
  await fillReason(edit, 'Замена открытой партии')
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
  await pickCounter(page, counter.id)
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
  await countAction(page, 'Новый счётчик')
  const form = page.getByRole('dialog', { name: 'Новый счётчик' })
  const name = 'Комплекты ' + actor
  await form.getByLabel('Название счётчика').fill(name)
  await choose(form.getByLabel('Режим подсчёта'), 'set')
  await form.getByRole('button', { name: 'Создать счётчик' }).click()
  await expect(page.getByText('Подсчёт комплектов')).toBeVisible()
  await expect(page.locator('.counter-trigger')).toContainText('комплекты')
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
  await shiftOn(other.request)
  expect((await tap(other.request)).ok()).toBeTruthy()
  await shiftOn(admin.request)
  expect((await tap(admin.request)).ok()).toBeTruthy()
  expect((await tap(viewer.request)).status()).toBe(403)
  expect((await other.request.patch(path, { data: { name: 'Х', target: null } })).status()).toBe(404)
  expect((await page.request.patch('/api/counters/' + common.id, { data: { name: 'Х', target: 2 } })).status()).toBe(404)
  expect((await viewer.request.post('/api/counters', { data: { name: 'Попытка', target: null } })).status()).toBe(403)

  expect((await admin.request.patch('/api/members/' + (actor + 1), {
    data: { name: 'Другой оператор', job: 'Смена 1', active: true, role: 'operator', canEditCounts: true },
  })).ok()).toBeTruthy()
  await shiftOn(other.request)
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
  await observer.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await observer.getByRole('button', { name: 'Партии', exact: true }).click()
  await choose(observer.getByLabel('Счётчик', { exact: true }), own.id)
  await expect(observer.locator('.stat').filter({ hasText: 'Всего комплектов' }).locator('strong')).toHaveText('4')

  await page.getByRole('button', { name: 'Настройки счётчика' }).click()
  await page.getByLabel('Название счётчика').fill(name + ' Б')
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.locator('.counter-trigger')).toContainText(name + ' Б')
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
    await pickCounter(page, counter.id)
    await page.getByRole('button', { name: 'Начать смену' }).click()
    await expect(page.getByRole('status')).toHaveCount(0)
    await countAction(page, 'Добавить подсчитанное')
    const form = page.getByRole('dialog')
    await form.getByLabel('Годных добавить').fill('4')
    await form.getByLabel('Брака добавить').fill('1')
    await fillDefect(form, 'Тестовая деталь', 'Царапина')

    await shiftOn(owner.request)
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

    await countAction(page, 'Добавить подсчитанное')
    await form.getByLabel('Годных добавить').fill('4')

    await submit.click()
    await expect(form.getByRole('alert')).toContainText('В этой партии осталось 2 шт. до нормы.')
    const summary: Summary = await (await owner.request.get('/api/summary?counter=' + counter.id + '&actor=' + adminId)).json()
    expect([summary.good, summary.defects, summary.total]).toEqual([4, 1, 5])
    expect(summary.shifts.history[0].corrections).toEqual([
      expect.objectContaining({ action: 'add', reason: 'Внесён готовый подсчёт', before: expect.objectContaining({ good: 1 }), after: expect.objectContaining({ good: 5, defects: 1 }) }),
    ])
  } finally {
    releaseSdk()
    await owner.close()
  }
})

test('обычная ссылка сама открывает «Пик» в Telegram, вход в браузере — запасной, админ входит из мини-аппы', async ({ page }) => {
  await page.route('https://t.me/**', route => route.fulfill({ contentType: 'text/html', body: 'Telegram' }))
  // Без данных запуска и без входа «Пик» сразу уходит в Telegram, где вход проходит сам.
  await page.goto('/')
  await expect(page).toHaveURL('https://t.me/pik_test_bot?startapp')
  // Вернулись сюда же в течение двух минут — не зацикливаемся, а показываем экран с кнопкой.
  await page.goto('/')
  const launch = page.getByRole('link', { name: 'Открыть в Telegram' })
  await expect(launch).toHaveAttribute('href', 'https://t.me/pik_test_bot?startapp')
  await expect(launch).toHaveClass(/primary/)
  await expect(page.getByText('Откройте «Пик» через Telegram: кнопка ниже.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Войти в браузере' })).toHaveAttribute('href', '/browser')
  expect((await page.request.get('/api/bootstrap')).status()).toBe(401)

  await open(page, 900100)
  await expect(page.getByRole('button', { name: 'Команда', exact: true })).toBeVisible()
  await expect(launch).toHaveCount(0)
})

test('администратор входит из iframe Telegram Web при блокировке сторонних cookie', async ({ page, context, baseURL, request }) => {
  const devtools = await context.newCDPSession(page)
  await devtools.send('Network.setCookieControls', { enableThirdPartyCookieRestriction: true })
  const fragment = new URLSearchParams({ tgWebAppData: telegram(900100), tgWebAppPlatform: 'web' })
  const app = new URL('/#' + fragment, baseURL)
  const host = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end(`<iframe title="Пик" src="${app.href.replaceAll('&', '&amp;')}"></iframe>`)
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  try {
    const address = host.address()
    if (!address || typeof address === 'string') throw new Error('Missing iframe host port')
    await page.route('https://telegram.org/**', route => route.abort())
    await page.route('**/api/auth', async route => {
      const response = await request.post(route.request().url(), { data: route.request().postDataJSON() })
      const regularCookie = response.headersArray().find(header =>
        header.name.toLowerCase() === 'set-cookie' && header.value.startsWith('pik_session='),
      )
      expect(regularCookie).toBeDefined()
      await route.fulfill({ response, headers: { ...response.headers(), 'set-cookie': regularCookie!.value } })
    }, { times: 1 })
    const auth = page.waitForResponse(response => response.url().endsWith('/api/auth'))
    await page.goto(`http://127.0.0.1:${address.port}`)
    expect((await auth).status()).toBe(200)
    const embedded = page.frameLocator('iframe')
    // Раньше здесь была ошибка «браузер не сохранил вход» и кнопка «Повторить»: теперь вход идёт заголовком сразу.
    await expect(embedded.getByRole('button', { name: 'Команда', exact: true })).toBeVisible()
    await expect(embedded.getByText(/Telegram подтвердил аккаунт, но браузер не сохранил вход/)).toHaveCount(0)
    // Отдельно открытый «Пик» не застревает на «Откройте «Пик»»: либо узнаёт сохранённый вход
    // (браузер без разделения хранилища), либо сам уходит в Telegram.
    await page.route('https://t.me/**', route => route.fulfill({ contentType: 'text/html', body: 'Telegram' }))
    await page.goto(new URL('/', app).href)
    await expect(page.getByRole('button', { name: 'Команда', exact: true }).or(page.getByText('Telegram', { exact: true }))).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Откройте «Пик»' })).toHaveCount(0)
  } finally {
    host.close()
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
      if (name === 'web_app_open_link') {
        document.documentElement?.setAttribute('data-browser-link', JSON.parse(data).url)
      }
    } }
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('html')).toHaveAttribute('data-native-ready', 'yes')
  await expect(page.getByText('«Пик» долго загружается')).toBeHidden()
  await page.clock.fastForward(13000)
  await expect(page.getByText('«Пик» долго загружается')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Проверить соединение' })).toHaveAttribute('href', '/connection')
  await page.getByRole('link', { name: 'Открыть в браузере' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-browser-link', 'http://localhost:4387/browser')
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
  await shiftOn(admin.request)
    expect((await admin.request.post(path + '/actions', {
      data: { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() },
    })).ok()).toBeTruthy()
  }

  await page.goto('/')
  await pickCounter(page, counter.id)
  const lastAddition = page.locator('.last-addition')
  await expect(lastAddition).toContainText(adminMember.name)
  await expect(lastAddition.locator('time')).toHaveText(/\d{2}:\d{2}:\d{2}/)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(lastAddition).toContainText('Оператор ручного подсчёта')
  const tappedAt = await lastAddition.locator('time').getAttribute('datetime')
  await countAction(page, 'Добавить подсчитанное')
  const form = page.getByRole('dialog')
  await form.getByLabel('Годных добавить').fill('3')
  await form.getByLabel('Брака добавить').fill('1')
  await fillDefect(form, 'Тестовая деталь', 'Царапина')

  await form.getByRole('button', { name: 'Добавить к итогу' }).click()
  await expect(page.locator('.score strong')).toHaveText('7')
  const added: CountState = await (await admin.request.get(path)).json()
  expect(added.lastAddition?.name).toBe('Оператор ручного подсчёта')
  expect(Date.parse(added.lastAddition!.at)).toBeGreaterThan(Date.parse(tappedAt!))

  await countAction(page, 'Исправить подсчёт')
  await expect(form.getByLabel('Тип подсчёта')).toHaveCount(0)
  await expect(form.getByRole('button', { name: 'Удалить партию' })).toHaveCount(0)
  await form.getByLabel('Годные').fill('4')
  await fillReason(form, 'Две мои штуки посчитаны повторно')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(page.locator('.score strong')).toHaveText('5')
  const reduced: CountState = await (await admin.request.get(path)).json()
  expect(reduced.lastAddition).toEqual(added.lastAddition)

  await countAction(page, 'Исправить подсчёт')
  await form.getByLabel('Годные').fill('1')
  await fillReason(form, 'Сверили подсчёт с коллегой')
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

  await form.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Партии', exact: true }).click()
  await page.getByRole('button', { name: 'Редактировать партию №1', exact: true }).click()
  await expect(form.getByLabel('Норма партии')).toHaveCount(0)
  await form.getByLabel('Годные').fill('2')
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(form).toHaveCount(0)
  await page.getByRole('button', { name: 'Назад к отчётам' }).click()
  await page.getByRole('button', { name: 'Правки подсчёта', exact: true }).click()
  const last = page.getByRole('article').filter({ hasText: 'Стало · Партии · Норма 10 · Годные 2 · брак 1' })
  await expect(last).toContainText('Исправил · Оператор ручного подсчёта')
  await expect(last).toContainText('Также участвовали · ' + adminMember.name)
  await expect(last).toContainText('Стало · Партии · Норма 10 · Годные 2 · брак 1')

  const viewer = await browser.newContext()
  await enroll(viewer, admin.request, id + 1, 'viewer', 'Наблюдатель правок')
  const history: Summary = await (await viewer.request.get('/api/summary?detail=corrections&counter=' + counter.id)).json()
  expect(history.correctionReport?.history[0]).toMatchObject({
    editorName: 'Оператор ручного подсчёта', otherParticipants: [adminMember.name],
    reason: 'Исправлен подсчёт', before: { good: 1 }, after: { good: 2 },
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
  await countAction(page, 'Новый счётчик')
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
  await fillDefect(dialog, 'Кожух KP-01', 'Трещина у крепления')
  await dialog.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.locator('.pending')).toHaveCount(0)
  await expect(page.locator('.score strong')).toHaveText('1')

  const openBulk = () => countAction(page, 'Массовый ввод партий')
  await openBulk()
  await expect(dialog.getByText('В текущей партии осталось 2 шт. до нормы.')).toBeVisible()
  await choose(dialog.getByLabel('Что сделать'), 'close')
  await dialog.getByLabel('Количество партий').fill('2')

  await dialog.getByLabel('Новых единиц брака на партию').fill('1')
  await fillDefect(dialog, 'Кожух KP-02', 'Деформация кромки')
  const filling = page.waitForRequest('**/api/counters/*/fill')
  await dialog.getByRole('button', { name: 'Заполнить и закрыть' }).click()
  const request = await filling
  await expect(page.getByText('Партия №3', { exact: true })).toBeVisible()
  expect((await page.request.post(request.url(), { data: request.postDataJSON() })).status()).toBe(200)
  await tap.click()
  await expect(page.locator('.pending')).toHaveCount(0)
  await expect(page.locator('.score strong')).toHaveText('1')

  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Партии', exact: true }).click()
  await page.getByRole('button', { name: 'Итоги', exact: true }).click()
  await expect(page.getByLabel('Счётчик', { exact: true })).toHaveAttribute('data-value', counter.id)
  await expect(page.locator('.batch-total strong')).toHaveText('4')
  await expect(page.locator('.stat').filter({ hasText: 'Годные в закрытых партиях' }).locator('strong')).toHaveText('3')
  await page.getByRole('button', { name: 'Назад к отчётам' }).click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await expect(page.getByText('Кожух KP-01')).toBeVisible()
  const ids = await page.locator('.defect-number').allTextContents()
  expect(new Set(ids).size).toBe(3)
  await expect(page.getByRole('paragraph').filter({ hasText: 'Трещина у крепления' })).toBeVisible()
  await expect(page.getByText('Кожух KP-02')).toHaveCount(2)
  const report: Summary = await (await page.request.get('/api/summary?detail=defects&counter=' + counter.id)).json()
  expect(report.batchTotals).toEqual({ good: 4, open: 1, closed: 3 })
  expect([report.closed, report.defects, report.defectReports.length]).toEqual([2, 3, 3])
  expect(report.batches.find(batch => batch.number === 1)?.closeDefectNote).toBeNull()
  expect(report.batches.find(batch => batch.number === 2)?.closeDefectNote).toBeNull()
  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()
  await openBulk()
  await dialog.getByLabel('Новых единиц брака', { exact: true }).fill('1')
  await fillDefect(dialog, 'Кожух KP-03', 'Скол')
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
  await page.getByRole('button', { name: 'Пригласить' }).click()
  await page.getByRole('button', { name: 'Создать ссылку' }).click()
  const link = await page.getByLabel('Ссылка · 7 дней').inputValue()
  await page.getByRole('dialog').getByRole('button', { name: 'Закрыть' }).click()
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
  await choose(review.getByLabel('Роль сотрудника'), 'viewer')
  await review.getByRole('button', { name: 'Одобрить заявку' }).click()
  await expect(review).toHaveCount(0)
  // The pending screen polls automatically, so its status button may already have disappeared.
  await firstPage.bringToFront()
  await expect(firstPage.getByRole('heading', { name: 'Цех' })).toBeVisible({ timeout: 12_000 })
  await expect(firstPage.getByText('Анна Проверенная', { exact: true })).toBeVisible()
  expect((await first.request.get('/api/summary')).ok()).toBeTruthy()

  await page.getByRole('button', { name: /Другая заявка/ }).click()
  await review.getByRole('button', { name: 'Отклонить' }).click()
  await expect(review).toHaveCount(0)
  // The pending screen polls automatically, so its status button may already have disappeared.
  await secondPage.bringToFront()
  await expect(secondPage.getByRole('heading', { name: 'Заявку отклонили' })).toBeVisible({ timeout: 12_000 })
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

test('кнопка +1 требует семь цифр только на счётчике с обязательным номером', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await enroll(page.context(), admin.request, Date.now(), 'operator', 'Оператор с серийными номерами')
  await shiftOn(page.request)
  await page.goto('/')
  await countAction(page, 'Новый счётчик')
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Название счётчика').fill('Учёт с серийными номерами')
  await choose(dialog.getByLabel('Режим подсчёта'), 'piece')
  const checkbox = dialog.getByLabel('Требовать последние 7 цифр для каждого изделия')
  await checkbox.check()
  await dialog.getByRole('button', { name: 'Создать счётчик' }).click()
  await expect(page.locator('.scan-reminder')).toHaveText('Для добавления нужны последние 7 цифр')
  await page.getByRole('button', { name: 'Действия', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Добавить с 7 цифрами' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Добавить подсчитанное' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
  const counter = (await page.locator('.counter-trigger').getAttribute('data-counter-id'))!
  const path = '/api/counters/' + counter
  const { batch }: CountState = await (await page.request.get(path)).json()
  // Seven typed digits or a full scanned label that ends with them; anything shorter is rejected.
  for (const serial of [undefined, '0123', '012345', 'SN-00123', 'SN-4726L0001406A']) {
    const rejected = await page.request.post(path + '/actions', { data: {
      id: randomUUID(), batchId: batch.id, kind: 'unit', serial, tappedAt: Date.now(),
    } })
    expect(rejected.status()).toBe(400)
    expect((await rejected.json()).error).toContain('Введите последние 7 цифр')
  }
  const tap = page.getByRole('button', { name: '1 штука' })
  const digits = dialog.getByLabel('Последние 7 цифр серийного номера')
  const submit = dialog.getByRole('button', { name: 'Добавить штуку' })
  await tap.click()
  await submit.click()
  await expect(dialog).toBeVisible()
  await digits.fill('0123')
  await submit.click()
  await expect(dialog).toBeVisible()
  await expect(page.locator('.score strong')).toHaveText('0')
  await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(page.locator('.score strong')).toHaveText('0')

  await tap.click()
  await digits.fill('0000123')
  await submit.click()
  await expect(page.locator('.pending')).toHaveCount(0)
  expect((await (await page.request.get(path)).json()).batch).toMatchObject({ good: 1, lastItemSerial: '0000123' })

  await page.getByRole('button', { name: 'Настройки счётчика' }).click()
  await expect(checkbox).toBeChecked()
  await checkbox.uncheck()
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.locator('.scan-reminder')).toHaveCount(0)
  await tap.click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.score strong')).toHaveText('2')
  await admin.close()
})

test('массовый ввод и правка не могут добавить изделия в обход обязательного номера', async ({ page }) => {
  await open(page, 900100)
  await countReady(page)
  await shiftOn(page.request)
  await countReady(page)
  const counter: Counter = await (await page.request.post('/api/counters', {
    data: { name: 'Партии с обязательным номером', target: 2, scanReminder: true },
  })).json()
  const path = '/api/counters/' + counter.id
  const { batch }: CountState = await (await page.request.get(path)).json()
  const fill = {
    batchId: batch.id, modeVersion: batch.modeVersion, close: true, count: 2, defects: 0, reason: 'Готовые изделия',
  }
  expect((await page.request.post(path + '/fill', { data: { ...fill, id: randomUUID() } })).status()).toBe(409)
  const expected = { good: 0, defects: 0, target: 2, label: '', closed: false, modeVersion: batch.modeVersion }
  for (const change of [
    { action: 'edit', values: { good: 1, defects: 0, target: 2, label: '' } },
    { action: 'add', requestId: randomUUID(), amounts: { good: 1, defects: 0 } },
  ]) {
    const rejected = await page.request.patch('/api/batches/' + batch.id, {
      data: { ...change, expected, reason: 'Готовые изделия' },
    })
    expect(rejected.status()).toBe(409)
    expect((await rejected.json()).error).toContain('Новые изделия добавляйте через')
  }
  expect((await (await page.request.get(path)).json()).batch.good).toBe(0)
  const add = (serial: string, batchId = batch.id) => page.request.post(path + '/actions', { data: {
    id: randomUUID(), kind: 'unit', batchId, serial, tappedAt: Date.now(),
  } })
  const attempts = await Promise.all([add('0000001'), add('0000001')])
  expect(attempts.map(response => response.status()).sort()).toEqual([200, 409])
  expect((await add('0000002')).ok()).toBeTruthy()
  expect((await page.request.post(path + '/actions', { data: {
    id: randomUUID(), kind: 'close', batchId: batch.id, tappedAt: Date.now(),
  } })).ok()).toBeTruthy()
  const next: CountState = await (await page.request.get(path)).json()
  expect((await add('0000001', next.batch.id)).status()).toBe(409)
})

test('оператор включает обязательный ввод в правке и видит свои действия в профиле', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const name = 'Оператор профиля ' + actor
  await enroll(page.context(), admin.request, actor, 'operator', name)
  const counter: Counter = await (await page.request.post('/api/counters', {
    data: { name: 'Штрихкоды ' + actor, target: null },
  })).json()
  await page.goto('/')
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(page.getByRole('status')).toHaveCount(0)
  await countAction(page, 'Исправить подсчёт')
  const form = page.getByRole('dialog')
  const reminder = form.getByRole('checkbox', { name: 'Требовать последние 7 цифр для каждого изделия' })
  await expect(reminder).not.toBeChecked()
  await reminder.check()
  await expect(form.getByText('Для добавления через «+1» нужно ввести последние 7 цифр с этикетки.')).toBeVisible()
  await form.getByRole('button', { name: 'Сохранить правку' }).click()
  await expect(form).toHaveCount(0)
  const state: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  expect(state.scanReminder).toBe(true)
  expect(state.batch.good).toBe(1)
  expect(state.lastAddition?.name).toBe(name)

  await page.getByRole('button', { name: 'Открыть мой профиль' }).click()
  await expect(page.getByRole('heading', { name: 'Мой профиль' })).toBeVisible()
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await expect(page.getByText('Начало смены', { exact: true })).toBeVisible()
  await expect(page.getByText('Добавление единицы')).toBeVisible()
  await expect(page.getByText('Обязательный ввод 7 цифр включён')).toBeVisible()
  expect((await page.request.get('/api/profiles/900100')).status()).toBe(404)

  const adminPage = await admin.newPage()
  await adminPage.goto('/')
  await adminPage.getByRole('button', { name: 'Команда', exact: true }).click()
  await adminPage.locator('.team-row').filter({ hasText: name }).click()
  await expect(adminPage.getByRole('heading', { name: 'Профиль сотрудника' })).toBeVisible()
  await expect(adminPage.getByRole('heading', { name })).toBeVisible()
  await expect(adminPage.getByText('Обязательный ввод 7 цифр включён')).toBeVisible()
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
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await expect(page.locator('.pending')).toHaveCount(0)
  const state: CountState = await (await page.request.get(path)).json()
  const defect = { id: randomUUID(), kind: 'defect', batchId: state.batch.id, itemId: state.batch.lastItem, tappedAt: Date.now() }
  expect((await page.request.post(path + '/actions', { data: defect })).status()).toBe(400)
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  const form = page.getByRole('dialog')
  await fillDefect(form, 'Плата S12', 'Сломан разъём')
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
  await expect(page.locator('.filter-chip').filter({ hasText: counter.name })).toBeVisible()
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
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  const tap = page.getByRole('button', { name: '1 штука' })
  await tap.click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await fillDefect(dialog, 'Корпус А1', 'Скол у разъёма')
  await dialog.getByRole('button', { name: 'Подтвердить', exact: true }).click()
  await tap.click()
  await expect(page.locator('.pending')).toHaveCount(0)
  expect((await close(0, 1, 'Скол')).status()).toBe(409)

  const closeEarly = page.getByRole('button', { name: 'Закрыть партию досрочно' })
  await closeEarly.click()
  await expect(dialog.getByText('Партия №1 · Всего 2 из 3 · Годные 1 · Брак 1')).toBeVisible()
  await dialog.getByRole('button', { name: 'Отмена' }).click()
  await expect(page.getByText('Партия №1', { exact: true })).toBeVisible()
  await closeEarly.click()

  await dialog.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №2', { exact: true })).toBeVisible()

  await tap.click()
  await closeEarly.click()
  await expect(dialog.getByLabel('Тип брака')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await expect(page.getByText('Партия №3', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Партии', exact: true }).click()
  const first = page.getByRole('article').filter({ hasText: counter.name + ' · №1' })
  const second = page.getByRole('article').filter({ hasText: counter.name + ' · №2' })
  await expect(first.getByText('Неполная партия', { exact: true })).toBeVisible()
  await expect(first.getByText('Есть брак', { exact: true })).toHaveCSS('background-color', 'rgb(255, 199, 166)')
  await expect(second.getByText('Неполная партия', { exact: true })).toBeVisible()
  await expect(second.getByText('Есть брак', { exact: true })).toHaveCount(0)
  const stats: Summary = await (await admin.request.get('/api/summary?counter=' + counter.id)).json()
  expect([stats.good, stats.defects, stats.closed]).toEqual([2, 1, 2])
  await first.getByRole('button', { name: 'Есть брак', exact: true }).click()
  await expect(page.getByText('Брак партии №1')).toBeVisible()
  await expect(page.getByRole('paragraph').filter({ hasText: 'Скол у разъёма' })).toBeVisible()
  await admin.close()
})

test('старый брак редактируется по номеру с историей, прежний закрытый статус заменён статусом ремонта', async ({ page, browser }) => {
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
    await db.query(`INSERT INTO defect_ticket_edits
      (defect_number,unit,revision,closed,before_values,editor)
      SELECT defect_number,2,1,true,'{"closed":false}'::jsonb,editor FROM count_corrections WHERE id=$1`, [correctionId])
  } finally { await db.end() }

  const summaryPath = '/api/summary?detail=defects&counter=' + counter.id
  const original: Summary = await (await page.request.get(summaryPath)).json()
  expect(original.defectReports).toHaveLength(5)
  const [first, second] = original.defectReports
  expect(first).toMatchObject({ quantity: 1, closed: false, subject: null })
  const ticketPath = '/api/defects/' + encodeURIComponent(first.code)
  const data = { subject: 'Корпус К1', detail: 'Скол крепления', revision: 0 }
  expect(await (await colleague.request.get(ticketPath)).json()).toMatchObject({ canEdit: true })
  expect(await (await viewer.request.get(ticketPath)).json()).toMatchObject({ canEdit: false })
  expect((await viewer.request.patch(ticketPath, { data })).status()).toBe(403)
  expect((await viewer.request.post(ticketPath + '/workflow', { data: {
    id: randomUUID(), revision: 0, status: 'repair',
  } })).status()).toBe(403)

  await page.goto('/')
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await page.getByRole('button', { name: 'Фильтр', exact: true }).click()
  await page.getByRole('dialog', { name: 'Фильтры' }).getByRole('button', { name: 'Всё время', exact: true }).click()
  await page.getByRole('dialog', { name: 'Фильтры' }).getByRole('button', { name: /^Показать/ }).click()
  const cards = page.getByRole('article')
  await expect(cards).toHaveCount(5)
  await expect(cards.locator('.defect-number')).toHaveText(original.defectReports.map(item => '№ ' + item.code))
  const firstCard = cards.filter({ has: page.getByText('№ ' + first.code, { exact: true }) })
  const match = cards.filter({ has: page.getByText('№ ' + newCode, { exact: true }) })
  const otherCard = cards.filter({ has: page.getByText('№ ' + second.code, { exact: true }) })
  await expect(firstCard.getByText('Новый', { exact: true })).toBeVisible()
  await firstCard.getByRole('button', { name: 'Редактировать' }).click()
  const editor = page.getByRole('dialog')
  await editor.getByLabel('Номер брака').fill(newCode)
  await editor.getByLabel('Последние 7 цифр серийного номера').fill('0000001')
  await editor.getByLabel('Что забраковано').fill(data.subject)
  await editor.getByLabel('Что не так').fill(data.detail)
  await expect(editor.getByLabel('Статус карточки')).toHaveCount(0)
  await editor.getByRole('button', { name: 'Сохранить запись' }).click()
  await expect(match.getByText('Новый', { exact: true })).toBeVisible()
  await expect(match.getByText(data.detail)).toBeVisible()
  await expect(match).toContainText('0000001')
  await expect(otherCard.getByText('Новый', { exact: true })).toBeVisible()

  const saved: DefectTicket = await (await admin.request.get(ticketPath)).json()
  expect(saved).toMatchObject({
    code: newCode, originalCode: first.code, memberName: author, subject: data.subject, serial: '0000001', status: 'new', revision: 1,
    history: [{ editorName: author, before: { subject: null, closed: false, code: first.code }, after: { detail: data.detail, closed: false, code: newCode, serial: '0000001' } }],
  })
  const other: DefectTicket = await (await page.request.get('/api/defects/' + encodeURIComponent(second.code))).json()
  expect(other).toMatchObject({ code: second.code, subject: null, serial: null, closed: true, status: 'new', revision: 1 })
  const newPath = '/api/defects/' + encodeURIComponent(newCode)
  expect(await (await admin.request.get(newPath)).json()).toEqual(saved)
  expect(await (await admin.request.get('/api/defects/' + encodeURIComponent(newCode.toLowerCase()))).json()).toEqual(saved)
  expect((await admin.request.patch(ticketPath, {
    data: { ...data, revision: 1, code: 'Б-Другой счётчик-16' },
  })).status()).toBe(400)
  for (const code of [first.code, newCode]) {
    expect((await admin.request.patch('/api/defects/' + encodeURIComponent(second.code), { data: { ...data, code } })).status()).toBe(409)
  }
  expect((await admin.request.patch(ticketPath, { data: { ...data, detail: 'Уточнение' } })).status()).toBe(409)
  const revised = await colleague.request.patch(ticketPath, { data: { ...data, detail: 'Уточнение', revision: 1 } })
  expect(revised.ok(), await revised.text()).toBeTruthy()
  expect(await revised.json()).toMatchObject({ status: 'new', revision: 2 })
  await match.getByRole('button', { name: 'Редактировать' }).click()
  await editor.getByText('История изменений', { exact: true }).click()
  await expect(editor.locator('.defect-history').getByText(colleagueName, { exact: true })).toBeVisible()
  await expect(editor.getByText('Серийный номер · Не указан → 0000001')).toBeVisible()
  await expect(editor.getByText('Номер брака · ' + first.code + ' → ' + newCode)).toBeVisible()
  await editor.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.getByLabel('Номер брака').fill(first.code)
  await page.getByRole('button', { name: 'Найти брак' }).click()
  await expect(page.getByLabel('Результат поиска')).toContainText(newCode)
  const bySerial: DefectReport[] = await (await viewer.request.get('/api/defects?serial=0000001')).json()
  expect(bySerial).toEqual(expect.arrayContaining([expect.objectContaining({ code: newCode, serial: '0000001' })]))
  await page.getByLabel('Серийник или номер брака').fill('0000001')
  await page.getByRole('button', { name: 'Найти брак' }).click()
  await expect(page.getByLabel('Результат поиска').getByText('№ ' + newCode, { exact: true })).toBeVisible()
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

test('брак отмечает автор своей последней штуки, даже если имена совпадают и напарник тапнул позже', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const colleague = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Одинаковое имя')
  await enroll(colleague, admin.request, actor + 1, 'operator', 'Одинаковое имя')
  await Promise.all([shiftOn(page.request), shiftOn(colleague.request)])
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
  expect((await mark(page.request, second)).status()).toBe(409)

  await page.goto('/')
  await pickCounter(page, created.id)
  await expect(page.getByRole('button', { name: 'Брак', exact: true })).toBeEnabled()
  const report = await mark(colleague.request, second)
  expect(report.ok(), await report.text()).toBeTruthy()
  expect(await report.json()).toMatchObject({ batch: { good: 1, defects: 1 }, defectCode: expect.stringMatching(/^Б-.+-\d+$/) })
  expect((await mark(page.request, first)).ok()).toBeTruthy()
  expect((await mark(page.request, first)).status()).toBe(409)
  await Promise.all([admin.close(), colleague.close()])
})

test('старый пик можно выбрать вручную, а отчёт открывается по выбранному счётчику', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const colleague = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Автор выбранного пика')
  await enroll(colleague, admin.request, actor + 1, 'operator', 'Коллега с другим счётчиком')
  await Promise.all([shiftOn(page.request), shiftOn(colleague.request)])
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
  // Годное в брак переводит любой оператор, не только автор пика.
  const { items: visible }: { items: { id: string; canReport: boolean }[] } =
    await (await colleague.request.get('/api/items?counter=' + first.id)).json()
  expect(visible.find(item => item.id === chosen)?.canReport).toBe(true)
  const recorded = await colleague.request.post('/api/items/' + other + '/defect', { data: ticket })
  expect(recorded.ok()).toBeTruthy()
  expect(await recorded.json()).toMatchObject({ defectCode: 'Б-' + second.name + '-1' })

  await page.goto('/')
  await pickCounter(page, first.id)
  await countAction(page, 'Брак из сохранённых пиков')
  const history = page.getByRole('dialog')
  await expect(history.getByRole('article').first()).toContainText('Коллега с другим счётчиком')
  await expect(history.getByRole('article').first().getByRole('button', { name: 'Перевести в брак' })).toBeVisible()
  await history.getByRole('article').last().getByRole('button', { name: 'Перевести в брак' }).click()
  await fillDefect(history, 'Выбранная деталь', 'Трещина')
  await history.getByRole('button', { name: 'Перевести в брак' }).click()
  await expect(page.locator('.recent-defect')).toContainText('Б-' + first.name + '-1')
  const { items }: { items: { id: string; defects: string[] }[] } =
    await (await page.request.get('/api/items?counter=' + first.id)).json()
  expect(items.map(item => [item.id, item.defects.length])).toEqual([[newer, 0], [chosen, 1]])
  const { batch }: CountState = await (await page.request.get('/api/counters/' + first.id)).json()
  expect(batch).toMatchObject({ good: 1, defects: 1 })

  const otherPage = await colleague.newPage()
  await otherPage.goto('/')
  await pickCounter(otherPage, second.id)
  for (const [person, counter, subject, excluded] of [
    [page, first, 'Выбранная деталь', ticket.subject],
    [otherPage, second, ticket.subject, 'Выбранная деталь'],
  ] as const) {
    await person.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Отчёты' }).click()
    await person.getByRole('button', { name: 'Брак', exact: true }).click()
    await expect(person.locator('.filter-chip').filter({ hasText: counter.name })).toBeVisible()
    await expect(person.getByText(subject, { exact: true })).toBeVisible()
    await expect(person.getByText(excluded, { exact: true })).toHaveCount(0)
  }
  await otherPage.locator('.filter-chip').filter({ hasText: second.name }).getByRole('button', { name: 'Убрать фильтр' }).click()
  await onlyProduct(otherPage, first.name)
  await expect(otherPage.getByText('Выбранная деталь', { exact: true })).toBeVisible()
  expect(await page.locator('.defect-number').allTextContents()).toEqual(await otherPage.locator('.defect-number').allTextContents())
  await Promise.all([admin.close(), colleague.close()])
})

test('группа Мониторы 2–6 реверсируется один раз, стрелки сохраняют обмен, итог за смену доступен из подсчёта', async ({ page }) => {
  await open(page, 900100)
  await countReady(page)
  const shift = await (await page.request.get('/api/shift')).json()
  if (!shift.last || shift.last.endedAt) {
    expect((await page.request.post('/api/shift/actions', {
      data: { id: randomUUID(), kind: 'start', expected: shift.version, tappedAt: Date.now() },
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
  await pickCounter(page, counter.id)
  await expect(page.getByRole('group', { name: 'За смену' })).toContainText('Брак 7')
  await page.getByRole('navigation').getByRole('button', { name: 'Отчёты' }).click()
  await page.getByRole('button', { name: 'Партии', exact: true }).click()
  await choose(page.getByLabel('Период'), 'day')
  await expect(page.getByLabel('Счётчик')).toHaveAttribute('data-value', counter.id)
  await expect(page.locator('.stat').filter({ hasText: 'Брак' }).locator('strong')).toHaveText('7')
  await page.getByRole('button', { name: 'Назад к отчётам' }).click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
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
  await countReady(page)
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
  expect(current.shiftTotals).toMatchObject({
    shiftId, closed: 1, pieces: { good: shiftSummary.good, defects: shiftSummary.defects, total: shiftSummary.total },
    sets: shiftSummary.sets,
  })
  expect(current.shiftTotals).toMatchObject({
    shiftId, closed: 1, pieces: { good: 1, defects: 0, total: 1 },
    sets: { good: 1_000_000, defects: 25, total: 1_000_025 },
  })

  await page.reload()
  await pickCounter(page, counter.id)
  const panel = page.locator('.count-card').getByRole('group', { name: 'За смену' })
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('Закрыто партий 1')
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
  await pickCounter(page, empty.id)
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
    // Штука без смены начинает её сама, а брак — нет.
    id: randomUUID(), batchId: second.id, kind: 'defect', itemId: randomUUID(), report: { subject: 'Скол', detail: 'Край' },
    modeVersion: second.modeVersion + 1, tappedAt: Date.now(),
  } })
  expect(afterShift.status()).toBe(409)
  expect(await afterShift.text()).toContain('смена не идёт')
  expect((await load()).shiftTotals).toEqual(current.shiftTotals)
  await pickCounter(page, counter.id)
  await expect(panel).toContainText('Брак 25')
  await ensureWorking(page)
  await expect(panel).toContainText('Годные 0')
  await expect(panel).toContainText('Брак 0')

})

test('семь цифр сохраняются и редактируются в подсчёте и браке, поиск находит все совпадения', async ({ page }) => {
  await open(page, 900100)
  await countReady(page)
  await shiftOn(page.request)
  const response = await page.request.post('/api/counters', { data: { name: 'Мониторы с коротким номером', target: null } })
  expect(response.ok()).toBeTruthy()
  const counter: Counter = await response.json()
  const path = '/api/counters/' + counter.id
  await page.reload()
  await pickCounter(page, counter.id)
  await countAction(page, 'Добавить с 7 цифрами')
  const form = page.getByRole('dialog')
  const input = form.getByLabel('Последние 7 цифр серийного номера')
  const add = form.getByRole('button', { name: 'Добавить штуку' })
  await expect(input).toHaveAttribute('inputmode', 'numeric')
  await expect(form.locator('video, input[type="file"]')).toHaveCount(0)
  await input.fill('0123')
  await add.click()
  await expect(form).toBeVisible()
  await input.fill('0000123')
  await add.click()
  await expect(page.locator('.pending')).toHaveCount(0)
  const { batch }: CountState = await (await page.request.get(path)).json()
  expect(batch).toMatchObject({ good: 1, lastItemSerial: '0000123' })

  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await expect(input).toHaveValue('0000123')
  await fillDefect(form, 'Монитор', 'Скол')
  await form.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.locator('.recent-defect')).toBeVisible()

  for (const serial of ['0000123', 'SN-MONITOR00000123']) {
    const repeated = await page.request.post(path + '/actions', { data: {
      kind: 'unit', id: randomUUID(), batchId: batch.id, serial, tappedAt: Date.now(),
    } })
    expect(repeated.status()).toBe(409)
    expect(await repeated.json()).toMatchObject({ error: 'Этот серийный номер уже учтён в счётчике.' })
  }
  await countAction(page, 'Добавить с 7 цифрами')
  await input.fill('0000123')
  await form.getByRole('button', { name: 'Добавить штуку' }).click()
  await page.getByRole('button', { name: 'Открыть экземпляр' }).click()
  await expect(form.getByRole('heading', { name: 'Ремонт · Новый' })).toBeVisible()
  await form.getByLabel('Решение по ремонту').click()
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText(['Возврат на ремонт', 'Годное после ремонта'])
  await page.getByRole('listbox').getByRole('option', { name: 'Возврат на ремонт' }).click()
  await form.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()

  const legacy = 'SN-MONITOR01000123'
  const legacyId = randomUUID()
  for (const [id, serial] of [[legacyId, legacy], [randomUUID(), '0123']]) {
    const added = await page.request.post(path + '/actions', { data: {
      kind: 'unit', id, batchId: batch.id, serial, tappedAt: Date.now(),
    } })
    expect(added.ok(), await added.text()).toBeTruthy()
  }
  const duplicateSuffix = await page.request.post(path + '/actions', { data: {
    kind: 'unit', id: randomUUID(), batchId: batch.id, serial: '1000123', tappedAt: Date.now(),
  } })
  expect(duplicateSuffix.status()).toBe(409)
  const duplicate = await page.request.patch('/api/items/' + batch.lastItem + '/serial', {
    data: { expected: '0000123', serial: legacy.toLowerCase() },
  })
  expect(duplicate.status()).toBe(409)

  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Поиск изделия' }).click()
  const query = page.getByLabel('Последние 7 или 4 цифры серийного номера')
  const find = page.getByRole('button', { name: 'Найти изделие' })
  const cards = page.getByRole('article').filter({ hasText: counter.name })
  await query.fill('0000123')
  await find.click()
  await expect(cards).toHaveCount(1)
  await query.fill('0123')
  await find.click()
  await expect(cards).toHaveCount(3)
  const shortCard = cards.filter({ has: page.locator('b').filter({ hasText: /^0123 ·/ }) })
  await shortCard.getByRole('button', { name: 'Изменить 7 цифр' }).click()
  await expect(input).toHaveValue('0123')
  await form.getByRole('button', { name: 'Сохранить номер' }).click()
  await expect(form).toHaveCount(0)
  const legacyCard = cards.filter({ hasText: legacy })
  await legacyCard.getByRole('button', { name: 'Изменить 7 цифр' }).click()
  await expect(input).toHaveValue('1000123')
  await form.getByRole('button', { name: 'Сохранить номер' }).click()
  await expect(legacyCard).toBeVisible()
  expect((await (await page.request.get('/api/items?serial=' + legacy)).json()).items)
    .toMatchObject([{ id: legacyId, serial: legacy, serialEdits: [] }])

  await query.fill('0123')
  await find.click()
  await expect(cards).toHaveCount(3)
  const summaryPath = '/api/summary?detail=defects&counter=' + counter.id
  const report: Summary = await (await page.request.get(summaryPath)).json()
  const defectCode = report.defectReports[0].code
  const linkedCard = cards.filter({ has: page.getByRole('button', { name: defectCode, exact: true }) })
  await linkedCard.getByRole('button', { name: 'Изменить 7 цифр' }).click()
  await input.fill('0000456')
  await form.getByRole('button', { name: 'Сохранить номер' }).click()
  await linkedCard.getByText('История серийного номера').click()
  await expect(linkedCard).toContainText('0000123 → 0000456')
  await linkedCard.getByRole('button', { name: defectCode, exact: true }).click()
  await expect(input).toHaveValue('0000456')
  await input.fill('0000789')
  await form.getByRole('button', { name: 'Сохранить запись' }).click()
  await expect(form).toHaveCount(0)
  const ticket = await (await page.request.get('/api/defects/' + encodeURIComponent(defectCode))).json()
  expect(ticket).toMatchObject({ serial: '0000789', history: [
    expect.objectContaining({ before: expect.objectContaining({ serial: '0000456' }), after: expect.objectContaining({ serial: '0000789' }) }),
  ] })
  const found = await (await page.request.get('/api/items?serial=0000789')).json()
  expect(found.items).toMatchObject([{ id: batch.lastItem, serial: '0000789' }])
  const after: Summary = await (await page.request.get(summaryPath)).json()
  expect([after.good, after.defects]).toEqual([2, 1])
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
  const accepted=await page.request.post(mutation,{data})
  expect(accepted.ok(),await accepted.text()).toBeTruthy()
  expect((await page.request.post(mutation,{data})).ok()).toBeTruthy()
  const summaryPath='/api/summary?detail=defects&counter='+first.id
  const before: Summary = await (await page.request.get(summaryPath)).json()
  expect([before.good,before.defects,before.total]).toEqual([0,1,1])
  // Брак находится по серийнику изделия — полному и по последним 7 цифрам; годная штука с тем же номером на другой позиции не попадает.
  for (const query of [serial, serial.slice(-7)]) {
    const found: DefectReport[] = await (await operator.request.get('/api/defects?serial='+query)).json()
    expect(found.map(item=>[item.code,item.serial])).toEqual([[before.defectReports[0].code,serial]])
  }
  const workflow='/api/defects/'+encodeURIComponent(before.defectReports[0].code)+'/workflow'
  const outdated = await operator.request.post(workflow, { data: { id: randomUUID(), revision: 0, status: 'inspection' } })
  expect(outdated.status()).toBe(409)
  expect((await outdated.json()).error).toContain('Открыта старая версия «Пика»')
  expect(await (await operator.request.get(workflow.replace('/workflow', ''))).json()).toMatchObject({ workflowVersion: 0 })
  const repairPage = await operator.newPage()
  await repairPage.goto('/')
  await pickCounter(repairPage, first.id)
  await repairPage.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await repairPage.getByRole('button', { name: 'Брак', exact: true }).click()
  const card = repairPage.getByRole('article').filter({ hasText: before.defectReports[0].code })
  await card.getByRole('button', { name: 'Редактировать' }).click()
  const repair = repairPage.getByRole('dialog').locator('.repair-workflow')
  await expect(repair.getByLabel('Комментарий')).toHaveCount(0)
  await choose(repair.getByLabel('Решение по ремонту'), 'repair')
  await repair.getByRole('button', { name: 'Сохранить этап' }).click()
  await expect(repair.getByRole('heading')).toHaveText('Ремонт · Возврат на ремонт')
  await expect(repair.getByText('Ответственный · Ответственный за ремонт')).toBeVisible()
  const inspect = await page.request.post(workflow, { data: { id: randomUUID(), revision: 1, status: 'repair' } })
  expect(inspect.ok(), await inspect.text()).toBeTruthy()
  expect(await inspect.json()).toMatchObject({ status: 'repair', workflow: expect.arrayContaining([
    expect.objectContaining({ status: 'repair', actorName: 'Автор позднего брака', comment: '' }),
  ]) })
  const result = { id: randomUUID(), revision: 2, status: 'good' }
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
    expect(await response.text()).toContain(file === 'defects' ? 'Годное после ремонта' : 'Возврат')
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
  await countReady(page)
  await shiftOn(page.request)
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
  await countReady(page)
  const counter: Counter=await (await page.request.post('/api/counters',{data:{name:'Групповой ремонт',target:null,zoneId:'test'}})).json()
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
  const registerUrl='/api/serial-register?counter='+counter.id
  for (const [index,ticket] of [first,second,third].entries()) {
    const saved=await page.request.patch('/api/defects/'+encodeURIComponent(ticket.code),{data:{
      subject:ticket.subject,detail:ticket.detail,revision:0,expectedSerial:null,serial:'ГРУППА-123456'+index,
    }})
    expect(saved.ok(),await saved.text()).toBeTruthy()
  }
  expect((await (await page.request.get(registerUrl)).json()).entries).toHaveLength(3)
  const endpoint='/api/defects/'+encodeURIComponent(first.code)+'/workflow'
  for(const [revision,status] of ['repair','good'].entries()) {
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
  const queue: Summary=await (await page.request.get(path+'&repairZone=small-repair')).json()
  expect(queue.defectReports.map(x=>x.code)).toEqual([second.code])
  expect(await (await page.request.get('/api/defects/'+encodeURIComponent(third.code))).json()).toMatchObject({removed:true})
  const register=await page.request.get(registerUrl)
  expect(register.ok(),await register.text()).toBeTruthy()
  expect((await register.json()).entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ serial:'ГРУППА-1234560',status:'good' }),
    expect.objectContaining({ serial:'ГРУППА-1234561',status:'defect' }),
  ]))
  const { entries } = await (await page.request.get(registerUrl)).json()
  expect(entries).toHaveLength(2)
  const active = entries.find((entry: { status: string }) => entry.status === 'defect')
  const fixed = entries.find((entry: { status: string }) => entry.status === 'good')
  const activePath = '/api/serial-register/' + encodeURIComponent(active.id)
  const newSerial = 'ГРУППА-1234567'
  const edit = await page.request.patch(activePath, { data: { action: 'edit', expected: active.serial, serial: newSerial } })
  expect(edit.ok(), await edit.text()).toBeTruthy()
  expect(await (await page.request.get('/api/defects/'+encodeURIComponent(second.code))).json()).toMatchObject({ serial: newSerial })
  const removeActive = await page.request.patch(activePath, { data: { action: 'remove', expected: newSerial, status: active.status, reason: 'Дубль в группе' } })
  expect(removeActive.ok(), await removeActive.text()).toBeTruthy()
  expect(await (await page.request.get('/api/defects/'+encodeURIComponent(second.code))).json()).toMatchObject({ removed: true })
  expect((await (await page.request.get(path)).json())).toMatchObject({ good: 1, defects: 0 })
  const removeFixed = await page.request.patch('/api/serial-register/' + encodeURIComponent(fixed.id), {
    data: { action: 'remove', expected: fixed.serial, status: fixed.status, reason: 'Дубль после ремонта' },
  })
  expect(removeFixed.ok(), await removeFixed.text()).toBeTruthy()
  expect(await (await page.request.get('/api/defects/'+encodeURIComponent(first.code))).json()).toMatchObject({ removed: true })
  expect((await (await page.request.get(registerUrl)).json()).entries).toHaveLength(0)
  expect((await (await page.request.get(path)).json())).toMatchObject({ good: 0, defects: 0, total: 0 })
  const reused = await page.request.post('/api/counters/' + counter.id + '/actions', { data: {
    id: randomUUID(), batchId: batch.id, kind: 'unit', tappedAt: Date.now(), serial: fixed.serial,
  } })
  expect(reused.ok(), await reused.text()).toBeTruthy()
})

test('подсказки и смешанный брак сохраняются одной правкой с отдельными номерами', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await enroll(page.context(), admin.request, Date.now(), 'operator', 'Оператор групп брака')
  const counter: Counter = await (await page.request.post('/api/counters', { data: { name: 'Смешанные дефекты', target: 8 } })).json()
  await page.goto('/')
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  await page.getByRole('button', { name: '1 штука' }).click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  let dialog = page.getByRole('dialog')
  await fillDefect(dialog, 'Разъём', 'Люфт контакта')
  await dialog.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.locator('.recent-defect')).toBeVisible()

  await countAction(page, 'Добавить подсчитанное')
  dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('Причина записи')).toHaveCount(0)
  await dialog.getByLabel('Годных добавить').fill('2')
  await dialog.getByLabel('Брака добавить').fill('3')
  await dialog.getByRole('button', { name: 'Добавить вид брака' }).click()
  const first = dialog.getByRole('group', { name: 'Вид брака 1' })
  const second = dialog.getByRole('group', { name: 'Вид брака 2' })
  await first.getByLabel('Найти похожий дефект').fill('РАЗЪЕМ люф')
  await first.getByRole('group', { name: 'Совпадения' }).getByRole('button', { name: /Разъём.*Люфт контакта/ }).click()
  await expect(first.getByLabel('Что не так')).toHaveCount(0)
  await fillDefect(second, 'Корпус', 'Скол крепления')
  const submit = dialog.getByRole('button', { name: 'Добавить к итогу' })
  await second.getByLabel('Количество').fill('2')
  await expect(submit).toBeDisabled()
  await second.getByLabel('Количество').fill('1')
  const pending = page.waitForRequest(request => request.method() === 'PATCH' && request.url().includes('/api/batches/'))
  await submit.click()
  const request = await pending
  await expect(dialog).toHaveCount(0)
  const submitted = request.postDataJSON()
  const retry = await page.request.patch(request.url(), { data: submitted })
  expect(retry.ok(), await retry.text()).toBeTruthy()
  const conflict = await page.request.patch(request.url(), { data: { ...submitted, amounts: { good: 1, defects: 3 } } })
  expect(conflict.status()).toBe(409)
  const invalid = await page.request.patch(request.url(), {
    data: { ...submitted, amounts: { good: 0, defects: 2 }, requestId: randomUUID(),
      defectGroups: [{ subject: 'Плата', detail: 'Трещина', quantity: 1 }] },
  })
  expect(invalid.status()).toBe(400)
  const summaryPath = '/api/summary?counter=' + counter.id
  const defects: Summary = await (await page.request.get(summaryPath + '&detail=defects')).json()
  expect([defects.good, defects.defects, defects.total]).toEqual([2, 4, 6])
  expect(new Set(defects.defectReports.map(item => item.code)).size).toBe(4)
  expect(defects.defectReports.filter(item => item.subject === 'Разъём')).toHaveLength(3)
  const corrections: Summary = await (await page.request.get(summaryPath + '&detail=corrections')).json()
  expect(corrections.correctionReport?.history).toEqual([expect.objectContaining({
    reason: 'Внесён готовый подсчёт', before: expect.objectContaining({ good: 0, defects: 1 }),
    after: expect.objectContaining({ good: 2, defects: 4 }),
    defectGroups: [{ subject: 'Разъём', detail: 'Люфт контакта', quantity: 2 }, { subject: 'Корпус', detail: 'Скол крепления', quantity: 1 }],
  })])
  const repaired = defects.defectReports.find(item => item.subject === 'Корпус')!
  const workflow = '/api/defects/' + encodeURIComponent(repaired.code) + '/workflow'
  for (const [revision, status] of ['repair', 'good'].entries()) {
    const result = await page.request.post(workflow, { data: { id: randomUUID(), revision, status } })
    expect(result.ok(), await result.text()).toBeTruthy()
  }
  const after: Summary = await (await page.request.get(summaryPath + '&detail=defects')).json()
  expect([after.good, after.defects]).toEqual([3, 3])
  expect(after.defectReports.filter(item => item.status === 'good').map(item => item.code)).toEqual([repaired.code])

  await page.setViewportSize({ width: 320, height: 440 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.getByRole('button', { name: 'Действия', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCSS('backdrop-filter', 'blur(14px) saturate(1.25)')
  await page.emulateMedia({ forcedColors: 'active' })
  await expect(page.getByRole('dialog')).toHaveCSS('backdrop-filter', 'none')
  await expect(page.getByRole('button', { name: 'Добавить подсчитанное', exact: true })).toBeInViewport()
  const { batch }: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  const bulk = {
    id: randomUUID(), batchId: batch.id, modeVersion: batch.modeVersion, close: true, count: 2, defects: 2,
    defectGroups: [
      { subject: 'Экран', detail: 'Царапина', quantity: 1 },
      { subject: 'Крепление', detail: 'Трещина', quantity: 1 },
    ],
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await page.request.post('/api/counters/' + counter.id + '/fill', { data: bulk })
    expect(result.ok(), await result.text()).toBeTruthy()
    expect(await result.json()).toMatchObject({ closed: 2, state: { batch: { number: 3 } } })
  }
  const filled: Summary = await (await page.request.get(summaryPath + '&detail=defects')).json()
  expect([filled.good, filled.defects]).toEqual([9, 7])
  for (const number of [1, 2]) {
    const fresh = filled.defectReports.filter(item => item.number === number && ['Экран', 'Крепление'].includes(item.subject ?? ''))
    expect(fresh.map(item => item.subject).sort()).toEqual(['Крепление', 'Экран'])
  }
  await admin.close()
})

test('мастер получает выпуск цеха и включает рассылку, отчёт объединяет два периода', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const operator = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'viewer', 'Мастер сборки')
  await enroll(operator, admin.request, actor + 1, 'operator', 'Оператор сводки')
  await shiftOn(operator.request)
  const counter: Counter = await (await admin.request.post('/api/counters', {
    data: { name: 'Выпуск участка', target: null, finalProduct: true },
  })).json()
  const path = '/api/counters/' + counter.id
  const { batch }: CountState = await (await admin.request.get(path)).json()
  const events = [randomUUID(), randomUUID()]
  for (const id of events) {
    expect((await operator.request.post(path + '/actions', {
      data: { id, kind: 'unit', batchId: batch.id, tappedAt: Date.now() },
    })).ok()).toBeTruthy()
  }
  expect((await operator.request.post('/api/workshop/subscription', { data: { enabled: true } })).status()).toBe(403)
  expect((await page.request.post('/api/workshop/deliver')).status()).toBe(401)
  await page.goto('/')
  const entry = page.getByRole('navigation').getByRole('button', { name: 'Цех', exact: true })
  await expect(entry).toBeInViewport()
  await entry.click()
  await expect(page.getByRole('heading', { name: 'Цех', exact: true })).toBeVisible()
  const output = page.getByRole('region', { name: 'Выпуск за период' })
  await expect(output).toBeInViewport()
  await expect(output).toContainText('Готово')
  // Большое число ведёт во вкладку «Люди»: кто что сделал.
  await output.getByRole('button', { name: /Готово сегодня/ }).click()
  await expect(page.getByRole('tab', { name: /Люди/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('region', { name: 'Люди' })).toContainText('Оператор сводки')
  await page.getByRole('tab', { name: 'Позиции' }).click()
  await expect(page.getByRole('heading', { name: 'Сводки в Telegram' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Открыть мой профиль' }).click()
  await expect(page.getByRole('link', { name: 'Открыть чат бота и нажать «Старт»' })).toHaveAttribute('href', 'https://t.me/pik_test_bot')
  await page.getByRole('button', { name: 'Подключить рассылку' }).click()
  await expect(page.getByRole('button', { name: 'Отключить рассылку' })).toBeVisible()
  const adminPage = await admin.newPage()
  await adminPage.goto('/')
  await adminPage.getByRole('navigation').getByRole('button', { name: 'Цех', exact: true }).click()
  await expect(adminPage.getByRole('region', { name: 'Выпуск за период' })).toBeVisible()
  const operatorPage = await operator.newPage()
  await operatorPage.goto('/')
  await operatorPage.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await expect(operatorPage.getByRole('heading', { name: 'Отчёты', exact: true })).toBeVisible()
  await expect(operatorPage.getByRole('button', { name: 'Цех', exact: true })).toHaveCount(0)

  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try {
    const date = '2026-10-19'
    await db.query('UPDATE events SET recorded_at=$2 WHERE id=$1', [events[0], date + 'T07:00:00Z'])
    await db.query('UPDATE events SET recorded_at=$2 WHERE id=$1', [events[1], date + 'T09:00:00Z'])
    const filters = new URLSearchParams({ counter: counter.id, from: date + 'T00:00:00+03:00', to: date + 'T13:00:00+03:00' })
    const report = await page.request.get('/api/summary/workshop?' + filters)
    expect(report.ok(), await report.text()).toBeTruthy()
    expect((await operator.request.get('/api/summary/workshop?' + filters)).status()).toBe(403)
    expect(await report.json()).toMatchObject({
      totals: { good: 2, defects: 0, closed: 0 },
      counters: [{ id: counter.id, good: 2 }],
      people: [{ name: 'Оператор сводки', good: 2 }],
    })
    expect(reportWindow(new Date('2026-10-24T10:00:00Z'))).toBeUndefined()
    const sent: string[] = []
    const send = async (id: string, body: string) => {
      expect(id).toBe(String(actor))
      sent.push(body)
      return 'sent' as const
    }
    const slot = new Date(date + 'T10:01:00Z')
    const attempts = await Promise.all([deliverWorkshopReport(db, slot, send), deliverWorkshopReport(db, slot, send)])
    expect(attempts.reduce((total, attempt) => total + attempt.sent, 0)).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('За 11:00–13:00\nШтуки: годные 1')
    expect(sent[0]).toContain('С начала дня\nШтуки: годные 2')
    expect(sent[0]).toContain('Выпуск участка')
    expect(sent[0]).toContain('https://pik-telegram.vercel.app/browser')
    const evening = await deliverWorkshopReport(db, new Date(date + 'T15:10:00Z'), send)
    expect(evening.sent).toBe(1)
    expect(sent[1]).toContain('Итоги дня')
    // Пример сводок — только тому, кто попросил, в любой день и час.
    const samples: { id: string; body: string }[] = []
    const me = (await db.query<Member>('SELECT * FROM members WHERE id=$1', [String(actor)])).rows[0]
    const result = await sendSampleReports(db, me, new Date(date + 'T10:30:00Z'), async (id, body) => { samples.push({ id, body }); return 'sent' as const })
    expect(result.sent).toBe(2)
    expect(samples.map(item => item.id)).toEqual([String(actor), String(actor)])
    expect(samples[0].body).toMatch(/Пробная сводка[\s\S]*Перекличка \d\d:\d\d: на месте/)
    expect(samples[1].body).toContain('За 11:00–13:00\nШтуки: годные 1')
    expect(samples[1].body).toContain('Вчера, ')
    expect(sampleWindow(new Date('2026-12-06T21:40:00Z'))).toMatchObject({ day: '2026-12-07', hour: 11 })
    expect(sampleWindow(new Date('2026-12-06T12:00:00Z'))).toMatchObject({ day: '2026-12-06', hour: 13, previous: 11 })
  } finally {
    await db.end()
    await Promise.all([admin.close(), operator.close()])
  }
})

test('смена закрывается сама в конце рабочего дня, если нет отклика, и продлевается подсчётом или кнопкой', async ({ browser }) => {
  const admin = await browser.newContext()
  const operator = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(operator, admin.request, actor, 'operator', 'Оператор расписания')
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  const request = operator.request
  const state = async () => (await (await request.get('/api/shift')).json()) as ShiftState
  const start = async (tappedAt = Date.now()) => {
    const { version } = await state()
    const result = await request.post('/api/shift/actions', { data: { id: randomUUID(), kind: 'start', expected: version, tappedAt } })
    expect(result.ok(), await result.text()).toBeTruthy()
    return (await result.json()) as ShiftState
  }
  const due = (sql: string) => db.query(`UPDATE shifts SET planned_end = ${sql} WHERE actor = $1 AND ended_at IS NULL RETURNING planned_end`, [String(actor)])

  // Без отклика: закрыта ровно в конце по расписанию, открытый перерыв закончился вместе со сменой.
  const opened = await start(Date.now() - 20 * 60_000)
  expect(opened.schedule).toMatchObject({ starts: '09:00', ends: '18:00', lunchStarts: '13:00', lunchEnds: '14:00' })
  expect(opened.last?.plannedEnd).toBeTruthy()
  const pause = await request.post('/api/shift/actions', { data: { id: randomUUID(), kind: 'pause', expected: opened.version, tappedAt: Date.now() - 15 * 60_000 } })
  expect(pause.ok()).toBeTruthy()
  const [{ planned_end: end }] = (await due("now() - interval '5 minutes'")).rows
  const closed = await state()
  const at = (value?: string | null) => value ? Date.parse(value) : value
  expect(closed.last?.autoClosed).toBe(true)
  expect(at(closed.last?.endedAt)).toBe(end.getTime())
  expect(at(closed.last!.breaks[0].endedAt)).toBe(end.getTime())
  expect(closed.version).not.toBe((await pause.json()).version)

  // Подсчёт после 17:50 — отклик: смена остаётся открытой, а без новых подсчётов закрывается на последнем.
  await start()
  const created = await request.post('/api/counters', { data: { name: 'Расписание ' + actor, mode: 'batch', target: 5 } })
  expect(created.status()).toBe(201)
  const counter: Counter = await created.json()
  const count: CountState = await (await request.get('/api/counters/' + counter.id)).json()
  const tap = await request.post(`/api/counters/${counter.id}/actions`, { data: { id: randomUUID(), batchId: count.batch.id, kind: 'unit', tappedAt: Date.now() } })
  expect(tap.ok(), await tap.text()).toBeTruthy()
  await due("now() - interval '1 minute'")
  expect((await state()).last?.endedAt).toBeNull()
  const [{ recorded_at: counted }] = (await db.query(`UPDATE events SET recorded_at = now() - interval '90 minutes'
    WHERE actor = $1 RETURNING recorded_at`, [String(actor)])).rows
  await db.query("UPDATE shifts SET started_at = now() - interval '4 hours' WHERE actor = $1 AND ended_at IS NULL", [String(actor)])
  await db.query("UPDATE shift_actions SET happened_at = now() - interval '4 hours' WHERE actor = $1", [String(actor)])
  await due("now() - interval '150 minutes'")
  const late = (await state()).last
  expect([late?.autoClosed, at(late?.endedAt)]).toEqual([true, counted.getTime()])

  // «Ещё час» сдвигает конец, закрытую смену продлить нельзя.
  await start()
  const [{ planned_end: before }] = (await due("now() + interval '5 minutes'")).rows
  const extended = await request.post('/api/shift/extend', { data: { minutes: 60 } })
  expect(extended.ok()).toBeTruthy()
  expect(Date.parse((await extended.json() as ShiftState).last!.plannedEnd!) - before.getTime()).toBe(3_600_000)
  const { version } = await state()
  expect((await request.post('/api/shift/actions', { data: { id: randomUUID(), kind: 'end', expected: version, tappedAt: Date.now() } })).ok()).toBeTruthy()
  expect((await request.post('/api/shift/extend', { data: { minutes: 60 } })).status()).toBe(409)

  // Рабочий день меняет только администратор.
  expect((await request.patch('/api/shift/schedule', { data: { starts: '08:00', ends: '17:00' } })).status()).toBe(403)
  expect((await admin.request.patch('/api/shift/schedule', { data: { starts: '18:00', ends: '09:00' } })).status()).toBe(400)
  expect((await admin.request.patch('/api/shift/schedule', { data: { starts: '08:00', ends: '17:30' } })).ok()).toBeTruthy()
  expect((await state()).schedule).toMatchObject({ starts: '08:00', ends: '17:30' })
  expect((await admin.request.patch('/api/shift/schedule', { data: { starts: '09:00', ends: '18:00' } })).ok()).toBeTruthy()
  await db.end()
  await Promise.all([admin.close(), operator.close()])
})

test('утром смену можно отметить с начала рабочего дня, а к концу дня — продлить', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Утренний оператор')
  // Прошлый будний день, 10:30 по Москве: опоздание полтора часа.
  let day = Date.now() - 86_400_000
  while ([0, 6].includes(new Date(day + 3 * 3_600_000).getUTCDay())) day -= 86_400_000
  const date = new Date(day + 3 * 3_600_000).toISOString().slice(0, 10)
  await page.clock.setFixedTime(new Date(`${date}T10:30:00+03:00`))
  await page.goto('/')
  const shift = page.getByRole('region', { name: 'Моя смена' })
  await expect(shift).toContainText('Рабочий день с 09:00')
  await shift.getByRole('button', { name: 'Отметить начало в 09:00' }).click()
  await expect(shift.getByText('Смена идёт')).toBeVisible()
  await expect(page.getByRole('status')).toHaveCount(0, { timeout: 10000 })
  const history: Summary = await (await page.request.get('/api/summary?actor=' + actor)).json()
  const [morning] = history.shifts.history
  expect([Date.parse(morning.startedAt), Date.parse(morning.endedAt!), morning.autoClosed])
    .toEqual([Date.parse(`${date}T09:00:00+03:00`), Date.parse(`${date}T18:00:00+03:00`), true])

  // Конец дня близко: вопрос «Продлить?» в строке смены.
  await page.clock.setFixedTime(new Date())
  await page.reload()
  await shift.getByRole('button', { name: 'Начать смену' }).click()
  await expect(shift.getByText('Смена идёт')).toBeVisible()
  await expect(page.getByRole('status')).toHaveCount(0, { timeout: 10000 })
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  await db.query("UPDATE shifts SET planned_end = now() + interval '10 minutes' WHERE actor = $1 AND ended_at IS NULL", [String(actor)])
  await db.end()
  await page.reload()
  await expect(shift.locator('.shift-ending')).toContainText('Смена закроется в')
  await shift.getByRole('button', { name: 'Ещё час' }).click()
  await expect(page.getByText('Смена продлена на час.')).toBeVisible()
  await expect(shift.locator('.shift-ending')).toHaveCount(0)
  await admin.close()
})

test('позиции цеха: смена на позиции, переход, счётчик позиции и цех по маршруту', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Оператор позиции')
  const master = await browser.newContext()
  await enroll(master, admin.request, actor + 1, 'viewer', 'Мастер позиций')
  const zones = await (await page.request.get('/api/zones')).json() as Zone[]
  expect(zones.map(zone => zone.code)).toEqual(expect.arrayContaining(['ШЛ', 'ЗГ', 'БК', 'БК·Р', 'МК', 'МК·Р', 'ТС', 'СЗ']))
  expect(zones.find(zone => zone.id === 'test')).toMatchObject({ kind: 'test', repairZone: 'small-repair' })
  expect((await page.request.post('/api/zones', { data: { code: 'Х', name: 'Х', kind: 'other' } })).status()).toBe(403)
  expect((await admin.request.post('/api/zones', { data: { code: 'БК', name: 'Дубль', kind: 'other' } })).status()).toBe(409)

  const created = await page.request.post('/api/counters', { data: { name: 'Панели БК ' + actor, mode: 'batch', target: 50, zoneId: 'big' } })
  expect(created.status()).toBe(201)
  const counter: Counter = await created.json()
  expect(counter.zone_id).toBe('big')
  expect((await page.request.post('/api/counters', { data: { name: 'Нет позиции ' + actor, target: 5, zoneId: 'nowhere' } })).status()).toBe(400)

  // Позицию вручную не выбирают: смена встаёт на позицию выбранного изделия.
  const small: Counter = await (await page.request.post('/api/counters', { data: { name: 'Платы МК ' + actor, mode: 'piece', target: null, zoneId: 'small' } })).json()
  await page.goto('/')
  const shift = page.getByRole('region', { name: 'Моя смена' })
  await expect(shift.getByLabel('Позиция')).toHaveCount(0)
  await pickCounter(page, small.id)
  await shift.getByRole('button', { name: 'Начать смену' }).click()
  await expect(page.getByRole('status')).toHaveCount(0, { timeout: 10000 })
  expect((await (await page.request.get('/api/shift')).json() as ShiftState).last?.zoneId).toBe('small')

  // Тап по изделию большого конвейера переводит смену туда сам.
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: /1 штука/ }).click()
  await expect(shift).toContainText('Большой конвейер')
  expect((await (await page.request.get('/api/shift')).json() as ShiftState).last?.zoneId).toBe('big')
  await page.locator('.counter-trigger').click()
  await expect(page.getByRole('dialog', { name: 'Счётчик' }).getByRole('region', { name: 'Ваша позиция' })).toContainText(counter.name)
  await page.getByRole('dialog', { name: 'Счётчик' }).getByRole('button', { name: 'Закрыть' }).click()
  // Счётчик без позиции позицию не меняет.
  const loose: Counter = await (await page.request.post('/api/counters', { data: { name: 'Без позиции ' + actor, mode: 'piece', target: null } })).json()
  const looseState: CountState = await (await page.request.get('/api/counters/' + loose.id)).json()
  expect((await page.request.post(`/api/counters/${loose.id}/actions`, {
    data: { id: randomUUID(), batchId: looseState.batch.id, kind: 'unit', tappedAt: Date.now() } })).ok()).toBeTruthy()
  expect((await (await page.request.get('/api/shift')).json() as ShiftState).last?.zoneId).toBe('big')

  // Отметка брака тоже переводит смену: на тесте часто только бракуют.
  const tested: Counter = await (await page.request.post('/api/counters', { data: { name: 'Проверка ТС ' + actor, mode: 'piece', target: null, zoneId: 'test' } })).json()
  const testState: CountState = await (await page.request.get('/api/counters/' + tested.id)).json()
  const unitId = randomUUID()
  expect((await page.request.post(`/api/counters/${tested.id}/actions`, {
    data: { id: unitId, batchId: testState.batch.id, kind: 'unit', tappedAt: Date.now() } })).ok()).toBeTruthy()
  await moveTo(page, 'big')
  expect((await page.request.post(`/api/counters/${tested.id}/actions`, {
    data: { id: randomUUID(), batchId: testState.batch.id, kind: 'defect', itemId: unitId, tappedAt: Date.now(), report: { subject: 'Плата', detail: 'Не проходит тест' } } })).ok()).toBeTruthy()
  expect((await (await page.request.get('/api/shift')).json() as ShiftState).last?.zoneId).toBe('test')

  // Позицию можно поменять и вручную во время смены.
  await page.goto('/')
  await page.getByRole('button', { name: 'Сменить позицию' }).click()
  await page.getByRole('dialog', { name: 'Где вы сейчас?' }).getByRole('button', { name: /Большой конвейер/ }).click()
  await expect.poll(async () => ((await (await page.request.get('/api/shift')).json()) as ShiftState).last?.zoneId).toBe('big')

  const state: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  for (let index = 0; index < 3; index++) {
    expect((await page.request.post(`/api/counters/${counter.id}/actions`, {
      data: { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() },
    })).ok()).toBeTruthy()
  }
  const day = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
  const params = new URLSearchParams({ from: new Date(`${day}T00:00:00+03:00`).toISOString(), to: new Date().toISOString() })
  const report = await (await master.request.get('/api/summary/workshop?' + params)).json() as WorkshopReport
  const big = report.zones!.find(zone => zone.id === 'big')!
  expect(big.good).toBeGreaterThanOrEqual(3)
  expect(big.people).toBeGreaterThanOrEqual(1)
  expect(big.hourly).toHaveLength(24)
  expect(report.active.find(person => person.id === String(actor))?.zoneId).toBe('big')

  const masterPage = await master.newPage()
  await masterPage.goto('/')
  await masterPage.getByRole('button', { name: 'Цех', exact: true }).click()
  const map = masterPage.getByRole('region', { name: 'Цех по позициям' })
  await expect(masterPage.getByRole('region', { name: 'Выпуск за период' })).toContainText('Готово')
  await expect(map.getByRole('article', { name: 'Большой конвейер' })).toContainText('годных')
  // Под изделием подписано, кто его сделал, даже не раскрывая позицию.
  await expect(map.getByRole('article', { name: 'Большой конвейер' }).getByRole('listitem').filter({ hasText: 'Панели БК ' + actor }))
    .toContainText(/Оператор позиции\s*4/)
  // Нажатое на телефоне — без значка станции.
  await expect(map.getByRole('article', { name: 'Большой конвейер' }).getByRole('img', { name: 'со станции' })).toHaveCount(0)
  await Promise.all([admin.close(), master.close()])
})

test('мастер зовёт из «Цеха»: сотрудник видит просьбу и отвечает, мастер видит ответ', async ({ browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const worker = await browser.newContext()
  await enroll(worker, admin.request, actor, 'operator', 'Зовём ' + actor)
  const operator = await browser.newContext()
  await enroll(operator, admin.request, actor + 1, 'operator', 'Не мастер ' + actor)
  await shiftOn(worker.request)

  expect((await operator.request.post('/api/workshop/nudges', { data: { memberIds: [String(actor)], kind: 'come' } })).status()).toBe(403)
  const sent = await admin.request.post('/api/workshop/nudges', { data: { memberIds: [String(actor)], kind: 'quiet' } })
  expect(sent.status(), await sent.text()).toBe(201)
  expect((await sent.json()).sent).toBe(1)
  // Ту же просьбу сразу второй раз не шлём.
  expect((await (await admin.request.post('/api/workshop/nudges', { data: { memberIds: [String(actor)], kind: 'quiet' } })).json()).sent).toBe(0)

  const state = await (await worker.request.get('/api/shift')).json() as ShiftState
  expect(state.nudge?.text).toContain('Всё в порядке?')
  expect((await operator.request.post(`/api/nudges/${state.nudge!.id}/answer`, { data: { answer: 'ok' } })).status()).toBe(404)

  const page = await worker.newPage()
  await open(page, actor)
  const prompt = page.getByRole('alert').filter({ hasText: 'Всё в порядке?' })
  await prompt.getByRole('button', { name: 'Нужна помощь' }).click()
  await expect(prompt).toHaveCount(0)
  expect((await (await worker.request.get('/api/shift')).json()).nudge).toBeNull()

  const day = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
  const params = new URLSearchParams({ from: new Date(`${day}T00:00:00+03:00`).toISOString(), to: new Date().toISOString() })
  const report = await (await admin.request.get('/api/summary/workshop?' + params)).json() as WorkshopReport
  expect(report.nudges?.find(nudge => nudge.memberId === String(actor))).toMatchObject({ kind: 'quiet', answer: 'help' })
  expect(report.hourlyOutput).toHaveLength(24)
  expect(report.active.find(person => person.id === String(actor))?.role).toBe('operator')
  expect((await (await operator.request.get('/api/summary/workshop?' + params))).status()).toBe(403)
  // Часы графика — в поясе телефона; неизвестный пояс не ломает отчёт, а считается по Москве.
  const shifted = await (await admin.request.get('/api/summary/workshop?' + params + '&tz=Asia/Yekaterinburg')).json() as WorkshopReport
  expect(shifted.hourly!.slice(2)).toEqual(report.hourly!.slice(0, 22))
  const unknown = await admin.request.get('/api/summary/workshop?' + params + '&tz=Mars/Olympus')
  expect(unknown.status()).toBe(200)
  expect((await unknown.json()).hourly).toEqual(report.hourly)

  const masterPage = await admin.newPage()
  await masterPage.goto('/')
  await masterPage.getByRole('button', { name: 'Цех', exact: true }).click()
  await expect(masterPage.getByRole('region', { name: 'Сигналы' })).toContainText('Зовём ' + actor + ' просит помощи')
  await Promise.all([admin.close(), worker.close(), operator.close()])
})

test('мастерам рассылка цеха включена сразу, отключение запоминается', async ({ browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const master = await browser.newContext()
  await enroll(master, admin.request, actor, 'master', 'Мастер рассылки')
  const viewer = await browser.newContext()
  await enroll(viewer, admin.request, actor + 1, 'viewer', 'Наблюдатель рассылки')
  const subscription = async (context: BrowserContext) => (await (await context.request.get('/api/workshop/subscription')).json()).enabled
  expect(await subscription(master)).toBe(true)
  expect(await subscription(viewer)).toBe(false)

  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try {
    const recipients = async (day: string) => {
      const sent: string[] = []
      await deliverWorkshopReport(db, new Date(day + 'T10:01:00Z'), async id => { sent.push(id); return 'sent' as const })
      return sent
    }
    // Будний день далеко в прошлом: ни один другой тест туда не рассылает.
    expect(await recipients('2025-03-03')).toContain(String(actor))
    expect(await recipients('2025-03-03')).not.toContain(String(actor + 1))
    expect((await master.request.post('/api/workshop/subscription', { data: { enabled: false } })).ok()).toBeTruthy()
    expect(await subscription(master)).toBe(false)
    expect(await recipients('2025-03-04')).not.toContain(String(actor))
    expect((await master.request.post('/api/workshop/subscription', { data: { enabled: true } })).ok()).toBeTruthy()
    expect(await subscription(master)).toBe(true)
    expect(await recipients('2025-03-05')).toContain(String(actor))
  } finally { await db.end() }
  await Promise.all([admin.close(), master.close(), viewer.close()])
})

test('путь изделия: один серийник на разных позициях показывается по порядку', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Путь изделия')
  await shiftOn(page.request)
  const serial = 'SN-4726L' + String(actor).slice(-7).padStart(7, '0')
  for (const [zone, name] of [['small', 'Сборка МК '], ['test', 'Тест панелей ']] as const) {
    const counter: Counter = await (await page.request.post('/api/counters', { data: { name: name + actor, target: null, zoneId: zone } })).json()
    const state: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
    const tap = await page.request.post(`/api/counters/${counter.id}/actions`, { data: { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now(), serial } })
    expect(tap.ok(), await tap.text()).toBeTruthy()
  }
  await page.goto('/')
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Поиск изделия' }).click()
  await page.getByRole('textbox', { name: /Последние 7 или 4 цифры/ }).fill(serial.slice(-7))
  await page.getByRole('button', { name: 'Найти изделие' }).click()
  const path = page.getByRole('region', { name: 'Путь изделия' })
  await expect(path.locator('li')).toHaveCount(2)
  await expect(path.locator('li').first()).toContainText('собрана')
  await expect(path.locator('li').last()).toContainText('проверена')
  await admin.close()
})

test('последний тап можно отменить 5 секунд, повторная отправка его не вернёт, очередь ремонта по позиции', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Отмена тапа')
  await shiftOn(page.request)
  const counter: Counter = await (await page.request.post('/api/counters', { data: { name: 'Отмена ' + actor, target: null, zoneId: 'test' } })).json()
  const state: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  const tap = { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() }
  expect((await page.request.post(`/api/counters/${counter.id}/actions`, { data: tap })).ok()).toBeTruthy()
  const undone = await page.request.post(`/api/counters/${counter.id}/undo`, { data: { itemId: tap.id } })
  expect(undone.ok(), await undone.text()).toBeTruthy()
  expect(((await undone.json()) as CountState).batch.good).toBe(0)
  expect((await page.request.post(`/api/counters/${counter.id}/actions`, { data: tap })).ok()).toBeTruthy()
  expect(((await (await page.request.get('/api/counters/' + counter.id)).json()) as CountState).batch.good).toBe(0)

  await page.goto('/')
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: /1 штука/ }).click()
  await page.getByRole('button', { name: 'Отменить последний тап' }).click()
  await expect(page.getByText('Тап отменён.')).toBeVisible()
  await page.waitForTimeout(3500)
  await expect.poll(async () => ((await (await page.request.get('/api/counters/' + counter.id)).json()) as CountState).batch.good).toBe(0)

  await page.context().setOffline(true)
  try {
    await page.getByRole('button', { name: /1 штука/ }).click()
    await page.getByRole('button', { name: 'Отменить последний тап' }).click()
    await expect(page.getByText('Тап отменён.')).toBeVisible()
  } finally {
    await page.context().setOffline(false)
  }
  await page.reload()
  await expect(page.locator('.score strong')).toHaveText('0')
  await expect(page.locator('.pending')).toHaveCount(0)

  // Брак на Тесте попадает в очередь ремонта малого конвейера, пока не годен и не списан.
  const next = { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() }
  expect((await page.request.post(`/api/counters/${counter.id}/actions`, { data: next })).ok()).toBeTruthy()
  expect((await page.request.post(`/api/counters/${counter.id}/actions`, { data: {
    id: randomUUID(), batchId: state.batch.id, kind: 'defect', itemId: next.id, tappedAt: Date.now(), report: { subject: 'Панель', detail: 'Полоса' } } })).ok()).toBeTruthy()
  const queue = await (await page.request.get('/api/summary?detail=defects&repairZone=small-repair&counter=' + counter.id)).json() as Summary
  expect(queue.defectReports).toHaveLength(1)
  const other = await (await page.request.get('/api/summary?detail=defects&repairZone=big-repair&counter=' + counter.id)).json() as Summary
  expect(other.defectReports).toHaveLength(0)
  await admin.close()
})

test('обучение: обязательно при первом входе, своё для сборщика и мастера, заново из профиля', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Новичок')
  await page.addInitScript(() => { (window as { __pikTour?: boolean }).__pikTour = true })
  await page.goto('/')
  const tour = page.getByRole('dialog')
  await expect(tour).toContainText('Это «Пик»')
  await expect(tour.getByRole('button', { name: 'Закрыть' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(tour).toBeVisible()
  for (let step = 0; step < 5; step++) await tour.getByRole('button', { name: 'Дальше' }).click()
  await expect(tour).toContainText('Обед и конец дня')
  await tour.getByRole('button', { name: 'Понятно, начинаем' }).click()
  await expect(tour).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('region', { name: 'Моя смена' })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: 'Открыть мой профиль' }).click()
  await page.getByRole('button', { name: 'Пройти обучение заново' }).click()
  await expect(page.getByRole('dialog')).toContainText('Это «Пик»')
  await page.getByRole('dialog').getByRole('button', { name: 'Закрыть' }).first().click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const master = await browser.newContext()
  await enroll(master, admin.request, actor + 1, 'viewer', 'Мастер обучения')
  const masterPage = await master.newPage()
  await masterPage.addInitScript(() => { (window as { __pikTour?: boolean }).__pikTour = true })
  await masterPage.goto('/')
  await masterPage.getByRole('dialog').getByRole('button', { name: 'Дальше' }).click()
  await expect(masterPage.getByRole('dialog')).toContainText('Цех по позициям')
  await Promise.all([admin.close(), master.close()])
})

test('общая сводка показывает каждый серийник, открытая партия не скрыта', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Реестр серийников')
  await shiftOn(page.request)
  const counter: Counter = await (await page.request.post('/api/counters', { data: { name: 'Реестр ' + actor, target: 100 } })).json()
  const state: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  const numbers = [11, 12, 13].map(n => 'РЕЕСТР-' + actor + n)
  for (const [index, serial] of [...numbers, undefined].entries()) {
    const id = randomUUID()
    const base = `/api/counters/${counter.id}`
    const tap = await page.request.post(base + '/actions', { data: { id, batchId: state.batch.id, kind: 'unit', tappedAt: Date.now(), serial } })
    expect(tap.ok(), await tap.text()).toBeTruthy()
    if (index === 1) {
      const bad = await page.request.post(base + '/actions', { data: {
        id: randomUUID(), batchId: state.batch.id, kind: 'defect', itemId: id, tappedAt: Date.now(), report: { subject: 'Панель', detail: 'Полоса' },
      } })
      expect(bad.ok(), await bad.text()).toBeTruthy()
    }
    if (index === 2) {
      const undone = await page.request.post(base + '/undo', { data: { itemId: id } })
      expect(undone.ok(), await undone.text()).toBeTruthy()
    }
  }
  await page.goto('/')
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Серийники · За смену' }).click()
  const register = page.getByRole('region', { name: 'Серийники и комплекты' })
  await expect(register.getByLabel('Период')).toHaveAttribute('data-value', 'shift')
  await expect(register.getByLabel('Счётчик')).toHaveAttribute('data-value', counter.id)
  // Весь список: серийники и штуки без номера.
  await expect(register.getByRole('listitem')).toHaveCount(3)
  await expect(register.getByRole('heading', { name: 'Серийники и комплекты' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Вид сводки' })).toHaveCount(0)
  const resultRows = register.locator('summary')
  const box = await resultRows.first().boundingBox()
  expect(box?.height).toBeGreaterThanOrEqual(44)
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(page.viewportSize()!.width)
  if (process.env.PIK_SERIAL_SCREENSHOT) {
    await page.screenshot({ path: process.env.PIK_SERIAL_SCREENSHOT })
  }
  await expect(register.getByRole('listitem').filter({ hasText: numbers[1] })).toContainText('Брак')
  await register.getByText(numbers[0], { exact: true }).click()
  await expect(register.getByRole('listitem').filter({ hasText: numbers[0] }).getByText('Партия №1 (открыта)', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Серийники и комплекты', exact: true }).click()
  await choose(register.getByLabel('Счётчик'), counter.id)
  await choose(register.getByLabel('Период'), 'all')
  await expect(register.getByRole('listitem')).toHaveCount(3)
  await expect(register.getByText(numbers[2], { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Серийники и комплекты', exact: true }).click()
  await expect(register.getByLabel('Счётчик')).toHaveAttribute('data-value', '')
  await register.getByLabel('Серийный номер').fill(numbers[0])
  await register.getByRole('button', { name: 'Найти', exact: true }).click()
  await expect(register.getByRole('listitem')).toHaveCount(1)
  await expect(register.getByText(numbers[0], { exact: true })).toBeVisible()
  // Feed a real Code 128 image through a simulated camera, not a stubbed decoder.
  const { readFile } = await import('node:fs/promises')
  const { prepareZXingModule, writeBarcode } = await import('zxing-wasm/writer')
  await prepareZXingModule({ overrides: { wasmBinary: await readFile(new URL(import.meta.resolve('zxing-wasm/writer/zxing_writer.wasm'))) }, fireImmediately: true })
  const serial = numbers[0].slice(-7)
  const barcode = await writeBarcode('SN-TEST' + serial, { format: 'Code128', scale: 2 })
  expect(barcode.error).toBe('')
  const image = 'data:image/png;base64,' + Buffer.from(await barcode.image!.arrayBuffer()).toString('base64')
  await page.evaluate(source => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const fixture = new Image()
      fixture.src = source
      await fixture.decode()
      const canvas = document.createElement('canvas')
      canvas.width = 480
      canvas.height = 960
      const context = canvas.getContext('2d')!
      const draw = () => {
        context.fillStyle = '#fff'
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.imageSmoothingEnabled = false
        context.drawImage(fixture, (canvas.width - fixture.width) / 2, (canvas.height - fixture.height) / 2)
      }
      const media = canvas.captureStream(24)
      const track = media.getVideoTracks()[0]
      const timer = setInterval(() => {
        if (track.readyState === 'ended') clearInterval(timer)
        else draw()
      }, 42)
      draw()
      return media
    } })
  }, image)
  const before = await (await page.request.get('/api/counters/' + counter.id)).json() as CountState
  await page.bringToFront()
  await register.getByRole('button', { name: 'Сканировать штрихкод' }).click()
  await expect(page.getByRole('dialog', { name: 'Сканирование штрихкода' })).toBeVisible()
  await expect(register.getByLabel('Серийный номер')).toHaveValue(serial, { timeout: 12_000 })
  await expect(register.getByRole('listitem')).toHaveCount(1)
  await expect(register.getByText(numbers[0], { exact: true })).toBeVisible()
  const after = await (await page.request.get('/api/counters/' + counter.id)).json() as CountState
  expect(after.counterTotals).toEqual(before.counterTotals)
  expect(after.batch.good).toBe(before.batch.good)
  const row = register.getByRole('listitem').filter({ hasText: numbers[0] })
  await row.getByText(numbers[0], { exact: true }).click()
  await row.getByRole('button', { name: 'Редактировать' }).click()
  const editDialog = page.getByRole('dialog', { name: 'Редактировать серийный номер' })
  await editDialog.getByLabel('Новый серийный номер').fill(numbers[1])
  await editDialog.getByRole('button', { name: 'Сохранить номер' }).click()
  await expect(editDialog.getByRole('alert')).toContainText('уже учтён')
  const newSerial = 'REVISED-' + actor
  await editDialog.getByLabel('Новый серийный номер').fill(newSerial)
  await editDialog.getByRole('button', { name: 'Сохранить номер' }).click()
  await expect(register.getByRole('status')).toContainText('номер сохранён')
  const renamed = register.getByRole('listitem').filter({ hasText: newSerial })
  await renamed.getByText(newSerial, { exact: true }).click()
  await renamed.getByRole('button', { name: 'Удалить', exact: true }).click()
  const removeDialog = page.getByRole('dialog', { name: 'Снять изделие с учёта?' })
  await expect(removeDialog.getByRole('button', { name: 'Удалить одну запись' })).toBeDisabled()
  await removeDialog.getByRole('button', { name: 'Отмена' }).click()
  await expect(renamed).toBeVisible()
  const registerPath = '/api/serial-register?counter=' + counter.id
  const { entries } = await (await page.request.get(registerPath)).json()
  const [record] = entries.filter((entry: { serial: string }) => entry.serial === newSerial)
  const other = await browser.newContext()
  await enroll(other, admin.request, Date.now(), 'operator', 'Другой оператор')
  const { entries: othersEntries } = await (await other.request.get(registerPath)).json()
  expect(othersEntries.every((entry: { canManage: boolean }) => !entry.canManage)).toBeTruthy()
  const path = '/api/serial-register/' + encodeURIComponent(record.id)
  const remove = { action: 'remove', expected: newSerial, status: 'good', reason: 'Лишняя запись' }
  expect((await other.request.patch(path, { data: remove })).status()).toBe(403)
  await other.close()
  expect((await page.request.patch(path, { data: { ...remove, expected: numbers[0] } })).status()).toBe(409)
  await renamed.getByRole('button', { name: 'Удалить', exact: true }).click()
  await removeDialog.getByLabel('Причина удаления').fill(remove.reason)
  await removeDialog.getByRole('button', { name: 'Удалить одну запись' }).click()
  await expect(register.getByRole('status')).toContainText('снята с учёта')
  await expect(register.getByText('По этим фильтрам ничего не найдено.')).toBeVisible()
  expect((await page.request.patch(path, { data: remove })).status()).toBe(404)
  const updated: CountState = await (await page.request.get('/api/counters/' + counter.id)).json()
  expect(updated.counterTotals.pieces).toMatchObject({ good: 1, defects: 1, total: 2 })
  expect(updated.shiftTotals?.pieces).toMatchObject({ good: 1, defects: 1, total: 2 })
  const { correctionReport }: Summary = await (await page.request.get('/api/summary?detail=corrections&counter=' + counter.id)).json()
  expect(correctionReport?.history[0]?.reason).toContain(remove.reason)
  await admin.close()
})

test('комплект без серийника учитывается и удаляется целиком из сводки', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Оператор комплектов')
  await shiftOn(page.request)
  const name = 'Комплекты ' + actor
  const created = await page.request.post('/api/counters', { data: { name, mode: 'set', target: null, scanReminder: true } })
  expect(created.ok(), await created.text()).toBeTruthy()
  const counter: Counter = await created.json()
  expect(counter.scan_reminder).toBe(false)
  // Existing set counters may still have the checkbox that was previously applied to all modes.
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try { await db.query('UPDATE counters SET scan_reminder=true WHERE id=$1', [counter.id]) }
  finally { await db.end() }
  const path = '/api/counters/' + counter.id
  const { batch, scanReminder }: CountState = await (await page.request.get(path)).json()
  expect(scanReminder).toBe(false)
  await page.goto('/')
  await pickCounter(page, counter.id)
  await expect(page.locator('.scan-reminder')).toHaveCount(0)
  const tap = page.getByRole('button', { name: '1 комплект' })
  await tap.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const state = async (): Promise<CountState> => (await page.request.get(path)).json()
  await expect.poll(async () => (await state()).batch.good).toBe(1)
  await tap.click()
  await expect.poll(async () => (await state()).batch.good).toBe(2)
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  const mark = page.getByRole('dialog', { name: 'Отметить брак?' })
  await fillDefect(mark, 'Крепёж', 'Нет детали в комплекте')
  await mark.getByRole('button', { name: 'Подтвердить' }).click()
  await expect.poll(async () => (await state()).batch.defects).toBe(1)

  const added = await page.request.patch('/api/batches/' + batch.id, { data: {
    action: 'add', requestId: randomUUID(), amounts: { good: 2, defects: 0 },
    expected: { good: 1, defects: 1, target: null, label: '', closed: false, mode: 'set', modeVersion: batch.modeVersion },
  } })
  expect(added.ok(), await added.text()).toBeTruthy()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Серийники и комплекты', exact: true }).click()
  const register = page.getByRole('region', { name: 'Серийники и комплекты' })
  await choose(register.getByLabel('Счётчик'), counter.id)
  await choose(register.getByLabel('Период'), 'all')
  await expect(register.getByRole('listitem')).toHaveCount(2)
  await expect(register.getByText('Без серийника', { exact: false })).toHaveCount(2)

  const defective = register.getByRole('listitem').filter({ hasText: 'Брак' })
  await defective.locator('summary').click()
  await defective.getByRole('button', { name: 'Удалить комплект' }).click()
  const remove = page.getByRole('dialog', { name: 'Снять комплект с учёта?' })
  await expect(remove.getByText('Из подсчёта вычтется один комплект', { exact: false })).toBeVisible()
  await remove.getByRole('button', { name: 'Удалить комплект' }).click()
  await expect(register.getByRole('listitem')).toHaveCount(1)
  const after = await state()
  expect(after.counterTotals.sets).toMatchObject({ good: 3, defects: 0, total: 3 })
  expect(after.shiftTotals?.sets).toMatchObject({ good: 3, defects: 0, total: 3 })
  expect(after.counterTotals.pieces).toMatchObject({ good: 0, defects: 0, total: 0 })

  const good = register.getByRole('listitem').filter({ hasText: 'Годно' })
  await good.locator('summary').click()
  await good.getByRole('button', { name: 'Добавить номер' }).click()
  const edit = page.getByRole('dialog', { name: 'Добавить серийный номер' })
  await edit.getByLabel('Новый серийный номер').fill('SET-' + actor)
  await edit.getByRole('button', { name: 'Сохранить номер' }).click()
  await expect(register.getByText('SET-' + actor, { exact: true })).toBeVisible()
  expect((await state()).counterTotals.sets).toEqual(after.counterTotals.sets)
  const history: Summary = await (await page.request.get('/api/summary?detail=corrections&counter=' + counter.id)).json()
  expect(history.correctionReport?.history[0]?.reason).toMatch(/комплект.*Удалено из реестра/)
  await admin.close()
})

test('путь до палета из настроек позиций: годные с теста ждут палета в серой зоне, палет собирает другой человек', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const tester = await browser.newContext()
  await enroll(tester, admin.request, actor, 'operator', 'Тестировщик')
  await shiftOn(tester.request)
  await enroll(page.context(), admin.request, actor + 1, 'operator', 'Упаковщик')
  await shiftOn(page.request)
  const day = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
  const params = () => new URLSearchParams({ from: new Date(`${day}T00:00:00+03:00`).toISOString(), to: new Date(Date.now() + 60_000).toISOString() })
  const pallet = async () => ((await (await admin.request.get('/api/summary/workshop?' + params())).json()) as WorkshopReport).pallet!
  type Queue = { zones: { id: string; models: { id: string; waiting: number }[] }[] }
  const queue = async () => (await (await page.request.get('/api/pallets/queue')).json()) as Queue
  const waiting = async (counter: string) => (await queue()).zones.flatMap(zone => zone.models).find(model => model.id === counter)?.waiting
  const zones = async () => (await (await admin.request.get('/api/zones')).json()) as Zone[]
  async function route(id: string, palletZone: string | null) {
    const zone = (await zones()).find(item => item.id === id)!
    const result = await admin.request.patch('/api/zones/' + id, { data: { code: zone.code, name: zone.name, kind: zone.kind,
      repairZone: zone.repairZone, position: zone.position, archived: zone.archived, palletZone } })
    expect(result.ok(), await result.text()).toBeTruthy()
  }
  // По умолчанию путь уже настроен: Тест → Серая зона.
  expect((await zones()).find(zone => zone.id === 'test')?.palletZone).toBe('grey')
  const start = await pallet()

  const created = await tester.request.post('/api/counters', { data: { name: 'Монитор 27 ' + actor, mode: 'piece', target: null, zoneId: 'test' } })
  expect(created.ok(), await created.text()).toBeTruthy()
  const counter = (await created.json()) as Counter
  const own = await tester.request.post('/api/counters', { data: { name: 'Не тест ' + actor, mode: 'piece', target: null, zoneId: 'big' } })
  const other = (await own.json()) as Counter
  async function tap(id: string) {
    const state: CountState = await (await tester.request.get('/api/counters/' + id)).json()
    const item = randomUUID()
    const result = await tester.request.post('/api/counters/' + id + '/actions', { data: {
      id: item, batchId: state.batch.id, modeVersion: state.batch.modeVersion, kind: 'unit', tappedAt: Date.now(),
    } })
    expect(result.ok(), await result.text()).toBeTruthy()
    return item
  }
  await tap(counter.id); await tap(counter.id)
  const bad = await tap(counter.id)
  const offTest = await tap(other.id)
  const state: CountState = await (await tester.request.get('/api/counters/' + counter.id)).json()
  expect((await tester.request.post('/api/counters/' + counter.id + '/actions', { data: {
    id: randomUUID(), itemId: bad, batchId: state.batch.id, modeVersion: state.batch.modeVersion,
    kind: 'defect', tappedAt: Date.now(), report: { subject: 'Экран', detail: 'Полоса' },
  } })).ok()).toBeTruthy()

  // Годные с теста видны в очереди всем, чужие изделия с позиции без пути до палета — нет.
  expect(await waiting(counter.id)).toBe(2)
  expect(await waiting(other.id)).toBeUndefined()
  expect((await (await page.request.get('/api/pallets/candidates?counter=' + other.id)).json()).total).toBe(0)
  expect((await page.request.post('/api/pallets', { data: { counter: other.id, items: [offTest] } })).status()).toBe(409)
  expect((await pallet()).waiting).toBe(start.waiting + 2)
  expect((await pallet()).zones.find(zone => zone.id === 'grey')?.waiting).toBe(start.zones.find(zone => zone.id === 'grey')!.waiting + 2)

  // Поменялся порядок работы — администратор меняет путь в настройках, без доработки.
  await route('big', 'grey')
  expect(await waiting(other.id)).toBe(1)
  await route('test', null)
  expect(await waiting(counter.id)).toBeUndefined()
  // Без пути изделия теста — снова только свои: упаковщик их не видит.
  expect((await (await page.request.get('/api/pallets/candidates?counter=' + counter.id)).json()).total).toBe(0)
  await route('test', 'grey')
  await route('big', null)
  expect(await waiting(other.id)).toBeUndefined()
  const selfRoute = await admin.request.patch('/api/zones/grey', { data: { code: 'СЗ', name: 'Серая зона', kind: 'packing', position: 60, palletZone: 'grey' } })
  expect(selfRoute.status()).toBe(400)

  await page.goto('/')
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Палеты', exact: true }).click()
  const palletView = page.getByRole('region', { name: 'Палеты' })
  await palletView.getByRole('button', { name: 'Собрать палет' }).click()
  // Тест работает через коробки (по умолчанию): «Коробка готова» забирает всё, что ждёт, «Палет готов» — готовые коробки.
  expect((await zones()).find(zone => zone.id === 'test')?.boxes).toBe(true)
  const model = palletView.getByRole('region', { name: 'Серая зона' }).getByRole('listitem').filter({ hasText: 'Монитор 27 ' + actor })
  await expect(model).toContainText('В коробке сейчас2 шт')
  await model.getByRole('button', { name: 'Коробка готова' }).click()
  await expect(palletView.getByRole('status')).toContainText('Монитор 27 ' + actor + ', 2 шт')
  await palletView.getByRole('status').getByRole('button', { name: 'Отменить' }).click()
  await expect(palletView.getByRole('status')).toContainText('Коробка отменена')
  await model.getByRole('button', { name: 'Коробка готова' }).click()
  await expect(model).toContainText('В коробке сейчас0 шт')
  await expect(model).toContainText('На палете сейчас2 шт1 коробка')
  // Следующий монитор с теста ждёт новую коробку, а не попадает в собранную.
  await tap(counter.id)
  const next = (await queue()).zones.flatMap(zone => zone.models).find(item => item.id === counter.id) as unknown as { waiting: number; boxes: number; boxed: number }
  expect(next).toMatchObject({ waiting: 1, boxes: 1, boxed: 2 })
  await page.reload()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Палеты', exact: true }).click()
  await palletView.getByRole('button', { name: 'Собрать палет' }).click()
  await model.getByRole('button', { name: 'Палет готов' }).click()
  // Подтверждение: количество крупно, кнопка «Да» доступна только через 5 секунд.
  const confirm = page.getByRole('dialog', { name: 'Палет готов?' })
  await expect(confirm).toContainText('2 шт1 коробка')
  await expect(confirm.getByRole('button', { name: /Проверьте количество/ })).toBeDisabled()
  await confirm.getByRole('button', { name: 'Да, палет готов' }).click({ timeout: 8000 })
  await expect(palletView.getByRole('status')).toContainText('1 коробка, 2 шт')
  await expect(model).toContainText('В коробке сейчас1 шт')
  await expect(model.getByRole('button', { name: /Палет готов/ })).toHaveCount(0)

  const end = await pallet()
  expect(end.waiting).toBe(start.waiting + 1)
  expect(end.palletized).toBe(start.palletized + 2)
  await tester.close()
  await admin.close()
})

test('палет собирает только выбранные годные комплекты и не меняет счётчики', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Оператор палета')
  await shiftOn(page.request)
  // Run the production example without creating 186 synthetic pallets.
  const numbers = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try { await numbers.query("SELECT setval('pallets_number_seq', 187, false)") }
  finally { await numbers.end() }
  const createCounter = async (label: string, mode: 'set' | 'piece') => {
    const response = await page.request.post('/api/counters', { data: { name: label + ' ' + actor, mode, target: null } })
    expect(response.ok(), await response.text()).toBeTruthy()
    return (await response.json()) as Counter
  }
  const counter = await createCounter('Поддоны', 'set')
  const other = await createCounter('Другой комплект', 'set')
  const statePath = '/api/counters/' + counter.id
  const getState = async (): Promise<CountState> => (await page.request.get(statePath)).json()
  async function add(id: string, serial?: string) {
    const path = '/api/counters/' + id
    const state: CountState = await (await page.request.get(path)).json()
    const item = randomUUID()
    const result = await page.request.post(path + '/actions', { data: {
      id: item, batchId: state.batch.id, modeVersion: state.batch.modeVersion, kind: 'unit', tappedAt: Date.now(), serial,
    } })
    expect(result.ok(), await result.text()).toBeTruthy()
    return item
  }
  const first = await add(counter.id)
  const second = await add(counter.id, 'PALLET-' + actor)
  const third = await add(counter.id)
  const bad = await add(counter.id, 'BAD-' + actor)
  const wrongCounter = await add(other.id)
  const before = await getState()
  const mark = await page.request.post(statePath + '/actions', { data: {
    id: randomUUID(), itemId: bad, batchId: before.batch.id, modeVersion: before.batch.modeVersion,
    kind: 'defect', tappedAt: Date.now(), report: { subject: 'Крепёж', detail: 'Не хватает детали' },
  } })
  expect(mark.ok(), await mark.text()).toBeTruthy()
  const totals = (await getState()).counterTotals
  expect((await getState()).pendingPalletSets).toBe(3)
  for (const items of [[first, first], [bad], [wrongCounter], [randomUUID()]]) {
    const result = await page.request.post('/api/pallets', { data: { counter: counter.id, items } })
    expect(result.status()).toBe(items.length > 1 ? 400 : 409)
  }

  await page.goto('/')
  await pickCounter(page, counter.id)
  await expect(page.getByText('Сейчас в палете: 3 компл.')).toBeVisible()
  await page.getByRole('button', { name: 'Следующий палет №187', exact: true }).click()
  const palletView = page.getByRole('region', { name: 'Палеты' })
  await expect(palletView.getByRole('heading', { name: 'Собрать палет №187' })).toBeVisible()
  await expect(palletView.getByLabel('Счётчик палетов')).toHaveAttribute('data-value', counter.id)
  await expect(palletView.getByRole('checkbox')).toHaveCount(4)
  await expect(palletView.getByText('BAD-' + actor)).toHaveCount(0)
  await palletView.getByRole('checkbox', { name: 'Все на этой странице' }).check()
  await palletView.getByRole('checkbox', { name: 'PALLET-' + actor }).uncheck()
  await palletView.getByRole('button', { name: 'Собрать палет · 2 компл.' }).click()
  await expect(palletView.getByRole('heading', { name: 'Палет №187' })).toBeVisible()
  await expect(palletView.getByRole('status')).toContainText('Итоги подсчёта не изменились')
  await expect(palletView.getByRole('listitem')).toHaveCount(2)
  await expect(palletView.getByText('Без серийника')).toHaveCount(2)
  expect((await getState()).counterTotals).toEqual(totals)
  expect((await page.request.post('/api/pallets', { data: { counter: counter.id, items: [first] } })).status()).toBe(409)

  expect((await getState()).nextPalletNumber).toBe('188')
  // An old preview on a second counter must not save under an unexpected number.
  const stale = await page.request.post('/api/pallets', {
    data: { counter: other.id, items: [wrongCounter], expectedNumber: '187' },
  })
  expect(stale.status()).toBe(409)
  expect((await stale.json()).error).toContain('Номер палета изменился')
  await page.getByRole('button', { name: 'Подсчёт', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Следующий палет №188', exact: true })).toBeVisible()
  await expect(page.getByText('Сейчас в палете: 1 компл.')).toBeVisible()
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Палеты', exact: true }).click()
  const card = palletView.getByRole('button', { name: /Палет №.*Поддоны/ })
  await card.click()
  await expect(palletView.getByRole('listitem')).toHaveCount(2)
  await palletView.getByRole('button', { name: 'Расформировать палет' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Расформировать', exact: true }).click()
  await expect(palletView.getByRole('status')).toContainText('Комплекты остались в подсчёте')
  expect((await getState()).counterTotals).toEqual(totals)
  expect((await getState()).nextPalletNumber).toBe('188')
  expect((await getState()).pendingPalletSets).toBe(3)
  const candidates = async () => (await page.request.get('/api/pallets/candidates?counter=' + counter.id)).json()
  expect((await candidates()).entries.map((entry: { id: string }) => entry.id)).toEqual([third, second, first])
  const concurrent = await Promise.all([0, 1].map(() => page.request.post('/api/pallets', {
    data: { counter: counter.id, items: [first, second] },
  })))
  expect(concurrent.map(response => response.status()).sort()).toEqual([201, 409])
  const saved = await concurrent.find(response => response.ok())!.json()
  expect(saved.number).toBe('188')
  expect((await getState()).nextPalletNumber).toBe('189')
  expect((await getState()).pendingPalletSets).toBe(1)

  const observer = await browser.newContext()
  await enroll(observer, admin.request, actor + 1, 'viewer', 'Смотрит палеты')
  expect((await observer.request.get('/api/pallets/' + saved.id)).ok()).toBeTruthy()
  expect((await observer.request.get('/api/pallets/candidates?counter=' + counter.id)).status()).toBe(403)
  expect((await observer.request.patch('/api/pallets/' + saved.id, { data: { action: 'release' } })).status()).toBe(403)
  expect((await observer.request.post('/api/pallets', { data: { counter: counter.id, items: [third] } })).status()).toBe(403)
  const removal = await page.request.patch('/api/serial-register/tap:' + first, { data: {
    action: 'remove', expected: null, status: 'good', expectedMode: 'set', reason: 'Лишняя запись',
  } })
  expect(removal.ok(), await removal.text()).toBeTruthy()
  const details = await (await page.request.get('/api/pallets/' + saved.id)).json()
  expect(details.entries).toEqual([
    expect.objectContaining({ id: first, status: 'removed' }),
    expect.objectContaining({ id: second, serial: 'PALLET-' + actor, status: 'good' }),
  ])
  await observer.close()
  await admin.close()
})

test('быстрый подсчёт записывает отдельные экземпляры, переживает выход и не переполняет партию', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Быстрый подсчёт')
  await shiftOn(page.request)
  const create = async (label: string, scanReminder = false) => {
    const res = await page.request.post('/api/counters', { data: { name: label + ' ' + actor, target: 12, scanReminder } })
    expect(res.ok(), await res.text()).toBeTruthy()
    return await res.json() as Counter
  }
  const counter = await create('Быстрые партии')
  const serial = await create('Серийный подсчёт', true)
  const path = '/api/counters/' + counter.id
  const get = async () => await (await page.request.get(path)).json() as CountState
  const { batch } = await get()
  const group = page.getByRole('group', { name: 'Быстрый подсчёт' })
  const five = group.getByRole('button', { name: '+5', exact: true })
  const ten = group.getByRole('button', { name: '+10', exact: true })
  await page.goto('/')
  await pickCounter(page, serial.id)
  await expect(page.getByRole('button', { name: /1 штука/ })).toContainText('7 цифр')
  await expect(group).toHaveCount(0)
  await pickCounter(page, counter.id)
  await expect(ten).toBeEnabled()

  // Force the request to stay in flight until the mini-app page has been left.
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  const blocker = await db.connect()
  let sent
  try {
    await blocker.query('BEGIN')
    await blocker.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [counter.id])
    const request = page.waitForRequest(r => r.url().endsWith(path + '/quick-add') && r.method() === 'POST')
    await ten.click()
    sent = (await request).postDataJSON()
    expect(sent.ids).toHaveLength(10)
    await page.goto('/connection')
  } finally {
    await blocker.query('ROLLBACK')
    blocker.release()
    await db.end()
  }
  await expect.poll(async () => (await get()).batch.good).toBe(10)
  const verify = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try {
    const records = await verify.query("SELECT id FROM events WHERE batch_id=$1 AND kind='unit' ORDER BY seq", [batch.id])
    expect(records.rows.map(row => row.id)).toEqual(sent.ids)
  } finally { await verify.end() }
  const replay = await page.request.post(path + '/quick-add', { data: sent })
  expect(replay.ok(), await replay.text()).toBeTruthy()
  expect(((await replay.json()) as CountState).batch.good).toBe(10)

  await page.goto('/')
  await expect(five).toBeDisabled()
  await expect(ten).toBeDisabled()
  const overflow = await page.request.post(path + '/quick-add', { data: {
    ids: Array.from({ length: 5 }, () => randomUUID()),
    batchId: batch.id, modeVersion: batch.modeVersion, tappedAt: Date.now(),
  } })
  expect(overflow.status()).toBe(409)
  expect((await get()).batch.good).toBe(10)

  const undo = await page.request.post(path + '/quick-undo', { data: { ids: sent.ids } })
  expect(undo.ok(), await undo.text()).toBeTruthy()
  expect(((await undo.json()) as CountState).batch.good).toBe(0)
  const retryAfterUndo = await page.request.post(path + '/quick-add', { data: sent })
  expect(retryAfterUndo.ok(), await retryAfterUndo.text()).toBeTruthy()
  expect(((await retryAfterUndo.json()) as CountState).batch.good).toBe(0)

  await page.reload()
  await expect(five).toBeEnabled()
  const context = page.context()
  await context.setOffline(true)
  try {
    await five.click()
    await expect(page.locator('.score strong')).toHaveText('5')
    await expect(page.locator('.pending')).toBeVisible()
  } finally {
    // Closing a WebView is not the same as merely restoring its connection.
    await page.close()
    await context.setOffline(false)
  }
  const reopened = await context.newPage()
  await reopened.goto('/')
  await expect(reopened.locator('.score strong')).toHaveText('5')
  await expect.poll(async () => (await (await reopened.request.get(path)).json() as CountState).batch.good).toBe(5)
  await expect(reopened.locator('.pending')).toHaveCount(0)
  await admin.close()
})

test('мастер: рабочие права без управления доступом, явка со сводкой, конечные изделия в итоге цеха', async ({ browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const master = await browser.newContext()
  await enroll(master, admin.request, actor, 'master', 'Мастер смены')
  const worker = await browser.newContext()
  await enroll(worker, admin.request, actor + 1, 'operator', 'Сборщик явки')
  const me = (await (await master.request.get('/api/bootstrap')).json()).user as Member
  expect(me.role).toBe('master')
  // Нельзя: приглашения, заявки, роли. Можно: позиции, рабочий день, цех.
  expect((await master.request.post('/api/invites', { data: { kind: 'single', role: 'operator' } })).status()).toBe(403)
  expect((await master.request.get('/api/join-requests')).status()).toBe(403)
  expect((await master.request.patch('/api/members/' + (actor + 1), { data: { role: 'admin', active: true } })).status()).toBe(403)
  expect((await master.request.patch('/api/shift/schedule', { data: { starts: '09:00', ends: '18:00' } })).ok()).toBeTruthy()

  // Явка: начавший смену считается вышедшим; мастер отмечает остальных и получает текст сводки.
  await shiftOn(worker.request)
  const day = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
  let rows = await (await master.request.get('/api/attendance?day=' + day)).json() as { id: string; present: boolean | null; shiftStartedAt: string | null }[]
  expect(rows.find(row => row.id === String(actor + 1))?.shiftStartedAt).toBeTruthy()
  rows = await (await master.request.patch('/api/attendance', { data: { day, memberId: String(actor), present: false } })).json()
  expect(rows.find(row => row.id === String(actor))?.present).toBe(false)
  const report = await (await master.request.post('/api/attendance/report', { data: { day } })).json() as { text: string }
  expect(report.text).toContain('Явка')
  expect(report.text).toContain('Сборщик явки')
  expect((await worker.request.get('/api/attendance?day=' + day)).status()).toBe(403)

  // Итог цеха — только конечные изделия; промежуточное видно по счётчикам.
  const create = async (name: string, finalProduct: boolean) =>
    (await (await master.request.post('/api/counters', { data: { name: name + actor, target: null, finalProduct } })).json()) as Counter
  const final = await create('Панели ', true)
  const middle = await create('Заготовка ', false)
  await shiftOn(master.request)
  for (const counter of [final, middle]) {
    const state: CountState = await (await master.request.get('/api/counters/' + counter.id)).json()
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    expect((await master.request.post(`/api/counters/${counter.id}/quick-add`, { data: { ids, batchId: state.batch.id, tappedAt: Date.now(), modeVersion: state.batch.modeVersion } })).ok()).toBeTruthy()
  }
  const params = new URLSearchParams({ from: new Date(`${day}T00:00:00+03:00`).toISOString(), to: new Date().toISOString() })
  const shop = await (await master.request.get('/api/summary/workshop?' + params)).json() as WorkshopReport
  expect(shop.finalNames).toContain('Панели ' + actor)
  expect(shop.finalNames).not.toContain('Заготовка ' + actor)
  expect(shop.counters.find(item => item.id === middle.id)).toMatchObject({ good: 3, final: false })

  // Замечание к годному изделию: не брак, счётчик не меняется.
  const state: CountState = await (await master.request.get('/api/counters/' + final.id)).json()
  const note = await master.request.post(`/api/items/${state.batch.lastItem}/notes`, { data: { text: 'Пиксель с частичными цветами — допустимо' } })
  expect(note.status(), await note.text()).toBe(201)
  const after: CountState = await (await master.request.get('/api/counters/' + final.id)).json()
  expect([after.batch.good, after.batch.defects]).toEqual([3, 0])
  expect((await worker.request.post(`/api/items/${state.batch.lastItem}/notes`, { data: { text: 'чужое' } })).status()).toBe(403)
  await Promise.all([admin.close(), master.close(), worker.close()])
})

test('перекличка: мастер жмёт кнопку, за две минуты отмечаются, остальные — не отметились или опоздали', async ({ browser }) => {
  test.setTimeout(60_000)
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const master = await browser.newContext()
  await enroll(master, admin.request, actor, 'master', 'Мастер переклички')
  const on = await browser.newContext()
  await enroll(on, admin.request, actor + 1, 'operator', 'Пришёл вовремя')
  const late = await browser.newContext()
  await enroll(late, admin.request, actor + 2, 'operator', 'Опоздал')
  // Без JSON изменения не принимаются: так их нельзя подделать формой с чужого сайта.
  expect((await master.request.post('/api/roll-call', { headers: { 'content-type': 'text/plain' }, data: '' })).status()).toBe(415)
  expect((await on.request.post('/api/roll-call', { data: {} })).status()).toBe(403)
  const started = await master.request.post('/api/roll-call', { data: {} })
  expect(started.status(), await started.text()).toBe(201)
  expect((await master.request.post('/api/roll-call', { data: {} })).status()).toBe(409)

  // Сотрудник видит кнопку «Я на месте» вверху экрана.
  const page = await on.newPage()
  await page.goto('/')
  const prompt = page.getByRole('alert', { name: 'Перекличка' })
  await expect(prompt).toContainText('просит отметиться')
  await prompt.getByRole('button', { name: 'Я на месте' }).click()
  await expect(prompt).toHaveCount(0)

  // Две минуты прошли: итог — один раз, отметившийся позже — опоздал.
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  await db.query("UPDATE roll_calls SET deadline = now() - interval '1 second', started_at = started_at - interval '2 minutes' WHERE reported_at IS NULL")
  let call = await (await master.request.get('/api/roll-call')).json() as { reportedAt: string | null; people: { id: string; markedAt: string | null }[] }
  expect(call.reportedAt).toBeTruthy()
  expect(call.people.find(person => person.id === String(actor + 1))?.markedAt).toBeTruthy()
  expect(call.people.find(person => person.id === String(actor + 2))?.markedAt).toBeNull()
  expect((await late.request.post('/api/roll-call/mark', { data: {} })).ok()).toBeTruthy()
  call = await (await master.request.get('/api/roll-call')).json()
  const lateMark = call.people.find(person => person.id === String(actor + 2))?.markedAt
  expect(Date.parse(lateMark!)).toBeGreaterThan(Date.parse((call as unknown as { deadline: string }).deadline))
  const day = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
  const rows = await (await master.request.get('/api/attendance?day=' + day)).json() as { id: string; rollCallAt: string | null }[]
  expect(rows.find(row => row.id === String(actor + 1))?.rollCallAt).toBeTruthy()
  await db.query("UPDATE roll_calls SET started_at = started_at - interval '1 day', deadline = deadline - interval '1 day' WHERE reported_at IS NOT NULL")
  await db.end()
  await Promise.all([admin.close(), master.close(), on.close(), late.close()])
})

test('телеметрия: нажатия и серии тапов пишутся в ui_events, отчёт собирается', async ({ browser }) => {
  const context = await browser.newContext()
  const operator = Date.now() + 77
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  await enroll(context, admin.request, operator, 'operator', 'Телеметрия')
  const saved = await context.request.post('/api/telemetry', { data: { session: randomUUID(), events: [
    { name: 'click', at: Date.now(), props: { label: 'Начать смену', place: 'Моя смена' } },
    { name: 'tap_series', at: Date.now(), props: { kind: 'unit', count: 12, seconds: 9.5 } },
    { name: 'old', at: Date.now() - 5 * 86_400_000, props: {} },
  ] } })
  expect(await saved.json()).toEqual({ saved: 2 })
  expect((await context.request.post('/api/telemetry', { data: { session: 'x', events: [] } })).status()).toBe(400)
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  const { rows } = await db.query("SELECT name, props FROM ui_events WHERE member_id=$1 ORDER BY id", [String(operator)])
  expect(rows.map(row => row.name)).toEqual(['click', 'tap_series'])
  await db.end()
  const { execFileSync } = await import('node:child_process')
  const report = execFileSync('node', ['scripts/telemetry-report.mjs', '3'], { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL } }).toString()
  expect(report).toContain('Серии нажатий')
  expect(report).not.toContain('ошибка:')
  await Promise.all([context.close(), admin.close()])
})

test('пять «+1» без связи уходят на сервер одним запросом и записываются все', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now() + 33
  await enroll(page.context(), admin.request, actor, 'operator', 'Пачка тапов')
  await shiftOn(page.request)
  const counter: Counter = await (await page.request.post('/api/counters', { data: { name: 'Пачка ' + actor, target: null, zoneId: 'test' } })).json()
  await page.goto('/')
  await pickCounter(page, counter.id)
  await expect(page.getByRole('button', { name: /1 штука/ })).toBeEnabled()
  const writes: string[] = []
  page.on('request', request => { if (request.method() === 'POST' && request.url().includes(`/api/counters/${counter.id}/`)) writes.push(request.url().split('/').pop()!) })
  await page.context().setOffline(true)
  try { for (let tap = 0; tap < 5; tap++) await page.getByRole('button', { name: /1 штука/ }).click() }
  finally { await page.context().setOffline(false) }
  await expect.poll(async () => ((await (await page.request.get('/api/counters/' + counter.id)).json()) as CountState).batch.good, { timeout: 15_000 }).toBe(5)
  await expect(page.locator('.pending')).toHaveCount(0)
  expect(writes.filter(path => path === 'quick-add').length).toBeGreaterThanOrEqual(1)
  await admin.close()
})

test('смена начинается с первого «+1» и встаёт на позицию изделия', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now() + 51
  await enroll(page.context(), admin.request, actor, 'operator', 'Первое нажатие')
  const counter: Counter = await (await page.request.post('/api/counters', { data: { name: 'Автосмена ' + actor, target: null, zoneId: 'test' } })).json()
  await page.goto('/')
  await pickCounter(page, counter.id)
  await expect(page.getByText('Можно сразу считать — смена начнётся с первого «+1»')).toBeVisible()
  await page.getByRole('button', { name: /1 штука/ }).click()
  await expect(page.getByText('Смена началась с первого нажатия.')).toBeVisible()
  await expect.poll(async () => ((await (await page.request.get('/api/counters/' + counter.id)).json()) as CountState).batch.good, { timeout: 15_000 }).toBe(1)
  const shift: ShiftState = await (await page.request.get('/api/shift')).json()
  expect(shift.last?.endedAt).toBeNull()
  expect(shift.last?.zoneId).toBe('test')
  await expect(page.getByRole('region', { name: 'Моя смена' })).toContainText('Смена идёт')

  // Телефон не прислал «Начать смену» (старое состояние, сбой) — сервер сам начинает смену с первой штуки,
  // и с «+5» тоже. Отложенная штука из прошлого смену задним числом не открывает.
  for (const [offset, quick] of [[2, false], [3, true]] as const) {
    const other = await browser.newContext()
    await enroll(other, admin.request, actor + offset, 'operator', 'Без кнопки ' + offset)
    const state: CountState = await (await other.request.get('/api/counters/' + counter.id)).json()
    const old = await other.request.post(`/api/counters/${counter.id}/actions`, { data: {
      id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() - 3_600_000 } })
    expect(old.status()).toBe(409)
    const tapped = quick
      ? await other.request.post(`/api/counters/${counter.id}/quick-add`, { data: { ids: [randomUUID(), randomUUID(), randomUUID()], batchId: state.batch.id, tappedAt: Date.now(), modeVersion: state.batch.modeVersion } })
      : await other.request.post(`/api/counters/${counter.id}/actions`, { data: { id: randomUUID(), batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() } })
    expect(tapped.ok(), await tapped.text()).toBeTruthy()
    const started: ShiftState = await (await other.request.get('/api/shift')).json()
    expect(started.last?.endedAt).toBeNull()
    expect(started.last?.zoneId).toBe('test')
    await other.close()
  }
  await admin.close()
})

test('мастеру: «Как считают», сигнал о браке, «Вчера» в первой сводке, предупреждение о втором аккаунте', async ({ browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now() + 61
  const master = await browser.newContext()
  await enroll(master, admin.request, actor, 'master', 'Мастер сигналов')
  const operator = await browser.newContext()
  await enroll(operator, admin.request, actor + 1, 'operator', 'Оператор сигналов ' + actor)
  await shiftOn(operator.request)
  const counter: Counter = await (await operator.request.post('/api/counters', { data: { name: 'Сигнал ' + actor, target: null, zoneId: 'test', finalProduct: true } })).json()
  // 10 нажатий, 4 из них — брак (40%), и одна партия внесена готовым подсчётом.
  for (let index = 0; index < 10; index++) {
    const state: CountState = await (await operator.request.get('/api/counters/' + counter.id)).json()
    const id = randomUUID()
    expect((await operator.request.post(`/api/counters/${counter.id}/actions`, { data: { id, batchId: state.batch.id, kind: 'unit', tappedAt: Date.now() } })).ok()).toBeTruthy()
    if (index < 4) {
      const defect = await operator.request.post(`/api/counters/${counter.id}/actions`, { data: {
        id: randomUUID(), batchId: state.batch.id, kind: 'defect', itemId: id, tappedAt: Date.now(), report: { subject: 'Скол', detail: 'Край' } } })
      expect(defect.ok(), await defect.text()).toBeTruthy()
    }
  }
  const state: CountState = await (await operator.request.get('/api/counters/' + counter.id)).json()
  const added = await operator.request.patch('/api/batches/' + state.batch.id, { data: {
    action: 'add', expected: { label: state.batch.label ?? '', target: null, good: state.batch.good, defects: state.batch.defects, closed: false },
    amounts: { good: 5, defects: 0 }, requestId: randomUUID(), reason: 'Внесён готовый подсчёт' } })
  expect(added.ok(), await added.text()).toBeTruthy()

  const from = new Date(Date.now() - 3_600_000).toISOString(), to = new Date(Date.now() + 60_000).toISOString()
  const report: WorkshopReport = await (await master.request.get('/api/summary/workshop?' + new URLSearchParams({ from, to, counter: counter.id }))).json()
  expect(report.manual).toEqual({ manual: 5, tapped: 10 })
  expect(report.hourly).toHaveLength(24)
  expect(report.people.find(person => person.id === String(actor + 1))).toMatchObject({ manual: 5, tapped: 10 })

  const page = await master.newPage()
  await page.goto('/')
  await page.getByRole('navigation').getByRole('button', { name: 'Цех', exact: true }).click()
  await choose(page.locator('.workshop .filters .select-trigger').nth(1), counter.id)
  // Темп дня — столбик на каждый час: сколько сделано за этот час.
  const hour = await page.evaluate(() => new Date().getHours())
  await expect(page.locator('.pace-col').filter({ has: page.locator('.pace-bar') }).last()).toHaveAttribute('aria-label', new RegExp(`^${hour}:00 — \\d+ шт\\.$`))
  // Люди — отдельной вкладкой «Цеха»; под человеком видно, что именно он сделал.
  await page.getByRole('tab', { name: /^Люди/ }).click()
  await expect(page.locator('.people-list .person').filter({ hasText: 'Оператор сигналов ' + actor })).toContainText(counter.name)
  await page.getByText('Как считали: нажатиями или вручную').click()
  const counting = page.getByRole('region', { name: 'Как считают' })
  await expect(counting).toContainText('внесено вручную')
  await expect(counting).toContainText('Оператор сигналов ' + actor)

  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  try {
    const sent: { id: string; text: string }[] = []
    const send = async (id: string, text: string) => { sent.push({ id, text }); return 'sent' as const }
    process.env.TELEGRAM_BOT_TOKEN ??= 'test'
    const { alertDefects } = await import('../lib/defect-alerts')
    await alertDefects(db, send, true)
    const mine = sent.filter(item => item.text.includes('Сигнал ' + actor))
    expect(mine.map(item => item.id)).toContain(String(actor))
    expect(mine[0].text).toContain('4 брака на 10 шт. — 40%')
    sent.length = 0
    await alertDefects(db, send, true)
    expect(sent.filter(item => item.text.includes('Сигнал ' + actor))).toHaveLength(0)

    const { yesterday } = await import('../lib/workshop-delivery')
    const tomorrow = new Date(Date.now() + 3 * 3_600_000 + 86_400_000)
    while (tomorrow.getUTCDay() === 0 || tomorrow.getUTCDay() === 6) tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
    const block = await yesterday(db, tomorrow.toISOString().slice(0, 10))
    expect(block).toMatch(/^Вчера, \d\d\.\d\d\nВыпуск: годные \d+/)
  } finally { await db.end() }

  // Заявка с тем же именем, что у сотрудника, — администратор видит предупреждение.
  const invite = await admin.request.post('/api/invites', { data: { kind: 'mass' } })
  const code = new URL((await invite.json()).url).searchParams.get('startapp')!
  const twin = await browser.newContext()
  expect((await twin.request.post('/api/auth', { data: { initData: telegram(actor + 2, code) } })).ok()).toBeTruthy()
  expect((await twin.request.post('/api/join', { data: { name: 'Оператор сигналов ' + actor, job: 'Второй телефон' } })).ok()).toBeTruthy()
  const requests = await (await admin.request.get('/api/join-requests')).json() as { id: string; sameAs?: string }[]
  expect(requests.find(request => request.id === String(actor + 2))?.sameAs).toContain('Оператор сигналов ' + actor)
  await Promise.all([admin.close(), master.close(), operator.close(), twin.close()])
})

test('профиль показывает сегодняшний выпуск по счётчикам, свой брак и неделю', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const name = 'Профиль дня ' + actor
  await enroll(page.context(), admin.request, actor, 'operator', name)
  const counter: Counter = await (await page.request.post('/api/counters', {
    data: { name: 'День ' + actor, target: null },
  })).json()
  await page.goto('/')
  await pickCounter(page, counter.id)
  await page.getByRole('button', { name: 'Начать смену' }).click()
  const tap = page.getByRole('button', { name: '1 штука' })
  for (let count = 0; count < 3; count++) await tap.click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await fillDefect(page, 'Корпус', 'Скол')
  await page.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(page.getByRole('status')).toHaveCount(0)

  await page.getByRole('button', { name: 'Открыть мой профиль' }).click()
  const today = page.getByRole('region', { name: 'Сегодня' })
  await expect(today.locator('.profile-figure strong')).toHaveText('2')
  await expect(today.locator('.profile-strip')).toContainText('Брак1')
  const row = page.locator('.profile-row').filter({ has: page.getByText('День ' + actor, { exact: true }) })
  await expect(row).toContainText('2')
  await expect(row).toContainText('1 брак')
  await expect(page.locator('.profile-row').filter({ hasText: 'Корпус · Скол' })).toContainText('Ждёт решения')
  await expect(page.locator('.profile-week')).toContainText('Рабочих дней: 1')
  await expect(page.getByText('На смене с')).toBeVisible()

  // Чужой профиль у мастера — без личных настроек.
  const adminPage = await admin.newPage()
  await adminPage.goto('/')
  await adminPage.getByRole('button', { name: 'Команда', exact: true }).click()
  await adminPage.locator('.team-row').filter({ hasText: name }).click()
  await expect(adminPage.getByRole('region', { name: 'Сегодня' }).locator('.profile-figure strong')).toHaveText('2')
  await expect(adminPage.getByRole('button', { name: /^Тема/ })).toHaveCount(0)
  await admin.close()
})

test('на компьютере «Пик» в Telegram открывается во весь экран, в профиле это можно выключить', async ({ page }) => {
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(initData => {
    const calls: string[] = []
    const app = {
      initData, platform: 'tdesktop', isFullscreen: false, ready() {}, expand() {},
      isVersionAtLeast: (version: string) => Number(version) <= 8,
      requestFullscreen() { calls.push('on'); app.isFullscreen = true },
      exitFullscreen() { calls.push('off'); app.isFullscreen = false },
    }
    ;(window as unknown as { Telegram: unknown; fullscreenCalls: string[] }).Telegram = { WebApp: app }
    ;(window as unknown as { fullscreenCalls: string[] }).fullscreenCalls = calls
  }, telegram(900100))
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as unknown as { fullscreenCalls: string[] }).fullscreenCalls)).toEqual(['on'])
  await page.getByRole('button', { name: 'Открыть мой профиль' }).click()
  const toggle = page.getByRole('switch', { name: /Во весь экран/ })
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  expect(await page.evaluate(() => (window as unknown as { fullscreenCalls: string[] }).fullscreenCalls)).toEqual(['on', 'off'])
  // Выключено — после перезапуска не разворачивается.
  await page.reload()
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
  await page.mouse.click(5, 300)
  expect(await page.evaluate(() => (window as unknown as { fullscreenCalls: string[] }).fullscreenCalls)).toEqual([])
})

test('на телефоне «Пик» во весь экран, свайп не сворачивает, подсказка добавляет значок', async ({ page }) => {
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(initData => {
    const calls: string[] = []
    const app = {
      initData, platform: 'ios', isFullscreen: false, ready() {}, expand() {}, onEvent() {}, offEvent() {},
      isVersionAtLeast: (version: string) => Number(version) <= 8,
      requestFullscreen() { calls.push('on'); app.isFullscreen = true },
      disableVerticalSwipes() { calls.push('swipes') },
      checkHomeScreenStatus(callback: (status: string) => void) { callback('missed') },
      addToHomeScreen() { calls.push('home') },
    }
    ;(window as unknown as { Telegram: unknown }).Telegram = { WebApp: app }
    ;(window as unknown as { appCalls: string[] }).appCalls = calls
  }, telegram(900100))
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Открыть мой профиль' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as unknown as { appCalls: string[] }).appCalls)).toEqual(['swipes', 'on'])
  await page.getByRole('button', { name: 'Добавить значок' }).click()
  await expect(page.getByRole('button', { name: 'Добавить значок' })).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { appCalls: string[] }).appCalls)).toContain('home')
  await page.getByRole('button', { name: 'Открыть мой профиль' }).click()
  await expect(page.getByRole('button', { name: 'Добавить значок на главный экран' })).toBeVisible()
  await expect(page.getByRole('switch', { name: /Во весь экран/ })).toHaveAttribute('aria-checked', 'true')
})

test('лист «Позиция» сохраняет заголовок при касаниях и повторном открытии', async ({ page }) => {
  expect((await page.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const saved = await page.request.post('/api/counters', {
    data: { name: 'Счётчик для выбора позиции ' + randomUUID().slice(0, 8), mode: 'piece', target: null, zoneId: 'gate' },
  })
  expect(saved.ok(), await saved.text()).toBeTruthy()
  const counter = await saved.json() as Counter
  await page.addInitScript(() => {
    const close = HTMLDialogElement.prototype.close
    HTMLDialogElement.prototype.close = function (...args) {
      if (this.isConnected && this.open) document.body.dataset.closedDialog = this.getAttribute('aria-label') ?? ''
      return close.apply(this, args)
    }
  })
  await open(page, 900100)
  const counterButton = page.getByRole('button', { name: /сменить счётчик/ })
  const picker = page.getByRole('dialog', { name: 'Счётчик', exact: true })
  await counterButton.tap()
  await picker.getByRole('button', { name: 'Закрыть', exact: true }).tap()
  await expect(picker).toHaveCount(0)
  await expect(page.locator('body')).toHaveAttribute('data-closed-dialog', 'Счётчик')
  await counterButton.tap()
  await picker.getByRole('button', { name: new RegExp(counter.name) }).click()
  await page.getByRole('button', { name: 'Настройки счётчика' }).click()

  const settings = page.getByRole('dialog', { name: 'Настройки счётчика' })
  const position = settings.getByRole('button', { name: 'Позиция', exact: true })
  await position.click()
  const sheet = page.getByRole('dialog', { name: 'Позиция', exact: true })
  const heading = sheet.getByRole('heading')
  for (let count = 0; count < 3; count++) {
    await heading.tap()
    await expect(heading).toHaveText('Позиция')
  }
  await expect(settings.locator('label dialog')).toHaveCount(0)
  await sheet.getByRole('option', { name: 'Зона заготовок' }).click()
  await expect(position).toHaveAttribute('data-value', 'blanks')
  await position.click()
  await expect(sheet.getByRole('heading')).toHaveText('Позиция')
  await expect(sheet.getByRole('option', { selected: true })).toHaveText('Зона заготовок')
  await sheet.getByRole('button', { name: 'Закрыть', exact: true }).tap()
  await expect(sheet).toHaveCount(0)
  await expect(page.locator('body')).toHaveAttribute('data-closed-dialog', 'Позиция')
  await expect(settings).toBeVisible()
  await expect(position).toHaveAttribute('data-value', 'blanks')
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(settings).toHaveCount(0)
  const { counters } = await (await page.request.get('/api/bootstrap')).json() as { counters: Counter[] }
  expect(counters.find(item => item.id === counter.id)?.zone_id).toBe('blanks')
})

test('палет сохраняет ровно подтверждённое, коробку нельзя одновременно отменить и поставить на палет, коробки не застревают', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const tester = await browser.newContext()
  await enroll(tester, admin.request, actor, 'operator', 'Тестировщик')
  await shiftOn(tester.request)
  await enroll(page.context(), admin.request, actor + 1, 'operator', 'Упаковщик')
  await shiftOn(page.request)
  type Model = { id: string; waiting: number; boxes: number; boxed: number; boxIds: string[] }
  const model = async (id: string) => ((await (await page.request.get('/api/pallets/queue')).json()) as { zones: { models: Model[] }[] })
    .zones.flatMap(zone => zone.models).find(item => item.id === id)!
  async function boxes(on: boolean) {
    const zone = ((await (await admin.request.get('/api/zones')).json()) as Zone[]).find(item => item.id === 'test')!
    const result = await admin.request.patch('/api/zones/test', { data: { code: zone.code, name: zone.name, kind: zone.kind,
      repairZone: zone.repairZone, position: zone.position, archived: zone.archived, boxes: on } })
    expect(result.ok(), await result.text()).toBeTruthy()
  }
  const created = await tester.request.post('/api/counters', { data: { name: 'Монитор 32 ' + actor, mode: 'piece', target: null, zoneId: 'test' } })
  const counter = (await created.json()) as Counter
  async function tap() {
    const state: CountState = await (await tester.request.get('/api/counters/' + counter.id)).json()
    const result = await tester.request.post('/api/counters/' + counter.id + '/actions', { data: {
      id: randomUUID(), batchId: state.batch.id, modeVersion: state.batch.modeVersion, kind: 'unit', tappedAt: Date.now(),
    } })
    expect(result.ok(), await result.text()).toBeTruthy()
  }
  const box = async () => {
    const result = await page.request.post('/api/boxes', { data: { counter: counter.id } })
    expect(result.status(), await result.text()).toBe(201)
    return (await result.json()) as { id: string; quantity: number }
  }

  // Монитор уже в коробке: отменить его тап нельзя, иначе коробка считала бы то, чего нет.
  await tap()
  const fresh = (await (await tester.request.get('/api/counters/' + counter.id)).json()) as CountState
  const packedBox = await box()
  const undo = await tester.request.post('/api/counters/' + counter.id + '/undo', { data: { itemId: fresh.batch.lastItem } })
  expect(undo.status(), await undo.text()).toBe(409)
  // Весь монитор коробки оказался браком: пустая коробка не висит в очереди с кнопкой «Палет готов».
  const defect = await admin.request.post('/api/items/' + fresh.batch.lastItem + '/defect', { data: { id: randomUUID(), subject: 'Экран', detail: 'Полоса' } })
  expect(defect.ok(), await defect.text()).toBeTruthy()
  expect((await model(counter.id)).boxIds).not.toContain(packedBox.id)

  // Коробки: на палет идут только коробки из окна подтверждения, закрытая позже ждёт следующего палета.
  await tap()
  const first = await box()
  const seen = await model(counter.id)
  expect(seen).toMatchObject({ boxes: 1, boxed: 1, boxIds: [first.id] })
  await tap(); await tap()
  const late = await box()
  const boxed = (data: object) => page.request.post('/api/pallets/boxed', { data: { counter: counter.id, ...data } })
  expect((await boxed({ boxes: seen.boxIds, quantity: 2 })).status()).toBe(409)
  const saved = await boxed({ boxes: seen.boxIds, quantity: seen.boxed })
  expect(saved.status(), await saved.text()).toBe(201)
  expect(await saved.json()).toMatchObject({ boxes: 1, quantity: 1 })
  expect(await model(counter.id)).toMatchObject({ boxes: 1, boxed: 2, boxIds: [late.id] })
  // Коробка уже на палете: ни отменить, ни поставить второй раз.
  expect((await page.request.patch('/api/boxes/' + first.id, { data: { action: 'release' } })).status()).toBe(404)
  expect((await boxed({ boxes: [first.id], quantity: 1 })).status()).toBe(409)

  // Одновременно «Отменить коробку» и «Палет готов»: проходит ровно одно.
  const [release, pallet] = await Promise.all([
    page.request.patch('/api/boxes/' + late.id, { data: { action: 'release' } }),
    boxed({ boxes: [late.id], quantity: 2 }),
  ])
  expect([release.ok(), pallet.ok()].filter(Boolean)).toHaveLength(1)
  const after = await model(counter.id)
  if (release.ok()) expect(after).toMatchObject({ waiting: 2, boxes: 0 })
  else expect(after).toMatchObject({ waiting: 0, boxes: 0 })

  // Коробка закрыта, потом администратор выключил «Сначала в коробки»: её всё равно можно отправить на палет.
  if (!after.waiting) { await tap(); await tap() }
  const stuck = await box()
  await boxes(false)
  await page.goto('/')
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Палеты', exact: true }).click()
  const palletView = page.getByRole('region', { name: 'Палеты' })
  await palletView.getByRole('button', { name: 'Собрать палет' }).click()
  const card = palletView.getByRole('region', { name: 'Серая зона' }).getByRole('listitem').filter({ hasText: 'Монитор 32 ' + actor })
  await card.getByRole('button', { name: 'Палет из коробок · 1 коробка' }).click()
  let confirm = page.getByRole('dialog', { name: 'Палет готов?' })
  await expect(confirm).toContainText(stuck.quantity + ' шт1 коробка')
  await confirm.getByRole('button', { name: 'Да, палет готов' }).click({ timeout: 8000 })
  await expect(palletView.getByRole('status')).toContainText('1 коробка, ' + stuck.quantity + ' шт')
  await expect(card.getByRole('button', { name: /Палет из коробок/ })).toHaveCount(0)

  // Россыпью: окно показало 1 шт, пока оно открыто, пришла ещё одна — на палет уходит только подтверждённая.
  await tap()
  // Очередь на экране обновляется сама раз в 8 секунд.
  await expect(card.getByRole('button', { name: 'Палет готов' })).toBeEnabled({ timeout: 12_000 })
  await card.getByRole('button', { name: 'Палет готов' }).click()
  confirm = page.getByRole('dialog', { name: 'Палет готов?' })
  await expect(confirm).toContainText('1 шт')
  await tap()
  await confirm.getByRole('button', { name: 'Да, палет готов' }).click({ timeout: 8000 })
  await expect(palletView.getByRole('status')).toContainText('Монитор 32 ' + actor + ', 1 шт.')
  expect((await model(counter.id)).waiting).toBe(1)
  await boxes(true)
  await tester.close()
  await admin.close()
})

test('явка неизвестному — 404, на обеде массовый ввод закрыт', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  expect((await admin.request.patch('/api/attendance', { data: { day: '2026-12-08', memberId: 'нет-такого', present: true } })).status()).toBe(404)

  await enroll(page.context(), admin.request, actor, 'operator', 'Сборщик')
  const counter = (await (await page.request.post('/api/counters', { data: { name: 'Обед ' + actor, target: 10 } })).json()) as Counter
  await shiftOn(page.request)
  const shift = await (await page.request.get('/api/shift')).json()
  expect((await page.request.post('/api/shift/actions', { data: { id: randomUUID(), kind: 'pause', expected: shift.version, tappedAt: Date.now() } })).ok()).toBeTruthy()
  const state = (await (await page.request.get('/api/counters/' + counter.id)).json()) as CountState
  const fill = await page.request.post('/api/counters/' + counter.id + '/fill', { data: {
    id: randomUUID(), batchId: state.batch.id, modeVersion: state.batch.modeVersion, close: false, count: 1, defects: 0 } })
  expect(fill.status(), await fill.text()).toBe(409)
  await shiftOn(page.request)
  expect((await page.request.post('/api/counters/' + counter.id + '/fill', { data: {
    id: randomUUID(), batchId: state.batch.id, modeVersion: state.batch.modeVersion, close: false, count: 1, defects: 0 } })).ok()).toBeTruthy()
  await admin.close()
})

test('одно название — один счётчик на позиции: при переименовании, списком и одновременно', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Сборщик')
  const name = 'Ёлка ' + actor
  const create = (data: object) => page.request.post('/api/counters', { data: { mode: 'piece', target: null, zoneId: 'test', ...data } })
  const first = (await (await create({ name })).json()) as Counter
  const second = (await (await create({ name: 'Другой ' + actor })).json()) as Counter
  const rename = (counter: Counter, data: object) => page.request.patch('/api/counters/' + counter.id, { data: { name: counter.name, target: null, ...data } })
  // Переименовать во «второй такой же» нельзя: ни на той же позиции, ни переносом на неё.
  expect((await rename(second, { name: '  елка   ' + actor })).status()).toBe(409)
  expect((await rename(second, { name: 'елка ' + actor, zoneId: 'grey' })).ok()).toBeTruthy()
  expect((await rename(second, { name: 'елка ' + actor, zoneId: 'test' })).status()).toBe(409)
  // Свой счётчик можно переименовать в то же название другим регистром.
  expect((await rename(first, { name: 'ЁЛКА ' + actor })).ok()).toBeTruthy()

  // Списком: «ё» и «е», регистр и пробелы — одно название.
  const bulk = (names: string[]) => page.request.post('/api/counters/bulk', { data: { id: randomUUID(), names, mode: 'piece', target: null } })
  expect((await bulk(['Ёж ' + actor, ' еж  ' + actor])).status()).toBe(400)
  expect((await bulk(['Ёж ' + actor, 'Уж ' + actor])).status()).toBe(201)
  expect((await bulk(['ЕЖ ' + actor, 'Барсук ' + actor])).status()).toBe(409)

  // Одновременное создание одного и того же: второй получает уже созданный.
  const results = await Promise.all([create({ name: 'Пара ' + actor }), create({ name: 'пара ' + actor })])
  expect(results.map(result => result.status()).sort()).toEqual([200, 201])
  await admin.close()
})

test('двое на одной позиции считают в один общий счётчик и каждый бракует и отменяет своё', async ({ page, browser }) => {
  const admin = await browser.newContext()
  const second = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  await enroll(page.context(), admin.request, actor, 'operator', 'Первый на тесте')
  await enroll(second, admin.request, actor + 1, 'operator', 'Второй на тесте')
  const name = 'Монитор ' + actor
  const created = await page.request.post('/api/counters', { data: { name, target: 10, zoneId: 'test' } })
  expect(created.status()).toBe(201)
  const counter: Counter = await created.json()
  expect(counter.owner_id).toBe(String(actor))

  // Тот же счётчик с другим регистром и пробелами: второй не создаётся.
  const again = await second.request.post('/api/counters', { data: { name: '  ' + name.toUpperCase().replace(' ', '   '), target: 10, zoneId: 'test' } })
  expect(again.status()).toBe(200)
  expect((await again.json()).existing.id).toBe(counter.id)
  // На другой позиции такой же можно.
  expect((await second.request.post('/api/counters', { data: { name, target: 10, zoneId: 'grey' } })).status()).toBe(201)

  const path = '/api/counters/' + counter.id
  const action = async (request: APIRequestContext, data: object) => {
    const state: CountState = await (await request.get(path)).json()
    return request.post(path + '/actions', { data: { id: randomUUID(), batchId: state.batch.id, tappedAt: Date.now(), ...data } })
  }
  await shiftOn(page.request)
  await shiftOn(second.request)
  const mine = randomUUID()
  expect((await action(page.request, { id: mine, kind: 'unit' })).ok()).toBeTruthy()
  const theirs = randomUUID()
  expect((await action(second.request, { id: theirs, kind: 'unit' })).ok()).toBeTruthy()

  // Напарник тапнул после меня, но моя штука остаётся моей: брак отмечаю я, а его штуку — нет.
  const firstState: CountState = await (await page.request.get(path)).json()
  expect(firstState.batch.lastItem).toBe(mine)
  expect(firstState.shiftTotals?.crew).toEqual([{ name: 'Второй на тесте', good: 1, defects: 0 }])
  expect(firstState.shiftTotals?.mine).toEqual({ good: 1, defects: 0 })
  expect((await action(page.request, { kind: 'defect', itemId: theirs, report: { subject: 'Экран', detail: 'Пятно' } })).status()).toBe(409)
  expect((await action(page.request, { kind: 'defect', itemId: mine, report: { subject: 'Экран', detail: 'Пятно' } })).ok()).toBeTruthy()
  // Второй отменяет свой тап, хотя после него в партии был мой брак.
  expect((await second.request.post(path + '/undo', { data: { itemId: theirs } })).ok()).toBeTruthy()

  expect((await (await second.request.post(path + '/join', { data: {} })).json()).owner_id).toBeNull()
  const after: CountState = await (await page.request.get(path)).json()
  expect(after.batch.good).toBe(0)
  expect(after.batch.defects).toBe(1)

  // В интерфейсе вместо второго счётчика — «Считать вместе».
  await page.goto('/')
  await countAction(page, 'Новый счётчик')
  const form = page.getByRole('dialog', { name: 'Новый счётчик' })
  await form.getByLabel('Название счётчика').fill(name.toLowerCase())
  await choose(form.getByLabel('Позиция'), { label: 'Тест' })
  await form.getByRole('button', { name: 'Создать счётчик' }).click()
  const same = page.getByRole('dialog', { name: 'Такой счётчик уже есть' })
  await expect(same).toContainText('Сегодня считают: Первый на тесте')
  await same.getByRole('button', { name: 'Считать вместе' }).click()
  await expect(page.locator('.counter-trigger')).toContainText(name)
  await Promise.all([admin.close(), second.close()])
})

test('после теста годный монитор переводит в брак упаковщик: несколько причин, монитор выходит из коробки', async ({ page, browser }) => {
  const admin = await browser.newContext()
  expect((await admin.request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const actor = Date.now()
  const tester = await browser.newContext()
  const viewer = await browser.newContext()
  await enroll(tester, admin.request, actor, 'operator', 'Тестировщик мониторов')
  await enroll(page.context(), admin.request, actor + 1, 'operator', 'Упаковщик мониторов')
  await enroll(viewer, admin.request, actor + 2, 'viewer', 'Наблюдатель за браком')
  await Promise.all([shiftOn(tester.request), shiftOn(page.request)])
  const counter: Counter = await (await tester.request.post('/api/counters', { data: { name: 'Монитор 27 ' + actor, mode: 'piece', target: null, zoneId: 'test' } })).json()
  const serial = 'SN-' + String(actor).slice(-7)
  const state: CountState = await (await tester.request.get('/api/counters/' + counter.id)).json()
  const itemId = randomUUID()
  const tapped = await tester.request.post('/api/counters/' + counter.id + '/actions', { data: {
    id: itemId, batchId: state.batch.id, modeVersion: state.batch.modeVersion, kind: 'unit', serial, tappedAt: Date.now(),
  } })
  expect(tapped.ok(), await tapped.text()).toBeTruthy()
  const box = await page.request.post('/api/boxes', { data: { counter: counter.id } })
  expect(box.status(), await box.text()).toBe(201)
  const model = async () => ((await (await page.request.get('/api/pallets/queue')).json()) as { zones: { models: { id: string; boxed: number; waiting: number }[] }[] })
    .zones.flatMap(zone => zone.models).find(item => item.id === counter.id)!
  expect(await model()).toMatchObject({ boxed: 1, waiting: 0 })

  // Наблюдатель только смотрит.
  expect((await viewer.request.post('/api/items/' + itemId + '/defect', { data: { id: randomUUID(), subject: 'Экран', detail: 'Полоса' } })).status()).toBe(403)

  await page.goto('/')
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Поиск изделия' }).click()
  await page.getByRole('textbox', { name: /Последние 7 или 4 цифры/ }).fill(serial.slice(-7))
  await page.getByRole('button', { name: 'Найти изделие' }).click()
  await page.getByRole('article').filter({ hasText: counter.name }).getByRole('button', { name: 'Перевести в брак' }).click()
  const dialog = page.getByRole('dialog')
  await fillDefect(dialog, 'Матрица', 'Битый пиксель')
  await dialog.getByRole('button', { name: 'Ещё причина' }).click()
  await expect(dialog.getByRole('button', { name: 'Перевести в брак' })).toBeDisabled()
  await fillDefect(dialog.getByRole('group', { name: 'Причина 2' }), 'Корпус', 'Царапина на рамке')
  await dialog.getByRole('button', { name: 'Перевести в брак' }).click()
  await expect(dialog).toHaveCount(0)

  // Брак вынут из коробки и не ждёт палета; у тестировщика годный стал браком.
  expect(await model()).toMatchObject({ boxed: 0, waiting: 0 })
  const after: CountState = await (await tester.request.get('/api/counters/' + counter.id)).json()
  expect(after.batch).toMatchObject({ good: 0, defects: 1 })
  const [found]: DefectReport[] = await (await viewer.request.get('/api/defects?serial=' + serial)).json()
  expect(found).toMatchObject({ subject: 'Матрица', detail: 'Битый пиксель', memberName: 'Упаковщик мониторов',
    moreReasons: [{ subject: 'Корпус', detail: 'Царапина на рамке' }] })
  // Вторая причина попадает в частые дефекты счётчика.
  const suggestions = await (await page.request.get('/api/counters/' + counter.id + '/defect-suggestions?q=')).json()
  expect(suggestions).toEqual(expect.arrayContaining([{ subject: 'Корпус', detail: 'Царапина на рамке' }]))

  // В отчёте о браке видны обе причины, и в разбивке считается каждая.
  await page.goto('/')
  await page.getByRole('button', { name: 'Отчёты', exact: true }).click()
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await onlyProduct(page, counter.name)
  await expect(page.getByRole('article').filter({ hasText: found.code })).toContainText('Царапина на рамке')
  const bars = page.getByRole('region', { name: 'Брак по причинам' })
  await expect(bars).toContainText('Битый пиксель')
  await expect(bars).toContainText('Царапина на рамке')

  // Брак сразу после пика тоже принимает несколько причин; повтор того же действия их не удваивает.
  const next: CountState = await (await tester.request.get('/api/counters/' + counter.id)).json()
  const unit = randomUUID()
  expect((await tester.request.post('/api/counters/' + counter.id + '/actions', { data: {
    id: unit, batchId: next.batch.id, modeVersion: next.batch.modeVersion, kind: 'unit', tappedAt: Date.now(),
  } })).ok()).toBeTruthy()
  const live = { id: randomUUID(), batchId: next.batch.id, modeVersion: next.batch.modeVersion, kind: 'defect', itemId: unit, tappedAt: Date.now(),
    report: { subject: 'Подсветка', detail: 'Не включается', more: [{ subject: 'Кнопки', detail: 'Залипает питание' }, { subject: 'Корпус', detail: 'Царапина на рамке' }] } }
  for (let attempt = 0; attempt < 2; attempt++) {
    const saved = await tester.request.post('/api/counters/' + counter.id + '/actions', { data: live })
    expect(saved.ok(), await saved.text()).toBeTruthy()
  }
  const reports: Summary = await (await tester.request.get('/api/summary?detail=defects&counter=' + counter.id)).json()
  expect(reports.defectReports.find(item => item.subject === 'Подсветка')?.moreReasons).toEqual(live.report.more)

  // Частые дефекты набираются «+»: несколько причин без ввода текста, запись — по «Подтвердить».
  const testerPage = await tester.newPage()
  await testerPage.goto('/')
  await pickCounter(testerPage, counter.id)
  await testerPage.getByRole('button', { name: '1 штука' }).click()
  await testerPage.getByRole('button', { name: 'Брак', exact: true }).click()
  const quick = testerPage.getByRole('dialog')
  const chip = (text: string) => quick.locator('.defect-suggestion').filter({ hasText: text })
  await chip('Царапина на рамке').getByRole('button', { name: 'Добавить ещё причину' }).click()
  await chip('Битый пиксель').getByRole('button').first().click()
  await expect(quick).toBeVisible()
  await expect(quick.getByLabel('Выбранные причины')).toContainText('Битый пиксель')
  await quick.getByRole('button', { name: 'Подтвердить' }).click()
  await expect(testerPage.locator('.recent-defect')).toBeVisible()
  const quickReports: Summary = await (await tester.request.get('/api/summary?detail=defects&counter=' + counter.id)).json()
  expect(quickReports.defectReports.map(item => [item.subject, item.moreReasons.map(reason => reason.subject)]))
    .toContainEqual(['Корпус', ['Матрица']])
  await Promise.all([admin.close(), tester.close(), viewer.close()])
})

test('«Назад» Telegram и свайп от левого края возвращают на шаг назад, окно закрывается первым', async ({ page }) => {
  await page.route('https://telegram.org/**', route => route.abort())
  await page.addInitScript(initData => {
    const back = { visible: false, click: () => {},
      show() { back.visible = true }, hide() { back.visible = false }, onClick(handler: () => void) { back.click = handler } }
    window.Telegram = { WebApp: { initData, ready() {}, expand() {}, isVersionAtLeast: () => true, BackButton: back } }
    Object.assign(window, { telegramBack: back })
  }, telegram(900100))
  await page.goto('/')
  type Back = { visible: boolean; click: () => void }
  const backShown = () => page.evaluate(() => (window as unknown as { telegramBack: Back }).telegramBack.visible)
  const pressBack = () => page.evaluate(() => (window as unknown as { telegramBack: Back }).telegramBack.click())
  const swipe = (from: number, to: number) => page.evaluate(([from, to]) => {
    const touch = (x: number) => new Touch({ identifier: 1, target: document.body, clientX: x, clientY: 400 })
    const fire = (type: string, x: number) => document.dispatchEvent(new TouchEvent(type, {
      bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [touch(x)], changedTouches: [touch(x)],
    }))
    fire('touchstart', from)
    for (let x = from + 20; x <= to; x += 20) fire('touchmove', x)
    fire('touchend', to)
  }, [from, to])
  const reports = page.getByRole('heading', { name: 'Отчёты', exact: true })

  await page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Отчёты' }).click()
  await expect(reports).toBeVisible()
  expect(await backShown()).toBe(false)

  await page.getByRole('button', { name: 'Смены', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Смены', exact: true })).toBeVisible()
  await expect.poll(backShown).toBe(true)
  await pressBack()
  await expect(reports).toBeVisible()
  await expect.poll(backShown).toBe(false)

  // Свайп с середины экрана — обычная прокрутка, не «Назад».
  await page.getByRole('button', { name: 'Брак', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Брак', exact: true })).toBeVisible()
  await swipe(150, 330)
  await expect(page.getByRole('heading', { name: 'Брак', exact: true })).toBeVisible()

  // Открытое окно закрывается раньше, чем уходит экран под ним.
  await page.getByRole('button', { name: 'Фильтр', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Фильтры' })).toBeVisible()
  await pressBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Брак', exact: true })).toBeVisible()
  await swipe(4, 140)
  await expect(reports).toBeVisible()
  await expect.poll(backShown).toBe(false)

  // Вложенный раздел настроек цеха.
  await page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Цех' }).click()
  await page.getByRole('tab', { name: 'Настройки' }).click()
  expect(await backShown()).toBe(false)
  await page.getByRole('button', { name: /Позиции цеха/ }).click()
  await expect(page.getByRole('button', { name: 'Настройки цеха', exact: true })).toBeVisible()
  await swipe(4, 140)
  await expect(page.getByRole('button', { name: /Позиции цеха/ })).toBeVisible()
  await expect.poll(backShown).toBe(false)
})
