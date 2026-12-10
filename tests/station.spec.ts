import { createHmac, randomUUID } from 'node:crypto'
import { test, expect, type Locator } from '@playwright/test'
import { Pool } from 'pg'
import { token } from '../playwright.config'

/** Поле выбора «Пика»: кнопка открывает лист, в нём пункт по значению или по тексту. */
async function choose(target: Locator, option: string | { label: string }) {
  await target.click()
  const list = target.page().getByRole('listbox').last()
  await (typeof option === 'string' ? list.locator(`[data-value="${option}"]`) : list.getByRole('option', { name: option.label, exact: true })).click()
  await expect(list).toHaveCount(0)
}


/** Номера станции дают только из чата обедов; в тестах администратору ставим свой номер напрямую. */
async function giveNumber(id: string, number: number) {
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  await db.query('UPDATE members SET station_number=NULL WHERE station_number=$1', [number])
  await db.query('UPDATE members SET station_number=$2 WHERE id=$1', [id, number])
  await db.end()
}

const pin = '4321'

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

test('станция поста: привязка по коду, почасовой ввод без Telegram и отключение', async ({ browser, request }) => {
  expect((await request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const counterName = `Корыта ${randomUUID().slice(0, 6)}`
  const counter = await request.post('/api/counters', { data: { name: counterName, target: null, mode: 'piece', zoneId: 'blanks' } })
  expect(counter.ok(), await counter.text()).toBeTruthy()
  // По умолчанию станции выключены: ничего не создать и не привязать.
  expect((await (await request.get('/api/stations')).json()).enabled).toBe(false)
  expect((await request.post('/api/stations', { data: { name: 'ПК', zoneId: null } })).status()).toBe(403)
  expect((await request.post('/api/station/pair', { data: { code: 'ABCD2345' } })).status()).toBe(404)
  expect((await request.patch('/api/stations/feature', { data: { enabled: true } })).ok()).toBeTruthy()
  const created = await request.post('/api/stations', { data: { name: 'ПК в чистой зоне', zoneId: 'blanks' } })
  expect(created.status(), await created.text()).toBe(201)
  const { id: stationId } = await created.json()
  const pairing = await (await request.post(`/api/stations/${stationId}/code`, { data: {} })).json()
  expect(pairing.code).toMatch(/^[A-Z2-9]{8}$/)

  const station = await browser.newContext()
  const page = await station.newPage()
  expect((await station.request.get('/api/station')).status()).toBe(401)
  await page.goto(`/station?code=${pairing.code}`)
  await expect(page.getByText('Станция: ПК в чистой зоне')).toBeVisible()
  await expect(page).toHaveURL(/\/station$/)
  // Станция не даёт доступа к остальному приложению.
  expect((await station.request.get('/api/bootstrap')).status()).toBe(401)

  // Автономеров больше нет: без номера из чата обедов у человека номера нет.
  expect((await (await request.get('/api/members')).json()).find((person: { id: string }) => person.id === '900100').station_number).toBeNull()
  await giveNumber('900100', 1099)
  const members = await (await request.get('/api/members')).json()
  const admin = members.find((person: { id: string }) => person.id === '900100')
  expect(admin.station_number).toBe(1099)
  const pins = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  await pins.query('DELETE FROM station_pins WHERE number=1099')
  await pins.end()
  await page.getByLabel('Ваш номер').fill('9999999')
  await expect(page.getByText('Номер 9999999 здесь впервые')).toBeVisible()
  await page.getByLabel('Ваш номер').fill(String(admin.station_number))
  await expect(page.getByRole('button', { name: 'Не я' })).toBeVisible()
  // Пина у номера ещё нет: первый ввод задаёт его, дальше номер работает только с ним.
  await page.getByLabel('Придумайте пин').fill(pin)
  await expect(page.getByLabel('Пин', { exact: true })).toBeDisabled()
  await page.getByRole('radio', { name: counterName }).click()
  await page.getByLabel('Годных').fill('120')
  await page.getByLabel('Брак').fill('2')
  await page.getByLabel('Причина, если час просел (необязательно)').fill('стоял пресс 40 мин')
  await page.getByLabel('Брак').press('Enter')
  await expect(page.getByRole('status')).toContainText(`Записано: Тест · ${counterName}`)
  const recent = page.getByRole('region', { name: 'Последние записи' })
  await expect(recent).toContainText('120 шт. · брак 2')
  await expect(recent).toContainText('стоял пресс 40 мин')
  // Номер помнится: следующая запись без повторного ввода номера.
  await expect(page.getByLabel('Ваш номер')).toHaveValue(String(admin.station_number))
  // «Не я»: следующему нужен свой пин, чужой номер с неверным пином не пускает.
  await page.getByRole('button', { name: 'Не я' }).click()
  await page.getByLabel('Ваш номер').fill(String(admin.station_number))
  await page.getByLabel('Пин', { exact: true }).fill('0000')
  await expect(page.locator('.station-error')).toContainText('Пин не подошёл')
  await page.getByLabel('Пин', { exact: true }).fill(pin)
  await expect(page.getByLabel('Пин', { exact: true })).toBeDisabled()

  await page.getByRole('tab', { name: 'Таблица за сегодня' }).click()
  const table = page.getByRole('region', { name: 'Таблица' })
  await expect(table.getByRole('columnheader', { name: counterName })).toBeVisible()
  await expect(table).toContainText('120 · брак 2')
  await table.getByRole('tab', { name: counterName }).click()
  await expect(table).toContainText(`(${admin.station_number})`)
  await page.getByRole('tab', { name: 'Ввод' }).click()

  const report = await (await request.get('/api/stations')).json()
  expect(report.entries.some((entry: { counterName: string; good: number; note: string; memberNumber: number }) =>
    entry.counterName === counterName && entry.good === 120 && entry.note === 'стоял пресс 40 мин' && entry.memberNumber === admin.station_number)).toBeTruthy()

  // Новый счётчик прямо со станции: по номеру сотрудника, сразу в позицию станции.
  const fresh = `Рамка ${randomUUID().slice(0, 6)}`
  await page.getByRole('button', { name: '+ Новый счётчик' }).click()
  await page.getByLabel('Название нового счётчика').fill(fresh)
  await page.getByRole('button', { name: 'Создать' }).click()
  await expect(page.getByRole('status')).toContainText(`Новый счётчик «${fresh}» открыт`)
  await expect(page.getByRole('radio', { name: fresh })).toHaveAttribute('aria-checked', 'true')
  // Станция видит только счётчики своей позиции, значит новый лёг в «blanks».
  expect((await (await station.request.get('/api/station')).json()).counters.some((item: { name: string }) => item.name === fresh)).toBeTruthy()
  expect((await station.request.post('/api/station/counters', { data: { number: admin.station_number, pin, name: fresh.toUpperCase() } })).status()).toBe(409)
  expect((await station.request.post('/api/station/counters', { data: { number: 9999999, pin, name: 'Чужой' } })).status()).toBe(400)
  expect((await browser.newContext().then(other => other.request.post('/api/station/counters', { data: { number: admin.station_number, pin, name: 'Без станции' } }))).status()).toBe(401)

  // Станция «весь цех» спрашивает место сотрудника.
  const wide = await (await request.post('/api/stations', { data: { name: 'ПК мастера', zoneId: null } })).json()
  const wideCode = (await (await request.post(`/api/stations/${wide.id}/code`, { data: {} })).json()).code
  const widePage = await (await browser.newContext()).newPage()
  await widePage.goto(`/station?code=${wideCode}`)
  await widePage.getByLabel('Ваш номер').fill(String(admin.station_number))
  await expect(widePage.getByRole('button', { name: 'Не я' })).toBeVisible()
  await widePage.getByLabel('Пин', { exact: true }).fill(pin)
  await expect(widePage.getByLabel('Пин', { exact: true })).toBeDisabled()
  await widePage.getByRole('button', { name: '+ Новый счётчик' }).click()
  await widePage.getByLabel('Название нового счётчика').fill(`${fresh} БК`)
  await widePage.getByRole('button', { name: 'Создать' }).click()
  await expect(widePage.locator('.station-error')).toContainText('Выберите место')
  await choose(widePage.getByLabel('Где вы работаете'), { label: 'Большой конвейер' })
  await widePage.getByRole('button', { name: 'Создать' }).click()
  await expect(widePage.getByRole('status')).toContainText(`Новый счётчик «${fresh} БК» открыт`)
  const wideBoard = await (await widePage.context().request.get('/api/station')).json()
  expect(wideBoard.counters.find((item: { name: string }) => item.name === `${fresh} БК`).zoneId).toBe('big')
  await widePage.context().close()
  expect((await request.delete(`/api/stations/${wide.id}`, { data: {} })).ok()).toBeTruthy()

  // Код одноразовый, а будущие часы не принимаются.
  expect((await browser.newContext().then(other => other.request.post('/api/station/pair', { data: { code: pairing.code } }))).status()).toBe(400)
  const board = await (await station.request.get('/api/station')).json()
  const future = await station.request.post('/api/station/entries', {
    data: { id: randomUUID(), number: admin.station_number, counterId: board.counters.find((item: { name: string; id: string }) => item.name === counterName).id, hourStart: Date.now() + 3 * 60 * 60 * 1000, good: 5, defects: 0, note: '', pin },
  })
  expect(future.status()).toBe(400)

  // Номер и пин ещё помнятся: удалить свою запись можно без повторного ввода.
  await expect(page.getByLabel('Ваш номер')).toHaveValue(String(admin.station_number))
  await recent.getByRole('button', { name: 'Удалить' }).click()
  await expect(recent).not.toContainText('120 шт.')

  // Выключение сразу закрывает станцию, повторное включение возвращает её.
  expect((await request.patch('/api/stations/feature', { data: { enabled: false } })).ok()).toBeTruthy()
  expect((await station.request.get('/api/station')).status()).toBe(404)
  expect((await request.patch('/api/stations/feature', { data: { enabled: true } })).ok()).toBeTruthy()
  expect((await station.request.get('/api/station')).ok()).toBeTruthy()

  expect((await request.delete(`/api/stations/${stationId}`, { data: {} })).ok()).toBeTruthy()
  expect((await station.request.get('/api/station')).status()).toBe(401)
  await station.close()
})

test('таблица станций по ссылке: открывает администратор, без имён, закрывается сразу', async ({ browser, request }) => {
  expect((await request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  const counterName = `Рамки ${randomUUID().slice(0, 6)}`
  expect((await request.post('/api/counters', { data: { name: counterName, target: null, mode: 'piece', zoneId: 'blanks' } })).ok()).toBeTruthy()
  expect((await request.patch('/api/stations/feature', { data: { enabled: true } })).ok()).toBeTruthy()
  const { id: stationId } = await (await request.post('/api/stations', { data: { name: 'ПК для ссылки', zoneId: 'blanks' } })).json()
  const { code } = await (await request.post(`/api/stations/${stationId}/code`, { data: {} })).json()
  const station = await browser.newContext()
  expect((await station.request.post('/api/station/pair', { data: { code } })).ok()).toBeTruthy()
  await giveNumber('900100', 1099)
  const members = await (await request.get('/api/members')).json()
  const admin = members.find((person: { id: string }) => person.id === '900100')
  const counter = (await (await station.request.get('/api/station')).json()).counters.find((item: { name: string }) => item.name === counterName)
  expect((await station.request.post('/api/station/pin', { data: { number: admin.station_number, pin } })).ok()).toBeTruthy()
  const saved = await station.request.post('/api/station/entries', {
    data: { id: randomUUID(), number: admin.station_number, pin, counterId: counter.id, hourStart: Date.now(), good: 64, defects: 3, note: 'меняли оснастку' },
  })
  expect(saved.status(), await saved.text()).toBe(201)

  // Запись станции — тот же выпуск в мини-приложении: сводка счётчика и «Цех» по позиции.
  const from = new Date(Date.now() - 2 * 3_600_000).toISOString(), to = new Date(Date.now() + 60_000).toISOString()
  const summary = await (await request.get(`/api/summary?counter=${counter.id}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).json()
  expect(summary.good).toBe(64)
  expect(summary.defects).toBe(3)
  const workshop = await (await request.get(`/api/summary/workshop?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).json()
  expect(workshop.counters.find((item: { id: string }) => item.id === counter.id)).toMatchObject({ good: 64, defects: 3 })
  expect(workshop.makers.filter((item: { counterId: string }) => item.counterId === counter.id))
    .toEqual([{ counterId: counter.id, name: admin.name, number: 1099, station: true, good: 64, defects: 3 }])
  const blanks = workshop.zones.find((zone: { id: string }) => zone.id === 'blanks')
  expect(blanks.station).toBe(true)
  expect(blanks.stationAt).toBeTruthy()
  expect(blanks.good).toBeGreaterThanOrEqual(64)

  // Пока администратор не открыл доступ, ссылки нет.
  await request.delete('/api/stations/board', { data: {} })
  expect((await (await request.get('/api/stations/board')).json()).link).toBeNull()
  const { link } = await (await request.post('/api/stations/board', { data: {} })).json()
  expect(link.token).toMatch(/^[A-Za-z0-9_-]{24}$/)

  const guest = await browser.newContext()
  const page = await guest.newPage()
  await page.goto(`/board/${link.token}`)
  const sheet = page.getByRole('region', { name: /Почасовая выработка/ })
  await expect(sheet.getByRole('columnheader', { name: new RegExp(counterName) })).toContainText('брак 3')
  await expect(sheet).toContainText('64')
  await expect(sheet).toContainText('меняли оснастку')
  await expect(page.getByText('Тест')).toHaveCount(0)
  await expect(page.getByText(String(admin.station_number))).toHaveCount(0)
  const payload = JSON.stringify(await (await guest.request.get(`/api/board/${link.token}`)).json())
  expect(payload).not.toContain('Тест')
  expect(payload).not.toContain(String(admin.station_number))
  // Ссылка даёт только чтение: ни приложения, ни ввода станции.
  expect((await guest.request.get('/api/bootstrap')).status()).toBe(401)
  expect((await guest.request.get('/api/station')).status()).toBe(401)
  expect((await guest.request.get('/api/stations/board')).status()).toBe(401)

  // Прошлый день открывается, будущий — нет: показывается сегодня.
  await page.getByRole('button', { name: 'Предыдущий день' }).click()
  await expect(page.getByText('В этот день ничего не вносили')).toBeVisible()
  await page.getByRole('button', { name: 'К сегодня' }).click()
  await expect(sheet).toContainText('меняли оснастку')

  // Выключенные станции закрывают и таблицу по ссылке.
  expect((await request.patch('/api/stations/feature', { data: { enabled: false } })).ok()).toBeTruthy()
  expect((await guest.request.get(`/api/board/${link.token}`)).status()).toBe(404)
  expect((await request.patch('/api/stations/feature', { data: { enabled: true } })).ok()).toBeTruthy()
  expect((await guest.request.get(`/api/board/${link.token}`)).ok()).toBeTruthy()

  // Новая ссылка отключает прежнюю, «Закрыть доступ» — все.
  const { link: renewed } = await (await request.post('/api/stations/board', { data: {} })).json()
  expect((await guest.request.get(`/api/board/${link.token}`)).status()).toBe(404)
  expect((await guest.request.get(`/api/board/${renewed.token}`)).ok()).toBeTruthy()
  expect((await request.delete('/api/stations/board', { data: {} })).ok()).toBeTruthy()
  expect((await guest.request.get(`/api/board/${renewed.token}`)).status()).toBe(404)
  await page.goto(`/board/${renewed.token}`)
  await expect(page.getByRole('heading', { name: 'Ссылка не работает' })).toBeVisible()
  await guest.close()
  await station.close()
})

test('номера с обедов: чат обедов как есть, сверка и сохранение номеров', async ({ browser, request }) => {
  expect((await request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  expect((await request.patch('/api/stations/feature', { data: { enabled: true } })).ok()).toBeTruthy()
  for (const [id, name] of [[900771, 'Номеркин Олег'], [900772, 'Обедова Анна'], [900773, 'Ваня Т']] as const) {
    const invite = await (await request.post('/api/invites', { data: { role: 'operator' } })).json()
    const person = await browser.newContext()
    const start = new URL(invite.url).searchParams.get('startapp')!
    const values = new URLSearchParams(telegram(id))
    values.delete('hash')
    values.set('start_param', start)
    values.sort()
    const secret = createHmac('sha256', 'WebAppData').update(token).digest()
    values.set('hash', createHmac('sha256', secret).update([...values].map(([key, value]) => `${key}=${value}`).join('\n')).digest('hex'))
    expect((await person.request.post('/api/auth', { data: { initData: values.toString() } })).ok()).toBeTruthy()
    expect((await person.request.post('/api/join', { data: { name, job: 'Смена 1' } })).ok()).toBeTruthy()
    await person.close()
  }
  const chat = [
    'Олег:', 'Номеркин (4242) котлета полтавская Х2, гречка - 390руб.', 'Кола 0,5 2шт', '44+',
    'Анна:', 'Обедова 4243', 'Пирожок с зеленью и яйцом (330)', '530р',
    'Кто-то:', 'Отсутствующий (4244): плов', '98. Неизвестная. Соте из овощей',
  ].join('\n')
  // «Только наши» (1000–1099): двузначные номера соседних отделов не берутся.
  const ours = await (await request.post('/api/stations/numbers', { data: { text: chat + '\nНомеркин (42)', onlyOurs: true } })).json()
  expect(ours.matched).toEqual([])
  expect(ours.skipped).toBe(5)
  // Без фильтра у фамилии с двумя номерами берётся свой, 10xx: спора нет.
  const preferred = await (await request.post('/api/stations/numbers', { data: { text: chat.replace('Номеркин (4242)', 'Номеркин (1042)') + '\nНомеркин (42)' } })).json()
  expect(preferred.matched.find((item: { name: string }) => item.name === 'Номеркин Олег').number).toBe(1042)
  expect(preferred.invalid).toEqual([])
  // Номер первым тоже читается: «4243: Обедова Анна», «4242 Номеркин». Количество еды («2 Котлеты») — нет.
  const reversed = await (await request.post('/api/stations/numbers', { data: { text: '4243: Обедова Анна\n4242 Номеркин\n2 Котлеты' } })).json()
  expect(reversed.matched.map((item: { name: string; number: number }) => [item.name, item.number]).sort())
    .toEqual([['Номеркин Олег', 4242], ['Обедова Анна', 4243]])
  expect(reversed.missing).toEqual([])
  const check = await (await request.post('/api/stations/numbers', { data: { text: chat } })).json()
  expect(check.applied).toBe(false)
  expect(check.matched.map((item: { name: string; number: number }) => [item.name, item.number]).sort())
    .toEqual([['Номеркин Олег', 4242], ['Обедова Анна', 4243]])
  expect(check.missing).toEqual(['Отсутствующий — 4244', 'Неизвестная — 98'])
  expect(check.unlisted.some((person: { name: string }) => person.name === 'Номеркин Олег')).toBe(false)

  // Сохранение ставит номера с обедов, номера остаются уникальными.
  const saved = await (await request.post('/api/stations/numbers', { data: { text: chat, apply: true } })).json()
  expect(saved.applied).toBe(true)
  const members = await (await request.get('/api/members')).json()
  expect(members.find((person: { name: string }) => person.name === 'Номеркин Олег').station_number).toBe(4242)
  expect(members.find((person: { name: string }) => person.name === 'Обедова Анна').station_number).toBe(4243)
  const numbers = members.map((person: { station_number: number | null }) => person.station_number).filter((value: number | null) => value !== null)
  expect(new Set(numbers).size).toBe(numbers.length)

  // Людей без «Пика» (нет Telegram) станция узнаёт по номеру из того же списка обедов.
  expect(saved.numbers).toBe(4)
  const stationId = (await (await request.post('/api/stations', { data: { name: 'ПК обедов', zoneId: 'blanks' } })).json()).id
  const code = (await (await request.post(`/api/stations/${stationId}/code`, { data: {} })).json()).code
  const station = await browser.newContext()
  expect((await station.request.post('/api/station/pair', { data: { code } })).ok()).toBeTruthy()
  expect(await (await station.request.get('/api/station/people/4244')).json()).toEqual({ name: 'Отсутствующий', pin: false })
  expect(await (await station.request.get('/api/station/people/4242')).json()).toEqual({ name: 'Номеркин Олег', pin: false })
  expect(await (await station.request.post('/api/station/pin', { data: { number: 4244, pin } })).json()).toEqual({ set: true })
  expect(await (await station.request.post('/api/station/pin', { data: { number: 4242, pin: '2222' } })).json()).toEqual({ set: true })
  const counterName = `Обеденный ${randomUUID().slice(0, 6)}`
  const made = await station.request.post('/api/station/counters', { data: { number: 4244, pin, name: counterName } })
  expect(made.status(), await made.text()).toBe(201)
  const counterId = (await made.json()).counter.id
  const entryId = randomUUID()
  const entry = await station.request.post('/api/station/entries', { data: {
    id: entryId, number: 4244, pin, counterId, hourStart: Date.now() - 3_600_000, good: 7, defects: 0, note: '' } })
  expect(entry.status(), await entry.text()).toBe(201)
  expect((await entry.json()).entries.find((item: { id: string }) => item.id === entryId))
    .toMatchObject({ memberName: 'Отсутствующий', memberNumber: 4244 })
  // «Цех» подписывает, кто сделал изделие, и для человека без Telegram — по фамилии с записи станции.
  const dayFrom = new Date(Date.now() - 86_400_000).toISOString(), dayTo = new Date(Date.now() + 60_000).toISOString()
  const shop = await (await request.get(`/api/summary/workshop?from=${encodeURIComponent(dayFrom)}&to=${encodeURIComponent(dayTo)}`)).json()
  expect(shop.makers.filter((item: { counterId: string }) => item.counterId === counterId))
    .toEqual([{ counterId, name: 'Отсутствующий', number: 4244, station: true, good: 7, defects: 0 }])
  expect((await station.request.delete(`/api/station/entries/${entryId}`, { data: { number: 4242, pin: '2222' } })).status()).toBe(409)
  expect((await station.request.delete(`/api/station/entries/${entryId}`, { data: { number: 4244, pin: '2222' } })).status()).toBe(403)
  expect((await station.request.delete(`/api/station/entries/${entryId}`, { data: { number: 4244, pin } })).ok()).toBeTruthy()
  await station.close()

  // Зашёл под именем из Telegram без фамилии: администратор выбирает его вручную у строки обедов.
  expect(saved.pending).toEqual([{ line: 'Отсутствующий — 4244', number: 4244 }, { line: 'Неизвестная — 98', number: 98 }])
  const vanya = saved.unlisted.find((person: { name: string }) => person.name === 'Ваня Т')
  expect(vanya?.id).toBeTruthy()
  const picked = await (await request.post('/api/stations/numbers', { data: { text: chat, apply: true, manual: [{ number: 4244, memberId: vanya.id }] } })).json()
  expect(picked.matched.find((item: { number: number }) => item.number === 4244)?.name).toBe('Ваня Т')
  expect(picked.missing).toEqual(['Неизвестная — 98'])
  // В следующий раз узнаётся по своему номеру, без ручного выбора.
  const again = await (await request.post('/api/stations/numbers', { data: { text: chat } })).json()
  expect(again.matched.find((item: { number: number }) => item.number === 4244)?.name).toBe('Ваня Т')

  // Чат, скопированный из Telegram: заголовки «Имя, [дата время]», голый номер с блюдом, заказ за коллегу,
  // блюдо с большой буквы, разные разделители, инициалы и отчество, номер пункта списка.
  const telegramChat = [
    'Пробов Иван, [07.12.2026 9:15]', '1061 плов', 'Пробов Иван, [07.12.2026 9:16]', '1061 Плов с курицей',
    'Соседов Пётр, [07.12.2026 9:20]', '1062 суп, компот 250р', '1063 Заказов борщ',
    '[07.12.2026 10:01] Экспортова Мария: 1064 гречка',
    'Дефисов - 1065', 'Двоеточиев: 1066', 'Инициалов И.С. 1067', 'Отчествов Пётр Ильич 1068', '1. Пунктов 1069', 'гречка 2', '2 Котлеты',
  ].join('\n')
  const parsed = await (await request.post('/api/stations/numbers', { data: { text: telegramChat, onlyOurs: true } })).json()
  expect(parsed.invalid).toEqual([])
  expect(parsed.missing.slice().sort()).toEqual(['Пробов Иван — 1061', 'Соседов Пётр — 1062', 'Заказов — 1063', 'Экспортова Мария — 1064',
    'Дефисов — 1065', 'Двоеточиев — 1066', 'Инициалов — 1067', 'Отчествов Пётр — 1068', 'Пунктов — 1069'].sort())

  // У номера два имени: побеждает то, что чаще; поровну — на проверку, номер не угадывается.
  const disputed = await (await request.post('/api/stations/numbers', { data: { text: 'Частов 1070\nЧастов (1070)\nРедков 1070\nПервый 1071\nВторой 1071', onlyOurs: true } })).json()
  expect(disputed.missing).toEqual(['Частов — 1070'])
  expect(disputed.invalid).toEqual(['1071: Первый или Второй'])

})

test('номер с обедов на станции: первый ввод запоминает фамилию, список номеров у администратора', async ({ browser, request }) => {
  expect((await request.post('/api/auth', { data: { initData: telegram(900100) } })).ok()).toBeTruthy()
  expect((await request.patch('/api/stations/feature', { data: { enabled: true } })).ok()).toBeTruthy()
  const counterName = `Первый ввод ${randomUUID().slice(0, 6)}`
  expect((await request.post('/api/counters', { data: { name: counterName, target: null, mode: 'piece', zoneId: 'blanks' } })).ok()).toBeTruthy()
  const { id: stationId } = await (await request.post('/api/stations', { data: { name: 'ПК первого ввода', zoneId: 'blanks' } })).json()
  const { code } = await (await request.post(`/api/stations/${stationId}/code`, { data: {} })).json()
  const station = await browser.newContext()
  const page = await station.newPage()
  await page.goto(`/station?code=${code}`)

  // Незнакомый номер: станция спрашивает фамилию один раз и сразу пускает к записи.
  await page.getByLabel('Ваш номер').fill('1077')
  await page.getByRole('radio', { name: counterName }).click()
  await page.getByLabel('Годных').fill('5')
  await page.getByLabel('Брак').press('Enter')
  await expect(page.getByText('Номер ещё не знаком станции: впишите фамилию')).toBeVisible()
  await page.getByLabel(/Номер 1077 здесь впервые/).fill('Первовводов Иван')
  await page.getByLabel('Придумайте пин').fill(pin)
  await page.getByRole('button', { name: 'Запомнить' }).click()
  await expect(page.getByText('Первовводов Иван', { exact: true })).toBeVisible()
  await page.getByLabel('Годных').fill('5')
  await page.getByLabel('Брак').press('Enter')
  await expect(page.getByRole('status')).toContainText(`Записано: Первовводов Иван · ${counterName}`)

  // Человек только с обедов (без «Пика») виден по имени: в «Цехе» на позиции и в отчёте «Записи станций».
  const day = new Date(Date.now() - 24 * 3_600_000).toISOString(), until = new Date(Date.now() + 3_600_000).toISOString()
  const shop = await (await request.get(`/api/summary/workshop?from=${encodeURIComponent(day)}&to=${encodeURIComponent(until)}`)).json()
  const blanks = shop.zones.find((zone: { id: string }) => zone.id === 'blanks')
  expect(blanks.stationPeople.find((person: { number: number }) => person.number === 1077)).toMatchObject({
    name: 'Первовводов Иван', good: 5, items: [{ name: counterName, good: 5, defects: 0 }] })
  const entries = await (await request.get('/api/stations/entries')).json()
  expect(entries.entries.some((entry: { counterName: string; memberName: string }) =>
    entry.counterName === counterName && entry.memberName === 'Первовводов Иван')).toBeTruthy()
  expect((await request.get(`/api/stations/entries?day=${entries.today}`)).ok()).toBeTruthy()
  // Занятый номер так не перезаписать.
  expect((await station.request.post('/api/station/people', { data: { number: 1077, name: 'Чужой Человек', pin: '0000' } })).status()).toBe(409)

  // Администратор видит номер, правит фамилию, добавляет и удаляет номера.
  let list = await (await request.get('/api/stations/people')).json()
  expect(list.find((item: { number: number }) => item.number === 1077)).toMatchObject({ name: 'Первовводов Иван', source: 'station', inPik: false })
  list = await (await request.post('/api/stations/people', { data: { number: 1077, name: 'Первовводов Иван Петрович' } })).json()
  expect(list.find((item: { number: number }) => item.number === 1077)).toMatchObject({ name: 'Первовводов Иван Петрович', source: 'admin' })
  expect((await station.request.get('/api/station/people/1077')).ok()).toBeTruthy()

  // Пин не перебрать: пять ошибок закрывают номер, верный пин тоже не пускает до сброса.
  for (let attempt = 1; attempt <= 5; attempt++) {
    expect((await station.request.post('/api/station/pin', { data: { number: 1077, pin: '0000' } })).status()).toBe(attempt < 5 ? 403 : 429)
  }
  expect((await station.request.post('/api/station/pin', { data: { number: 1077, pin } })).status()).toBe(429)
  // Забыл пин — администратор сбрасывает, и человек задаёт новый на станции.
  expect(list.find((item: { number: number }) => item.number === 1077).pin).toBe(true)
  list = await (await request.delete('/api/stations/pins/1077', { data: {} })).json()
  expect(list.find((item: { number: number }) => item.number === 1077).pin).toBe(false)
  expect(await (await station.request.post('/api/station/pin', { data: { number: 1077, pin: '5555' } })).json()).toEqual({ set: true })

  // В мини-приложении номер и пин один раз связывают записи станции с Telegram.
  const worker = await browser.newContext()
  const { url } = await (await request.post('/api/invites', { data: { role: 'operator' } })).json()
  expect((await worker.request.post('/api/auth', { data: { initData: telegram(900177, new URL(url).searchParams.get('startapp')!) } })).ok()).toBeTruthy()
  expect((await worker.request.post('/api/join', { data: { name: 'Ваня', job: 'Смена 1' } })).ok()).toBeTruthy()
  expect((await worker.request.post('/api/stations/link', { data: { number: 1077, pin } })).status()).toBe(403)
  const linkPage = await worker.newPage()
  await linkPage.goto('/')
  await linkPage.getByRole('button', { name: 'Открыть мой профиль' }).click()
  await linkPage.getByRole('button', { name: 'Связать номер станции' }).click()
  await linkPage.getByLabel('Номер', { exact: true }).fill('1077')
  await linkPage.getByLabel('Пин', { exact: true }).fill('5555')
  await linkPage.getByRole('button', { name: 'Связать', exact: true }).click()
  await expect(linkPage.getByText('Ваш номер на станции поста')).toBeVisible()
  expect((await (await worker.request.get('/api/profiles/900177')).json()).person.stationNumber).toBe(1077)
  const linked = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  expect((await linked.query(`SELECT count(*)::int AS n FROM station_entries WHERE person_number=1077 AND member_id='900177'`)).rows[0].n).toBe(1)
  await linked.end()
  // Чужой уже связанный номер не забрать даже с верным пином.
  expect((await request.post('/api/stations/link', { data: { number: 1077, pin: '5555' } })).status()).toBe(409)
  await worker.close()

  const removed = await request.delete('/api/stations/people/1077', { data: {} })
  list = await removed.json()
  expect(removed.ok(), JSON.stringify(list)).toBeTruthy()
  expect(list.some((item: { number: number }) => item.number === 1077)).toBe(false)
  expect((await station.request.get('/api/station/people/1077')).status()).toBe(404)
  // Номер сотрудника «Пика» через список вручную не перебить.
  await giveNumber('900100', 1098)
  expect((await request.post('/api/stations/people', { data: { number: 1098, name: 'Кто-то' } })).status()).toBe(409)
  // В Telegram человек подписан без фамилии — станция и «Цех» показывают «Фамилия Имя» из списка обедов.
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
  await db.query(`INSERT INTO station_people (number, name) VALUES (1098, 'Админов Пётр') ON CONFLICT (number) DO UPDATE SET name=EXCLUDED.name`)
  await db.end()
  expect(await (await station.request.get('/api/station/people/1098')).json()).toMatchObject({ name: 'Админов Пётр' })
  await station.close()
})
