'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { BellRing, ChevronDown, ChevronRight, Send } from 'lucide-react'
import { api, message } from '../lib/client'
import { nudgeAnswers, nudgeTexts, type Counter, type Nudge, type NudgeKind, type ProfileView, type WorkshopReport, type WorkshopTotals, type StationPerson, type Zone, type ZoneStats } from '../lib/types'
import { DefectChip, StationMark } from './art'
import { useZones, workZones, ZoneCode, zoneVerb } from './zones'
import { Attendance, type AttendanceRow } from './attendance'
import { RollCallPanel } from './roll-call'
import { Dialog } from './dialog'
import { Select } from './select'

type Subscription = { enabled: boolean; bot?: string; lastDelivery?: string }
type Report = WorkshopReport
type Tone = 'alarm' | 'warn' | 'run' | 'rest' | 'off'

const formatter = new Intl.NumberFormat('ru-RU')
// Время на экране — по часам телефона. Рабочий день и дни явки хранит сервер по Москве: их только переводим.
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })
const number = (n: number) => formatter.format(n)
const time = (at: string | number) => clock.format(new Date(at))
const percent = (part: number, whole: number) => whole ? Math.round(part / whole * 1000) / 10 : 0
const plural = (n: number, one: string, few: string, many: string) =>
  n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many

/** Пороги табло: тишина на позиции, затянувшийся обед, заметный брак. */
const QUIET_MIN = 20
const LONG_BREAK_MIN = 45
const DEFECT_SHARE = 5
const CALM = 'Всё идёт ровно'

const moscowDay = (at: number) => new Date(at + 3 * 3_600_000).toISOString().slice(0, 10)
const deviceZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined } }
const localHours = (at: number) => { const d = new Date(at); return d.getHours() + d.getMinutes() / 60 }
const localMidnight = (at: number, daysBack = 0) => { const d = new Date(at); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - daysBack); return d.getTime() }
/** «09:00» рабочего дня (по Москве) — в момент времени сегодня. */
const moscowAt = (hm: string, now: number) => Date.parse(`${moscowDay(now)}T${hm}:00+03:00`)
const minutesSince = (at: string | number, now: number) => Math.max(0, Math.round((now - (typeof at === 'number' ? at : Date.parse(at))) / 60_000))

function periodBounds(period: string) {
  const now = Date.now()
  const days = period === 'yesterday' ? 1 : period === 'week' ? 6 : 0
  return {
    from: new Date(localMidnight(now, days)).toISOString(),
    to: new Date(period === 'yesterday' ? localMidnight(now) : now).toISOString(),
  }
}

const weekdayIn = ['в воскресенье', 'в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу']
/** Прошлый рабочий день (без выходных) — с ним сравниваем темп. */
function previousWorkday(now: number) {
  let back = 1
  while ([0, 6].includes(new Date(localMidnight(now, back)).getDay())) back++
  const day = new Date(localMidnight(now, back))
  return {
    from: day.toISOString(), to: new Date(localMidnight(now, back - 1)).toISOString(),
    label: back === 1 ? 'вчера' : weekdayIn[day.getDay()],
  }
}

/** Сумма по часам до момента x (часы телефона, дробные): целые часы плюс доля текущего. */
function cumulative(values: number[], x: number) {
  const whole = Math.floor(x)
  let sum = 0
  for (let hour = 0; hour < Math.min(whole, 24); hour++) sum += values[hour] ?? 0
  return sum + (values[whole] ?? 0) * (x - whole)
}

// ——— Люди: одно состояние на человека из смен, выпуска, явки и просьб мастера ———

type PersonState = 'help' | 'quiet' | 'long-break' | 'no-shift' | 'work' | 'break' | 'off' | 'absent' | 'unknown'
type Person = {
  id: string; name: string; job: string; zone?: Zone; state: PersonState; status: string
  good: number; defects: number; items: NonNullable<Report['people'][number]['items']>; quietMin?: number; breakMin?: number; nudge?: Nudge; working: boolean; self?: boolean
}
const stateTone: Record<PersonState, Tone> = {
  help: 'alarm', quiet: 'alarm', 'long-break': 'warn', 'no-shift': 'warn', work: 'run', break: 'rest', off: 'off', absent: 'off', unknown: 'off',
}
const attention = (person: Person) => ['help', 'quiet', 'long-break', 'no-shift'].includes(person.state)
const order: PersonState[] = ['help', 'quiet', 'long-break', 'no-shift', 'work', 'break', 'off', 'unknown', 'absent']

/** Позиции, где тишина — норма: приёмка живёт от поставок, ремонт — от брака. */
const steadyKinds = new Set(['intake', 'repair'])

function lunchWindow(report: Report, now: number) {
  const at = (hm?: string) => hm ? moscowAt(hm, now) : undefined
  return { starts: at(report.schedule?.lunchStarts), ends: at(report.schedule?.lunchEnds) }
}

function buildPeople(report: Report, rows: AttendanceRow[] | undefined, zones: Zone[] | undefined, now: number, live: boolean): Person[] {
  const byZone = new Map(zones?.map(zone => [zone.id, zone]))
  const out = new Map(report.people.map(person => [person.id, person]))
  const shifts = new Map(report.active.map(person => [person.id, person]))
  const nudges = new Map(report.nudges?.map(nudge => [nudge.memberId, nudge]))
  const lunch = lunchWindow(report, now)
  const ids = new Set([...(live ? report.active.map(person => person.id) : []), ...report.people.map(person => person.id), ...(live ? rows?.map(row => row.id) ?? [] : [])])
  return [...ids].map(id => {
    const shift = live ? shifts.get(id) : undefined, made = out.get(id), row = rows?.find(item => item.id === id)
    const nudge = nudges.get(id)
    const zone = shift?.zoneId ? byZone.get(shift.zoneId) : undefined
    const person: Person = {
      id, name: shift?.name ?? made?.name ?? row?.name ?? '—', job: shift?.job ?? made?.job ?? row?.job ?? '', zone,
      state: 'off', status: '', good: (made?.good ?? 0) + (made?.setsGood ?? 0), defects: (made?.defects ?? 0) + (made?.setsDefects ?? 0),
      items: made?.items ?? [], nudge, working: false,
    }
    if (!live) { person.status = person.job; return person }
    if (shift?.onBreakSince) {
      person.breakMin = minutesSince(shift.onBreakSince, now)
      person.state = person.breakMin >= LONG_BREAK_MIN ? 'long-break' : 'break'
      person.status = `обед ${person.breakMin} мин`
    } else if (shift) {
      person.working = true
      // После обеда отсчёт тишины начинается с конца обеда, а не с последнего пика до него.
      let since = Math.max(Date.parse(shift.startedAt), shift.lastAt ? Date.parse(shift.lastAt) : 0)
      if (lunch.ends && now > lunch.ends && since < lunch.ends) since = lunch.ends
      const inLunch = lunch.starts && lunch.ends && now >= lunch.starts && now < lunch.ends
      const quiet = minutesSince(since, now)
      const counts = shift.role === 'operator' && !(zone && steadyKinds.has(zone.kind))
      if (counts && !inLunch && quiet >= QUIET_MIN) {
        person.state = 'quiet'; person.quietMin = quiet
        person.status = shift.lastAt ? `пиков нет ${quiet} мин` : `смена с ${time(shift.startedAt)}, пиков нет`
      } else {
        person.state = 'work'
        person.status = counts && shift.lastAt ? `пик ${minutesSince(shift.lastAt, now)} мин назад` : `в работе с ${time(shift.startedAt)}`
      }
    } else if (row?.present === false) {
      person.state = 'absent'; person.status = 'сегодня нет'
    } else if (row?.shiftStartedAt) {
      person.state = 'off'; person.status = 'смена закрыта'
    } else if (row?.present || row?.rollCallAt) {
      person.state = 'no-shift'; person.status = 'вышел, смену не начал'
    } else if (row) {
      person.state = 'unknown'; person.status = 'не отмечен'
    } else {
      person.state = 'off'; person.status = 'смена закрыта'
    }
    if (nudge?.answer === 'help' && Date.parse(nudge.answeredAt!) > now - 2 * 3_600_000) { person.state = 'help'; person.status = `просит помощи с ${time(nudge.answeredAt!)}` }
    return person
  }).sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.name.localeCompare(b.name, 'ru'))
}

