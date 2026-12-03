'use client'

import { useState } from 'react'
import { Clock3, Pause, Play, Square } from 'lucide-react'
import { duration } from '../lib/client'
import { counterModes, type Correction, type CorrectionReport, type CountValues, type Shift, type ShiftKind, type ShiftReport, type ShiftState } from '../lib/types'
import { Dialog } from './dialog'

const time = (date: string) => new Date(date).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
const dateTime = (date: string) => new Date(date).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })

function times(shift: Shift, now: number) {
  const ended = shift.endedAt ? Date.parse(shift.endedAt) : now
  const elapsed = Math.max(0, ended - Date.parse(shift.startedAt))
  const rest = shift.breaks.reduce((sum, period) =>
    sum + Math.max(0, (period.endedAt ? Date.parse(period.endedAt) : ended) - Date.parse(period.startedAt)), 0)
  return { work: Math.max(0, elapsed - rest), rest }
}

export function ShiftPanel({ state, clock, error, pending, resumeInCounter, onMark }: {
  state?: ShiftState; clock: number; error: string; pending: boolean; resumeInCounter: boolean
  onMark: (kind: ShiftKind, expected: string | null) => void
}) {
  const [confirmation, setConfirmation] = useState<{ version: string | null; onBreak: boolean }>()
  const last = state?.last
  const active = last?.endedAt === null
  const resting = last?.breaks.find(period => period.endedAt === null)
  const longShift = last && active && clock - Date.parse(last.startedAt) >= 86_400_000
  const title = active ? (resting ? 'Перерыв' : 'Смена идёт') : (last ? 'Смена завершена' : 'Смена не начата')
  return <section className={'card shift-panel' + (resting ? ' on-break' : state && !active ? ' shift-inactive' : '')} aria-label="Моя смена">
    <div className="shift-meta"><div className="shift-title"><Clock3 size={22} /><b>{state ? title : 'Моя смена'}</b></div>
    {error && <small className="shift-note">{error}</small>}
    {!state && !error && <small className="shift-note">Загружаем смену…</small>}
    {last && <small className="shift-note">
      {active && resting ? `С ${time(resting.startedAt)} · ${duration(clock - Date.parse(resting.startedAt))}` :
        active ? `С ${time(last.startedAt)}` :
          `Начало ${time(last.startedAt)} · Конец ${time(last.endedAt!)}`}
    </small>}
    </div>
    {longShift && <small className="shift-age">Смена открыта с {dateTime(last.startedAt)}</small>}
    {pending && <small className="shift-note">Отметка ожидает сохранения</small>}
    {state && <div className={active ? 'shift-actions shift-actions-active' : 'shift-actions'}>
      {(!resting || !resumeInCounter) && <button aria-label={active && !resting ? 'Начать перерыв' : undefined} className={active ? 'secondary shift-control' : 'primary shift-control shift-start'} onClick={() =>
        onMark(active ? (resting ? 'resume' : 'pause') : 'start', state.version)}>
        {active && !resting ? <Pause size={18} /> : <Play size={18} />}
        {active ? (resting ? 'Продолжить' : 'Перерыв') : 'Начать смену'}
      </button>}
      {active && <button aria-label="Завершить смену" className="shift-control shift-end" onClick={() => setConfirmation({ version: state.version, onBreak: Boolean(resting) })}>
        <Square size={17} /> Завершить
      </button>}
    </div>}
    {confirmation && <Dialog title="Завершить смену?" onClose={() => setConfirmation(undefined)}>
      <p>{confirmation.onBreak ? 'Текущий перерыв закончится вместе со сменой.' : 'Время окончания появится в сводке.'}</p>
      <div className="dialog-actions">
        <button className="secondary" onClick={() => setConfirmation(undefined)}>Отмена</button>
        <button className="primary" onClick={() => { onMark('end', confirmation.version); setConfirmation(undefined) }}>Завершить</button>
      </div>
    </Dialog>}
  </section>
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
    <small>{dateTime(edit.at)} · {edit.repaired ? 'Возврат из ремонта' : edit.before.scanReminder !== edit.after.scanReminder ? 'Настройки счётчика' :
      ({ add: 'Прибавлено количество', edit: 'Исправлен итог', delete: 'Удалена партия', mode: 'Изменён тип подсчёта' })[edit.action]}</small>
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
        <div><b>Автор · {edit.editorName}</b></div>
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
      <div className="stat card"><span>Время перерывов</span><strong>{duration(report.breakMs)}</strong></div>
    </div>
    <h2>История смен</h2>
    {!report.history.length && <p className="empty card">Смен за этот период нет.</p>}
    <div className="list">{report.history.map(shift => {
      const rest = shift.breaks.some(period => !period.endedAt)
      const { work, rest: paused } = times(shift, now)
      return <article className="card shift-history" key={shift.id}>
        <div className="list-row">
          <div><b>{shift.name}</b><small>{shift.job}</small></div>
          <span className={'number-tag' + (rest ? ' break-tag' : '')}>{shift.endedAt ? 'Завершена' : rest ? 'Перерыв' : 'В работе'}</span>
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
          <div><dt>Перерывы за смену</dt><dd>{duration(paused)}</dd></div>
        </dl>
        {shift.breaks.length > 0 && <details>
          <summary>Перерывы ({shift.breaks.length})</summary>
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
