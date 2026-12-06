'use client'

import { useEffect, useRef, useState } from 'react'
import { AlarmClock, Pause, Play, Square } from 'lucide-react'
import { clockMinutes, duration, moscowAt, moscowDay, moscowMinutes, moscowWeekday } from '../lib/client'
import { counterModes, type Lunch, type Correction, type CorrectionReport, type CountValues, type Shift, type ShiftKind, type ShiftReport, type ShiftSchedule, type ShiftState } from '../lib/types'
import { Dialog } from './dialog'
import { useZones, workZones, ZoneCode } from './zones'
import { ShiftArt, ZoneIcon } from './art'

const time = (date: string) => new Date(date).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
const dateTime = (date: string) => new Date(date).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })

function times(shift: Shift, now: number) {
  const ended = shift.endedAt ? Date.parse(shift.endedAt) : now
  const elapsed = Math.max(0, ended - Date.parse(shift.startedAt))
  const rest = shift.breaks.reduce((sum, period) =>
    sum + Math.max(0, (period.endedAt ? Date.parse(period.endedAt) : ended) - Date.parse(period.startedAt)), 0)
  return { work: Math.max(0, elapsed - rest), rest }
}

/** Сколько до конца смены по расписанию, когда пора спросить «Продлить?»: последние 15 минут. */
const askBeforeEnd = 15 * 60_000

