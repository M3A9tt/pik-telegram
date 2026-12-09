'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight } from 'lucide-react'
import { api, duration, fullscreenPreferred, fullscreenSupported, message, setFullscreen } from '../lib/client'
import { HomeScreenRow } from './home-screen'
import { useBack } from '../lib/back'
import { DefectChip } from './art'
import { roles, type ProfileActivity, type ProfileView, type RepairStatus, type Shift } from '../lib/types'

const activityTitle: Record<ProfileActivity['kind'], string> = {
  unit: 'Добавление единицы', defect: 'Отметка брака', close: 'Закрытие партии',
  edit: 'Правка подсчёта', mode: 'Смена типа подсчёта', delete: 'Удаление партии', add: 'Готовый подсчёт',
  start: 'Начало смены', pause: 'Начало обеда', resume: 'Конец обеда', end: 'Конец смены',
}

function dateTime(at: string) {
  return new Date(at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
}

const repairLabels: Record<RepairStatus, [string, string]> = {
  new: ['Ждёт решения', 'wait'], repair: ['На ремонте', 'repair'], inspection: ['На ремонте', 'repair'],
  good: ['Годен после ремонта', 'good'], scrapped: ['Списан', 'off'],
}
const deviceZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined } }
const clock = (at: string | number) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
const sameDay = (at: string, date = new Date()) => new Date(at).toDateString() === date.toDateString()
const weekday = (date: string) => new Date(date + 'T12:00:00').toLocaleDateString('ru-RU', { weekday: 'short' })
const count = (value: number) => value.toLocaleString('ru-RU')
const share = (part: number, whole: number) => whole ? (Math.round(part / whole * 1000) / 10).toLocaleString('ru-RU') : '0'

/** Сколько минут человек сегодня отработал в смене и сколько был на обеде. */
function shiftMinutes(shift: Shift | null, now: number) {
  if (!shift || !(sameDay(shift.startedAt) || !shift.endedAt)) return undefined
  const end = shift.endedAt ? Date.parse(shift.endedAt) : now
  const rest = shift.breaks.reduce((sum, item) => sum + (item.endedAt ? Date.parse(item.endedAt) : end) - Date.parse(item.startedAt), 0)
  return { worked: Math.max(0, (end - Date.parse(shift.startedAt) - rest) / 60_000), rest: rest / 60_000 }
}

function ShiftChip({ shift, active, now }: { shift: Shift | null; active: boolean; now: number }) {
  if (!active) return <span className="profile-chip off">Доступ закрыт</span>
  if (!shift || (shift.endedAt && !sameDay(shift.endedAt))) return <span className="profile-chip off">Не на смене</span>
  if (shift.endedAt) return <span className="profile-chip off">Смена закрыта в {clock(shift.endedAt)}</span>
  const rest = shift.breaks.find(item => !item.endedAt)
  if (rest) return <span className="profile-chip rest"><i aria-hidden />На обеде с {clock(rest.startedAt)}</span>
  return <span className="profile-chip on"><i aria-hidden />На смене с {clock(shift.startedAt)} · {duration(now - Date.parse(shift.startedAt))}</span>
}

/** Номер и пин со станции поста один раз связывают записи станции с этим Telegram. */
function StationLink({ onLinked }: { onLinked: () => void }) {
  const [open, setOpen] = useState(false)
  const [number, setNumber] = useState('')
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!open) return <button type="button" className="card profile-row station-link-open" onClick={() => setOpen(true)}>
    <span>Связать номер станции</span><ChevronRight size={18} aria-hidden />
  </button>
  return <form className="card form station-link" aria-label="Номер станции" onSubmit={event => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    void api('stations/link', 'POST', { number: Number(number), pin })
      .then(onLinked)
      .catch(problem => { setError(message(problem)); setPin('') })
      .finally(() => setBusy(false))
  }}>
    <h2>Номер станции</h2>
    <div className="station-link-fields">
      <label>Номер<input inputMode="numeric" autoComplete="off" autoFocus value={number}
        onChange={event => setNumber(event.target.value.replace(/\D/g, '').slice(0, 7))} /></label>
      <label>Пин<input inputMode="numeric" type="password" autoComplete="off" value={pin}
        onChange={event => setPin(event.target.value.replace(/\D/g, '').slice(0, 4))} /></label>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button type="submit" className="primary" disabled={busy || !number || pin.length !== 4}>Связать</button>
  </form>
}

