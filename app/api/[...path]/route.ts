import type { PoolClient } from 'pg'
import { randomBytes } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { session, sessionToken, setSession, telegramIdentity } from '../../../lib/auth'
import { counterKey, createCounters, fillBatches, joinCounter, once, sameCounter } from '../../../lib/bulk'
import { correctCount, countHistory } from '../../../lib/corrections'
import { countEditPermission, countState, database, HttpError, member, record, recordUnits, transaction, undoTap } from '../../../lib/db'
import { defectSuggestions } from '../../../lib/defect-suggestions'
import { editItemSerial } from '../../../lib/item-serials'
import { createBox, createPallet, listPallets, palletFromBoxes, palletQueue, releaseBox, palletCandidateIds, palletCandidates, palletContents, releasePallet } from '../../../lib/pallets'
import { changeRegister, serialRegister } from '../../../lib/serial-register'
import { editDefect, findDefect, findDefectsBySerial, swapDefectNumbers } from '../../../lib/defects'
import { decideRequest, joinStatus, joinTeam } from '../../../lib/onboarding'
import { reportLateDefect, searchItems, transitionRepair } from '../../../lib/repair'
import { ensureRepairSchema } from '../../../lib/repair-readiness'
import { exportShift, shiftFiles } from '../../../lib/shift-export'
import { profile } from '../../../lib/profiles'
import { deliverWorkshopReport, receivesWorkshop, remindShiftEnds, telegramSend, validWorkshopScheduler } from '../../../lib/workshop-delivery'
import { reportZone, workshopReport } from '../../../lib/workshop'
import { summary } from '../../../lib/summary'
import { addStationCounter, addStationEntry, claimStationNumber, hasPin, linkStationNumber, requirePin, resetPin, dayEntries, listStationNumbers, removeStationNumber, saveStationNumber, createStation, importStationNumbers, issuePairCode, listStations, pairStation, removeStationEntry, revokeStation, setStationsEnabled, stationBoard, stationPerson, stationsEnabled, stationByToken, stationCookie, stationCookieAge, todayEntries } from '../../../lib/stations'
import { boardLink, closeBoard, openBoard, publicBoard } from '../../../lib/station-board'
import { followCounterZone, listZones, moveShift, saveZone } from '../../../lib/zones'
import { alertDefects } from '../../../lib/defect-alerts'
import { attendance, attendanceText, markAttendance } from '../../../lib/attendance'
import { announceRollCall, currentRollCall, markRollCall, myRollCall, recentRollCall, reportRollCalls, rollCallStarted, startRollCall } from '../../../lib/roll-call'
import { answerNudge, myNudge, sendNudges, todayNudges } from '../../../lib/nudges'
import { sendSampleReports } from '../../../lib/sample-reports'
import { extendShift, recordShift, setSchedule, settleShifts, shiftReport, shiftState } from '../../../lib/shifts'
import { manager, repairStatuses, shiftKinds, zoneKinds, type Counter, type Member, type Role } from '../../../lib/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const id = z.uuid()
const text = z.string().trim().min(1).max(80)
const personName = z.string().trim().min(2).max(80).regex(/\p{L}/u, 'Напишите фамилию.')
const pin = z.string().regex(/^\d{4}$/, 'Пин — четыре цифры.')
const pageNumber = z.string().regex(/^[1-9]\d{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n)
const label = z.string().trim().max(80)
const target = z.number().int().min(1).max(1_000_000)
const mode = z.enum(['piece', 'set', 'batch'])
const modeVersion = z.number().int().min(0).max(2_147_483_647)
const quantity = z.number().int().min(0).max(2_147_483_647)
const countValues = z.object({ label, target: target.nullable(), good: quantity, defects: quantity })
const role = z.enum(['admin', 'master', 'operator', 'viewer'])
const todayCutoff = Date.UTC(2020, 0, 1)
const zoneId = z.string().min(1).max(40)
const tapTime = z.number().int().min(todayCutoff).max(8_640_000_000_000_000)
const defectType = z.string().trim().min(1).max(300)
const defectReport = z.object({ subject: text, detail: z.string().trim().min(1).max(300) })
const defectGroups = z.array(defectReport.extend({ quantity: quantity.min(1) })).max(30).optional()
const pieceDefect = defectReport.extend({ more: z.array(defectReport).max(5).optional() })
const repairStatusesKeys = Object.keys(repairStatuses) as Array<keyof typeof repairStatuses>
const serialValue = z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/u)
const action = z.object({
  id, batchId: id, kind: z.enum(['unit', 'defect', 'close']),
  tappedAt: tapTime,
  itemId: id.optional(), serial: serialValue.optional(), modeVersion: modeVersion.optional(), report: pieceDefect.optional(),
  closure: z.object({ good: quantity, defects: quantity, defectType: defectType.optional() })
    .refine(value => value.defects > 0 || !value.defectType).optional(),
}).refine(value => (value.kind === 'defect') === Boolean(value.itemId) && (value.kind === 'defect' || !value.report) && (value.kind === 'close' || !value.closure) && (value.kind !== 'close' || !value.serial))

/**
 * Закрытие смен по расписанию, обед и итог переклички — «ленивые»: их двигает опрос клиентов.
 * Опрос идёт раз в 3 секунды с каждого телефона, а проверять достаточно раз в 15 секунд на экземпляр сервера.
 */
let settledAt = 0
let settling: Promise<void> | undefined
function settle(db: ReturnType<typeof database>) {
  if (Date.now() - settledAt < Number(process.env.PIK_SETTLE_EVERY_MS ?? 15_000)) return settling ?? Promise.resolve()
  settledAt = Date.now()
  // Каждая часть отдельно и без падения запроса: сбой Telegram или одной смены не должен ломать опрос у человека.
  const run = (label: string, work: () => Promise<unknown>) => work().catch(error => console.error('Pik settle', label, error))
  return settling = (async () => {
    await run('shifts', () => settleShifts(db))
    await run('roll-call', () => reportRollCalls(db))
    await run('defects', () => alertDefects(db))
  })().finally(() => { settling = undefined })
}

async function knownZone(db: PoolClient, zone: string) {
  if (!(await db.query('SELECT 1 FROM zones WHERE id=$1 AND NOT archived', [zone])).rowCount) throw new HttpError(400, 'Такой позиции нет.')
}

/** required 'admin' — администратор или мастер; 'access' — только администратор (люди, роли, приглашения, заявки). */
function allow(user: Member | undefined, required?: Role | 'access') {
  if (!user?.active) throw new HttpError(403, 'Доступ к команде закрыт.')
  if (!required || user.role === 'admin' || user.role === required) return user
  if (user.role === 'master' && required !== 'access') return user
  throw new HttpError(403, required === 'access' ? 'Доступом к команде управляет администратор.' : 'Недостаточно прав.')
}