export function ShiftPanel({ state, clock, error, pending, onMark, onExtend, onMove, suggestedZone }: {
  state?: ShiftState; clock: number; error: string; pending: boolean
  /** Позиция выбранного изделия — подставляется при начале смены, если человек не выбрал другую. */
  suggestedZone?: string | null
  onMark: (kind: ShiftKind, expected: string | null, at?: number, zoneId?: string, lunch?: Lunch | null) => void
  onExtend: (minutes: number) => Promise<void>
  onMove: (zoneId: string) => Promise<void>
}) {
  const zones = workZones(useZones())
  const [picked, setPicked] = useState<string>()
  const [moving, setMoving] = useState(false)
  const [confirmation, setConfirmation] = useState<{ version: string | null; onBreak: boolean }>()
  const [extending, setExtending] = useState(false)
  const last = state?.last
  const active = last?.endedAt === null
  const resting = last?.breaks.find(period => period.endedAt === null)
  const plannedEnd = active && last?.plannedEnd ? Date.parse(last.plannedEnd) : undefined
  const ending = plannedEnd !== undefined && plannedEnd - clock <= askBeforeEnd
  const warned = useRef<string>(undefined)
  useEffect(() => {
    if (!ending || !last?.plannedEnd || warned.current === last.plannedEnd) return
    warned.current = last.plannedEnd
    window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred?.('warning')
  }, [ending, last?.plannedEnd])
  // Утром: опоздал отметиться — предложить начало рабочего дня (до трёх часов назад), один раз за день.
  const schedule = state?.schedule
  const day = moscowDay(clock)
  const dayStart = schedule ? moscowAt(day, schedule.starts) : 0
  const weekday = moscowWeekday(clock)
  const backdate = Boolean(schedule && !active && weekday !== 0 && weekday !== 6 &&
    (!last || moscowDay(Date.parse(last.startedAt)) !== day) &&
    clock - dayStart >= 5 * 60_000 && clock - dayStart <= 3 * 3_600_000 &&
    moscowMinutes(clock) < clockMinutes(schedule!.ends))
  // Позиция: утром предлагается вчерашняя, её можно сменить до начала и перейти на другую в течение смены.
  const lastZone = last?.zoneId && zones.some(zone => zone.id === last.zoneId) ? last.zoneId : undefined
  const counterZone = suggestedZone && zones.some(zone => zone.id === suggestedZone) ? suggestedZone : undefined
  const startZone = picked ?? counterZone ?? lastZone ?? ''
  const zone = zones.find(item => item.id === (active ? last?.zoneId : startZone))
  const begin = (at?: number) => onMark('start', state!.version, at, startZone || undefined)
  const extend = (minutes: number) => {
    setExtending(true)
    void onExtend(minutes).finally(() => setExtending(false))
  }
  const hadLunch = Boolean(active && last?.breaks.length)
  const title = active ? (resting ? 'Обед' : 'Смена идёт') : (last ? 'Смена завершена' : 'Смена не начата')
  const tone = resting ? ' on-break' : active ? ' shift-active' : state ? ' shift-inactive' : ''
  return <section className={'card shift-panel' + tone} aria-label="Моя смена">
    {state && !active && !last && <ShiftArt />}
    <div className="shift-info">
      <div className="shift-title"><span className="shift-dot" aria-hidden /><b>{state ? title : 'Моя смена'}</b>
        {active && zone && <span className="shift-zone">{zone.name}</span>}</div>
      {error && <small className="shift-note">{error}</small>}
      {!state && !error && <small className="shift-note">Загружаем смену…</small>}
      {last && !backdate && <small className="shift-note">
        {active && resting ? `С ${time(resting.startedAt)} · ${duration(clock - Date.parse(resting.startedAt))}` :
          active ? `${zone ? zone.name + ' · ' : ''}с ${time(last.startedAt)} · ${duration(times(last, clock).work)}` :
            last.autoClosed ? `${time(last.startedAt)}–${time(last.endedAt!)} · закрыта по расписанию` :
              `Начало ${time(last.startedAt)} · Конец ${time(last.endedAt!)}`}
      </small>}
      {state && !active && !backdate && !pending && <small className="shift-note">Можно сразу считать — смена начнётся с первого «+1»</small>}
      {backdate && <small className="shift-note">Рабочий день с {schedule!.starts} — отметить с начала или сейчас?</small>}
      {pending && <small className="shift-note">Отметка ожидает сохранения</small>}
    </div>
    {state && <div className="shift-actions">
      {backdate && <button className="secondary shift-control shift-backdate" aria-label={`Отметить начало в ${schedule!.starts}`}
        onClick={() => begin(dayStart)}>с {schedule!.starts}</button>}
      {active && zones.length > 0 && <button className="shift-control shift-zone-button" aria-label="Сменить позицию" title="Сменить позицию"
        onClick={() => setMoving(true)}>{zone ? <ZoneCode zone={zone} /> : 'Позиция'}</button>}
      {!(hadLunch && !resting) && <button className={active && !resting ? 'secondary shift-control' : 'primary shift-control shift-start'}
        aria-label={active ? (resting ? 'Закончить обед' : 'Начать обед') : 'Начать смену'} onClick={() =>
        active ? onMark(resting ? 'resume' : 'pause', state.version) : begin()}>
        {active && !resting ? <Pause size={17} /> : <Play size={17} />}
        {active ? (resting ? 'С обеда' : 'Обед') : 'Начать смену'}
      </button>}
      {active && <button className="shift-control shift-end" aria-label="Завершить смену" title="Завершить смену" onClick={() => setConfirmation({ version: state.version, onBreak: Boolean(resting) })}>
        <Square size={16} />
      </button>}
    </div>}
    {state && !active && zones.length > 0 && <label className="shift-zone-pick">
      <span>Позиция</span>
      <select value={startZone} onChange={event => setPicked(event.target.value)}>
        <option value="">Не выбрана</option>
        {zones.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
      </select>
    </label>}
    {moving && <Dialog title="Где вы сейчас?" onClose={() => setMoving(false)}>
      <p>Счётчики позиции будут первыми в списке, а мастер увидит вас на новом месте.</p>
      <div className="zone-choices">{zones.map(item => <button key={item.id} className={item.id === last?.zoneId ? 'zone-choice current' : 'zone-choice'}
        aria-pressed={item.id === last?.zoneId} onClick={() => { setMoving(false); void onMove(item.id) }}>
        <ZoneIcon kind={item.kind} size={22} /><ZoneCode zone={item} /><span>{item.name}</span></button>)}</div>
    </Dialog>}
    {ending && plannedEnd !== undefined && <div className="shift-ending" role="status">
      <AlarmClock size={18} aria-hidden />
      <span>{plannedEnd > clock ? `Смена закроется в ${time(last!.plannedEnd!)}` : 'Смена продлена — вы ещё считаете'}
        <small>Без ответа закроется сама. Подсчёт в последние 10 минут тоже продлевает смену.</small></span>
      <button className="primary" disabled={extending} onClick={() => extend(60)}>Ещё час</button>
    </div>}
    {confirmation && last && <EndShift shift={last} clock={clock} schedule={schedule} onCancel={() => setConfirmation(undefined)}
      onEnd={lunch => { onMark('end', confirmation.version, undefined, undefined, lunch); setConfirmation(undefined) }} />}
  </section>
}

const hhmm = (at: number) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })

/** Перед закрытием смены человек указывает обед — с какого и до какого времени (или что обеда не было). */
function EndShift({ shift, clock, schedule, onCancel, onEnd }: {
  shift: Shift; clock: number; schedule?: ShiftState['schedule']; onCancel: () => void; onEnd: (lunch: Lunch | null) => void
}) {
  const started = Date.parse(shift.startedAt)
  const day = moscowDay(started)
  const recorded = shift.breaks[0]
  const planned = schedule?.lunchStarts && schedule.lunchEnds
    ? [moscowAt(day, schedule.lunchStarts), Math.min(moscowAt(day, schedule.lunchEnds), clock)] : undefined
  const initial = recorded ? [Date.parse(recorded.startedAt), recorded.endedAt ? Date.parse(recorded.endedAt) : clock]
    : planned && planned[0] >= started && planned[1] > planned[0] ? planned : undefined
  const [none, setNone] = useState(!initial)
  const [from, setFrom] = useState(initial ? hhmm(initial[0]) : schedule?.lunchStarts ?? '13:00')
  const [to, setTo] = useState(initial ? hhmm(initial[1]) : schedule?.lunchEnds ?? '14:00')
  const [touched, setTouched] = useState(false)
  // Поля — с точностью до минуты: в пределах той же минуты прижимаем к началу смены и к «сейчас».
  const clamp = (value: number) => value < started && started - value < 60_000 ? started : value > clock && value - clock < 60_000 ? clock : value
  const lunch = none ? null : !touched && initial ? { from: initial[0], to: initial[1] }
    : { from: clamp(moscowAt(day, from)), to: clamp(moscowAt(day, to)) }
  const problem = lunch && (!(lunch.from < lunch.to) ? 'Конец обеда должен быть позже начала.'
    : lunch.from < started || lunch.to > clock ? `Обед должен быть внутри смены: с ${hhmm(started)} до ${hhmm(clock)}.`
    : lunch.to - lunch.from > 3 * 3_600_000 ? 'Обед не длиннее 3 часов.' : '')
  return <Dialog title="Завершить смену?" onClose={onCancel}>
    <p>{recorded ? (recorded.endedAt ? 'Проверьте обед — время можно поправить.' : 'Обед закончится вместе со сменой. Проверьте время.')
      : 'Укажите, когда был обед.'}</p>
    <fieldset className="lunch-fields" disabled={none}>
      <legend>Обед</legend>
      <label>С<input type="time" value={from} onChange={event => { setTouched(true); setFrom(event.target.value) }} required /></label>
      <label>До<input type="time" value={to} onChange={event => { setTouched(true); setTo(event.target.value) }} required /></label>
    </fieldset>
    <label className="check"><input type="checkbox" checked={none} onChange={event => setNone(event.target.checked)} /> Обеда не было</label>
    {problem && <p className="form-error" role="alert">{problem}</p>}
    <div className="dialog-actions">
      <button className="secondary" onClick={onCancel}>Отмена</button>
      <button className="primary" disabled={Boolean(problem)} onClick={() => onEnd(lunch)}>Завершить</button>
    </div>
  </Dialog>
}

/** Рабочий день цеха для администратора: когда смены начинаются и когда закрываются без ответа. */
export function ShiftScheduleForm({ schedule, onSave }: { schedule?: ShiftSchedule; onSave: (value: ShiftSchedule) => Promise<void> }) {
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  if (!schedule) return null
  return <form className="card form shift-schedule" onSubmit={event => {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    setError(''); setSaved(false)
    void onSave({ starts: String(values.get('starts')), ends: String(values.get('ends')), lunchStarts: String(values.get('lunchStarts')), lunchEnds: String(values.get('lunchEnds')) })
      .then(() => setSaved(true), problem => setError(problem instanceof Error ? problem.message : String(problem)))
  }}>
    <h2>Рабочий день</h2>
    <p>Утром «Пик» предложит начать смену с этого времени. Не отметили обед за 5 минут после его начала — обед начнётся сам. В конце дня смена закроется сама, если человек не продлил её и не считает.</p>
    <div className="shift-schedule-fields">
      <label>Начало<input name="starts" type="time" required defaultValue={schedule.starts} /></label>
      <label>Конец<input name="ends" type="time" required defaultValue={schedule.ends} /></label>
      <label>Обед с<input name="lunchStarts" type="time" required defaultValue={schedule.lunchStarts ?? '13:00'} /></label>
      <label>Обед до<input name="lunchEnds" type="time" required defaultValue={schedule.lunchEnds ?? '14:00'} /></label>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button className="primary">{saved ? 'Часы сохранены' : 'Сохранить часы'}</button>
  </form>
}

function correctedValues(values: CountValues & Pick<Correction['after'], 'mode' | 'scanReminder'>) {
  const items = [`Годные ${values.good}`, `брак ${values.defects}`]
  if (values.target !== null) items.unshift(values.label ? `«${values.label}», норма ${values.target}` : `Норма ${values.target}`)
  if (values.mode) items.unshift(counterModes[values.mode])
  if (values.scanReminder !== undefined) items.push(`Напоминание ${values.scanReminder ? 'включено' : 'выключено'}`)
  return items.join(' · ')
}