function nudgeNote(nudge: Nudge | undefined, now: number) {
  if (!nudge || Date.parse(nudge.sentAt) < now - 3 * 3_600_000) return undefined
  if (nudge.answer === 'help') return { text: `нужна помощь · ${time(nudge.answeredAt!)}`, tone: 'alarm' as const }
  if (nudge.answer) return { text: `ответил «${nudgeAnswers[nudge.kind]}» · ${time(nudge.answeredAt!)}`, tone: 'run' as const }
  return { text: `позвали в ${time(nudge.sentAt)}, ждём ответа${nudge.delivery === 'blocked' ? '. Бот не доставил: человек увидит просьбу, когда откроет «Пик»' : ''}`, tone: 'wait' as const }
}

// ——— Позиции: лампа по тому, что на позиции сейчас ———

type ZoneLamp = { tone: Tone; status: string; quietMin?: number; share: number; defects: number }
function zoneLamp(zone: Zone, stats: ZoneStats | undefined, people: Person[], now: number, live: boolean): ZoneLamp {
  const defects = stats ? stats.defects + stats.setsDefects : 0
  const made = stats ? stats.good + stats.setsGood + defects : 0
  const share = percent(defects, made)
  const here = people.filter(person => person.zone?.id === zone.id)
  const working = here.filter(person => person.working || person.state === 'quiet')
  const loud = defects >= 3 && share >= DEFECT_SHARE
  if (!live) return { tone: made ? 'run' : 'off', status: made ? '' : 'за период пусто', share, defects }
  if (!here.length && stats?.station) {
    // Станция вносит раз в час: тревога, только если записи нет дольше полутора часов.
    const ago = stats.stationAt ? minutesSince(stats.stationAt, now) : undefined
    if (ago === undefined) return { tone: made ? 'run' : 'off', status: 'станция: записей нет', share, defects }
    if (loud) return { tone: 'warn', status: `брак ${share.toLocaleString('ru-RU')} %`, share, defects }
    const status = ago < 1 ? 'станция: запись только что' : `станция: запись ${ago} мин назад`
    return { tone: ago > 90 ? 'warn' : 'run', status, share, defects }
  }
  if (!here.length) return { tone: 'off', status: 'никого', share, defects }
  const helpless = here.filter(person => person.state === 'help')
  if (helpless.length) return { tone: 'alarm', status: helpless.length > 1 ? `просят помощи: ${helpless.length}` : `${helpless[0].name} просит помощи`, share, defects }
  const quiet = working.length > 0 && working.every(person => person.state === 'quiet')
  if (quiet) {
    const quietMin = Math.min(...working.map(person => person.quietMin ?? 0))
    return { tone: 'alarm', status: `пиков нет ${quietMin} мин`, quietMin, share, defects }
  }
  if (loud) return { tone: 'warn', status: `брак ${share.toLocaleString('ru-RU')} %`, share, defects }
  if (!working.length) return { tone: 'rest', status: 'все на обеде', share, defects }
  const last = stats?.lastAt ? minutesSince(stats.lastAt, now) : undefined
  return { tone: 'run', status: last === undefined || steadyKinds.has(zone.kind) ? 'в работе' : `пик ${last} мин назад`, share, defects }
}

// ——— Сигналы: что требует реакции мастера, с кнопкой действия ———

type Compose = { ids: string[]; names: string[]; kind: NudgeKind; reason?: string }
type Signal = { key: string; tone: Tone; title: ReactNode; detail?: string; action?: { label: string; run: () => void } }

function names(people: Person[]) {
  const list = people.map(person => person.name)
  return list.length > 3 ? `${list.slice(0, 3).join(', ')} и ещё ${list.length - 3}` : list.join(', ')
}

// ——— Компоненты ———

function Lamp({ tone }: { tone: Tone | 'wait' }) {
  return <span className={'lamp lamp-' + tone} aria-hidden="true" />
}

/** Кривая дня: сегодня — залитая площадь, прошлый рабочий день — пунктир, прогноз — точками до конца смены. */
function PaceChart({ today, base, from, to, now, projection, baseLabel }: {
  today: number[]; base?: number[]; from: number; to: number; now?: number; projection?: number; baseLabel?: string
}) {
  const end = now ?? to
  const todayEnd = cumulative(today, 24)
  const max = Math.max(1, todayEnd, base ? cumulative(base, to) : 0, projection ?? 0) * 1.08
  const x = (hour: number) => (hour - from) / (to - from) * 100
  const y = (value: number) => 100 - value / max * 100
  const steps: number[] = []
  for (let hour = Math.ceil(from); hour < end; hour++) steps.push(hour)
  const points = [[from, cumulative(today, from)], ...steps.map(hour => [hour, cumulative(today, hour)]), [end, todayEnd]]
    .map(([hour, value]) => `${x(hour).toFixed(2)},${y(value).toFixed(2)}`)
  const area = `M${x(from)},100 L${points.join(' L')} L${x(end).toFixed(2)},100 Z`
  const line = `M${points.join(' L')}`
  const baseLine = base && Array.from({ length: Math.round((to - from) * 4) + 1 }, (_, index) => from + index / 4)
    .map(hour => `${x(hour).toFixed(2)},${y(cumulative(base, hour)).toFixed(2)}`).join(' L')
  const labels = Array.from({ length: Math.floor(to) - Math.ceil(from) + 1 }, (_, index) => Math.ceil(from) + index)
  return <figure className="pace">
    <div className="pace-plot">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {[25, 50, 75].map(level => <line key={level} x1="0" x2="100" y1={level} y2={level} className="pace-grid" />)}
        <path d={area} className="pace-area" />
        {baseLine && <path d={'M' + baseLine} className="pace-base" />}
        <path d={line} className="pace-line" />
        {now !== undefined && projection !== undefined && now < to &&
          <path d={`M${x(now)},${y(todayEnd)} L${x(to)},${y(projection)}`} className="pace-projection" />}
        {now !== undefined && <line x1={x(now)} x2={x(now)} y1="0" y2="100" className="pace-now" />}
      </svg>
      {now !== undefined && <i className="pace-dot" style={{ left: `${x(now)}%`, top: `${y(todayEnd)}%` }} />}
    </div>
    <div className="pace-hours" aria-hidden="true">{labels.map(hour => <span key={hour} style={{ left: `${x(hour)}%` }}>{hour}</span>)}</div>
    <figcaption className="pace-legend">
      <span><i className="pace-key-today" />сегодня</span>
      {baseLabel && <span><i className="pace-key-base" />{baseLabel}</span>}
      {now !== undefined && projection !== undefined && now < to && <span><i className="pace-key-projection" />прогноз</span>}
    </figcaption>
  </figure>
}