export function Profile({ id, own, onBack, onTour, onJournal, rejected = 0, actions }: {
  id: string; own: boolean; onBack: () => void; onTour?: () => void; onJournal?: () => void; rejected?: number; actions?: ReactNode
}) {
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState<ProfileView>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [fullscreen, setFullscreenState] = useState<boolean>()
  useBack(!own && onBack)
  useEffect(() => { if (fullscreenSupported()) setFullscreenState(fullscreenPreferred()) }, [])

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    const params = new URLSearchParams({ offset: String(offset) })
    const tz = deviceZone()
    if (tz) params.set('tz', tz)
    void api<ProfileView>(`profiles/${id}?${params}`)
      .then(result => { if (active) { setData(result); setNow(Date.now()) } })
      .catch(problem => { if (active) setError(message(problem)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [id, offset, revision])
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])


  const day = data?.day
  const made = day ? day.good + day.setsGood : 0
  const flawed = day ? day.defects + day.setsDefects : 0
  const minutes = data ? shiftMinutes(data.shift, now) : undefined
  const pace = minutes && minutes.worked >= 15 ? Math.round(made / (minutes.worked / 60)) : undefined
  // Часы на полосках: от начала смены (или первого добавления) до текущего часа.
  const hours = (() => {
    if (!day || !made) return []
    const touched = day.hourly.flatMap((value, hour) => value ? [hour] : [])
    let from = touched[0], to = touched.at(-1)!
    if (data?.shift && sameDay(data.shift.startedAt)) from = Math.min(from, new Date(data.shift.startedAt).getHours())
    if (data?.shift && !data.shift.endedAt) to = Math.max(to, new Date(now).getHours())
    return Array.from({ length: to - from + 1 }, (_, index) => ({ hour: from + index, value: Math.max(0, day.hourly[from + index]) }))
  })()
  const peak = Math.max(1, ...hours.map(item => item.value))
  const busiest = Math.max(1, ...(day?.counters.map(item => item.good) ?? []))
  const weekPeak = Math.max(1, ...(day?.week.map(item => item.good) ?? []))
  const weekDays = day?.week.filter(item => item.good > 0 || item.defects > 0) ?? []
  const weekGood = weekDays.reduce((sum, item) => sum + item.good, 0)
  const weekDefects = weekDays.reduce((sum, item) => sum + item.defects, 0)
  const ahead = day?.usual ? made - day.usual.byNow : undefined

  return <section className="profile">
    {!own && <button className="link-button" onClick={onBack}><ArrowLeft size={17} /> Назад</button>}
    <h1>{own ? 'Мой профиль' : 'Профиль сотрудника'}</h1>
    {error && <div className="card empty" role="alert"><p>{error}</p><button className="secondary" onClick={() => setRevision(value => value + 1)}>Повторить</button></div>}
    {!data && loading && <p>Загружаем профиль…</p>}
    {data && day && <>
      <div className="card profile-card">
        <span className="profile-avatar" aria-hidden>{data.person.name.trim()[0]?.toUpperCase()}</span>
        <div>
          <h2>{data.person.name}</h2>
          <p>{[roles[data.person.role], data.person.job].filter(Boolean).join(' · ')}</p>
          <ShiftChip shift={data.shift} active={data.person.active} now={now} />
        </div>
        {actions && <div className="profile-actions">{actions}</div>}
      </div>
      {data.person.stationNumber !== null && <div className="card profile-number">
        <span>{own ? 'Ваш номер на станции поста' : 'Номер на станции поста'}</span><strong>{data.person.stationNumber}</strong>
      </div>}
      {own && data.stations && data.person.stationNumber === null && <StationLink onLinked={() => setRevision(value => value + 1)} />}

      <section className="card profile-today" aria-label="Сегодня">
        <div className="profile-today-top">
          <span className="profile-label">Сегодня</span>
          <p className="profile-figure"><strong>{count(made)}</strong><span>годных</span></p>
          <p className="profile-compare">
            {!made && !day.usual ? 'Сегодня добавлений пока нет.'
              : day.usual ? <>Обычно к этому часу {count(day.usual.byNow)}, за день — {count(day.usual.good)}
                {ahead !== undefined && ahead !== 0 && <> · сейчас <b className={ahead > 0 ? 'up' : 'down'}>{ahead > 0 ? '+' : '−'}{count(Math.abs(ahead))}</b></>}</>
              : 'Сравнение с обычным днём появится после первого полного дня.'}
          </p>
        </div>
        {hours.length > 0 && <div className="profile-hours" role="img" aria-label={hours.map(item => `${item.hour}:00 — ${item.value}`).join(', ')}>
          {hours.map(item => <div key={item.hour}><b className="profile-slot"><i className={item.value ? undefined : 'none'} style={{ height: item.value ? `${Math.max(12, item.value / peak * 100)}%` : undefined }} /></b><span>{item.hour}</span></div>)}
        </div>}
        <dl className="profile-strip">
          <div className={flawed ? 'hot' : undefined}><dt>Брак</dt><dd>{count(flawed)}<small>{share(flawed, made + flawed)} %</small></dd></div>
          <div><dt>Темп</dt><dd>{pace === undefined ? '—' : count(pace)}<small>в час</small></dd></div>
          <div><dt>Партий</dt><dd>{count(day.closed)}<small>закрыто</small></dd></div>
          <div><dt>Обед</dt><dd>{minutes ? count(Math.round(minutes.rest)) : '—'}<small>мин</small></dd></div>
        </dl>
      </section>

      {day.counters.length > 0 && <>
        <h2>По счётчикам</h2>
        <div className="card profile-rows">{day.counters.map(item => <div className="profile-row" key={item.id}>
          <div className="profile-row-main">
            <b>{item.name}</b>
            {item.mode === 'batch' && item.closed > 0 && <small>Партий закрыто: {item.closed}</small>}
            <span className="profile-bar" aria-hidden><i style={{ width: `${Math.max(2, item.good / busiest * 100)}%` }} /></span>
          </div>
          <span className="profile-row-value">{count(item.good)}{item.defects > 0 && <DefectChip count={item.defects} />}</span>
        </div>)}</div>
      </>}

      {data.defects.length > 0 && <>
        <h2>{own ? 'Мой брак' : 'Брак'}</h2>
        <div className="card profile-rows">{data.defects.map(item => {
          const [label, tone] = repairLabels[item.status]
          return <div className="profile-row" key={item.code}>
            <div className="profile-row-main"><b>{item.code}</b>
              <small>{[item.subject, item.detail].filter(Boolean).join(' · ')} · {sameDay(item.at) ? clock(item.at) : dateTime(item.at)}</small></div>
            <span className={'profile-status ' + tone}>{label}</span>
          </div>
        })}</div>
      </>}

      <h2>Неделя</h2>
      <div className="card profile-week">
        <div className="profile-week-bars" role="img" aria-label={day.week.map(item => `${weekday(item.date)} — ${item.good}`).join(', ')}>
          {day.week.map(item => <div key={item.date} className={item.date === day.date ? 'today' : undefined}>
            <b className="profile-slot"><i className={item.good ? undefined : 'none'} style={{ height: item.good ? `${Math.max(8, item.good / weekPeak * 100)}%` : undefined }} /></b>
            <span>{weekday(item.date)}</span>
          </div>)}
        </div>
        <p>{weekDays.length
          ? <>Рабочих дней: <b>{weekDays.length}</b> · годных <b>{count(weekGood)}</b> · брак <b>{share(weekDefects, weekGood + weekDefects)} %</b></>
          : 'За неделю добавлений нет.'}</p>
      </div>

      {own && <div className="card profile-rows profile-settings">
        <HomeScreenRow />
        {onJournal && <button type="button" className="profile-row" onClick={onJournal}>
          <b>Несохранённые действия</b><span className={rejected ? 'profile-warn' : 'profile-ok'}>{rejected ? `новых: ${rejected}` : 'новых нет'}</span>
        </button>}
        {fullscreen !== undefined && <button type="button" className="profile-row" role="switch" aria-checked={fullscreen}
          onClick={() => { setFullscreen(!fullscreen); setFullscreenState(!fullscreen) }}>
          <b>Во весь экран</b><span className={fullscreen ? 'profile-ok' : undefined}>{fullscreen ? 'включено' : 'выключено'}</span>
        </button>}
        {onTour && <button type="button" className="profile-row" onClick={onTour}>
          <b>Пройти обучение заново</b><ChevronRight size={18} aria-hidden />
        </button>}
      </div>}

      <h2>Журнал действий</h2>
      {loading && <p>Загружаем действия…</p>}
      {!loading && !error && data.activity.length === 0 && <p className="empty card">Действий пока нет.</p>}
      {!loading && !error && <div className="list">{groupTaps(data.activity).map(({ item, count }) => <ProfileAction item={item} count={count} key={item.id} />)}</div>}
      {(offset > 0 || data.more) && <div className="pagination">
        <button className="secondary" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - 30))}>Предыдущие</button>
        <button className="secondary" disabled={!data.more || loading} onClick={() => setOffset(offset + 30)}>Ещё действия</button>
      </div>}
    </>}
  </section>
}

