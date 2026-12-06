'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, ApiError } from '../../lib/client'
import type { Station, StationEntry } from '../../lib/stations'
import './station.css'

// Станция поста (черновик). Общий компьютер без Telegram: раз в час ответственный вносит,
// сколько сделано, и при необходимости коротко пишет причину просадки.

type Board = { station: Station; counters: { id: string; name: string }[]; entries: StationEntry[] }

const hourMs = 60 * 60 * 1000

function hourLabel(start: number) {
  const format = (value: number) => new Date(value).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  return `${format(start)}–${format(start + hourMs)}`
}

function todayHours(now: number) {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const current = new Date(now)
  current.setMinutes(0, 0, 0)
  const hours: number[] = []
  for (let hour = current.getTime(); hour >= midnight.getTime(); hour -= hourMs) hours.push(hour)
  return hours
}

function text(error: unknown) {
  if (error instanceof ApiError) return error.message
  return 'Нет связи с сервером. Данные в форме сохранены — попробуйте ещё раз.'
}

export default function StationPage() {
  const [board, setBoard] = useState<Board>()
  const [unpaired, setUnpaired] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState('')
  const [counterId, setCounterId] = useState<string>()
  const [now, setNow] = useState(() => Date.now())
  const [hour, setHour] = useState<number>()
  const goodInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    try {
      setBoard(await api<Board>('station'))
      setUnpaired(false)
    } catch (problem) {
      if (problem instanceof ApiError && problem.status === 401) setUnpaired(true)
      else setError(text(problem))
    }
  }, [])

  const pair = useCallback(async (value: string) => {
    setBusy(true)
    setError('')
    try {
      await api('station/pair', 'POST', { code: value })
      window.history.replaceState(null, '', '/station')
      await load()
    } catch (problem) {
      setUnpaired(true)
      setError(text(problem))
    } finally {
      setBusy(false)
    }
  }, [load])

  useEffect(() => {
    const startupHelp = document.getElementById('pik-startup-help')
    if (startupHelp) {
      startupHelp.dataset.mounted = 'true'
      startupHelp.hidden = true
    }
    const fromLink = new URLSearchParams(window.location.search).get('code')
    if (fromLink) {
      setCode(fromLink)
      void pair(fromLink)
    } else void load()
    const timer = window.setInterval(() => {
      setNow(Date.now())
      if (document.visibilityState !== 'hidden') void load()
    }, 60_000)
    return () => clearInterval(timer)
  }, [load, pair])

  const counters = board?.counters ?? []
  const selected = counters.find(counter => counter.id === counterId) ?? (counters.length === 1 ? counters[0] : undefined)
  const hours = useMemo(() => todayHours(now), [now])
  const chosenHour = hour !== undefined && hours.includes(hour) ? hour : hours[0]

  const byHour = useMemo(() => {
    const groups = new Map<number, StationEntry[]>()
    for (const entry of board?.entries ?? []) {
      const start = new Date(entry.hourStart).getTime()
      groups.set(start, [...groups.get(start) ?? [], entry])
    }
    return [...groups.entries()].sort(([a], [b]) => b - a)
  }, [board])

  const totals = useMemo(() => {
    const sums = new Map<string, { name: string; good: number; defects: number }>()
    for (const entry of board?.entries ?? []) {
      const sum = sums.get(entry.counterId) ?? { name: entry.counterName, good: 0, defects: 0 }
      sum.good += entry.good
      sum.defects += entry.defects
      sums.set(entry.counterId, sum)
    }
    return [...sums.values()]
  }, [board])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected || busy) return
    const form = event.currentTarget
    const values = new FormData(form)
    const good = Number(values.get('good') || 0)
    const defects = Number(values.get('defects') || 0)
    const note = String(values.get('note') ?? '').trim()
    if (good + defects === 0 && !note) {
      setError('Укажите количество или причину.')
      return
    }
    setBusy(true)
    setError('')
    try {
      setBoard(await api<Board>('station/entries', 'POST', {
        id: crypto.randomUUID(), counterId: selected.id, hourStart: chosenHour, good, defects, note,
      }))
      form.reset()
      setNotice(`Записано: ${selected.name}, ${hourLabel(chosenHour)} — ${good} шт.${defects ? `, брак ${defects}` : ''}`)
      goodInput.current?.focus()
    } catch (problem) {
      setError(text(problem))
    } finally {
      setBusy(false)
    }
  }

  async function remove(entry: StationEntry) {
    setBusy(true)
    setError('')
    try {
      setBoard(await api<Board>(`station/entries/${entry.id}`, 'DELETE'))
      setNotice(`Запись удалена: ${entry.counterName}, ${entry.good} шт.`)
    } catch (problem) {
      setError(text(problem))
    } finally {
      setBusy(false)
    }
  }

  if (unpaired) return <div className="station-shell">
    <header className="station-header"><b>Пик</b><span>Станция поста</span></header>
    <form className="station-card station-pair" onSubmit={event => { event.preventDefault(); void pair(code) }}>
      <h1>Привязка компьютера</h1>
      <p>Администратор создаёт станцию в «Команде → Станции постов» и даёт код из 8 символов. Код действует 15 минут.</p>
      <label>Код привязки
        <input value={code} onChange={event => setCode(event.target.value)} autoFocus autoComplete="off" maxLength={20} placeholder="ABCD2345" />
      </label>
      {error && <p role="alert" className="station-error">{error}</p>}
      <button className="station-primary" disabled={busy || !code.trim()}>Привязать</button>
    </form>
  </div>

  if (!board) return <div className="station-shell">
    <header className="station-header"><b>Пик</b><span>Станция поста</span></header>
    <p className="station-card">{error || 'Загрузка…'}</p>
  </div>

  return <div className="station-shell">
    <header className="station-header">
      <b>Пик</b>
      <span>Станция: {board.station.name}{board.station.zoneName ? ` · ${board.station.zoneName}` : ''}</span>
    </header>
    <main className="station-main">
      <form className="station-card station-form" onSubmit={submit} aria-label="Почасовой ввод">
        <h1>Сколько сделано за час</h1>
        {counters.length === 0 && <p>У позиции этой станции пока нет счётчиков. Попросите администратора создать их и указать позицию.</p>}
        <div className="station-tiles" role="radiogroup" aria-label="Что считаем">
          {counters.map(counter => <button key={counter.id} type="button" role="radio" aria-checked={selected?.id === counter.id}
            onClick={() => { setCounterId(counter.id); goodInput.current?.focus() }}>{counter.name}</button>)}
        </div>
        <label>Час
          <select value={chosenHour} onChange={event => setHour(Number(event.target.value))}>
            {hours.map(start => <option key={start} value={start}>{hourLabel(start)}{start === hours[0] ? ' (сейчас)' : ''}</option>)}
          </select>
        </label>
        <div className="station-numbers">
          <label>Годных<input ref={goodInput} name="good" type="number" inputMode="numeric" min={0} max={100000} autoFocus placeholder="0" /></label>
          <label>Брак<input name="defects" type="number" inputMode="numeric" min={0} max={100000} placeholder="0" /></label>
        </div>
        <label>Причина, если час просел (необязательно)
          <input name="note" maxLength={200} autoComplete="off" placeholder="Например: стоял пресс 40 мин" />
        </label>
        {error && <p role="alert" className="station-error">{error}</p>}
        {notice && !error && <p role="status" className="station-notice">{notice}</p>}
        <button className="station-primary" disabled={busy || !selected}>{selected ? `Записать в «${selected.name}»` : 'Выберите, что считаем'}</button>
      </form>

      <section className="station-card station-today" aria-label="Сегодня">
        <h2>Сегодня</h2>
        {totals.length > 0 && <ul className="station-totals">
          {totals.map(total => <li key={total.name}><b>{total.name}</b> {total.good} шт.{total.defects ? ` · брак ${total.defects}` : ''}</li>)}
        </ul>}
        {byHour.length === 0 && <p>Записей за сегодня пока нет.</p>}
        {byHour.map(([start, entries]) => <div key={start} className="station-hour">
          <h3>{hourLabel(start)}</h3>
          <ul>{entries.map(entry => <li key={entry.id}>
            <span><b>{entry.counterName}</b>: {entry.good} шт.{entry.defects ? ` · брак ${entry.defects}` : ''}{entry.note && <i> — {entry.note}</i>}</span>
            {entry.removable && <button type="button" onClick={() => void remove(entry)} disabled={busy}>Удалить</button>}
          </li>)}</ul>
        </div>)}
      </section>
    </main>
  </div>
}