function Sparkline({ values, from, to }: { values: number[]; from: number; to: number }) {
  const slice = values.slice(from, to)
  const peak = Math.max(1, ...slice)
  if (!slice.some(Boolean)) return null
  return <span className="spark" aria-hidden="true">{slice.map((value, index) =>
    <i key={index} style={{ height: `${Math.max(value ? 12 : 4, value / peak * 100)}%` }} className={value ? '' : 'spark-gap'} />)}</span>
}

function PeopleDots({ people }: { people: Person[] }) {
  if (!people.length) return null
  return <span className="dots" aria-label={`На позиции: ${people.length}`}>{people.slice(0, 10).map(person =>
    <i key={person.id} className={'dot-' + stateTone[person.state]} title={person.name} />)}</span>
}

const hhmm = (at: string | number) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })

/** Коротко о дне человека: когда смена и обеды; что сделано — уже в строке человека. */
function PersonDay({ person, onOpenProfile, onOpenDefects }: {
  person: Person; onOpenProfile?: (id: string) => void; onOpenDefects?: (people?: string[]) => void
}) {
  const [day, setDay] = useState<ProfileView>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    const params = new URLSearchParams({ offset: '0' })
    const tz = deviceZone()
    if (tz) params.set('tz', tz)
    void api<ProfileView>(`profiles/${person.id}?${params}`)
      .then(result => { if (active) setDay(result) })
      .catch(problem => { if (active) setError(message(problem)) })
    return () => { active = false }
  }, [person.id])
  const shift = day?.shift && (!day.shift.endedAt || new Date(day.shift.endedAt).toDateString() === new Date().toDateString()) ? day.shift : null
  return <div className="person-day">
    {error ? <p className="person-day-note">{error}</p> : !day ? <p className="person-day-note">Загружаем…</p> : <>
      <p className="person-day-note">{shift ? `Смена с ${hhmm(shift.startedAt)}${shift.endedAt ? ' до ' + hhmm(shift.endedAt) : ''}`
        + (shift.breaks.length ? ' · обед ' + shift.breaks.map(item => hhmm(item.startedAt) + '–' + (item.endedAt ? hhmm(item.endedAt) : 'сейчас')).join(', ') : '')
        : 'Сегодня смены не было'}</p>
      <div className="person-day-actions">
        {onOpenProfile && <button type="button" className="secondary" onClick={() => onOpenProfile(person.id)}>Профиль</button>}
        {onOpenDefects && day.day.defects + day.day.setsDefects > 0 && <button type="button" className="secondary" onClick={() => onOpenDefects([person.id])}>Брак: {person.name}</button>}
      </div>
    </>}
  </div>
}

/** Что человек сделал — по изделиям, чтобы рядом с именем не стояло голое число. */
function madeBy(person: Person, counters: Counter[], only?: Set<string>) {
  return person.items.filter(item => !only || only.has(item.id)).map(item => ({ id: item.id, name: counters.find(counter => counter.id === item.id)?.name ?? '—',
    good: item.good + item.setsGood, defects: item.defects + item.setsDefects })).filter(item => item.good + item.defects > 0)
}

