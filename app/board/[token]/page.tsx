'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useParams } from 'next/navigation'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { ApiError } from '../../../lib/client'
import type { PublicBoard } from '../../../lib/station-board'
import './board.css'

// Почасовая выработка по ссылке: только чтение, без Telegram и без имён.
// Похоже на бумажный почасовой лист у поста: строки — часы, столбцы — счётчики, итог дня в шапке столбца.

const hourMs = 60 * 60 * 1000
const moscow = 'Europe/Moscow'
const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: moscow, hour: '2-digit', minute: '2-digit' })
const dayTitle = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })

function shiftDay(day: string, delta: number) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

function HourName({ start }: { start: number }) {
  return <>{clock.format(start)}<span className="board-hour-end">–{clock.format(start + hourMs)}</span></>
}

async function load(token: string, day: string | null) {
  const query = day ? `?day=${day}` : ''
  const result = await fetch(`/api/board/${encodeURIComponent(token)}${query}`, { cache: 'no-store', signal: AbortSignal.timeout(12000) })
  const payload = await result.json()
  if (!result.ok) throw new ApiError(result.status, payload.error || 'Не удалось загрузить таблицу.')
  return payload as PublicBoard
}

export default function BoardPage() {
  const { token } = useParams<{ token: string }>()
  const [board, setBoard] = useState<PublicBoard>()
  const [day, setDay] = useState<string | null>(null)
  const [closed, setClosed] = useState('')
  const [offline, setOffline] = useState(false)

  const refresh = useCallback(async (wanted: string | null) => {
    try {
      const next = await load(token, wanted)
      setBoard(next)
      setOffline(false)
      setClosed('')
    } catch (problem) {
      if (problem instanceof ApiError && problem.status === 404) setClosed(problem.message)
      else setOffline(true)
    }
  }, [token])

  useEffect(() => {
    const startupHelp = document.getElementById('pik-startup-help')
    if (startupHelp) {
      startupHelp.dataset.mounted = 'true'
      startupHelp.hidden = true
    }
    const fromLink = new URLSearchParams(window.location.search).get('day')
    setDay(fromLink)
    void refresh(fromLink)
  }, [refresh])

  // Сегодняшний лист обновляется сам: его держат открытым на экране или во вкладке.
  const live = board !== undefined && board.day === board.today
  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh(null)
    }, 60_000)
    return () => clearInterval(timer)
  }, [live, refresh])

  function go(next: string) {
    if (!board) return
    const value = next === board.today ? null : next
    setDay(value)
    window.history.replaceState(null, '', value ? `?day=${value}` : window.location.pathname)
    void refresh(value)
  }

  const sheet = useMemo(() => {
    if (!board) return undefined
    const starts = board.cells.map(cell => new Date(cell.hourStart).getTime())
    const hours: number[] = []
    if (starts.length) for (let hour = Math.min(...starts); hour <= Math.max(...starts); hour += hourMs) hours.push(hour)
    const cells = new Map(board.cells.map(cell => [`${new Date(cell.hourStart).getTime()}|${cell.counterId}`, cell]))
    const columns = board.counters.map(counter => {
      const own = board.cells.filter(cell => cell.counterId === counter.id)
      return {
        ...counter,
        good: own.reduce((sum, cell) => sum + cell.good, 0),
        defects: own.reduce((sum, cell) => sum + cell.defects, 0),
        peak: Math.max(1, ...own.map(cell => cell.good + cell.defects)),
      }
    })
    const notes = (hour: number) => board.counters.flatMap(counter =>
      (cells.get(`${hour}|${counter.id}`)?.notes ?? []).map(note => ({ counter: counter.name, note })))
    const zones = new Set(board.counters.map(counter => counter.zone)).size > 1
    return { hours, cells, columns, notes, zones }
  }, [board])

  if (closed) return <div className="board-shell">
    <BoardHeader />
    <main className="board-main board-closed">
      <h1>Ссылка не работает</h1>
      <p>{closed}</p>
      <p>Администратор открывает таблицу в «Команде», раздел «Станции постов».</p>
    </main>
  </div>

  if (!board || !sheet) return <div className="board-shell">
    <BoardHeader />
    <main className="board-main"><p className="board-wait">{offline ? 'Нет связи с сервером. Страница попробует снова через минуту.' : 'Загружаем таблицу…'}</p></main>
  </div>

  const title = dayTitle.format(new Date(`${board.day}T00:00:00Z`))

  return <div className="board-shell">
    <BoardHeader />
    <main className="board-main">
      <div className="board-heading">
        <div>
          <h1>Почасовая выработка</h1>
          <p className="board-status" aria-live="polite">
            {live ? `Сегодня. Обновлено в ${clock.format(new Date(board.updatedAt))}, страница обновляется сама.` : 'Прошедший день.'}
            {offline && ' Нет связи, показаны последние данные.'}
          </p>
        </div>
        <div className="board-days" role="group" aria-label="Выбор дня">
          <button type="button" aria-label="Предыдущий день" disabled={board.day <= board.earliest} onClick={() => go(shiftDay(board.day, -1))}><ChevronLeft size={22} /></button>
          <span className="board-day">{title}</span>
          <button type="button" aria-label="Следующий день" disabled={board.day >= board.today} onClick={() => go(shiftDay(board.day, 1))}><ChevronRight size={22} /></button>
          {!live && <button type="button" className="board-today" onClick={() => go(board.today)}>К сегодня</button>}
        </div>
      </div>

      {sheet.hours.length === 0 ? <section className="board-empty">
        <h2>{live ? 'Сегодня ещё ничего не внесли' : 'В этот день ничего не вносили'}</h2>
        <p>Строки появляются, когда на станции поста вносят итог часа.</p>
      </section> : <div className="board-scroll" tabIndex={0} role="region" aria-label={`Почасовая выработка, ${title}`}>
        <table className="board-sheet">
          <thead><tr>
            <th scope="col" className="board-hour-head">Час</th>
            {sheet.columns.map(column => <th scope="col" key={column.id}>
              <span className="board-counter">{column.name}</span>
              {sheet.zones && column.zone && <span className="board-zone">{column.zone}</span>}
              <span className="board-total">{column.good.toLocaleString('ru-RU')}</span>
              <span className={column.defects ? 'board-total-defects' : 'board-total-clean'}>{column.defects ? `брак ${column.defects}` : 'без брака'}</span>
            </th>)}
          </tr></thead>
          {sheet.hours.map(hour => {
            const notes = sheet.notes(hour)
            return <tbody key={hour} className={notes.length ? 'board-noted' : undefined}>
              <tr>
                <th scope="row" className="board-hour"><HourName start={hour} /></th>
                {sheet.columns.map(column => {
                  const cell = sheet.cells.get(`${hour}|${column.id}`)
                  if (!cell) return <td key={column.id} className="board-gap"><span aria-label="нет записи">—</span></td>
                  return <td key={column.id}>
                    <div className="board-tape" aria-hidden="true">
                      <i className="board-good" style={{ width: `${(cell.good / column.peak) * 100}%` }} />
                      {cell.defects > 0 && <i className="board-bad" style={{ width: `${(cell.defects / column.peak) * 100}%` }} />}
                    </div>
                    <span className="board-value">{cell.good.toLocaleString('ru-RU')}</span>
                    {cell.defects > 0 && <span className="board-defects">брак {cell.defects}</span>}
                  </td>
                })}
              </tr>
              {notes.length > 0 && <tr className="board-note-row">
                <td />
                <td colSpan={sheet.columns.length}>
                  {notes.map((item, index) => <p key={index}><b>{item.counter}:</b> {item.note}</p>)}
                </td>
              </tr>}
            </tbody>
          })}
        </table>
      </div>}

      <p className="board-foot">Итог часа вносят на станции поста. Это пилотные данные, не официальный учёт. Время московское.</p>
    </main>
  </div>
}

function BoardHeader() {
  return <header className="board-header"><b>Пик</b><span>Таблица станций</span></header>
}