function telegramBotUsername() {
  const username = process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/, '')
  return username && /^[A-Za-z0-9_]+$/.test(username) ? username : undefined
}

function telegramSignInRequired() {
  const bot = telegramBotUsername()
  return json({
    error: 'Откройте «Пик» из чата с ботом в Telegram под своим рабочим аккаунтом.',
    telegramAppUrl: bot ? `https://t.me/${bot}?startapp` : undefined,
  }, 401)
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function body(request: NextRequest) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    throw new HttpError(415, 'Ожидаются данные JSON.')
  }
  try { return await request.json() } catch { throw new HttpError(400, 'Некорректные данные запроса.') }
}

type Context = { params: Promise<{ path: string[] }> }

async function handle(request: NextRequest, context: Context) {
  const { path } = await context.params
  const route = path.join('/')
  const method = request.method
  try {
    if (route === 'health' && method === 'GET') {
      await ensureRepairSchema()
      await database().query(`
        SELECT 1 FROM members, defect_workflow, defect_accounting_exclusions, defect_list_ranges, defect_list_positions, item_serial_edits, defect_position_serials, pallets, pallet_items WHERE false
      `)
      return json({ status: 'ok' })
    }

    if (route === 'workshop/deliver' && method === 'POST') {
      if (!await validWorkshopScheduler(request.headers.get('authorization'))) throw new HttpError(401, 'Недействительный запрос расписания.')
      await settleShifts(database())
      const reminders = await remindShiftEnds(database())
      return json({ ...await deliverWorkshopReport(database()), reminders })
    }

    if (route === 'auth' && method === 'POST') {
      const { initData } = z.object({ initData: z.string().min(1).max(8192) }).parse(await body(request))
      let identity = telegramIdentity(initData)
      if (!identity) {
        // Данные запуска старше суток, но человек уже вошёл с этого устройства под тем же аккаунтом: продлеваем вход.
        const current = session(request)
        const stale = current && telegramIdentity(initData, Number.POSITIVE_INFINITY)
        if (!stale || stale.id !== current.id) return telegramSignInRequired()
        identity = stale
      }
      if (identity.id === process.env.PIK_ADMIN_TELEGRAM_ID) {
        await database().query(`INSERT INTO members (id,name,job,role) VALUES ($1,$2,'Администратор','admin')
          ON CONFLICT (id) DO NOTHING`, [identity.id, identity.name])
      }
      const response = json({ name: identity.name, token: sessionToken(identity) })
      setSession(response, identity)
      return response
    }

    // Станция поста: общий компьютер без Telegram. Свой ключ в cookie, доступ только к почасовому вводу.
    if ((route === 'station/pair' || path[0] === 'station') && !await stationsEnabled(database())) {
      throw new HttpError(404, 'Станции постов выключены.')
    }
    if (route === 'station/pair' && method === 'POST') {
      const { code } = z.object({ code: z.string().trim().min(1).max(20) }).parse(await body(request))
      const token = await transaction(client => pairStation(client, code))
      const response = json({ ok: true })
      response.cookies.set(stationCookie, token, {
        httpOnly: true, path: '/', maxAge: stationCookieAge, sameSite: 'lax', secure: process.env.PIK_LOCAL_HTTP !== '1',
      })
      return response
    }

    // Таблица станций по ссылке: только чтение, открывает администратор.
    if (path[0] === 'board' && path.length === 2 && method === 'GET') {
      if (!await stationsEnabled(database())) throw new HttpError(404, 'Ссылка на таблицу отключена или устарела. Попросите у администратора новую.')
      return json(await publicBoard(database(), path[1], request.nextUrl.searchParams.get('day')))
    }

    if (path[0] === 'station') {
      const station = await stationByToken(database(), request.cookies.get(stationCookie)?.value)
      if (!station) throw new HttpError(401, 'Этот компьютер не привязан к станции. Введите код привязки от администратора.')
      if (route === 'station' && method === 'GET') return json(await stationBoard(database(), station))
      if (route === 'station/entries' && method === 'POST') {
        const input = z.object({
          id, number: z.number().int().min(1).max(9_999_999), counterId: id, hourStart: tapTime,
          good: z.number().int().min(0).max(100_000), defects: z.number().int().min(0).max(100_000),
          note: z.string().trim().max(200).default(''), pin,
        }).refine(value => value.good + value.defects > 0 || value.note !== '', { message: 'Укажите количество или причину.' })
          .parse(await body(request))
        await requirePin(input.number, input.pin)
        const person = await transaction(client => addStationEntry(client, station, input))
        return json({ ...await stationBoard(database(), station), person: person.name }, 201)
      }
      if (route === 'station/counters' && method === 'POST') {
        const input = z.object({ number: z.number().int().min(1).max(9_999_999), name: text, zoneId: z.string().min(1).max(60).nullish(), pin }).parse(await body(request))
        await requirePin(input.number, input.pin)
        const counter = await transaction(client => addStationCounter(client, station, input))
        return json({ ...await stationBoard(database(), station), counter }, 201)
      }
      if (path[1] === 'people' && path.length === 3 && method === 'GET') {
        const number = z.coerce.number().int().min(1).max(9_999_999).parse(path[2])
        const person = await stationPerson(database(), number)
        if (!person) throw new HttpError(404, 'Номер не найден.')
        return json({ name: person.name, pin: await hasPin(database(), number) })
      }
      if (route === 'station/people' && method === 'POST') {
        const input = z.object({ number: z.number().int().min(1).max(9_999_999), name: personName, pin }).parse(await body(request))
        return json(await transaction(client => claimStationNumber(client, input)), 201)
      }
      // Пин проверяется сразу после ввода, чтобы человек узнал об ошибке до записи. Пина ещё нет — введённый становится пином.
      if (route === 'station/pin' && method === 'POST') {
        const input = z.object({ number: z.number().int().min(1).max(9_999_999), pin }).parse(await body(request))
        if (!await stationPerson(database(), input.number)) throw new HttpError(404, 'Номер не найден.')
        return json(await requirePin(input.number, input.pin, true))
      }
      if (path[1] === 'entries' && path.length === 3 && method === 'DELETE') {
        const entry = id.parse(path[2])
        const { number, pin: code } = z.object({ number: z.number().int().min(1).max(9_999_999), pin }).parse(await body(request))
        await requirePin(number, code)
        await transaction(client => removeStationEntry(client, station, entry, number))
        return json(await stationBoard(database(), station))
      }
      throw new HttpError(404, 'Неизвестный запрос станции.')
    }

    const identity = session(request)
    if (!identity) {
      if (route === 'bootstrap' && method === 'GET') return telegramSignInRequired()
      throw new HttpError(401, 'Откройте приложение из меню бота в Telegram.')
    }
    // Любое изменение — только с JSON: браузер не отправит его с чужого сайта без предварительной проверки (CORS),
    // а cookie во встроенном Telegram выставлена с SameSite=None. Раньше это держалось на body() в каждом маршруте,
    // и действия без тела (перекличка, «Я на месте») проверку обходили.
    if (method !== 'GET' && !request.headers.get('content-type')?.startsWith('application/json')) {
      throw new HttpError(415, 'Ожидаются данные JSON.')
    }
    const db = database()
    const user = await member(db, identity.id)

    if (route === 'telemetry' && method === 'POST') {
      if (!user?.active) return json({ saved: 0 })
      const input = z.object({
        session: z.string().uuid(),
        events: z.array(z.object({
          name: z.string().min(1).max(60), at: z.number().int(),
          props: z.record(z.string(), z.unknown()).refine(value => JSON.stringify(value).length <= 2000),
        })).max(50),
      }).parse(await body(request))
      const now = Date.now()
      const events = input.events.filter(event => Math.abs(event.at - now) < 2 * 86_400_000)
      if (events.length) await db.query(`INSERT INTO ui_events(member_id, session, name, props, at)
        SELECT (SELECT id FROM members WHERE id=$1), $2, e.name, e.props, to_timestamp(e.at / 1000.0)
        FROM jsonb_to_recordset($3::jsonb) AS e(name text, props jsonb, at bigint)`, [identity.id, input.session, JSON.stringify(events)])
      return json({ saved: events.length })
    }

    if (route === 'bootstrap' && method === 'GET') {
      if (user?.active) {
        const counters = (await db.query('SELECT * FROM counters ORDER BY name, id')).rows
        return json({ user: { ...user, is_owner: user.id === process.env.PIK_ADMIN_TELEGRAM_ID }, counters })
      }
      if (user) throw new HttpError(403, 'Доступ к команде закрыт. Обратитесь к администратору.')
      return json(await joinStatus(db, identity))
    }

    if (route === 'join' && method === 'POST') {
      const input = z.object({ name: text, job: text }).parse(await body(request))
      return json(await transaction(client => joinTeam(client, identity, input)))
    }

    allow(user)
    if (['summary', 'defects', 'items', 'serial-register', 'pallets', 'counters', 'shifts'].includes(path[0])) {
      await ensureRepairSchema()
    }
    if (route === 'join-requests' && method === 'GET') {
      allow(user, 'access')
      // sameAs — уже есть сотрудник с таким именем: скорее всего, второй аккаунт того же человека.
      return json((await db.query(`SELECT r.id,r.name,r.job,r.telegram_name,r.submitted_at,
          (SELECT m.name || ' · ' || m.job FROM members m WHERE m.active AND lower(m.name)=lower(r.name) LIMIT 1) AS "sameAs"
        FROM join_requests r WHERE r.status='pending' ORDER BY r.submitted_at,r.id LIMIT 100`)).rows)
    }

    if (path[0] === 'join-requests' && path.length === 2 && method === 'PATCH') {
      allow(user, 'access')
      const applicant = z.string().regex(/^\d{1,20}$/).parse(path[1])
      const decision = z.discriminatedUnion('decision', [
        z.object({ decision: z.literal('approve'), name: text, job: text, role }),
        z.object({ decision: z.literal('reject') }),
      ]).parse(await body(request))
      return json(await transaction(async client => {
        const editor = allow(await member(client, identity.id, true), 'access')
        return decideRequest(client, editor, applicant, decision)
      }))
    }

    if (path[0] === 'profiles' && path.length === 2 && method === 'GET') {
      const profileId = z.string().regex(/^\d{1,20}$/).parse(path[1])
      const offset = z.coerce.number().int().min(0).max(100000).default(0)
        .parse(request.nextUrl.searchParams.get('offset') ?? undefined)
      return json(await profile(user, profileId, offset, request.nextUrl.searchParams.get('tz') ?? undefined))
    }

    if (route === 'members' && method === 'GET') {
      const statement = manager(user.role) ? `SELECT *, ${countEditPermission} FROM members ORDER BY name, id` :
        'SELECT id, name, job FROM members ORDER BY name, id'
      return json((await db.query(statement)).rows)
    }

    if (route === 'shift' && method === 'GET') {
      allow(user, 'operator')
      await settle(db)
      const [state, rollCall, nudge] = await Promise.all([shiftState(db, identity.id),
        recentRollCall(db).then(active => active ? myRollCall(db, identity.id) : null), myNudge(db, identity.id)])
      return json({ ...state, rollCall, nudge })
    }

    if (route === 'zones' && method === 'GET') {
      allow(user)
      return json(await listZones(db))
    }

    if (path[0] === 'zones' && path.length <= 2 && (method === 'POST' || method === 'PATCH')) {
      const input = z.strictObject({
        code: z.string().trim().min(1).max(6), name: z.string().trim().min(1).max(60),
        kind: z.enum(Object.keys(zoneKinds) as [keyof typeof zoneKinds]), repairZone: zoneId.nullable().default(null),
        palletZone: zoneId.nullable().optional(), boxes: z.boolean().optional(), position: z.number().int().min(0).max(10000).default(0), archived: z.boolean().default(false),
      }).parse(await body(request))
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'admin')
        return saveZone(client, { ...input, id: method === 'PATCH' ? zoneId.parse(path[1]) : undefined })
      }), method === 'POST' ? 201 : 200)
    }

    if (route === 'shift/zone' && method === 'POST') {
      const input = z.object({ zoneId }).parse(await body(request))
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'operator')
        await moveShift(client, identity.id, input.zoneId)
        return shiftState(client, identity.id)
      }))
    }

    if (route === 'shift/extend' && method === 'POST') {
      const { minutes } = z.object({ minutes: z.number().int().min(15).max(240) }).parse(await body(request))
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'operator')
        return extendShift(client, identity.id, minutes)
      }))
    }

    if (route === 'shift/schedule' && method === 'PATCH') {
      allow(user, 'admin')
      const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      const input = z.object({ starts: clock, ends: clock, lunchStarts: clock.optional(), lunchEnds: clock.optional() }).parse(await body(request))
      await setSchedule(db, input.starts, input.ends, input.lunchStarts, input.lunchEnds)
      return json((await shiftState(db, identity.id)).schedule)
    }

    if (route === 'shift/actions' && method === 'POST') {
      const input = z.object({ id, kind: z.enum(shiftKinds), expected: id.nullable(), tappedAt: tapTime, zoneId: zoneId.optional(),
        lunch: z.object({ from: tapTime, to: tapTime }).nullable().optional() }).parse(await body(request))
      return json(await transaction(async client => {
        const operator = allow(await member(client, identity.id, true), 'operator')
        const state = await recordShift(client, operator, input)
        // Начал смену во время переклички — значит, на месте.
        if (input.kind === 'start') await client.query(`INSERT INTO roll_call_marks (roll_call_id, member_id)
          SELECT id, $1 FROM roll_calls WHERE deadline > now() AND started_by <> $1 ON CONFLICT DO NOTHING`, [operator.id])
        return state
      }))
    }

    if (route === 'pallets' && method === 'GET') {
      const { counter, before } = z.object({ counter: id.optional(), before: pageNumber.optional() })
        .parse(Object.fromEntries(request.nextUrl.searchParams))
      return json(await listPallets(db, user, counter, before))
    }
    if (path[0] === 'items' && path.length === 3 && path[2] === 'notes' && method === 'POST') {
      const item = id.parse(path[1])
      const { text } = z.object({ text: z.string().trim().min(1).max(300) }).parse(await body(request))
      return json(await transaction(async client => {
        const author = allow(await member(client, identity.id, true), 'operator')
        const owner = (await client.query<{ actor: string }>("SELECT actor FROM events WHERE id=$1 AND kind='unit'", [item])).rows[0]
        if (!owner) throw new HttpError(404, 'Изделие не найдено.')
        if (!manager(author.role) && owner.actor !== author.id) throw new HttpError(403, 'Замечание к чужому изделию добавляют мастер или администратор.')
        await client.query('INSERT INTO item_notes (item_id, actor, text) VALUES ($1,$2,$3)', [item, author.id, text])
        return (await client.query(`SELECT n.text, m.name AS author, n.created_at AS at FROM item_notes n JOIN members m ON m.id=n.actor
          WHERE n.item_id=$1 ORDER BY n.created_at`, [item])).rows
      }), 201)
    }

    if (route === 'pallets/queue' && method === 'GET') {
      return json(await palletQueue(db))
    }
    if (route === 'boxes' && method === 'POST') {
      const { counter } = z.object({ counter: id }).parse(await body(request))
      return json(await transaction(async client => createBox(client, allow(await member(client, identity.id, true), 'operator'), counter)), 201)
    }
    if (path[0] === 'boxes' && path.length === 2 && method === 'PATCH') {
      const box = id.parse(path[1])
      z.object({ action: z.literal('release') }).parse(await body(request))
      return json(await transaction(async client => releaseBox(client, allow(await member(client, identity.id, true), 'operator'), box)))
    }
    if (route === 'pallets/boxed' && method === 'POST') {
      // Коробки и количество — ровно то, что оператор подтвердил в окне «Палет готов?».
      const { counter, boxes, quantity } = z.object({ counter: id, boxes: z.array(id).min(1).max(500), quantity: z.number().int().min(0) }).parse(await body(request))
      return json(await transaction(async client =>
        palletFromBoxes(client, allow(await member(client, identity.id, true), 'operator'), counter, boxes, quantity)), 201)
    }
    if (route === 'pallets/candidates/ids' && method === 'GET') {
      allow(user, 'operator')
      const { counter, batch } = z.object({ counter: id, batch: z.coerce.number().int().positive().optional() })
        .parse(Object.fromEntries(request.nextUrl.searchParams))
      return json(await palletCandidateIds(db, user, counter, batch))
    }
    if (route === 'pallets/candidates' && method === 'GET') {
      allow(user, 'operator')
      const { counter, before } = z.object({ counter: id, before: pageNumber.optional() })
        .parse(Object.fromEntries(request.nextUrl.searchParams))
      return json(await palletCandidates(db, user, counter, before))
    }
    if (route === 'pallets' && method === 'POST') {
      const { counter, items, expectedNumber } = z.object({ counter: id, expectedNumber: pageNumber.optional(), items: z.array(id).min(1).max(500)
        .refine(items => new Set(items.map(item => item.toLowerCase())).size === items.length) }).parse(await body(request))
      return json(await transaction(async client =>
        createPallet(client, allow(await member(client, identity.id, true), 'operator'), counter, items, expectedNumber)), 201)
    }
    if (path[0] === 'pallets' && path.length === 2 && method === 'GET') {
      return json(await palletContents(db, user, id.parse(path[1])))
    }
    if (path[0] === 'pallets' && path.length === 2 && method === 'PATCH') {
      const pallet = id.parse(path[1])
      z.object({ action: z.literal('release') }).parse(await body(request))
      return json(await transaction(async client =>
        releasePallet(client, allow(await member(client, identity.id, true), 'operator'), pallet)))
    }

    if (route === 'serial-register' && method === 'GET') {
      const input = z.object({
        counter: id.optional(), shift: id.optional(), serial: serialValue.optional(),
        offset: z.coerce.number().int().min(0).max(100_000).default(0),
      }).parse(Object.fromEntries(request.nextUrl.searchParams))
      return json(await serialRegister(db, user, input))
    }

    if (path[0] === 'serial-register' && path.length === 2 && method === 'PATCH') {
      const [kind, key, unit, extra] = path[1].split(':')
      const position = kind === 'tap' && unit === undefined ? { item: id.parse(key) } :
        kind === 'defect' && key && /^\d{1,19}$/.test(key) && BigInt(key) <= 9223372036854775807n &&
        unit && /^\d{1,10}$/.test(unit) && extra === undefined ? { number: key, unit: quantity.parse(Number(unit)) } : null
      if (!position) throw new HttpError(400, 'Неизвестный тип записи.')
      const input = z.discriminatedUnion('action', [
        z.object({ action: z.literal('edit'), expected: serialValue.nullable(), serial: serialValue }),
        z.object({ action: z.literal('remove'), expected: serialValue.nullable(), expectedMode: mode.optional(), status: z.union([z.literal('defect'), z.enum(repairStatusesKeys)]),
          reason: z.string().trim().min(3).max(150) }),
      ]).parse(await body(request))
      return json(await transaction(async client =>
        changeRegister(client, allow(await member(client, identity.id, true), 'operator'), position, input)))
    }

    if (route === 'items' && method === 'GET') {
      const input = z.object({
        serial: serialValue.optional(), counter: id.optional(), item: id.optional(),
        offset: z.coerce.number().int().min(0).max(100_000).default(0),
      }).refine(value => [value.serial, value.counter, value.item].filter(Boolean).length === 1)
        .parse(Object.fromEntries(request.nextUrl.searchParams))
      return json(await searchItems(db,user,input))
    }

    if (path[0] === 'items' && path[2] === 'serial' && path.length === 3 && method === 'PATCH') {
      const item = id.parse(path[1])
      const { expected, serial } = z.object({ expected: serialValue.nullable(), serial: serialValue }).parse(await body(request))
      return json(await transaction(async client =>
        editItemSerial(client, allow(await member(client, identity.id, true), 'operator'), item, expected, serial)))
    }

    if (path[0] === 'items' && path[2] === 'defect' && path.length === 3 && method === 'POST') {
      const item = id.parse(path[1])
      const input = pieceDefect.extend({ id, serial: serialValue.optional() }).parse(await body(request))
      return json(await transaction(async client => reportLateDefect(client,allow(await member(client,identity.id,true),'operator'),item,input)))
    }

    if (path[0] === 'defects' && path[2] === 'workflow' && path.length === 3 && method === 'POST') {
      const input = z.object({ id, revision: quantity, status:z.enum(['repair','good','inspection','scrapped']),
        assignee:z.string().regex(/^\d{1,20}$/).optional(),comment:z.string().trim().max(240).default('') }).parse(await body(request))
      const { status } = input
      if (status === 'inspection' || status === 'scrapped') {
        throw new HttpError(409, 'Открыта старая версия «Пика». Закройте окно целиком и снова откройте приложение из Telegram.')
      }
      return json(await transaction(async client => transitionRepair(client,allow(await member(client,identity.id,true),'operator'),path[1],{ ...input, status })))
    }

    if (path[0] === 'shifts' && path[2] === 'export' && path.length === 3 && method === 'GET') {
      const input = z.object({ file:z.enum(shiftFiles),counter:id.optional() }).parse(Object.fromEntries(request.nextUrl.searchParams))
      return await exportShift(db,id.parse(path[1]),input.file,input.counter)
    }

    if (route === 'defects/swap' && method === 'POST') {
      const code = z.string().trim().min(1).max(110)
      const card = z.object({ code, originalCode: code, revision: quantity })
      const { first, second } = z.object({ first: card, second: card }).parse(await body(request))
      return json(await transaction(async client => {
        const editor = allow(await member(client, identity.id, true), 'admin')
        return swapDefectNumbers(client, editor, first, second)
      }))
    }

    if (route === 'defects' && method === 'GET') {
      const { serial } = z.object({ serial: serialValue }).parse(Object.fromEntries(request.nextUrl.searchParams))
      return json(await findDefectsBySerial(user, serial))
    }

    if (path[0] === 'defects' && path.length === 2) {
      if (method === 'GET') return json(await findDefect(user, path[1]))
      if (method === 'PATCH') {
        const input = defectReport.extend({
          subject: defectReport.shape.subject.nullable(), detail: defectReport.shape.detail.nullable(),
          revision: quantity, code: z.string().trim().min(1).max(110).optional(),
          serial: serialValue.optional(), expectedSerial: serialValue.nullable().optional(),
        }).parse(await body(request))
        return json(await transaction(async client => {
          const editor = allow(await member(client, identity.id, true), 'operator')
          return editDefect(client, editor, path[1], input)
        }))
      }
    }

    if (route === 'roll-call' && method === 'GET') {
      allow(user)
      await reportRollCalls(db)
      return json(manager(user.role) ? await currentRollCall(db) : await myRollCall(db, identity.id))
    }

    if (route === 'roll-call' && method === 'POST') {
      const call = await transaction(async client => startRollCall(client, allow(await member(client, identity.id, true), 'admin')))
      rollCallStarted()
      const sent = await announceRollCall(db, call.id)
      return json({ ...(await currentRollCall(db)), sent }, 201)
    }

    if (route === 'roll-call/mark' && method === 'POST') {
      await transaction(async client => markRollCall(client, allow(await member(client, identity.id, true), 'operator')))
      return json({ ok: true })
    }

    if (route === 'attendance' && method === 'GET') {
      allow(user, 'admin')
      const day = z.iso.date().optional().parse(request.nextUrl.searchParams.get('day') ?? undefined)
      return json(await attendance(db, day))
    }

    if (route === 'attendance' && method === 'PATCH') {
      const input = z.object({ day: z.iso.date(), memberId: z.string().min(1).max(40), present: z.boolean().nullable() }).parse(await body(request))
      await transaction(async client => markAttendance(client, allow(await member(client, identity.id, true), 'admin'), input.day, input.memberId, input.present))
      return json(await attendance(db, input.day))
    }

    if (route === 'attendance/report' && method === 'POST') {
      allow(user, 'admin')
      const { day } = z.object({ day: z.iso.date() }).parse(await body(request))
      const text = attendanceText(day, await attendance(db, day))
      const sent = process.env.TELEGRAM_BOT_TOKEN ? await telegramSend(identity.id, text).catch(() => 'uncertain' as const) : 'uncertain'
      return json({ text, sent: sent === 'sent' })
    }

    if (route === 'workshop/nudges' && method === 'POST') {
      const sender = allow(user, 'admin')
      const input = z.object({
        memberIds: z.array(z.string().regex(/^\d{1,20}$/)).min(1).max(60),
        kind: z.enum(['come', 'shift', 'quiet', 'break', 'custom']), text: z.string().max(300).optional(),
      }).parse(await body(request))
      const sent = await sendNudges(db, sender, input.memberIds, input.kind, input.text)
      return json({ sent, nudges: await todayNudges(db) }, 201)
    }

    if (path[0] === 'nudges' && path.length === 3 && path[2] === 'answer' && method === 'POST') {
      const me = allow(user, 'operator')
      const { answer } = z.object({ answer: z.enum(['ok', 'help']) }).parse(await body(request))
      await answerNudge(db, me, id.parse(path[1]), answer)
      return json({ ok: true })
    }

    // Пример сводок мастера — только самому себе, чтобы посмотреть, как они выглядят.
    if (route === 'workshop/sample' && method === 'POST') {
      const me = allow(user)
      if (me.role === 'operator') throw new HttpError(403, 'Пример сводок доступен мастерам и администраторам.')
      if (!process.env.TELEGRAM_BOT_TOKEN) throw new HttpError(503, 'Бот не настроен.')
      const { sent } = await sendSampleReports(db, me)
      if (!sent) throw new HttpError(409, 'Telegram не принял сообщение. Откройте чат бота и нажмите «Старт».')
      return json({ sent })
    }

    if (route === 'workshop/subscription' && (method === 'GET' || method === 'POST')) {
      if (user.role === 'operator') throw new HttpError(403, 'Рассылку могут подключить мастера и администраторы.')
      if (method === 'POST') {
        const { enabled } = z.object({ enabled: z.boolean() }).parse(await body(request))
        await transaction(async client => {
          if (enabled) {
            await client.query('INSERT INTO workshop_subscribers(member_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id])
            await client.query('DELETE FROM workshop_optouts WHERE member_id=$1', [user.id])
          } else {
            await client.query('DELETE FROM workshop_subscribers WHERE member_id=$1', [user.id])
            await client.query('INSERT INTO workshop_optouts(member_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id])
          }
        })
      }
      const { rows: [subscription] } = await db.query<{ enabled: boolean; lastDelivery: string | null }>(`
        SELECT ${receivesWorkshop('m')} AS enabled,
          (SELECT state FROM workshop_deliveries d WHERE d.member_id=m.id ORDER BY day DESC,hour DESC LIMIT 1) AS "lastDelivery"
        FROM members m WHERE m.id=$1
      `, [user.id])
      return json({ enabled: Boolean(subscription?.enabled), bot: telegramBotUsername(), lastDelivery: subscription?.enabled ? subscription.lastDelivery : undefined })
    }

    if (route === 'summary/workshop' && method === 'GET') {
      if (user.role === 'operator') throw new HttpError(403, 'Сводку цеха могут открыть мастера и администраторы.')
      const input = z.object({
        from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), counter: id.optional(), tz: z.string().max(64).optional(),
      }).parse(Object.fromEntries(request.nextUrl.searchParams))
      const interval = Date.parse(input.to) - Date.parse(input.from)
      if (interval <= 0 || interval > 32 * 86_400_000) throw new HttpError(400, 'Выберите период до 32 дней.')
      const [report, nudges] = await Promise.all([workshopReport(db, { ...input, tz: await reportZone(db, input.tz) }), manager(user.role) ? todayNudges(db) : undefined])
      return json({ ...report, nudges })
    }

    if (route === 'summary' && method === 'GET') {
      const input = z.object({
        counter: id.optional(), defectBatch: id.optional(), actor: z.string().regex(/^\d{1,20}$/).optional(),
        from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(),
        shiftOffset: z.coerce.number().int().min(0).max(100000).default(0),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
        detail: z.enum(['defects', 'corrections']).optional(), repairZone: zoneId.optional(),
        allDefects: z.enum(['1']).optional().transform(value => value === '1'),
      }).parse(Object.fromEntries(request.nextUrl.searchParams))
      await settle(db)
      const [counts, shifts, correctionReport] = await Promise.all([
        summary(input, user),
        shiftReport(db, input, manager(user.role) ? '*' : user.role === 'operator' ? user.id : null),
        input.detail === 'corrections' ? countHistory(db, input) : undefined,
      ])
      return json({ ...counts, shifts, correctionReport })
    }

    if (path[0] === 'counters' && path[2] === 'defect-suggestions' && path.length === 3 && method === 'GET') {
      allow(user, 'operator')
      const query = z.string().trim().max(100).parse(request.nextUrl.searchParams.get('q') ?? '')
      return json(await defectSuggestions(db, id.parse(path[1]), query))
    }

    if (path[0] === 'counters' && path.length === 2 && method === 'GET') {
      return json(await countState(db, id.parse(path[1]), user))
    }

    if (path[0] === 'counters' && path.length === 3 && (path[2] === 'quick-add' || path[2] === 'quick-undo') && method === 'POST') {
      const counter = id.parse(path[1])
      const ids = z.array(id)
        .refine(items => items.length >= 2 && items.length <= 200 &&
          new Set(items.map(item => item.toLowerCase())).size === items.length)
      if (path[2] === 'quick-add') {
        const input = z.object({ ids, batchId: id, tappedAt: tapTime, modeVersion }).parse(await body(request))
        await transaction(async client => {
          const operator = allow(await member(client, identity.id, true), 'operator')
          await recordUnits(client, counter, operator, input)
          await followCounterZone(client, operator.id, counter)
        })
      } else {
        const input = z.object({ ids }).parse(await body(request))
        await transaction(async client => {
          const operator = allow(await member(client, identity.id, true), 'operator')
          for (const id of input.ids.toReversed()) await undoTap(client, counter, operator, id)
        })
      }
      return json(await countState(db, counter, user))
    }

    if (path[0] === 'counters' && path.length === 3 && path[2] === 'actions' && method === 'POST') {
      const counter = id.parse(path[1])
      const input = action.parse(await body(request))
      const defectCode = await transaction(async client => {
        const operator = allow(await member(client, identity.id, true), 'operator')
        const code = await record(client, counter, operator, input)
        // Позиция идёт за изделием и от «+1», и от отметки брака: на тесте люди часто только бракуют.
        if (input.kind !== 'close') await followCounterZone(client, operator.id, counter)
        return code
      })
      return json({ ...await countState(db, counter, user), defectCode })
    }

    if (path[0] === 'counters' && path.length === 3 && path[2] === 'undo' && method === 'POST') {
      const counter = id.parse(path[1])
      const { itemId } = z.object({ itemId: id }).parse(await body(request))
      await transaction(async client => undoTap(client, counter, allow(await member(client, identity.id, true), 'operator'), itemId))
      return json(await countState(db, counter, user))
    }

    if (path[0] === 'batches' && path.length === 2 && method === 'PATCH') {
      const batch = id.parse(path[1])
      const edit = z.object({
        expected: countValues.extend({ closed: z.boolean(), mode: mode.optional(), modeVersion: modeVersion.optional() }),
        values: countValues.optional(), mode: mode.optional(),
        action: z.enum(['edit', 'mode', 'delete', 'add']).default('edit'),
        reset: z.boolean().optional(), confirmed: z.boolean().optional(),
        requestId: id.optional(), amounts: countValues.pick({ good: true, defects: true }).optional(),
        reason: z.string().trim().min(3).max(300).optional(), report: defectReport.optional(), defectGroups,
        scanReminder: z.boolean().optional(), expectedScanReminder: z.boolean().optional(),
      }).parse(await body(request))
      await transaction(async client => {
        const editor = allow(await member(client, identity.id, true), 'operator')
        if ((edit.action === 'mode' || edit.action === 'delete') && !editor.can_edit_counts) {
          throw new HttpError(403, 'Для этой правки нужно разрешение администратора.')
        }
        const save = async () => {
          await correctCount(client, editor, batch, edit)
          return { ok: true }
        }
        if (edit.requestId) await once(client, editor.id, edit.requestId, 'corrections', { ...edit, batch }, save)
        else await save()
      })
      return json({ ok: true })
    }

    if (route === 'counters' && method === 'POST') {
      allow(user, 'operator')
      const input = z.object({ name: text, target: target.nullable(), mode: mode.optional(), scanReminder: z.boolean().optional(), zoneId: zoneId.nullable().optional(), finalProduct: z.boolean().optional() }).parse(await body(request))
      const chosen = input.mode ?? (input.target === null ? 'piece' : 'batch')
      if ((chosen === 'batch') !== (input.target !== null)) throw new HttpError(400, 'Проверьте тип и норму подсчёта.')
      const result = await transaction(async client => {
        const creator = allow(await member(client, identity.id, true), 'operator')
        if (input.zoneId) await knownZone(client, input.zoneId)
        const existing = await sameCounter(client, input.name, input.zoneId ?? null)
        if (existing) return { existing }
        const [created] = await createCounters(client, creator, [input.name], chosen, input.target, input.scanReminder)
        if (!input.zoneId && input.finalProduct === undefined) return created
        return (await client.query('UPDATE counters SET zone_id=COALESCE($2,zone_id), final_product=COALESCE($3,final_product) WHERE id=$1 RETURNING *',
          [created.id, input.zoneId ?? null, input.finalProduct ?? null])).rows[0] as Counter
      })
      return json(result, 'existing' in result ? 200 : 201)
    }

    if (path[0] === 'counters' && path[2] === 'join' && path.length === 3 && method === 'POST') {
      const counterId = id.parse(path[1])
      return json(await transaction(async client => {
        const actor = allow(await member(client, identity.id, true), 'operator')
        const counter = await joinCounter(client, actor, counterId)
        if (!counter) throw new HttpError(404, 'Счётчик не найден.')
        return counter
      }))
    }

    if (route === 'counters/bulk' && method === 'POST') {
      const input = z.object({ id, names: z.array(text).min(2).max(25), mode, target: target.nullable(), scanReminder: z.boolean().optional() }).parse(await body(request))
      if ((input.mode === 'batch') !== (input.target !== null)) throw new HttpError(400, 'Проверьте тип и норму подсчёта.')
      if (new Set(input.names.map(counterKey)).size !== input.names.length) {
        throw new HttpError(400, 'Укажите разные названия счётчиков.')
      }
      return json(await transaction(async client => {
        const creator = allow(await member(client, identity.id, true), 'operator')
        return once(client, creator.id, input.id, 'counters', input, async () => {
          for (const name of input.names) {
            if (await sameCounter(client, name, null)) throw new HttpError(409, `Счётчик «${name}» уже есть. Откройте его в списке и считайте в нём.`)
          }
          return createCounters(client, creator, input.names, input.mode, input.target, input.scanReminder)
        })
      }), 201)
    }

    if (path[0] === 'counters' && path[2] === 'fill' && path.length === 3 && method === 'POST') {
      const counterId = id.parse(path[1])
      const input = z.object({
        id, batchId: id, modeVersion, close: z.boolean(), count: z.number().int().min(1).max(20),
        defects: quantity, reason: z.string().trim().min(3).max(300).optional(), report: defectReport.optional(), defectGroups,
        existingDefectType: defectType.optional(),
      }).parse(await body(request))
      const result = await transaction(async client => {
        const creator = allow(await member(client, identity.id, true), 'operator')
        return once(client, creator.id, input.id, 'batches', { ...input, counterId },
          () => fillBatches(client, creator, counterId, input))
      })
      return json({ ...result, state: await countState(db, counterId, user) })
    }

    if (path[0] === 'counters' && path.length === 2 && method === 'PATCH') {
      allow(user, 'operator')
      const counter = id.parse(path[1])
      const input = z.strictObject({ name: text, target: target.nullable(), scanReminder: z.boolean().optional(), zoneId: zoneId.nullable().optional(), finalProduct: z.boolean().optional() }).parse(await body(request))
      return json(await transaction(async client => {
        const editor = allow(await member(client, identity.id, true), 'operator')
        const current = (await client.query(
          'SELECT target,zone_id FROM counters WHERE id=$1 AND ($2::boolean OR owner_id=$3) FOR UPDATE',
          [counter, manager(editor.role), editor.id],
        )).rows[0]
        if (!current) throw new HttpError(404, 'Счётчик не найден.')
        if ((input.target === null) !== (current.target === null)) {
          throw new HttpError(409, 'Для другого режима создайте отдельный счётчик.')
        }
        if (input.zoneId) await knownZone(client, input.zoneId)
        // То же правило, что при создании: одно название — один счётчик на позиции.
        if (await sameCounter(client, input.name, input.zoneId === undefined ? current.zone_id : input.zoneId, counter)) {
          throw new HttpError(409, `Счётчик «${input.name}» уже есть на этой позиции.`)
        }
        return (await client.query(`UPDATE counters SET name=$2,target=$3,scan_reminder=COALESCE($4,scan_reminder),
          zone_id=CASE WHEN $5::boolean THEN $6 ELSE zone_id END, final_product=COALESCE($7,final_product) WHERE id=$1 RETURNING *`,
          [counter, input.name, input.target, input.scanReminder, input.zoneId !== undefined, input.zoneId ?? null, input.finalProduct ?? null])).rows[0]
      }))
    }

    if (route === 'stations/feature' && method === 'PATCH') {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(await body(request))
      await transaction(async client => {
        const owner = allow(await member(client, identity.id, true), 'admin')
        if (owner.id !== process.env.PIK_ADMIN_TELEGRAM_ID) throw new HttpError(403, 'Включать станции может только владелец.')
        await setStationsEnabled(client, owner, enabled)
      })
      return json({ enabled })
    }

    if (route === 'stations' && method === 'GET') {
      allow(user, 'admin')
      if (!await stationsEnabled(db)) return json({ enabled: false, stations: [], entries: [] })
      const [stations, entries] = await Promise.all([listStations(db), todayEntries(db)])
      return json({ enabled: true, stations, entries })
    }

    if (route === 'stations/entries' && method === 'GET') {
      allow(user, 'admin')
      return json(await dayEntries(db, request.nextUrl.searchParams.get('day')))
    }

    if (path[0] === 'stations' && method !== 'GET' && !await stationsEnabled(db)) {
      throw new HttpError(403, 'Станции постов выключены. Включить их может владелец.')
    }

    // Сотрудник сам связывает номер станции со своим Telegram: номер и пин, заданный на станции.
    if (route === 'stations/link' && method === 'POST') {
      const input = z.object({ number: z.number().int().min(1).max(9_999_999), pin }).parse(await body(request))
      await requirePin(input.number, input.pin)
      return json(await transaction(async client => linkStationNumber(client, await member(client, identity.id, true), input.number)))
    }

    if (path[0] === 'stations' && path[1] === 'pins' && path.length === 3 && method === 'DELETE') {
      const number = z.coerce.number().int().min(1).max(9_999_999).parse(path[2])
      await transaction(async client => { allow(await member(client, identity.id, true), 'access'); await resetPin(client, number) })
      return json(await listStationNumbers(db))
    }

    if (route === 'stations/board' && method === 'GET') {
      allow(user, 'admin')
      return json({ link: await boardLink(db) })
    }

    if (route === 'stations/board' && method === 'POST') {
      return json({ link: await transaction(async client => openBoard(client, allow(await member(client, identity.id, true), 'admin'))) }, 201)
    }

    if (route === 'stations/board' && method === 'DELETE') {
      await transaction(async client => {
        allow(await member(client, identity.id, true), 'admin')
        await closeBoard(client)
      })
      return json({ link: null })
    }

    if (route === 'stations' && method === 'POST') {
      const input = z.object({ name: z.string().trim().min(1).max(60), zoneId: zoneId.nullable() }).parse(await body(request))
      return json(await transaction(async client => createStation(client, allow(await member(client, identity.id, true), 'admin'), input)), 201)
    }

    if (path[0] === 'stations' && path.length === 3 && path[2] === 'code' && method === 'POST') {
      const station = id.parse(path[1])
      const result = await transaction(async client => {
        allow(await member(client, identity.id, true), 'admin')
        return issuePairCode(client, station)
      })
      return json({ ...result, url: `${request.nextUrl.origin}/station?code=${result.code}` }, 201)
    }

    if (route === 'stations/people' && method === 'GET') {
      allow(user, 'access')
      return json(await listStationNumbers(db))
    }
    if (route === 'stations/people' && method === 'POST') {
      const input = z.object({ number: z.number().int().min(1).max(9_999_999), name: personName }).parse(await body(request))
      await transaction(async client => { allow(await member(client, identity.id, true), 'access'); await saveStationNumber(client, input) })
      return json(await listStationNumbers(db))
    }
    if (path[0] === 'stations' && path[1] === 'people' && path.length === 3 && method === 'DELETE') {
      const number = z.coerce.number().int().min(1).max(9_999_999).parse(path[2])
      await transaction(async client => { allow(await member(client, identity.id, true), 'access'); await removeStationNumber(client, number) })
      return json(await listStationNumbers(db))
    }

    if (route === 'stations/numbers' && method === 'POST') {
      const input = z.object({ text: z.string().max(50_000), apply: z.boolean().default(false), onlyOurs: z.boolean().default(false),
        manual: z.array(z.object({ number: z.number().int().min(1).max(9_999_999), memberId: z.string().max(100) })).max(500).default([]) }).parse(await body(request))
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'access')
        return importStationNumbers(client, input.text, input.apply, input.onlyOurs, input.manual)
      }))
    }

    if (path[0] === 'stations' && path.length === 2 && method === 'DELETE') {
      const station = id.parse(path[1])
      await transaction(async client => {
        allow(await member(client, identity.id, true), 'admin')
        await revokeStation(client, station)
      })
      return json({ ok: true })
    }

    if (route === 'invites' && method === 'POST') {
      allow(user, 'access')
      const input = z.object({
        kind: z.enum(['single', 'mass']).default('single'), role: role.optional(),
      }).refine(value => value.kind === 'mass' || Boolean(value.role)).parse(await body(request))
      const inviteRole = input.kind === 'mass' ? null : input.role
      const bot = telegramBotUsername()
      if (!bot) throw new HttpError(503, 'Администратор ещё не настроил имя бота.')
      const invite = randomBytes(24).toString('base64url')
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'access')
        if (inviteRole === 'admin' && identity.id !== process.env.PIK_ADMIN_TELEGRAM_ID) {
          throw new HttpError(403, 'Приглашать администраторов может только владелец.')
        }
        await client.query('INSERT INTO invites (key,role,approval_required) VALUES ($1,$2,$3)',
          [invite, inviteRole, input.kind === 'mass'])
        return { url: `https://t.me/${bot}?startapp=${invite}` }
      }), 201)
    }

    if (path[0] === 'members' && path.length === 2 && method === 'PATCH') {
      allow(user, 'access')
      const targetId = z.string().regex(/^\d{1,20}$/).parse(path[1])
      const input = z.object({ name: text, job: text, role, active: z.boolean(), canEditCounts: z.boolean().optional() }).parse(await body(request))
      return json(await transaction(async client => {
        // Lock administrative changes in a consistent order before accessing member rows.
        await client.query('SELECT pg_advisory_xact_lock(741060113)')
        allow(await member(client, identity.id, true), 'access')
        const current = await member(client, targetId)
        if (!current) throw new HttpError(404, 'Сотрудник не найден.')
        const owner = identity.id === process.env.PIK_ADMIN_TELEGRAM_ID
        if (!owner && targetId !== identity.id && (current.role === 'admin' || input.role === 'admin')) {
          throw new HttpError(403, 'Назначать и отзывать администраторов может только владелец.')
        }
        const protectedMember = targetId === identity.id || targetId === process.env.PIK_ADMIN_TELEGRAM_ID
        if (protectedMember && (!input.active || input.role !== 'admin')) {
          throw new HttpError(409, 'Этому администратору нужно сохранить доступ.')
        }
        const updated = (await client.query<Member>(
          `UPDATE members SET name=$2,job=$3,role=$4,active=$5,
            count_edit_until=CASE
              WHEN $4 <> 'operator' OR NOT $5 OR $6::boolean IS FALSE THEN NULL
              WHEN $6::boolean IS TRUE THEN clock_timestamp() + interval '24 hours'
              ELSE count_edit_until END
            WHERE id=$1 RETURNING *, ${countEditPermission}`,
          [targetId, input.name, input.job, input.role, input.active, input.canEditCounts],
        )).rows[0]
        if (!updated) throw new HttpError(404, 'Сотрудник не найден.')
        return updated
      }))
    }

    throw new HttpError(404, 'Страница не найдена.')
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message, duplicate: error.duplicate }, error.status)
    if (error instanceof z.ZodError) return json({ error: 'Проверьте введённые данные.' }, 400)
    console.error('Pik API', method, route, error)
    return json({ error: 'Сервер временно недоступен. Попробуйте ещё раз.' }, 503)
  }
}

export { handle as GET, handle as POST, handle as PATCH, handle as DELETE }
