import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { createCounters } from './bulk'
import { HttpError } from './db'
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

function entriesQuery(where: string) {
  return `
    SELECT e.id, e.station_id AS "stationId", s.name AS "stationName", e.counter_id AS "counterId", c.name AS "counterName",
      e.hour_start AS "hourStart", e.good, e.defects, e.note, e.recorded_at AS "recordedAt",
      (e.recorded_at > now() - interval '${removeMinutes} minutes') AS removable,
      COALESCE(m.name, e.person_name) AS "memberName", COALESCE(m.station_number, e.person_number) AS "memberNumber"
    FROM station_entries e JOIN stations s ON s.id = e.station_id JOIN counters c ON c.id = e.counter_id
      LEFT JOIN members m ON m.id = e.member_id
    WHERE e.removed_at IS NULL
      AND e.hour_start >= (date_trunc('day', now() AT TIME ZONE ${moscow}) AT TIME ZONE ${moscow})
      ${where}
    ORDER BY e.hour_start, c.name, e.recorded_at`
}

/** Записи всех станций за сегодня (по Москве) — для администратора. */
export async function todayEntries(db: Pool | PoolClient) {
  return (await db.query<StationEntry>(entriesQuery(''))).rows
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
 */
export async function stationPerson(db: Pool | PoolClient, number: number) {
  const { rows: [person] } = await db.query<{ memberId: string | null; name: string; role: string | null }>(`
    SELECT id AS "memberId", name, role FROM members WHERE station_number=$1 AND active
    UNION ALL
    SELECT NULL, name, NULL FROM station_people p
    WHERE number=$1 AND NOT EXISTS (SELECT FROM members m WHERE m.station_number=$1 AND m.active)
    LIMIT 1`, [number])
  return person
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

const fold = (value: string) => value.toLocaleLowerCase('ru-RU').replaceAll('ё', 'е').replace(/[^a-zа-я0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim()

const word = '[А-ЯЁ][А-ЯЁа-яё-]+'
/** «Фамилия (42)», «Фамилия 42», «Фамилия Имя 42:», «Фамилия №84», «Фамилия(1036)» — фамилия в начале строки, сразу за ней номер. */
const nameFirst = new RegExp(`^(${word})(?:\\s+(${word}))?\\s*(?:\\((\\d{1,7})\\)|№\\s*(\\d{1,7})|(\\d{1,7})(?![\\d.,]|\\s*(?:р|₽|руб|шт|x|х)))`)
/** «98. Авдеева», «1013: Зеленин Иван», «1013 — Зеленин», «1013 Зеленин» — номер первым. */
const numberFirst = new RegExp(`^(\\d{1,7})(\\s*[.:)–—-]\\s*|\\s+)(${word})(?:\\s+(${word}))?`)

/**
 * Разбирает текст чата обедов как есть: из каждой строки, которая начинается с фамилии и номера, берёт пару «фамилия — номер».
 * Строки с едой, ценами, «44+» и подписи авторов сообщений пропускаются. Повторы одной пары схлопываются.
 */
export function lunchNumbers(text: string) {
  const found = new Map<string, { line: string; name: string; number: number }>()
  for (const raw of text.split(/\r?\n/).slice(0, 5000)) {
    const line = raw.trim()
    if (!line) continue
    let name: string | undefined, number: number | undefined
    const a = line.match(nameFirst)
    if (a) { name = [a[1], a[2]].filter(Boolean).join(' '); number = Number(a[3] ?? a[4] ?? a[5]) }
    const b = !a && line.match(numberFirst)
    // Без знака после номера («2 Котлеты») — только четырёхзначные номера, чтобы не брать количество еды.
    if (b && (b[2].trim() || Number(b[1]) >= 1000)) { name = [b[3], b[4]].filter(Boolean).join(' '); number = Number(b[1]) }
    if (!name || !number || number < 1) continue
    const key = `${fold(name)}|${number}`
    if (!found.has(key)) found.set(key, { line: line.slice(0, 120), name, number })
  }
  return [...found.values()]
}

/**
 * Номера станции из списка обедов: вставляется текст чата обедов как есть.
 * Сотрудник ищется по фамилии (и имени, если оно есть рядом) среди слов его имени в «Пике».
 * С apply=false только сверка; с apply=true номера сохраняются, а прежний владелец номера остаётся без номера.
 */
const ours = (number: number) => number >= 1000 && number <= 1099

export async function importStationNumbers(db: PoolClient, text: string, apply: boolean, onlyOurs = false,
  manual: { number: number; memberId: string }[] = []): Promise<NumberImport> {
  const people = (await db.query<{ id: string; name: string; job: string; number: number | null }>(
    'SELECT id, name, job, station_number AS number FROM members WHERE active ORDER BY name, id')).rows
  const words = new Map(people.map(person => [person.id, fold(person.name).split(' ')]))
  const result: NumberImport = { matched: [], missing: [], pending: [], ambiguous: [], invalid: [], unlisted: [], applied: false, skipped: 0, numbers: 0 }
  // Свои — номера 1000–1099. С onlyOurs остальные отбрасываются; без него у фамилии с несколькими номерами берётся свой.
  const all = lunchNumbers(text)
  const ourSurnames = new Set(all.filter(pair => ours(pair.number)).map(pair => fold(pair.name).split(' ')[0]))
  const pairs = all.filter(pair => ours(pair.number) || (!onlyOurs && !ourSurnames.has(fold(pair.name).split(' ')[0])))
  result.skipped = all.length - pairs.length
  // Один номер у разных фамилий или одна фамилия с разными номерами — не угадываем, показываем строкой для проверки.
  const byNumber = new Map<number, Set<string>>(), bySurname = new Map<string, Set<number>>()
  for (const pair of pairs) {
    const surname = fold(pair.name).split(' ')[0]
    byNumber.set(pair.number, (byNumber.get(pair.number) ?? new Set()).add(surname))
    bySurname.set(surname, (bySurname.get(surname) ?? new Set()).add(pair.number))
  }
  const parsed = pairs.map(pair => ({ line: `${pair.name} — ${pair.number}`, number: pair.number, name: fold(pair.name),
    conflict: byNumber.get(pair.number)!.size > 1 || bySurname.get(fold(pair.name).split(' ')[0])!.size > 1 }))
  const taken = new Set<string>()
  // Список для станции: все бесспорные пары «номер — фамилия», в том числе люди, которых нет в «Пике».
  const listed = new Map<number, string>()
  for (const { line, number, name, conflict } of parsed) {
    if (conflict) { result.invalid.push(line); continue }
    listed.set(number, line.slice(0, line.lastIndexOf(' — ')).slice(0, 80))
    const parts = name.split(' ')
    // Сначала точное совпадение слов; «Иван» или сокращение «Петр.» добираем по началу слова, только если точного нет.
    const exact = people.filter(person => parts.every(part => words.get(person.id)!.includes(part)))
    const guessed = exact.length ? exact
      : people.filter(person => parts.every(part => words.get(person.id)!.some(word => part.length >= 3 && word.startsWith(part))))
    // Человек зашёл под именем из Telegram без фамилии: администратор выбирает его вручную.
    // Сопоставленный раньше узнаётся по своему номеру и при следующей вставке.
    const picked = manual.find(item => item.number === number)
    const holder = people.filter(person => person.number === number)
    const fits = picked ? people.filter(person => person.id === picked.memberId)
      : guessed.length === 1 ? guessed : holder.length === 1 ? holder : guessed
    if (!fits.length) { result.missing.push(line); result.pending.push({ line, number }); continue }
    if (fits.length > 1) { result.ambiguous.push({ line, names: fits.map(person => person.name) }); result.pending.push({ line, number }); continue }
    const [person] = fits
    if (taken.has(person.id)) { result.invalid.push(line); continue }
    taken.add(person.id)
    result.matched.push({ line, memberId: person.id, name: person.name, number, previous: person.number })
  }
  result.unlisted = people.filter(person => !taken.has(person.id)).map(({ id, name, job, number }) => ({ id, name, job, number }))
  result.numbers = listed.size
  if (!apply || !listed.size) return result

  await db.query(`INSERT INTO station_people (number, name) SELECT * FROM unnest($1::int[], $2::text[])
    ON CONFLICT (number) DO UPDATE SET name=EXCLUDED.name, saved_at=clock_timestamp()`, [[...listed.keys()], [...listed.values()]])

  // Сначала снимаем номера с тех, кому их меняем, потом отдаём занятые номера: прежний владелец получает свободный из очереди.
  await db.query('UPDATE members SET station_number = NULL WHERE id = ANY($1::text[])', [result.matched.map(item => item.memberId)])
  for (const item of result.matched) {
    const { rows: [holder] } = await db.query<{ id: string }>('SELECT id FROM members WHERE station_number=$1', [item.number])
    // Номер переходит к тому, за кем он в чате обедов; прежний владелец остаётся без номера до следующей вставки.
    if (holder) await db.query('UPDATE members SET station_number=NULL WHERE id=$1', [holder.id])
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
  const duplicate = await db.query(`SELECT 1 FROM counters WHERE lower(name)=lower($1) AND zone_id=$2`, [input.name, zoneId])
  if (duplicate.rowCount) throw new HttpError(409, `Счётчик «${input.name}» уже есть в этом месте.`)

  // Создатель без «Пика» — счётчик общий, как у мастера; у оператора «Пика» — его собственный.
  const owner = person.memberId
    ? (await db.query<Member>('SELECT * FROM members WHERE id=$1', [person.memberId])).rows[0]
    : { role: 'master' } as Member
  const [counter] = await createCounters(db, owner, [input.name], 'piece', null)
  await db.query('UPDATE counters SET zone_id=$2 WHERE id=$1', [counter.id, zoneId])
  return { id: counter.id, name: counter.name, person: person.name, zoneId }
}