/** Подряд идущие «+1» в одну партию без серийника — одной строкой «× N», иначе журнал тонет в одинаковых карточках. */
function groupTaps(activity: ProfileActivity[]) {
  const groups: { item: ProfileActivity; count: number; last: ProfileActivity }[] = []
  for (const item of activity) {
    const group = groups.at(-1)
    const same = group && item.kind === 'unit' && group.item.kind === 'unit' && !item.serial && !group.item.serial
      && !item.subject && !group.item.subject && item.counterName === group.item.counterName && item.number === group.item.number
      && Math.abs(Date.parse(group.last.at) - Date.parse(item.at)) <= 10 * 60_000
    if (same) { group.count++; group.last = item } else groups.push({ item, count: 1, last: item })
  }
  return groups
}

function ProfileAction({ item, count = 1 }: { item: ProfileActivity; count?: number }) {
  const { before, after } = item
  return <article className="list-row card profile-action">
    <div>
      <b>{activityTitle[item.kind]}{count > 1 && <span className="profile-action-count"> × {count}</span>}</b>
      {item.counterName && <small>{item.counterName}{item.mode === 'batch' ? ` · Партия №${item.number}` : ''}{item.label ? ` · ${item.label}` : ''}</small>}
      {item.deleted && <small>Партия удалена</small>}
      {item.serial && <small>Серийный номер · {item.serial}</small>}
      {item.subject && <p>{item.subject}{item.detail && ` · ${item.detail}`}</p>}
      {before && after && (before.good !== after.good || before.defects !== after.defects) &&
        <small>Годные {before.good} → {after.good} · Брак {before.defects} → {after.defects}</small>}
      {after?.scanReminder !== undefined && <small>Обязательный ввод 7 цифр {after.scanReminder ? 'включён' : 'выключен'}</small>}
      {item.reason && <small>Причина · {item.reason}</small>}
      <small>{dateTime(item.at)}</small>
    </div>
  </article>
}
