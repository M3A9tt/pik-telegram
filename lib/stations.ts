import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { createCounters, sameCounter } from './bulk'
import { HttpError, transaction } from './db'
import type { Member } from './types'

// Станция поста — черновик: общий компьютер без Telegram, на котором ответственные
// раз в час вносят, сколько сделано. Записи лежат в station_entries и входят в сводку через count-contributions.ts.

export const stationCookie = 'pik_station'
export const stationCookieAge = 400 * 24 * 60 * 60
const pairMinutes = 15
const removeMinutes = 15
const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const moscow = `'Europe/Moscow'`

export type Station = { id: string; name: string; zoneId: string | null; zoneName: string | null }
export type StationSummary = Station & { pairedAt: string | null; pairExpiresAt: string | null }
export type StationEntry = {
  id: string; stationId: string; stationName: string; counterId: string; counterName: string
  hourStart: string; good: number; defects: number; note: string; recordedAt: string; removable: boolean
  memberName: string | null; memberNumber: number | null
}

export async function stationsEnabled(db: Pool | PoolClient) {
  return Boolean((await db.query<{ enabled: boolean }>(`SELECT enabled FROM app_features WHERE name='stations'`)).rows[0]?.enabled)
}

export async function setStationsEnabled(db: PoolClient, owner: Member, enabled: boolean) {
  await db.query(`INSERT INTO app_features (name, enabled, changed_by) VALUES ('stations', $1, $2)
    ON CONFLICT (name) DO UPDATE SET enabled=EXCLUDED.enabled, changed_by=EXCLUDED.changed_by, changed_at=clock_timestamp()`, [enabled, owner.id])
}

/**
 * Имя человека станции: «Фамилия Имя» из списка обедов. Если там одна фамилия, а в «Пике» имя полнее
 * («Номеркин» и «Номеркин Олег») — берём имя из «Пика»; имя из Telegram без фамилии («Тима») фамилию не заменяет.
 */