function CorrectionDetails({ edit }: { edit: Correction }) {
  return <>
    <b>{edit.counterName}{(edit.after.target ?? edit.before.target) !== null ? ` · Партия №${edit.number}` : ''}</b>
    <small>{dateTime(edit.at)}{edit.action === 'add' ? ' · Внесён готовый подсчёт' : edit.action === 'delete' ? ' · Удаление партии' : edit.action === 'mode' ? ' · Смена типа подсчёта' : ''}</small>
    <div>Было · {correctedValues(edit.before)}</div>
    <div>Стало · {correctedValues(edit.after)}</div>
    <div>Причина · {edit.reason}</div>
    {!!edit.defectGroups?.length && <details>
      <summary>Виды брака ({edit.defectGroups.length})</summary>
      <ul>{edit.defectGroups.map((group, index) => <li key={index}>{group.subject} · {group.detail} × {group.quantity}</li>)}</ul>
    </details>}
  </>
}

export function CountHistory({ report, offset, setOffset }: {
  report: CorrectionReport; offset: number; setOffset: (offset: number) => void
}) {
  return <>
    <h2>История правок</h2>
    {!report.history.length && <p className="empty card">За выбранный период правок нет.</p>}
    <div className="list">{report.history.map(edit => <article className="list-row card" key={edit.id}>
      <div className="correction-history">
        <CorrectionDetails edit={edit} />
        <div><b>Исправил · {edit.editorName}</b></div>
        {edit.otherParticipants.length > 0 && <div>Также участвовали · {edit.otherParticipants.join(', ')}</div>}
      </div>
    </article>)}</div>
    {(offset > 0 || report.more) && <div className="pagination">
      <button className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 30))}>Назад</button>
      <button className="secondary" disabled={!report.more} onClick={() => setOffset(offset + 30)}>Ещё правки</button>
    </div>}
  </>
}

export function ShiftHistory({ report, counter, offset, setOffset }: { report: ShiftReport; counter: string; offset: number; setOffset: (offset: number) => void }) {
  // Open intervals advance with the summary's refresh.
  const now = Date.now()
  return <>
    <div className="stats-grid">
      <div className="stat card"><span>Рабочее время</span><strong>{duration(report.workMs)}</strong></div>
      <div className="stat card"><span>Время обедов</span><strong>{duration(report.breakMs)}</strong></div>
    </div>
    <h2>История смен</h2>
    {!report.history.length && <p className="empty card">Смен за этот период нет.</p>}
    <div className="list">{report.history.map(shift => {
      const rest = shift.breaks.some(period => !period.endedAt)
      const { work, rest: paused } = times(shift, now)
      return <article className="card shift-history" key={shift.id}>
        <div className="list-row">
          <div><b>{shift.name}</b><small>{shift.job}</small></div>
          <span className={'number-tag' + (rest ? ' break-tag' : '')}>{shift.endedAt ? 'Завершена' : rest ? 'Обед' : 'В работе'}</span>
        </div>
        <div className="shift-exports">
          {([['output','Выпуск'],['defects','Брак'],['corrections','Правки']] as const).map(([file,label])=>
            <a className="link-button" key={file} href={`/api/shifts/${shift.id}/export?`+
              new URLSearchParams(counter?{file,counter}:{file})} download>{label} CSV</a>)}
        </div>
        <dl>
          <div><dt>Начало смены</dt><dd>{dateTime(shift.startedAt)}</dd></div>
          <div><dt>Конец смены</dt><dd>{shift.endedAt ? dateTime(shift.endedAt) : '—'}</dd></div>
          <div><dt>Работа за смену</dt><dd>{duration(work)}</dd></div>
          <div><dt>Обед</dt><dd>{shift.breaks.length ? shift.breaks.map(period =>
            `${time(period.startedAt)}–${period.endedAt ? time(period.endedAt) : 'идёт'}`).join(', ') : '—'}{paused ? ` · ${duration(paused)}` : ''}</dd></div>
        </dl>
        {shift.breaks.length > 0 && <details>
          <summary>Обед ({shift.breaks.length})</summary>
          <ul>{shift.breaks.map(period => <li key={period.id}>
            {dateTime(period.startedAt)} — {period.endedAt ? dateTime(period.endedAt) : 'идёт'}
          </li>)}</ul>
        </details>}
        {shift.corrections.length > 0 && <details>
          <summary>Правки подсчёта ({shift.corrections.length})</summary>
          <ol className="correction-history">{shift.corrections.map(edit => <li key={edit.id}>
            <CorrectionDetails edit={edit} />
          </li>)}</ol>
        </details>}
      </article>
    })}</div>
    {(offset > 0 || report.more) && <div className="pagination">
      <button className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 20))}>Назад</button>
      <button className="secondary" disabled={!report.more} onClick={() => setOffset(offset + 20)}>Ещё смены</button>
    </div>}
  </>
}