function PersonRow({ person, now, onCall, showZone = true, onOpenProfile, onOpenDefects, items }: {
  person: Person; now: number; onCall?: (person: Person) => void; showZone?: boolean
  /** Что человек сделал на этой позиции — по изделиям. */
  items?: { id: string; name: string; good: number; defects: number }[]
  onOpenProfile?: (id: string) => void; onOpenDefects?: (people?: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const note = person.state === 'help' ? undefined : nudgeNote(person.nudge, now)
  const expandable = Boolean(onOpenProfile)
  const main = <>
    <Lamp tone={stateTone[person.state]} />
    <span className="person-main">
      <span className="person-name"><b>{person.name}</b></span>
      <small>{showZone && person.zone ? person.zone.name + ' · ' : ''}{person.status}{note && <span className={'person-nudge nudge-' + note.tone}>{note.text}</span>}</small>
    </span>
    {(person.good > 0 || person.defects > 0) && items?.length !== 1 && <span className="person-out"><b>{number(person.good)}</b><small className="person-good">{plural(person.good, 'годная', 'годных', 'годных')}</small>
      {person.defects > 0 && <DefectChip count={person.defects} />}</span>}
  </>
  return <li className={'person tone-' + stateTone[person.state] + (open ? ' open' : '')}>
    {expandable ? <button type="button" className="person-head" aria-expanded={open} onClick={() => setOpen(!open)}>{main}</button> : main}
    {onCall && !person.self && person.state !== 'absent' && <button type="button" className={'icon-button person-call' + (attention(person) ? ' urgent' : '')} aria-label={`Позвать: ${person.name}`}
      onClick={() => onCall(person)}><BellRing size={18} /></button>}
    {items && items.length > 0 && <ul className="person-items">{items.map(item => <li key={item.id}><span>{item.name}</span>
      <b>{number(item.good)}</b>{item.defects > 0 ? <DefectChip count={item.defects} /> : <span />}</li>)}</ul>}
    {open && <PersonDay person={person} onOpenProfile={onOpenProfile} onOpenDefects={onOpenDefects} />}
  </li>
}

/**
 * Кто сделал изделие: полоса долей (каждый — свой отрезок, внесённое со станции — жёлтым) и под ней люди,
 * их числа — ровно под числом изделия. В свёрнутой позиции видны первые трое, остальные — серым «ещё N».
 */
function Makers({ makers, all }: { makers: NonNullable<Report['makers']>; all: boolean }) {
  if (!makers.length) return null
  const shown = all ? makers : makers.slice(0, 3)
  const rest = makers.slice(shown.length).reduce((sum, maker) => sum + maker.good, 0)
  const total = makers.reduce((sum, maker) => sum + maker.good, 0)
  // Доля — в колонке, где у изделия фишка брака: глаз сразу видит, кто сделал бóльшую часть.
  const share = (good: number) => makers.length > 1 && total > 0 ? `${Math.round(good / total * 100)} %` : ''
  return <>
    {makers.length > 1 && total > 0 && <span className="makers-bar" aria-hidden="true">{shown.filter(maker => maker.good > 0).map((maker, index) =>
      <i key={maker.name + index} className={maker.station ? 'makers-station' : ''} style={{ flexGrow: maker.good }} />)}
      {rest > 0 && <i className="makers-rest" style={{ flexGrow: rest }} />}</span>}
    {shown.map((maker, index) => <span key={maker.name + index} className="maker">
      <span className="maker-name">{maker.station ? <StationMark size={17} /> : <i className="maker-key" />}{maker.name}</span>
      <b>{number(maker.good)}</b><small className="maker-share">{share(maker.good)}</small></span>)}
    {shown.length < makers.length && <span className="maker maker-more"><span className="maker-name"><i className="maker-key makers-rest" />ещё {makers.length - shown.length}</span>
      <b>{number(rest)}</b><small className="maker-share">{share(rest)}</small></span>}
  </>
}

/** Человек, который вносил на станции поста: часто его нет в «Пике», есть только номер с обедов. */
function StationPersonRow({ person }: { person: StationPerson }) {
  const { items } = person
  return <li className="person tone-run">
    <Lamp tone="run" />
    <span className="person-main">
      <span className="person-name"><b>{person.name}</b>{person.number !== null && <small className="station-person-number">№ {person.number}</small>}</span>
      <small>последняя запись в {hhmm(person.lastAt)}</small>
    </span>
    {items.length !== 1 && <span className="person-out"><b>{number(person.good)}</b><small className="person-good">{plural(person.good, 'годная', 'годных', 'годных')}</small>
      {person.defects > 0 && <DefectChip count={person.defects} />}</span>}
    <ul className="person-items">{items.map(item => <li key={item.id}><span>{item.name}</span>
      <b>{number(item.good)}</b>{item.defects > 0 ? <DefectChip count={item.defects} /> : <span />}</li>)}</ul>
  </li>
}

function ZoneRow({ zone, stats, lamp, people, repair, repairStats, report, counters, now, live, hourRange, onCall, onCallAll, onOpenPallets }: {
  zone: Zone; stats?: ZoneStats; lamp: ZoneLamp; people: Person[]; repair?: Zone; repairStats?: ZoneStats; report: Report
  counters: Counter[]; now: number; live: boolean; hourRange: [number, number]; onCall?: (person: Person) => void; onCallAll?: (people: Person[]) => void
  onOpenPallets?: () => void
}) {
  const [open, setOpen] = useState(false)
  // Позиция, где собирают палет (по настройке позиций): сюда сразу приходят годные, здесь их кладут на палеты.
  const grey = report.pallet?.zones.find(item => item.id === zone.id)
  const value = (stats ? stats.good + stats.setsGood : 0) + (grey?.palletized ?? 0)
  const intake = zone.kind === 'intake'
  const own = new Set(counters.filter(counter => counter.zone_id === zone.id).map(counter => counter.id))
  // Что именно сделано на позиции: изделие и количество, а не одно число.
  const made = report.counters.filter(item => own.has(item.id) && item.good + item.setsGood + item.defects + item.setsDefects > 0)
    .sort((a, b) => b.good + b.setsGood - a.good - a.setsGood)
  const working = people.filter(person => person.working || person.state === 'quiet')
  const station = stats?.stationPeople ?? []
  return <article className={'andon-row tone-' + lamp.tone + (open ? ' open' : '')} aria-label={zone.name}>
    <button type="button" className="andon-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Lamp tone={lamp.tone} />
      <span className="andon-name"><span className="andon-title"><ZoneCode zone={zone} /><b>{zone.name}</b></span>
        <small>{lamp.status}{live && people.length > 0 && ` · ${people.length} ${plural(people.length, 'человек', 'человека', 'человек')}`}</small></span>
      <span className="andon-value"><b>{number(value)}</b><small>{grey ? 'на палетах' : zoneVerb[zone.kind]}</small></span>
      <ChevronDown className="andon-chevron" size={18} aria-hidden="true" />
    </button>
    <div className="andon-meta">
      <PeopleDots people={people} />
      {grey && <span className="andon-grey-wait">ждут палета <b>{number(grey.waiting)}</b></span>}
      {!intake && stats?.hourly && <Sparkline values={stats.hourly} from={hourRange[0]} to={hourRange[1]} />}
      {lamp.defects > 0 && <DefectChip count={lamp.defects} share={lamp.share >= 1 ? lamp.share : undefined} />}
      {lamp.defects > 0 && (repair || stats?.repaired || stats?.scrapped) ? <span className="andon-defect-route">
        {repair ? `→ ${repair.name}` : ''}{stats?.repaired ? `, вернули ${stats.repaired}` : ''}{stats?.scrapped ? `, списано ${stats.scrapped}` : ''}</span> : null}
      {repair && repairStats && repairStats.people > 0 && <span className="andon-repair"><ZoneCode zone={repair} small /> в ремонте {repairStats.people}</span>}
    </div>
    {made.length > 0 && <ul className="andon-items">{made.map(item => <li key={item.id}><span>{item.name}</span>
      <b>{number(item.good + item.setsGood)}</b>{item.defects + item.setsDefects > 0 ? <DefectChip count={item.defects + item.setsDefects} /> : <span />}
      <Makers makers={(report.makers ?? []).filter(maker => maker.counterId === item.id)} all={open} /></li>)}</ul>}
    {open && <div className="andon-detail">
      {intake && !own.size && <p>Нет счётчиков приёмки: создайте счётчик на позиции «Шлюз».</p>}
      {grey && onOpenPallets && <button type="button" className="secondary" onClick={onOpenPallets}>Собрать палет</button>}
      {people.length ? <ul className="people-list">{people.map(person => <PersonRow key={person.id} person={person} now={now} onCall={onCall} showZone={false}
        items={madeBy(person, counters, own)} />)}</ul>
        : !station.length && <p>{live ? 'Сейчас на позиции никого нет.' : 'Кто стоял на позиции, видно только за сегодня.'}</p>}
      {station.length > 0 && <>
        <h3 className="andon-sub">Со станции</h3>
        <ul className="people-list">{station.map(person => <StationPersonRow key={`${person.name}|${person.number}`} person={person} />)}</ul>
      </>}
      {onCallAll && working.length > 1 && <button type="button" className="secondary andon-call-all" onClick={() => onCallAll(working)}>
        <BellRing size={17} /> Спросить всех на позиции</button>}
    </div>}
  </article>
}

const composeKinds: { kind: NudgeKind; label: string; text: string }[] = [
  { kind: 'come', label: 'Позвать к мастеру', text: nudgeTexts.come },
  { kind: 'quiet', label: 'Спросить, всё ли в порядке', text: nudgeTexts.quiet },
  { kind: 'shift', label: 'Напомнить начать смену', text: nudgeTexts.shift },
  { kind: 'break', label: 'Вернуть с обеда', text: nudgeTexts.break },
  { kind: 'custom', label: 'Своё сообщение', text: '' },
]

function ComposeDialog({ compose, onClose, onSent }: { compose: Compose; onClose: () => void; onSent: (nudges: Nudge[], sent: number) => void }) {
  const [kind, setKind] = useState<NudgeKind>(compose.kind)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const send = async () => {
    setSending(true); setError('')
    try {
      const result = await api<{ sent: number; nudges: Nudge[] }>('workshop/nudges', 'POST', { memberIds: compose.ids, kind, ...(kind === 'custom' && { text }) })
      onSent(result.nudges, result.sent)
    } catch (problem) { setError(message(problem)) } finally { setSending(false) }
  }
  return <Dialog title={compose.ids.length > 1 ? 'Позвать' : `Позвать: ${compose.names[0]}`} onClose={onClose}>
    <form className="form compose" onSubmit={event => { event.preventDefault(); void send() }}>
      {compose.ids.length > 1 && <p className="compose-to">{compose.names.join(', ')}</p>}
      {compose.reason && <p className="compose-reason">{compose.reason}</p>}
      <fieldset className="compose-kinds"><legend className="sr-only">Что передать</legend>
        {composeKinds.map(option => <label key={option.kind} className={'compose-kind' + (kind === option.kind ? ' current' : '')}>
          <input type="radio" name="kind" value={option.kind} checked={kind === option.kind} onChange={() => setKind(option.kind)} />
          <span><b>{option.label}</b>{option.text && <small>{option.text}</small>}</span>
        </label>)}
      </fieldset>
      {kind === 'custom' && <label>Сообщение<textarea required maxLength={300} rows={3} value={text} onChange={event => setText(event.target.value)}
        placeholder="Например: после обеда все на Тест" /></label>}
      <p className="edit-hint">Придёт в Telegram от бота. В «Пике» появится плашка с ответами «{nudgeAnswers[kind]}» и «Нужна помощь».</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary" disabled={sending || (kind === 'custom' && !text.trim())}><Send size={17} /> Отправить</button>
    </form>
  </Dialog>
}

function Counting({ report }: { report: Report }) {
  const share = (part: number, whole: number) => whole ? Math.round(part / whole * 100) : 0
  const tapped = report.hourly ?? [], manual = report.hourlyManual ?? []
  const first = tapped.findIndex((value, hour) => value + (manual[hour] ?? 0) > 0)
  const last = 23 - [...tapped].reverse().findIndex((value, index) => value + (manual[23 - index] ?? 0) > 0)
  const all = report.manual ? report.manual.manual + report.manual.tapped : 0
  if (!report.manual || !all || first < 0) return null
  const from = Math.min(first, 8), to = Math.max(last, 17)
  const range = Array.from({ length: to - from + 1 }, (_, index) => from + index)
  const peak = Math.max(1, ...range.map(hour => tapped[hour] + manual[hour]))
  // Список — только тех, кто переносит с листка: остальные считают нажатиями, повторять всех незачем.
  const people = report.people.filter(person => (person.manual ?? 0) > 0)
    .sort((a, b) => share(b.manual ?? 0, (b.manual ?? 0) + (b.tapped ?? 0)) - share(a.manual ?? 0, (a.manual ?? 0) + (a.tapped ?? 0)))
  return <section className="card workshop-panel counting" aria-labelledby="counting-title">
    <h2 id="counting-title">Как считают</h2>
    <p className="counting-lead"><b>{share(report.manual.manual, all)}%</b> внесено вручную (готовым подсчётом), остальное — нажатиями по ходу работы.</p>
    <div className="counting-hours" role="img" aria-label={range.map(hour => `${hour}:00 — нажатия ${tapped[hour]}, вручную ${manual[hour]}`).join('; ')}>
      {range.map(hour => <div key={hour} className="counting-hour">
        <span className="counting-bar">
          <i className="counting-manual" style={{ height: `${manual[hour] / peak * 100}%` }} />
          <i className="counting-tapped" style={{ height: `${tapped[hour] / peak * 100}%` }} />
        </span>
        <small>{hour}</small>
      </div>)}
    </div>
    <p className="counting-legend"><span><i className="counting-tapped" /> нажатия</span><span><i className="counting-manual" /> вручную</span></p>
    {people.length > 0 && <ul className="counting-people">
      {people.map(person => {
        const total = (person.manual ?? 0) + (person.tapped ?? 0)
        return <li key={person.id}><span>{person.name}</span><b>{share(person.manual ?? 0, total)}% вручную</b><small>{total} шт.</small></li>
      })}
    </ul>}
  </section>
}

function CounterTable({ counters }: { counters: Report['counters'] }) {
  if (!counters.length) return <p className="card empty">За период выпуска нет.</p>
  const peak = Math.max(1, ...counters.map(item => item.good + item.setsGood + item.defects + item.setsDefects))
  return <ul className="card counter-table">{counters.map(item => {
    const good = item.good + item.setsGood, defects = item.defects + item.setsDefects
    return <li key={item.id}>
      <span className="counter-table-name"><b>{item.name}</b><small>{item.final === false ? 'промежуточное' : 'конечное изделие'}
        {item.closed ? ` · партий ${item.closed}` : ''}{item.setsGood || item.setsDefects ? ' · комплекты' : ''}</small></span>
      <span className="counter-table-bar" aria-hidden="true"><i className="good" style={{ width: `${good / peak * 100}%` }} />
        {defects > 0 && <i className="bad" style={{ width: `${Math.max(2, defects / peak * 100)}%` }} />}</span>
      <span className="counter-table-value"><b>{number(good)}</b>{defects > 0 && <small>брак {number(defects)} · {percent(defects, good + defects).toLocaleString('ru-RU')} %</small>}</span>
    </li>
  })}</ul>
}

type Filter = 'all' | 'attention' | 'work' | 'break' | 'out'
const filters: { key: Filter; label: string; test: (person: Person) => boolean }[] = [
  { key: 'all', label: 'Все', test: () => true },
  { key: 'attention', label: 'Внимание', test: attention },
  { key: 'work', label: 'В работе', test: person => person.state === 'work' },
  { key: 'break', label: 'Обед', test: person => person.state === 'break' || person.state === 'long-break' },
  { key: 'out', label: 'Не на смене', test: person => ['no-shift', 'off', 'absent', 'unknown'].includes(person.state) },
]

type WorkshopView = 'zones' | 'people' | 'settings'
// Последний открытый раздел: после профиля человека «Назад» возвращает туда же.
let lastWorkshopView: WorkshopView = 'zones'

export function Workshop({ counters, onOpenDefects, onOpenProfile, onOpenPallets, canMark = false, me, settings }: {
  /** Настройки цеха (только мастеру и админу). */
  settings?: ReactNode
  counters: Counter[]; onOpenDefects?: (people?: string[]) => void; onOpenProfile?: (id: string) => void; onOpenPallets?: () => void; canMark?: boolean; me?: string
}) {
  const [counter, setCounter] = useState('')
  const [period, setPeriod] = useState('today')
  const [revision, setRevision] = useState(0)
  const [report, setReport] = useState<{ key: string; data: Report; at: number }>()
  const [base, setBase] = useState<{ key: string; hourly: number[]; label: string }>()
  const [rows, setRows] = useState<AttendanceRow[]>()
  const [error, setError] = useState('')
  const [compose, setCompose] = useState<Compose>()
  const [sentNote, setSentNote] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [readyOpen, setReadyOpen] = useState(false)
  // Люди и настройки — отдельными разделами: до них не надо листать через все позиции.
  const [view, setViewState] = useState<WorkshopView>(lastWorkshopView)
  const setView = (next: WorkshopView) => { lastWorkshopView = next; setViewState(next) }
  const zones = useZones()
  const key = period + ':' + counter
  const data = report?.key === key ? report.data : undefined
  const live = period === 'today'

  useEffect(() => {
    let active = true
    let loading = false
    const load = async () => {
      if (loading || document.hidden) return
      loading = true
      const params = new URLSearchParams(periodBounds(period))
      if (counter) params.set('counter', counter)
      const tz = deviceZone()
      if (tz) params.set('tz', tz)
      try {
        const [data, attendance] = await Promise.all([api<Report>('summary/workshop?' + params),
          canMark && period === 'today' ? api<AttendanceRow[]>('attendance?day=' + moscowDay(Date.now())).catch(() => undefined) : undefined])
        if (active) { setReport({ key, data, at: Date.now() }); setError(''); if (attendance) setRows(attendance) }
      } catch (problem) {
        if (active) setError(message(problem))
      } finally { loading = false }
    }
    void load()
    const interval = window.setInterval(load, 30_000)
    const visible = () => { if (!document.hidden) void load() }
    document.addEventListener('visibilitychange', visible)
    return () => { active = false; clearInterval(interval); document.removeEventListener('visibilitychange', visible) }
  }, [canMark, counter, key, period, revision])

  // База сравнения — прошлый рабочий день целиком. Один запрос при смене счётчика, без опроса.
  useEffect(() => {
    if (period !== 'today') return
    let active = true
    const previous = previousWorkday(Date.now())
    const params = new URLSearchParams({ from: previous.from, to: previous.to })
    if (counter) params.set('counter', counter)
    const tz = deviceZone()
    if (tz) params.set('tz', tz)
    void api<Report>('summary/workshop?' + params)
      .then(result => { if (active && result.hourlyOutput) setBase({ key: counter, hourly: result.hourlyOutput, label: previous.label }) })
      .catch(() => {})
    return () => { active = false }
  }, [counter, period])

  const now = report?.at ?? Date.now()
  const all = workZones(zones)
  const routeZones = all.filter(zone => zone.kind !== 'repair')
  const people = data ? buildPeople(data, rows, zones, now, live).map(person => ({ ...person, self: person.id === me })) : []
  const call = canMark ? (person: Person) => setCompose({ ids: [person.id], names: [person.name],
    kind: person.state === 'no-shift' ? 'shift' : person.state === 'long-break' ? 'break' : person.state === 'quiet' ? 'quiet' : 'come' }) : undefined
  const callAll = canMark ? (group: Person[], kind: NudgeKind = 'quiet', reason?: string) =>
    setCompose({ ids: group.map(person => person.id), names: group.map(person => person.name), kind, reason }) : undefined

  const header = <>
    <div className="workshop-title">
      <h1>Цех</h1>{report && <small>обновлено в {time(report.at)}</small>}
    </div>
    <div className="team-switch workshop-switch" role="tablist" aria-label="Раздел цеха">
      <button role="tab" aria-selected={view === 'zones'} onClick={() => setView('zones')}>Позиции</button>
      <button role="tab" aria-selected={view === 'people'} onClick={() => setView('people')}>Люди{people.length > 0 && <span className="workshop-switch-count">{people.length}</span>}</button>
      {settings && <button role="tab" aria-selected={view === 'settings'} onClick={() => setView('settings')}>Настройки</button>}
    </div>
    {view !== 'settings' && <div className="filters card workshop-filters">
      <label><span className="sr-only">Период</span><Select value={period} onChange={event => { setError(''); setPeriod(event.target.value) }}>
        <option value="today">Сегодня</option><option value="yesterday">Вчера</option><option value="week">Последние 7 дней</option>
      </Select></label>
      <label><span className="sr-only">Счётчик</span><Select value={counter} onChange={event => { setError(''); setCounter(event.target.value) }}>
        <option value="">Весь цех</option>{counters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Select></label>
    </div>}
    {error && <p className="form-error" role="alert">{error} <button type="button" className="link-button" onClick={() => setRevision(n => n + 1)}>Повторить</button></p>}
  </>

  if (view === 'settings') return <section className="workshop">{header}{settings}</section>
  if (!data) return <section className="workshop">{header}{!error && <p role="status">Загружаем…</p>}</section>

  // ——— Расчёты для табло ———
  const stats = new Map(data.zones?.map(item => [item.id, item]))
  const lamps = new Map(routeZones.map(zone => [zone.id, zoneLamp(zone, stats.get(zone.id), people, now, live && !counter)]))
  const totals: WorkshopTotals = data.totals
  const ready = totals.good + totals.setsGood
  const made = ready + totals.defects + totals.setsDefects
  const defects = totals.defects + totals.setsDefects
  // Рабочий день задан по Москве; на графике — в часах телефона. Через полночь не переносим: тогда весь день.
  const dayEnd = moscowAt(data.schedule?.ends ?? '18:00', now)
  const scheduleFrom = localHours(moscowAt(data.schedule?.starts ?? '09:00', now)), scheduleTo = localHours(dayEnd)
  const schedule = scheduleFrom < scheduleTo ? { from: scheduleFrom, to: scheduleTo } : { from: 1, to: 23 }
  const nowH = localHours(now)
  const hourly = data.hourlyOutput ?? []
  const firstHour = hourly.findIndex(Boolean), lastHour = 23 - [...hourly].reverse().findIndex(Boolean)
  const chartFrom = Math.min(Math.floor(schedule.from) - 1, firstHour < 0 ? 24 : firstHour)
  const chartTo = Math.max(Math.ceil(schedule.to), live ? Math.ceil(nowH) : lastHour + 1)
  const baseline = live && base?.key === counter && base.hourly.some(Boolean) ? base : undefined
  const baseNow = baseline ? cumulative(baseline.hourly, nowH) : 0
  const todayNow = cumulative(hourly, 24)
  const delta = baseline && baseNow > 0 ? todayNow - Math.round(baseNow) : undefined
  const projection = baseline && baseNow > 0 && nowH < schedule.to && nowH > schedule.from + .5
    ? Math.round(todayNow * cumulative(baseline.hourly, schedule.to) / baseNow) : undefined
  const onShift = people.filter(person => person.working || ['quiet', 'break', 'long-break'].includes(person.state))
  const resting = people.filter(person => person.state === 'break' || person.state === 'long-break')
  const present = rows?.filter(row => row.present === true || (row.present === null && (row.shiftStartedAt || row.rollCallAt))).length

  // ——— Сигналы ———
  const signals: Signal[] = []
  if (live && !counter) {
    for (const person of people.filter(item => item.state === 'help')) signals.push({ key: 'help' + person.id, tone: 'alarm',
      title: <><b>{person.name}</b> просит помощи</>, detail: person.zone?.name,
      action: call && { label: 'Позвать', run: () => setCompose({ ids: [person.id], names: [person.name], kind: 'come' }) } })
    const quietZones = new Set<string>()
    for (const zone of routeZones) {
      const lamp = lamps.get(zone.id)!
      const here = people.filter(person => person.zone?.id === zone.id && person.state === 'quiet')
      if (lamp.tone === 'alarm' && lamp.quietMin !== undefined) {
        quietZones.add(zone.id)
        const asked = here.length > 0 && here.every(person => person.nudge && !person.nudge.answer && Date.parse(person.nudge.sentAt) > now - 30 * 60_000)
        signals.push({ key: 'quiet' + zone.id, tone: 'alarm', title: <><b>{zone.name}</b>: пиков нет {lamp.quietMin} мин</>,
          detail: asked ? `Спросили в ${time(here[0].nudge!.sentAt)}, ждём ответа: ${names(here)}` : `На позиции: ${names(here)}`,
          action: callAll && here.length ? { label: asked ? 'Ещё раз' : 'Спросить', run: () => callAll(here, 'quiet', `${zone.name}: пиков нет ${lamp.quietMin} мин.`) } : undefined })
      }
    }
    for (const person of people.filter(item => item.state === 'quiet' && !(item.zone && quietZones.has(item.zone.id)))) {
      const asked = person.nudge && !person.nudge.answer && Date.parse(person.nudge.sentAt) > now - 30 * 60_000
      signals.push({ key: 'pq' + person.id, tone: 'warn', title: <><b>{person.name}</b>: пиков нет {person.quietMin} мин</>,
        detail: asked ? `Спросили в ${time(person.nudge!.sentAt)}, ждём ответа` : person.zone?.name,
        action: call && { label: asked ? 'Ещё раз' : 'Спросить', run: () => call(person) } })
    }
    for (const zone of routeZones) {
      const lamp = lamps.get(zone.id)!
      if (lamp.defects >= 3 && lamp.share >= DEFECT_SHARE) signals.push({ key: 'defect' + zone.id, tone: 'warn',
        title: <><b>{zone.name}</b>: брак {lamp.share.toLocaleString('ru-RU')} %</>, detail: `${lamp.defects} из ${number(Math.round(lamp.defects / lamp.share * 100))} шт. за сегодня`,
        action: onOpenDefects && { label: 'Брак', run: () => onOpenDefects() } })
    }
    const late = people.filter(person => person.state === 'long-break')
    if (late.length) signals.push({ key: 'break', tone: 'warn',
      title: late.length === 1 ? <><b>{late[0].name}</b>: обед {late[0].breakMin} мин</> : <>{late.length} {plural(late.length, 'человек', 'человека', 'человек')} на обеде дольше {LONG_BREAK_MIN} мин</>,
      detail: late.length > 1 ? names(late) : undefined, action: callAll && { label: 'Позвать', run: () => callAll(late, 'break') } })
    const noShift = people.filter(person => person.state === 'no-shift')
    if (noShift.length) signals.push({ key: 'shift', tone: 'warn',
      title: <>{noShift.length} {plural(noShift.length, 'вышел', 'вышли', 'вышли')}, но не {plural(noShift.length, 'начал', 'начали', 'начали')} смену</>,
      detail: `${names(noShift)}. Пики без смены не считаются.`, action: callAll && { label: 'Напомнить', run: () => callAll(noShift, 'shift') } })
  }
  if (delta !== undefined && baseNow >= 20 && delta / baseNow <= -0.15) signals.push({ key: 'pace', tone: 'warn',
    title: <>Темп ниже, чем {baseline!.label}, на {Math.round(-delta / baseNow * 100)} %</>,
    detail: `К ${time(now)} ${baseline!.label} было ${number(Math.round(baseNow))}, сейчас ${number(todayNow)}.` })
  const alarms = signals.filter(signal => signal.tone === 'alarm').length
  const verdict = !live ? { tone: 'run' as Tone, text: period === 'yesterday' ? 'Итоги вчерашнего дня' : 'Итоги за 7 дней' }
    : !data.active.length ? { tone: 'off' as Tone, text: 'Открытых смен нет' }
    : signals.length ? { tone: (alarms ? 'alarm' : 'warn') as Tone, text: `Требует внимания: ${signals.length}` }
    : { tone: 'run' as Tone, text: CALM }

  const readyZones = routeZones.filter(zone => zone.kind === 'output' || zone.kind === 'test')
  const zoneValue = (zone: Zone) => (stats.get(zone.id)?.good ?? 0) + (stats.get(zone.id)?.setsGood ?? 0)
  const zoneReady = readyZones.reduce((sum, zone) => sum + zoneValue(zone), 0)
  // Одно «Готово»: конечные изделия, если их отметили; иначе — позиции выпуска (конвейер и тест). Не ноль из-за пустой настройки.
  const byFinal = Boolean(counter) || Boolean(data.finalNames?.length)
  const allDefects = data.counters.reduce((sum, item) => sum + item.defects + item.setsDefects, 0)
  const heroReady = byFinal ? ready : zoneReady
  const heroDefects = byFinal ? defects : allDefects
  const heroMade = byFinal ? made : heroReady + allDefects
  // Из чего сложилось «Готово»: те же счётчики, что в числе, — по изделиям и людям.
  const readyIds = new Set(counter ? [counter] : byFinal ? data.counters.filter(item => item.final).map(item => item.id)
    : counters.filter(item => readyZones.some(zone => zone.id === item.zone_id)).map(item => item.id))
  const readyItems = data.counters.filter(item => readyIds.has(item.id) && item.good + item.setsGood + item.defects + item.setsDefects > 0)
    .sort((a, b) => b.good + b.setsGood - a.good - a.setsGood)
  const hourRange: [number, number] = [Math.max(0, Math.floor(chartFrom)), Math.min(24, Math.ceil(chartTo))]
  const shown = people.filter(filters.find(item => item.key === filter)!.test)
  const palletZones = (data.pallet?.zones ?? []).map(item => all.find(zone => zone.id === item.id)).filter(Boolean)
  const palletWhere = palletZones.length === 1 ? 'в зоне «' + palletZones[0]!.name + '»' : 'сейчас'
  const periodWord = period === 'today' ? 'сегодня' : period === 'yesterday' ? 'вчера' : 'за 7 дней'

  return <section className="workshop">
    {header}

    {view === 'zones' && <>
    <section className={'card pulse tone-' + verdict.tone} aria-label="Выпуск за период">
      {/* Полоса-сигнал на всю ширину: цвет — состояние цеха, под ним — почему так. */}
      {verdict.text !== CALM && <div className="pulse-verdict"><Lamp tone={verdict.tone} /><p><b>{verdict.text}</b></p></div>}
      <div className="pulse-figure">
        <button type="button" className="pulse-open" disabled={!readyItems.length} onClick={() => setReadyOpen(true)}>
          <span className="pulse-label">Готово {periodWord}</span>
          <span className="pulse-number-line"><b className="pulse-number">{number(heroReady)}</b>{readyItems.length > 0 && <ChevronRight className="pulse-chevron" size={26} aria-hidden="true" />}</span>
        </button>
        {delta !== undefined && <span className={'pulse-delta ' + (delta >= 0 ? 'up' : 'down')}>
          {delta === 0 ? `Столько же, сколько ${baseline!.label} к ${time(now)}`
            : `На ${number(Math.abs(delta))} ${delta > 0 ? 'больше' : 'меньше'}, чем ${baseline!.label} к ${time(now)}`}</span>}
        {projection !== undefined && <span className="pulse-projection">К {time(dayEnd)} будет около {number(projection)}, если темп как {baseline!.label}</span>}
      </div>
      <dl className="pulse-strip">
        <div className={heroDefects && percent(heroDefects, heroMade) >= DEFECT_SHARE ? 'hot' : ''}><dt>Брак</dt><dd>{onOpenDefects && heroDefects > 0
          ? <button type="button" className="pulse-cell-open" aria-label="Открыть брак" onClick={() => onOpenDefects()}>{number(heroDefects)}</button> : number(heroDefects)}
          <small>{percent(heroDefects, heroMade).toLocaleString('ru-RU')} %</small></dd></div>
        {Boolean(totals.setsGood || totals.setsDefects) && <div><dt>Комплекты</dt><dd>{number(totals.setsGood)}<small>брак {totals.setsDefects}</small></dd></div>}
        {live && <div><dt>На смене</dt><dd>{onShift.length}{present !== undefined && <small>из {present}</small>}</dd></div>}
        {live && <div><dt>На обеде</dt><dd>{resting.length}{resting.some(person => person.state === 'long-break') && <small>есть дольше {LONG_BREAK_MIN} мин</small>}</dd></div>}
        {data.pallet && data.pallet.zones.length > 0 && <div><dt>Ждут палета</dt><dd>{number(data.pallet.waiting)}<small>{palletWhere}</small></dd></div>}
        {data.pallet && data.pallet.zones.length > 0 && <div><dt>На палетах</dt><dd>{number(data.pallet.palletized)}<small>{periodWord}</small></dd></div>}
        {(!live || totals.closed > 0) && <div><dt>Партий</dt><dd>{number(totals.closed)}</dd></div>}
      </dl>
    </section>

    {readyOpen && <Dialog title={`Готово ${periodWord}: ${number(heroReady)}`} onClose={() => setReadyOpen(false)}>
      <ul className="andon-items ready-items">{readyItems.map(item => <li key={item.id}><span>{item.name}</span>
        <b>{number(item.good + item.setsGood)}</b>{item.defects + item.setsDefects > 0 ? <DefectChip count={item.defects + item.setsDefects} /> : <span />}
        <Makers makers={(data.makers ?? []).filter(maker => maker.counterId === item.id)} all /></li>)}</ul>
    </Dialog>}

    {live && !counter && (signals.length > 0 || sentNote) && <section className="signals" aria-label="Сигналы">
      {signals.length ? <ul>{signals.map(signal => <li key={signal.key} className={'signal tone-' + signal.tone}>
        <Lamp tone={signal.tone} />
        <span className="signal-text"><span>{signal.title}</span>{signal.detail && <small>{signal.detail}</small>}</span>
        {signal.action && <button type="button" className={signal.tone === 'alarm' ? 'primary' : 'secondary'} onClick={signal.action.run}>{signal.action.label}</button>}
      </li>)}</ul>
        : null}
      {sentNote && <p className="signals-sent" role="status">{sentNote}</p>}
    </section>}

    {period !== 'week' && hourly.some(Boolean) && <section className="card pace-card" aria-labelledby="pace-title">
      <h2 id="pace-title">Темп дня</h2>
      <PaceChart today={hourly} base={baseline?.hourly} baseLabel={baseline?.label}
        from={chartFrom} to={chartTo} now={live ? nowH : undefined} projection={projection} />
    </section>}

    {!counter && routeZones.length > 0 && data.zones && <section className="andon" aria-label="Цех по позициям">
      <h2>Позиции</h2>
      <div className="andon-board">
        {routeZones.map(zone => {
          const repair = all.find(item => item.id === zone.repairZone)
          const here = people.filter(person => person.zone?.id === zone.id)
          return <ZoneRow key={zone.id} zone={zone} stats={stats.get(zone.id)} lamp={lamps.get(zone.id)!} people={here}
            repair={repair} repairStats={repair && stats.get(repair.id)} report={data} counters={counters} now={now} live={live}
            hourRange={hourRange} onCall={call} onCallAll={callAll && (group => callAll(group, 'quiet'))} onOpenPallets={onOpenPallets} />
        })}
      </div>
    </section>}

    {(counter || !routeZones.length) && <section className="breakdown" aria-label="По счётчикам">
      <h2>По счётчикам</h2>
      <CounterTable counters={data.counters} />
    </section>}
    </>}

    {view === 'people' && <section className="crew" aria-label="Люди">
      {live && <div className="crew-head"><small>на смене {onShift.length}{resting.length ? `, из них на обеде ${resting.length}` : ''}</small></div>}
      {live && canMark && <RollCallPanel />}
      {live && canMark && rows && <Attendance rows={rows} onRows={setRows} />}
      {live && people.length > 0 && <div className="chips" role="group" aria-label="Показать">
        {filters.map(item => {
          const count = people.filter(item.test).length
          return (item.key === 'all' || count > 0) && <button key={item.key} type="button" aria-pressed={filter === item.key}
            className={item.key === 'attention' ? 'chip-attention' : ''} onClick={() => setFilter(item.key)}>{item.label} <span>{count}</span></button>
        })}
      </div>}
      {people.length ? <ul className="card people-list">{shown.map(person => <PersonRow key={person.id} person={person} now={now} onCall={live ? call : undefined}
        items={madeBy(person, counters)} onOpenProfile={canMark ? onOpenProfile : undefined} onOpenDefects={onOpenDefects} />)}</ul>
        : <p className="card empty">{live ? 'Сегодня никто не начинал смену.' : 'За период никто не считал.'}</p>}
      {canMark && <details className="card workshop-counting"><summary>Как считали: нажатиями или вручную</summary><Counting report={data} /></details>}
    </section>}


    {compose && <ComposeDialog compose={compose} onClose={() => setCompose(undefined)} onSent={(nudges, sent) => {
      setSentNote(sent ? `Позвали: ${compose.names.join(', ')}. Ответ появится в строке человека.`
        : 'Эту просьбу уже отправили меньше 3 минут назад. Ждём ответа.')
      setCompose(undefined)
      setReport(current => current && { ...current, data: { ...current.data, nudges } })
    }} />}
  </section>
}

/** Рассылка сводок цеха в Telegram: подключается в профиле, а не на табло. */
export function WorkshopSubscription() {
  const [subscription, setSubscription] = useState<Subscription>()
  const [subscriptionError, setSubscriptionError] = useState('')
  const [saving, setSaving] = useState(false)
  const [sample, setSample] = useState('')
  useEffect(() => {
    let active = true
    void api<Subscription>('workshop/subscription')
      .then(result => { if (active) setSubscription(result) })
      .catch(problem => { if (active) setSubscriptionError(message(problem)) })
    return () => { active = false }
  }, [])

  async function changeSubscription(enabled: boolean) {
    setSaving(true)
    setSubscriptionError('')
    try { setSubscription(await api<Subscription>('workshop/subscription', 'POST', { enabled })) }
    catch (problem) { setSubscriptionError(message(problem)) }
    finally { setSaving(false) }
  }

  async function sendSample() {
    setSaving(true)
    setSubscriptionError('')
    setSample('')
    try { await api('workshop/sample', 'POST', {}); setSample('Отправили вам в Telegram: итог переклички и сводку цеха.') }
    catch (problem) { setSubscriptionError(message(problem)) }
    finally { setSaving(false) }
  }

  return <section className="card workshop-panel workshop-subscription">
    <h2>Сводки в Telegram</h2>
    <p>Будни, 11:00, 13:00, 16:00 и 18:00. За интервал и с начала дня.</p>
    {subscription?.bot && <a className="link-button" href={`https://t.me/${subscription.bot}`} target="_blank" rel="noreferrer">Открыть чат бота и нажать «Старт»</a>}
    {subscription && <button type="button" className={subscription.enabled ? 'secondary' : 'primary'} disabled={saving}
      onClick={() => void changeSubscription(!subscription.enabled)}>
      {subscription.enabled ? 'Отключить рассылку' : 'Подключить рассылку'}
    </button>}
    {subscription && <button type="button" className="secondary" disabled={saving} onClick={() => void sendSample()}>Прислать мне пример</button>}
    {sample && <p role="status">{sample}</p>}
    {subscription?.lastDelivery === 'blocked' && <p>Telegram не принял последнее сообщение. Проверьте, что бот запущен и разблокирован.</p>}
    {subscriptionError && <p className="form-error" role="alert">{subscriptionError}</p>}
  </section>
}