export const stationNameSql = (lunch: string, pik: string) => `CASE WHEN ${lunch} IS NULL THEN ${pik}
  WHEN ${pik} IS NULL OR ${lunch} LIKE '% %' THEN ${lunch}
  WHEN strpos(lower(${pik}), lower(${lunch})) > 0 THEN ${pik} ELSE ${lunch} END`

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export function normalizeCode(code: string) {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function pairCode() {
  const bytes = randomBytes(8)
  return [...bytes].map(byte => codeAlphabet[byte % codeAlphabet.length]).join('')
}

const stationColumns = `s.id, s.name, s.zone_id AS "zoneId", z.name AS "zoneName"`

export async function listStations(db: Pool | PoolClient) {
  return (await db.query<StationSummary>(`
    SELECT ${stationColumns}, s.paired_at AS "pairedAt",
      CASE WHEN s.pair_expires_at > now() THEN s.pair_expires_at END AS "pairExpiresAt"
    FROM stations s LEFT JOIN zones z ON z.id = s.zone_id
    WHERE s.revoked_at IS NULL ORDER BY s.created_at, s.id`)).rows
}

export async function createStation(db: PoolClient, admin: Member, input: { name: string; zoneId: string | null }) {
  if (input.zoneId && !(await db.query('SELECT 1 FROM zones WHERE id=$1 AND NOT archived', [input.zoneId])).rowCount) {
    throw new HttpError(400, 'Такой позиции нет.')
  }
  const id = randomUUID()
  await db.query('INSERT INTO stations (id, name, zone_id, created_by) VALUES ($1,$2,$3,$4)', [id, input.name, input.zoneId, admin.id])
  return { id }
}

/** Новый одноразовый код привязки. Прежний код перестаёт действовать. */
export async function issuePairCode(db: PoolClient, stationId: string) {
  const code = pairCode()
  const { rows: [station] } = await db.query<{ expires: string }>(`
    UPDATE stations SET pair_code_hash=$2, pair_expires_at=now() + interval '${pairMinutes} minutes'
    WHERE id=$1 AND revoked_at IS NULL RETURNING pair_expires_at AS expires`, [stationId, hash(code)])
  if (!station) throw new HttpError(404, 'Станция не найдена.')
  return { code, expiresAt: station.expires }
}

/** Привязывает браузер к станции. Возвращает новый ключ: прежний браузер этой станции теряет доступ. */
export async function pairStation(db: PoolClient, code: string) {
  const normalized = normalizeCode(code)
  if (normalized.length !== 8) throw new HttpError(400, 'Код привязки состоит из 8 символов.')
  const token = randomBytes(32).toString('base64url')
  const { rows: [station] } = await db.query<{ id: string }>(`
    UPDATE stations SET token_hash=$2, pair_code_hash=NULL, pair_expires_at=NULL, paired_at=now()
    WHERE pair_code_hash=$1 AND pair_expires_at > now() AND revoked_at IS NULL RETURNING id`, [hash(normalized), hash(token)])
  if (!station) throw new HttpError(400, 'Код не подошёл или устарел. Попросите администратора создать новый.')
  return token
}

export async function revokeStation(db: PoolClient, stationId: string) {
  const result = await db.query(`UPDATE stations SET revoked_at=now(), token_hash=NULL, pair_code_hash=NULL, pair_expires_at=NULL
    WHERE id=$1 AND revoked_at IS NULL`, [stationId])
  if (!result.rowCount) throw new HttpError(404, 'Станция не найдена.')
}

export async function stationByToken(db: Pool | PoolClient, token: string | undefined) {
  if (!token || token.length > 100) return undefined
  return (await db.query<Station>(`SELECT ${stationColumns} FROM stations s LEFT JOIN zones z ON z.id = s.zone_id
    WHERE s.token_hash=$1 AND s.revoked_at IS NULL`, [hash(token)])).rows[0]
}

const moscowToday = `(date_trunc('day', now() AT TIME ZONE ${moscow}) AT TIME ZONE ${moscow})`

function entriesQuery(where: string, from = moscowToday, to?: string) {
  return `
    SELECT e.id, e.station_id AS "stationId", s.name AS "stationName", e.counter_id AS "counterId", c.name AS "counterName",
      e.hour_start AS "hourStart", e.good, e.defects, e.note, e.recorded_at AS "recordedAt",
      (e.recorded_at > now() - interval '${removeMinutes} minutes') AS removable,
      COALESCE(${stationNameSql('lunch.name', 'm.name')}, e.person_name) AS "memberName", COALESCE(m.station_number, e.person_number) AS "memberNumber"
    FROM station_entries e JOIN stations s ON s.id = e.station_id JOIN counters c ON c.id = e.counter_id
      LEFT JOIN members m ON m.id = e.member_id LEFT JOIN station_people lunch ON lunch.number = e.person_number
    WHERE e.removed_at IS NULL
      AND e.hour_start >= ${from} ${to ? `AND e.hour_start < ${to}` : ''}
      ${where}
    ORDER BY e.hour_start, c.name, e.recorded_at`
}

/** Записи всех станций за сегодня (по Москве) — для администратора. */
export async function todayEntries(db: Pool | PoolClient) {
  return (await db.query<StationEntry>(entriesQuery(''))).rows
}

const reportDays = 31

/** Записи всех станций за день (по Москве) — отчёт в мини-приложении. Без дня или вне последнего месяца — сегодня. */
export async function dayEntries(db: Pool | PoolClient, day: string | null) {
  const { rows: [today] } = await db.query<{ today: string; earliest: string }>(`
    SELECT to_char((now() AT TIME ZONE ${moscow})::date, 'YYYY-MM-DD') AS today,
      to_char((now() AT TIME ZONE ${moscow})::date - ${reportDays - 1}, 'YYYY-MM-DD') AS earliest`)
  const chosen = day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= today.earliest && day <= today.today ? day : today.today
  const entries = (await db.query<StationEntry>(entriesQuery('',
    `($1::date::timestamp AT TIME ZONE ${moscow})`, `(($1::date + 1)::timestamp AT TIME ZONE ${moscow})`), [chosen])).rows
  return { day: chosen, ...today, entries }
}

export async function stationBoard(db: Pool | PoolClient, station: Station) {
  const [counters, entries, zones] = await Promise.all([
    db.query<{ id: string; name: string; zoneId: string | null }>(`SELECT id, name, zone_id AS "zoneId" FROM counters WHERE ($1::text IS NULL OR zone_id = $1) ORDER BY name, id`, [station.zoneId]),
    db.query<StationEntry>(entriesQuery('AND e.station_id = $1'), [station.id]),
    db.query<{ id: string; name: string }>('SELECT id, name FROM zones WHERE NOT archived ORDER BY position, id'),
  ])
  return { station, counters: counters.rows, entries: entries.rows, zones: zones.rows }
}

/**
 * Кто стоит за номером на станции: сотрудник «Пика» с этим номером, а если такого нет — человек из списка обедов.
 * Люди без Telegram есть только в списке обедов, и их номер тоже должен работать.
 * Имя — «Фамилия Имя» из списка обедов, если номер там есть: в Telegram люди часто подписаны без фамилии.
 */
export async function stationPerson(db: Pool | PoolClient, number: number) {
  const { rows: [person] } = await db.query<{ memberId: string | null; name: string; role: string | null }>(`
    SELECT m.id AS "memberId", ${stationNameSql('p.name', 'm.name')} AS name, m.role FROM members m
    LEFT JOIN station_people p ON p.number = m.station_number WHERE m.station_number=$1 AND m.active
    UNION ALL
    SELECT NULL, name, NULL FROM station_people p
    WHERE number=$1 AND NOT EXISTS (SELECT FROM members m WHERE m.station_number=$1 AND m.active)
    LIMIT 1`, [number])
  return person
}

export type StationNumber = { number: number; name: string; inPik: boolean; source: 'chat' | 'admin' | 'station' | 'pik'; savedAt: string | null; pin: boolean }

/** Все номера станции: сотрудники «Пика» с номером и люди из списка номеров. */
export async function listStationNumbers(db: Pool | PoolClient) {
  return (await db.query<StationNumber>(`
    SELECT n.*, EXISTS (SELECT FROM station_pins s WHERE s.number=n.number) AS pin FROM (
      SELECT station_number AS number, name, true AS "inPik", 'pik' AS source, NULL::timestamptz AS "savedAt"
      FROM members WHERE station_number IS NOT NULL AND active
      UNION ALL
      SELECT p.number, p.name, false, p.source, p.saved_at FROM station_people p
      WHERE NOT EXISTS (SELECT FROM members m WHERE m.station_number=p.number AND m.active)
    ) n ORDER BY number`)).rows
}

/** Администратор добавляет номер или меняет фамилию у номера. Номер сотрудника «Пика» меняется в его профиле. */
export async function saveStationNumber(db: PoolClient, input: { number: number; name: string }) {
  if ((await db.query('SELECT 1 FROM members WHERE station_number=$1 AND active', [input.number])).rowCount) {
    throw new HttpError(409, `Номер ${input.number} уже у сотрудника «Пика».`)
  }
  await db.query(`INSERT INTO station_people (number, name, source) VALUES ($1, $2, 'admin')
    ON CONFLICT (number) DO UPDATE SET name=EXCLUDED.name, source='admin', saved_at=clock_timestamp()`, [input.number, input.name])
}

/** Номер больше не работает на станции. Прежние записи остаются с фамилией, под которой их внесли. */
export async function removeStationNumber(db: PoolClient, number: number) {
  const people = await db.query('DELETE FROM station_people WHERE number=$1', [number])
  const members = await db.query('UPDATE members SET station_number=NULL WHERE station_number=$1', [number])
  if (!people.rowCount && !members.rowCount) throw new HttpError(404, 'Такого номера нет.')
  // Номер может достаться другому человеку — старый пин ему не нужен.
  await db.query('DELETE FROM station_pins WHERE number=$1', [number])
}

const pinTries = 5
const pinLockMinutes = 15

function pinHash(pin: string) {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${scryptSync(pin, salt, 32).toString('hex')}`
}

function pinMatches(pin: string, stored: string) {
  const [salt, hex] = stored.split(':')
  return timingSafeEqual(Buffer.from(hex, 'hex'), scryptSync(pin, salt, 32))
}

type PinCheck = 'ok' | 'set' | 'wrong' | 'locked' | 'missing'

async function checkPin(db: PoolClient, number: number, pin: string, setIfMissing: boolean): Promise<PinCheck> {
  const { rows: [row] } = await db.query<{ hash: string; failures: number; locked: boolean }>(`
    SELECT pin_hash AS hash, failures, COALESCE(locked_until > now(), false) AS locked FROM station_pins WHERE number=$1 FOR UPDATE`, [number])
  if (!row) {
    if (!setIfMissing) return 'missing'
    const added = await db.query('INSERT INTO station_pins (number, pin_hash) VALUES ($1, $2) ON CONFLICT (number) DO NOTHING', [number, pinHash(pin)])
    return added.rowCount ? 'set' : checkPin(db, number, pin, false)
  }
  if (row.locked) return 'locked'
  if (pinMatches(pin, row.hash)) {
    if (row.failures) await db.query('UPDATE station_pins SET failures=0, locked_until=NULL WHERE number=$1', [number])
    return 'ok'
  }
  // После пятой ошибки номер закрывается, а счёт ошибок начинается заново: потом снова пять попыток.
  const locked = row.failures + 1 >= pinTries
  await db.query(`UPDATE station_pins SET failures=$2, locked_until=CASE WHEN $3 THEN now() + interval '${pinLockMinutes} minutes' END
    WHERE number=$1`, [number, locked ? 0 : row.failures + 1, locked])
  return locked ? 'locked' : 'wrong'
}

/**
 * Пин номера — в своей транзакции: неверная попытка должна сохраниться, даже когда весь запрос отказан.
 * setIfMissing — первый ввод номера на станции: пина ещё нет, и введённый становится пином.
 */
export async function requirePin(number: number, pin: string, setIfMissing = false) {
  const result = await transaction(client => checkPin(client, number, pin, setIfMissing))
  if (result === 'wrong') throw new HttpError(403, 'Пин не подошёл.')
  if (result === 'locked') throw new HttpError(429, `Пин набран неверно ${pinTries} раз. Подождите ${pinLockMinutes} минут или попросите администратора сбросить пин.`)
  if (result === 'missing') throw new HttpError(400, `У номера ${number} ещё нет пина. Введите номер на станции поста и придумайте пин.`)
  return { set: result === 'set' }
}

export async function hasPin(db: Pool | PoolClient, number: number) {
  return Boolean((await db.query('SELECT 1 FROM station_pins WHERE number=$1', [number])).rowCount)
}

/** Администратор сбрасывает забытый пин: при следующем вводе номера на станции человек задаёт новый. */
export async function resetPin(db: PoolClient, number: number) {
  if (!(await db.query('DELETE FROM station_pins WHERE number=$1', [number])).rowCount) throw new HttpError(404, 'У этого номера нет пина.')
}

/**
 * Сотрудник «Пика» связывает номер станции со своим Telegram: номер становится его,
 * а записи, внесённые на станции под этим номером без «Пика», переходят в его профиль и выпуск.
 */
export async function linkStationNumber(db: PoolClient, me: Member, number: number) {
  const { rows: [holder] } = await db.query<{ id: string }>('SELECT id FROM members WHERE station_number=$1 AND active', [number])
  if (holder && holder.id !== me.id) throw new HttpError(409, `Номер ${number} уже у другого сотрудника. Если это ваш номер, напишите администратору.`)
  if (!holder) {
    if (!(await db.query('SELECT 1 FROM station_people WHERE number=$1', [number])).rowCount) throw notFound(number)
    // Номер у ушедшего сотрудника освобождается: иначе уникальный номер не переставить.
    await db.query('UPDATE members SET station_number=NULL WHERE station_number=$1', [number])
    await db.query('UPDATE members SET station_number=$2 WHERE id=$1', [me.id, number])
  }
  const moved = await db.query('UPDATE station_entries SET member_id=$1 WHERE person_number=$2 AND member_id IS NULL', [me.id, number])
  return { number, entries: moved.rowCount ?? 0 }
}

/** Человек сам на станции: новый номер запоминается с его фамилией. Занятый номер так не перезаписать. */
export async function claimStationNumber(db: PoolClient, input: { number: number; name: string; pin: string }) {
  if (await stationPerson(db, input.number)) throw new HttpError(409, `Номер ${input.number} уже занят. Проверьте свой номер.`)
  await db.query(`INSERT INTO station_people (number, name, source) VALUES ($1, $2, 'station') ON CONFLICT (number) DO NOTHING`,
    [input.number, input.name])
  // Новый номер сразу с пином: иначе первый, кто наберёт этот номер, задаст пин за человека.
  await db.query(`INSERT INTO station_pins (number, pin_hash) VALUES ($1, $2)
    ON CONFLICT (number) DO UPDATE SET pin_hash=EXCLUDED.pin_hash, failures=0, locked_until=NULL, set_at=clock_timestamp()`, [input.number, pinHash(input.pin)])
  return { name: input.name }
}

const notFound = (number: number) => new HttpError(400, `Номер ${number} не найден. Проверьте номер или спросите у администратора.`)

export async function addStationEntry(db: PoolClient, station: Station, input: {
  id: string; number: number; counterId: string; hourStart: number; good: number; defects: number; note: string
}) {
  const person = await stationPerson(db, input.number)
  if (!person) throw notFound(input.number)
  const counter = (await db.query('SELECT 1 FROM counters WHERE id=$1 AND ($2::text IS NULL OR zone_id=$2)', [input.counterId, station.zoneId])).rowCount
  if (!counter) throw new HttpError(400, 'Этот счётчик не относится к посту станции.')
  const { rows: [hour] } = await db.query<{ ok: boolean }>(`
    SELECT h <= now() AND h > now() - interval '36 hours' AS ok
    FROM (SELECT date_trunc('hour', to_timestamp($1::double precision / 1000) AT TIME ZONE ${moscow}) AT TIME ZONE ${moscow} AS h) x`,
  [input.hourStart])
  if (!hour.ok) throw new HttpError(400, 'Можно вносить только прошедшие часы за последние сутки.')
  await db.query(`
    INSERT INTO station_entries (id, station_id, counter_id, hour_start, good, defects, note, member_id, person_number, person_name)
    VALUES ($1, $2, $3, date_trunc('hour', to_timestamp($4::double precision / 1000) AT TIME ZONE ${moscow}) AT TIME ZONE ${moscow}, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (id) DO NOTHING`,
  [input.id, station.id, input.counterId, input.hourStart, input.good, input.defects, input.note, person.memberId,
    input.number, person.name])
  return person
}

export async function removeStationEntry(db: PoolClient, station: Station, entryId: string, number: number) {
  const result = await db.query(`UPDATE station_entries e SET removed_at=now()
    WHERE e.id=$1 AND e.station_id=$2 AND e.removed_at IS NULL AND e.recorded_at > now() - interval '${removeMinutes} minutes'
      AND (EXISTS (SELECT FROM members m WHERE m.id=e.member_id AND m.station_number=$3)
        OR (e.member_id IS NULL AND e.person_number=$3))`,
  [entryId, station.id, number])
  if (!result.rowCount) throw new HttpError(409, `Удалить можно только свою запись (по своему номеру) в течение ${removeMinutes} минут.`)
}

export type NumberImport = {
  /** Нашлись в «Пике»: кому какой номер ставится (или уже стоит). */
  matched: { line: string; memberId: string; name: string; number: number; previous: number | null }[]
  /** Фамилии из списка, которых нет среди действующих сотрудников «Пика». */
  missing: string[]
  /** Строки без пары в «Пике» (нет или несколько похожих) с номером — для ручного сопоставления. */
  pending: { line: string; number: number }[]
  /** Фамилия подходит нескольким сотрудникам: номер не ставится, надо уточнить имя. */
  ambiguous: { line: string; names: string[] }[]
  /** Спорные пары: один номер у разных фамилий или у одной фамилии разные номера. */
  invalid: string[]
  /** Действующие сотрудники «Пика», которых нет в списке обедов. */
  unlisted: { id: string; name: string; job: string; number: number | null }[]
  /** Номера из списка обедов, которые сохраняются для станции, включая людей без «Пика». */
  numbers: number
  /** Номера из чата, отброшенные как чужие (не 1000–1099). */
  skipped: number
  applied: boolean
}

const cap = '[А-ЯЁA-Z][А-ЯЁа-яёA-Za-z-]+'
const low = '[а-яё][а-яё-]+'
const initials = '[А-ЯЁ]\\.(?:\\s*[А-ЯЁ]\\.)?'
const units = '(?![\\d.,]|\\s*(?:р\\b|р\\.|₽|руб|шт|x\\b|х\\b|гр?\\b|г\\.|мл|л\\b|кг|%|\\+))'
/** Имя первым: «Зеленин 1013», «Зеленин Иван - 1013», «Зеленин И.С.: 1013», «Зеленин (1013)», «Зеленин №1013». */
const nameFirst = new RegExp(`^(${cap}|${low})(?:\\s+(${cap}|${initials}))?(?:\\s+(${cap}|${initials}))?` +
  `\\s*[-–—:,/]?\\s*(?:\\((\\d{1,7})\\)|[№#]\\s*(\\d{1,7})|(\\d{1,7})${units})`)
/** Номер первым: «1013 Зеленин», «1013: Зеленин Иван», «№1013 — Зеленин», «98. Авдеева». */
const numberFirst = new RegExp(`^[№#]?\\s*(\\d{1,7})(\\s*[.:)–—-]\\s*|\\s+)(${cap}|${low})(?:\\s+(${cap}))?`)
/** Голый номер в начале строки: «1013 плов». Чей он — видно по заголовку сообщения. */
const numberOnly = new RegExp(`^[№#]?\\s*(\\d{4,7})${units}`)
/** Заголовки сообщений при копировании из Telegram: «Зеленин Иван, [07.12.2026 9:15]» и «[07.12.2026 9:15] Зеленин Иван: текст». */
const desktopHeader = /^(.{2,60}?),\s*\[\d{1,2}[./]\d{1,2}[./]\d{2,4}[ ,]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\]\s*$/i
const exportHeader = /^\[\d{1,2}[./]\d{1,2}[./]\d{2,4}[ ,]+\d{1,2}:\d{2}(?::\d{2})?\]\s*([^:]{2,60}):\s*(.*)$/
const authorLine = new RegExp(`^(${cap}(?:\\s+${cap}){0,2}):$`)
/** Блюда, которые пишут с большой буквы сразу после номера: «1013 Плов» — это не фамилия. */
const food = new Set(('плов суп борщ щи солянка рассольник уха лагман харчо окрошка котлета котлеты гречка пюре рис макароны паста ' +
  'спагетти салат винегрет компот морс сок чай кофе кола вода хлеб булка пирожок пирожки пирог блины блинчики сырники омлет ' +
  'каша пельмени вареники манты хинкали голубцы гуляш рагу жаркое шашлык курица куриная куриный куриные говядина свинина рыба ' +
  'тефтели биточки шницель отбивная сосиски сардельки бефстроганов азу плюшка шаверма шаурма бургер пицца роллы суши лапша ' +
  'овощи соте запеканка творог йогурт кефир десерт торт пирожное фрукты яблоко банан обед ужин завтрак комплекс бизнес ланч ' +
  'первое второе гарнир').split(' '))

const fold = (value: string) => value.toLocaleLowerCase('ru-RU').replaceAll('ё', 'е').replace(/[^a-zа-я0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim()
/** Фамилия и имя без инициалов и отчества: «Зеленин И.С.» → «Зеленин», «Зеленин Иван Сергеевич» → «Зеленин Иван». */
const personName = (...parts: (string | undefined)[]) => {
  const words = parts.filter((part): part is string => Boolean(part) && !part!.includes('.'))
  return words.slice(0, 2).map(word => word[0].toLocaleUpperCase('ru-RU') + word.slice(1)).join(' ')
}
const looksLikeName = (name: string) => !name.split(' ').some(part => food.has(fold(part)))
/** Имя автора из заголовка: «Иван Зеленин (ОТК)» → «Иван Зеленин». Подпись без кириллицы и букв не берём. */
const authorName = (raw: string) => {
  const words = raw.replace(/\(.*?\)/g, ' ').trim().split(/\s+/).filter(word => /^[А-ЯЁ][а-яё-]+$/.test(word))
  return words.length ? words.slice(0, 2).join(' ') : undefined
}

export type LunchPair = { line: string; name: string; number: number; weight: number; author: boolean }

/**
 * Разбирает текст чата обедов как есть: из каждой строки, которая начинается с фамилии и номера, берёт пару «фамилия — номер».
 * Строка с одним номером («1013 плов») берёт имя автора из заголовка сообщения Telegram.
 * Строки с едой, ценами, «44+» пропускаются. Одинаковые пары складываются: чем чаще пара в чате, тем она надёжнее.
 */
export function lunchNumbers(text: string) {
  const found = new Map<string, LunchPair>()
  let author: string | undefined
  const add = (line: string, name: string, number: number, author: boolean) => {
    if (!name || !number || number < 1) return
    const key = `${fold(name)}|${number}`
    const pair = found.get(key)
    if (pair) { pair.weight++; pair.author &&= author } else found.set(key, { line: line.slice(0, 120), name, number, weight: 1, author })
  }
  for (const raw of text.split(/\r?\n/).slice(0, 20000)) {
    let line = raw.trim()
    if (!line) continue
    const desktop = line.match(desktopHeader)
    if (desktop) { author = authorName(desktop[1]); continue }
    const exported = line.match(exportHeader)
    if (exported) { author = authorName(exported[1]); line = exported[2].trim() }
    const signed = line.match(authorLine)
    if (signed) { author = authorName(signed[1]); continue }
    // Маркеры списка: «- Зеленин 1013», «1. Зеленин 1013» (номер пункта, если дальше в строке есть настоящий номер).
    line = line.replace(/^[-–—•*·>]+\s*/, '').replace(/^\d{1,2}[.)]\s+(?=\D*\d{3,})/, '')
    const a = line.match(nameFirst)
    if (a) {
      const number = Number(a[4] ?? a[5] ?? a[6])
      const lower = /^[а-яё]/.test(a[1])
      // Со строчной буквы — только с четырёхзначным номером («зеленин 1013»), иначе это еда и количество.
      if ((!lower || number >= 1000) && looksLikeName(a[1])) { add(line, personName(a[1], a[2], a[3]), number, false); continue }
    }
    const b = line.match(numberFirst)
    // Без знака после номера («2 Котлеты») — только четырёхзначные номера, чтобы не брать количество еды.
    if (b && (b[2].trim() || Number(b[1]) >= 1000) && !/^[а-яё]/.test(b[3]) && looksLikeName(b[3])) {
      add(line, personName(b[3], b[4]), Number(b[1]), false)
      continue
    }
    const c = line.match(numberOnly)
    if (c && author) add(line, author, Number(c[1]), true)
  }
  return [...found.values()]
}

/**
 * Номера станции из списка обедов: вставляется текст чата обедов как есть.
 * Сотрудник ищется по фамилии (и имени, если оно есть рядом) среди слов его имени в «Пике».
 * С apply=false только сверка; с apply=true номера сохраняются, а прежний владелец номера остаётся без номера.
 */
const ours = (number: number) => number >= 1000 && number <= 1099

type Person = { id: string; name: string; job: string; number: number | null }

export async function importStationNumbers(db: PoolClient, text: string, apply: boolean, onlyOurs = false,
  manual: { number: number; memberId: string }[] = []): Promise<NumberImport> {
  const people = (await db.query<Person>(
    'SELECT id, name, job, station_number AS number FROM members WHERE active ORDER BY name, id')).rows
  const words = new Map(people.map(person => [person.id, fold(person.name).split(' ')]))
  const result: NumberImport = { matched: [], missing: [], pending: [], ambiguous: [], invalid: [], unlisted: [], applied: false, skipped: 0, numbers: 0 }
  const surname = (name: string) => fold(name).split(' ')[0]
  // Кто в «Пике» подходит к имени из чата. Сначала точное совпадение слов; «Иван» или «Петр» добираем по началу слова.
  const candidates = (name: string) => {
    const parts = fold(name).split(' ')
    const exact = people.filter(person => parts.every(part => words.get(person.id)!.includes(part)))
    return exact.length ? exact
      : people.filter(person => parts.every(part => words.get(person.id)!.some(word => part.length >= 3 && word.startsWith(part))))
  }

  // Свои — номера 1000–1099. С onlyOurs остальные отбрасываются; без него у фамилии с несколькими номерами берётся свой.
  const all = lunchNumbers(text)
  const ourSurnames = new Set(all.filter(pair => ours(pair.number)).map(pair => surname(pair.name)))
  const pairs = all.filter(pair => ours(pair.number) || (!onlyOurs && !ourSurnames.has(surname(pair.name))))
  result.skipped = new Set(all.map(pair => pair.number)).size - new Set(pairs.map(pair => pair.number)).size

  // Один номер — один человек. Если в чате у номера несколько имён (заказ за коллегу, блюдо с большой буквы),
  // выбираем: кого узнал «Пик», потом кто чаще, потом имя из самой строки, а не автор сообщения. Ничья — на проверку.
  const score = (pair: LunchPair) => [candidates(pair.name).length === 1 ? 1 : 0, pair.weight, pair.author ? 0 : 1]
  const better = (x: number[], y: number[]) => { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1; return 0 }
  const byNumber = new Map<number, LunchPair[]>()
  for (const pair of pairs) byNumber.set(pair.number, [...byNumber.get(pair.number) ?? [], pair])
  const winners: LunchPair[] = []
  for (const [number, options] of byNumber) {
    const ranked = options.map(pair => ({ pair, score: score(pair) })).sort((x, y) => better(y.score, x.score))
    if (ranked.length > 1 && better(ranked[0].score, ranked[1].score) === 0) {
      result.invalid.push(`${number}: ${ranked.filter(item => better(item.score, ranked[0].score) === 0).map(item => item.pair.name).join(' или ')}`)
      continue
    }
    winners.push(ranked[0].pair)
  }
  // Одна фамилия у нескольких номеров: разные люди, если имена разные; иначе берём самый частый номер.
  const bySurname = new Map<string, LunchPair[]>()
  for (const pair of winners) bySurname.set(surname(pair.name), [...bySurname.get(surname(pair.name)) ?? [], pair])
  const listed: LunchPair[] = []
  for (const group of bySurname.values()) {
    const firstNames = group.map(pair => fold(pair.name).split(' ')[1])
    if (group.length === 1 || (firstNames.every(Boolean) && new Set(firstNames).size === group.length)) { listed.push(...group); continue }
    const ranked = [...group].sort((x, y) => better(score(y), score(x)))
    if (better(score(ranked[0]), score(ranked[1])) === 0) {
      result.invalid.push(`${ranked[0].name}: ${ranked.map(pair => pair.number).join(' или ')}`)
      continue
    }
    listed.push(ranked[0])
  }

  const taken = new Set<string>()
  for (const pair of listed) {
    const line = `${pair.name} — ${pair.number}`
    const guessed = candidates(pair.name)
    // Человек зашёл под именем из Telegram без фамилии: администратор выбирает его вручную.
    // Сопоставленный раньше узнаётся по своему номеру и при следующей вставке.
    const picked = manual.find(item => item.number === pair.number)
    const holder = people.filter(person => person.number === pair.number)
    const fits = picked ? people.filter(person => person.id === picked.memberId)
      : guessed.length === 1 ? guessed : holder.length === 1 ? holder : guessed
    if (!fits.length) { result.missing.push(line); result.pending.push({ line, number: pair.number }); continue }
    if (fits.length > 1) { result.ambiguous.push({ line, names: fits.map(person => person.name) }); result.pending.push({ line, number: pair.number }); continue }
    const [person] = fits
    if (taken.has(person.id)) { result.invalid.push(line); continue }
    taken.add(person.id)
    result.matched.push({ line, memberId: person.id, name: person.name, number: pair.number, previous: person.number })
  }
  result.unlisted = people.filter(person => !taken.has(person.id)).map(({ id, name, job, number }) => ({ id, name, job, number }))
  result.numbers = listed.length
  if (!apply || !listed.length) return result

  // Список для станции: все номера из чата, в том числе люди, которых нет в «Пике».
  await db.query(`INSERT INTO station_people (number, name) SELECT * FROM unnest($1::int[], $2::text[])
    ON CONFLICT (number) DO UPDATE SET name=EXCLUDED.name, saved_at=clock_timestamp()`,
  [listed.map(pair => pair.number), listed.map(pair => pair.name.slice(0, 80))])
  // Сначала снимаем номера с тех, кому их меняем, потом отдаём занятые номера.
  await db.query('UPDATE members SET station_number = NULL WHERE id = ANY($1::text[])', [result.matched.map(item => item.memberId)])
  for (const item of result.matched) {
    // Номер переходит к тому, за кем он в чате обедов; прежний владелец остаётся без номера до следующей вставки.
    await db.query('UPDATE members SET station_number=NULL WHERE station_number=$1', [item.number])
    await db.query('UPDATE members SET station_number=$2 WHERE id=$1', [item.memberId, item.number])
  }
  result.applied = true
  return result
}

/**
 * Новый счётчик прямо со станции: подписывается номером сотрудника и встаёт в место, где сотрудник работает.
 * Станция с позицией ставит его в свою позицию; станция «весь цех» требует выбрать место.
 * Поштучный, без нормы и партий: станция вносит итог за час. Наблюдатель счётчики не создаёт, как и в мини-приложении.
 */
export async function addStationCounter(db: PoolClient, station: Station, input: { number: number; name: string; zoneId?: string | null }) {
  const zoneId = station.zoneId ?? input.zoneId ?? null
  if (!zoneId) throw new HttpError(400, 'Выберите место, где вы работаете.')
  if (!(await db.query('SELECT 1 FROM zones WHERE id=$1 AND NOT archived', [zoneId])).rowCount) throw new HttpError(400, 'Такого места нет.')
  const person = await stationPerson(db, input.number)
  if (!person) throw notFound(input.number)
  if (person.role === 'viewer') throw new HttpError(403, 'Наблюдатель не создаёт счётчики. Попросите мастера.')
  if (await sameCounter(db, input.name, zoneId)) throw new HttpError(409, `Счётчик «${input.name}» уже есть в этом месте.`)

  // Создатель без «Пика» — счётчик общий, как у мастера; у оператора «Пика» — его собственный.
  const owner = person.memberId
    ? (await db.query<Member>('SELECT * FROM members WHERE id=$1', [person.memberId])).rows[0]
    : { role: 'master' } as Member
  const [counter] = await createCounters(db, owner, [input.name], 'piece', null)
  await db.query('UPDATE counters SET zone_id=$2 WHERE id=$1', [counter.id, zoneId])
  return { id: counter.id, name: counter.name, person: person.name, zoneId }
}
