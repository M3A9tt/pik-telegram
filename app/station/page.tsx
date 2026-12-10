'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, ApiError } from '../../lib/client'
import type { Station, StationEntry } from '../../lib/stations'
import { hourLabel, StationTable } from '../station-table'
import './station.css'
import { Select } from '../select'

// Станция поста (черновик). Общий компьютер без Telegram: раз в час ответственный вносит,
// сколько сделано, и при необходимости коротко пишет причину просадки.

type Board = { station: Station; counters: { id: string; name: string; zoneId?: string | null }[]; entries: StationEntry[]; zones?: { id: string; name: string }[] }

const hourMs = 60 * 60 * 1000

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
  const [disabled, setDisabled] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState('')
  const [counterId, setCounterId] = useState<string>()
  const [now, setNow] = useState(() => Date.now())
  const [hour, setHour] = useState<number>()
  const goodInput = useRef<HTMLInputElement>(null)
  const numberInput = useRef<HTMLInputElement>(null)
  const [tab, setTab] = useState<'entry' | 'table'>('entry')
  const [number, setNumber] = useState('')
  const [person, setPerson] = useState<{ number: string; name?: string; missing?: boolean; pin?: boolean }>()
  const [pin, setPin] = useState('')
  const [pinFor, setPinFor] = useState('')
  const pinInput = useRef<HTMLInputElement>(null)
  const [adding, setAdding] = useState(false)
  const [surname, setSurname] = useState('')
  const [newName, setNewName] = useState('')
  const [newZone, setNewZone] = useState('')
  const lastActivity = useRef(Date.now())

  const load = useCallback(async () => {
    try {
      setBoard(await api<Board>('station'))
      setUnpaired(false)
    } catch (problem) {
      if (problem instanceof ApiError && problem.status === 401) setUnpaired(true)
      else if (problem instanceof ApiError && problem.status === 404) setDisabled(true)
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
      if (problem instanceof ApiError && problem.status === 404) setDisabled(true)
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

  // Станция — общий компьютер: разворачиваемся на весь экран с первого нажатия или клавиши.
  // Без действия человека браузер полный экран не даёт. Вышли по Esc — повторно не навязываем, остаётся кнопка.
  const [fullscreen, setFullscreen] = useState(true)
  useEffect(() => {
    const sync = () => setFullscreen(Boolean(document.fullscreenElement) || !document.fullscreenEnabled)
    sync()
    const enter = () => {
      window.removeEventListener('pointerdown', enter, true)
      window.removeEventListener('keydown', enter, true)
      if (!document.fullscreenElement && document.fullscreenEnabled) void document.documentElement.requestFullscreen().catch(() => {})
    }
    window.addEventListener('pointerdown', enter, true)
    window.addEventListener('keydown', enter, true)
    document.addEventListener('fullscreenchange', sync)
    return () => {
      window.removeEventListener('pointerdown', enter, true)
      window.removeEventListener('keydown', enter, true)
      document.removeEventListener('fullscreenchange', sync)
    }
  }, [])
  const fullscreenButton = !fullscreen && <button type="button" className="station-fullscreen"
    onClick={() => void document.documentElement.requestFullscreen().catch(() => {})}>На весь экран</button>

  // Имя показывается сразу после ввода номера, чтобы опечатка не записала час на коллегу.
  useEffect(() => {
    if (!/^\d+$/.test(number)) return
    const timer = window.setTimeout(() => {
      void api<{ name: string; pin: boolean }>(`station/people/${number}`)
        .then(found => { setPerson({ number, name: found.name, pin: found.pin }); pinInput.current?.focus() })
        .catch(problem => setPerson({ number, missing: problem instanceof ApiError && problem.status === 404 }))
    }, 250)
    return () => clearTimeout(timer)
  }, [number])

  // Номер помнится 3 минуты без действий — можно внести несколько счётчиков подряд.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (number && Date.now() - lastActivity.current > 3 * 60_000) forget()
    }, 15_000)
    return () => clearInterval(timer)
  }, [number])

  const known = person && person.number === number && person.name ? person.name : undefined
  const pinOk = Boolean(known) && pinFor === number

  // Ушёл от компьютера или нажал «Не я»: следующий человек вводит свои номер и пин.
  function forget() {
    setNumber('')
    setPin('')
    setPinFor('')
  }

  // Пин проверяется, как только набраны четыре цифры: ошибка видна сразу, а не после записи.
  async function checkPin(value: string) {
    setPin(value)
    if (value.length !== 4 || !known) return
    setBusy(true)
    setError('')
    try {
      await api('station/pin', 'POST', { number: Number(number), pin: value })
      setPinFor(number)
      lastActivity.current = Date.now()
      goodInput.current?.focus()
    } catch (problem) {
      setPin('')
      setError(text(problem))
      pinInput.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  // Нажали «Записать» раньше, чем пришло имя, или проверка номера сорвалась из-за сети: проверяем ещё раз сейчас.
  async function confirmPerson(empty: string) {
    if (known && !pinOk) { setError('Введите пин.'); pinInput.current?.focus(); return false }
    if (known) return true
    if (!/^\d+$/.test(number)) { setError(empty); numberInput.current?.focus(); return false }
    try {
      const found = await api<{ name: string; pin: boolean }>(`station/people/${number}`)
      setPerson({ number, name: found.name, pin: found.pin })
      setError('Введите пин.')
      pinInput.current?.focus()
      return false
    } catch (problem) {
      const missing = problem instanceof ApiError && problem.status === 404
      setPerson({ number, missing })
      setError(missing ? 'Номер ещё не знаком станции: впишите фамилию и нажмите «Запомнить».' : text(problem))
      if (!missing) numberInput.current?.focus()
      return false
    }
  }

  const counters = board?.counters ?? []
  const selected = counters.find(counter => counter.id === counterId) ?? (counters.length === 1 ? counters[0] : undefined)
  const hours = useMemo(() => todayHours(now), [now])
  const chosenHour = hour !== undefined && hours.includes(hour) ? hour : hours[0]

  const recent = useMemo(() => [...board?.entries ?? []].sort((a, b) => b.recordedAt.localeCompare(a.recordedAt)).slice(0, 8), [board])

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
      if (!await confirmPerson('Введите свой номер.')) return
      const result = await api<Board & { person: string }>('station/entries', 'POST', {
        id: crypto.randomUUID(), number: Number(number), pin, counterId: selected.id, hourStart: chosenHour, good, defects, note,
      })
      setBoard(result)
      form.reset()
      lastActivity.current = Date.now()
      setNotice(`Записано: ${result.person} · ${selected.name}, ${hourLabel(chosenHour)} — ${good} шт.${defects ? `, брак ${defects}` : ''}`)
      goodInput.current?.focus()
    } catch (problem) {
      setError(text(problem))
    } finally {
      setBusy(false)
    }
  }

  // Первый ввод номера с обедов: станция запоминает его с фамилией, дальше узнаёт сама.
  async function claim() {
    const name = surname.trim()
    if (busy || !name) return
    if (pin.length !== 4) { setError('Придумайте пин из четырёх цифр.'); return }
    setBusy(true)
    setError('')
    try {
      const found = await api<{ name: string }>('station/people', 'POST', { number: Number(number), name, pin })
      setPerson({ number, name: found.name, pin: true })
      setPinFor(number)
      setSurname('')
      lastActivity.current = Date.now()
      goodInput.current?.focus()
    } catch (problem) {
      setError(text(problem))
    } finally {
      setBusy(false)
    }
  }

  async function addCounter() {
    const name = newName.trim()
    if (busy) return
    if (!name) { setError('Введите название счётчика.'); return }
    const zoneId = board?.station.zoneId ?? newZone
    if (!zoneId) { setError('Выберите место, где вы работаете.'); return }
    setBusy(true)
    setError('')
    try {
      if (!await confirmPerson('Сначала введите свой номер.')) return
      const result = await api<Board & { counter: { id: string; name: string } }>('station/counters', 'POST', { number: Number(number), pin, name, zoneId })
      setBoard(result)
      setCounterId(result.counter.id)
      setAdding(false)
      setNewName('')
      lastActivity.current = Date.now()
      setNotice(`Новый счётчик «${result.counter.name}» открыт. Можно записывать.`)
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
      setBoard(await api<Board>(`station/entries/${entry.id}`, 'DELETE', { number: Number(number), pin }))
      setNotice(`Запись удалена: ${entry.counterName}, ${entry.good} шт.`)
    } catch (problem) {
      setError(text(problem))
    } finally {
      setBusy(false)
    }
  }

  if (disabled) return <div className="station-shell">
    <header className="station-header"><b>Пик</b><span>Станция поста</span></header>
    <p className="station-card">Станции постов сейчас выключены.</p>
  </div>

  if (unpaired) return <div className="station-shell">
    <header className="station-header"><b>Пик</b><span>Станция поста</span></header>
    <form className="station-card station-pair" onSubmit={event => { event.preventDefault(); void pair(code) }}>
      <h1>Привязка компьютера</h1>
      <p>Код из 8 символов даёт администратор. Действует 15 минут.</p>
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
      {fullscreenButton}
    </header>
    <div className="station-tabs" role="tablist" aria-label="Разделы станции">
      <button role="tab" aria-selected={tab === 'entry'} onClick={() => setTab('entry')}>Ввод</button>
      <button role="tab" aria-selected={tab === 'table'} onClick={() => setTab('table')}>Таблица за сегодня</button>
    </div>
    {tab === 'table' ? <main className="station-main station-wide">
      <section className="station-card" aria-label="Таблица">
        <StationTable entries={board.entries} />
      </section>
    </main> : <main className="station-main">
      {/* Любое действие в форме продлевает номер: пока человек вписывает цифры, номер не должен пропасть. */}
      <form className="station-card station-form" onSubmit={submit} aria-label="Почасовой ввод"
        onInput={() => { lastActivity.current = Date.now() }} onClick={() => { lastActivity.current = Date.now() }}>
        <h1>Сколько сделано за час</h1>
        {counters.length === 0 && <p>Счётчиков нет. Введите номер и нажмите «+ Новый счётчик».</p>}
        <div className="station-person">
          <label>Ваш номер
            <input ref={numberInput} type="number" inputMode="numeric" min={1} autoFocus autoComplete="off" placeholder="Номер с обедов, например 42"
              value={number} onChange={event => { setNumber(event.target.value.replace(/\D/g, '').slice(0, 7)); setPin(''); setPinFor(''); lastActivity.current = Date.now() }} />
          </label>
          {known && <label>{person?.pin === false && !pinOk ? 'Придумайте пин' : 'Пин'}
            <input ref={pinInput} type="password" inputMode="numeric" autoComplete="off" placeholder="4 цифры" disabled={pinOk}
              value={pinOk ? '••••' : pin} onChange={event => void checkPin(event.target.value.replace(/\D/g, '').slice(0, 4))} />
          </label>}
          {known && <p className="station-who" aria-live="polite"><b>{known}</b>
            <button type="button" onClick={() => { forget(); setNotice(''); numberInput.current?.focus() }}>Не я</button></p>}
        </div>
        {number && person?.number === number && person.missing && <div className="station-claim" role="group" aria-label="Новый номер">
          <label>Номер {number} здесь впервые. Ваша фамилия и имя
            <input maxLength={80} autoComplete="off" placeholder="Например: Зеленин Иван" value={surname}
              onChange={event => { setSurname(event.target.value); lastActivity.current = Date.now() }}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void claim() } }} />
          </label>
          <label>Придумайте пин
            <input type="password" inputMode="numeric" autoComplete="off" placeholder="4 цифры" value={pin}
              onChange={event => { setPin(event.target.value.replace(/\D/g, '').slice(0, 4)); lastActivity.current = Date.now() }}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void claim() } }} />
          </label>
          <button type="button" disabled={busy || surname.trim().length < 2 || pin.length !== 4} onClick={() => void claim()}>Запомнить</button>
        </div>}
        <div className="station-tiles" role="radiogroup" aria-label="Что считаем">
          {counters.map(counter => <button key={counter.id} type="button" role="radio" aria-checked={selected?.id === counter.id}
            onClick={() => { setCounterId(counter.id); goodInput.current?.focus() }}>{counter.name}</button>)}
          {!adding && <button type="button" className="station-add" onClick={() => { setAdding(true); setError(''); lastActivity.current = Date.now() }}>+ Новый счётчик</button>}
        </div>
        {adding && <div className="station-new">
          <label>Название нового счётчика
            <input autoFocus maxLength={80} autoComplete="off" placeholder="Например: Рамка 120" value={newName}
              onChange={event => { setNewName(event.target.value); lastActivity.current = Date.now() }}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void addCounter() } }} />
          </label>
          {board?.station.zoneId
            ? <p className="station-place">Место: <b>{board.station.zoneName}</b></p>
            : <label>Где вы работаете
              <Select value={newZone} onChange={event => { setNewZone(event.target.value); lastActivity.current = Date.now() }}>
                <option value="">Выберите место</option>
                {(board?.zones ?? []).map(zone => <option key={zone.id} value={zone.id}>{zone.name}</option>)}
              </Select>
            </label>}
          <button type="button" className="station-primary" disabled={busy} onClick={() => void addCounter()}>Создать</button>
          <button type="button" onClick={() => { setAdding(false); setNewName('') }}>Отмена</button>
        </div>}
        <label>Час
          <Select value={chosenHour} onChange={event => setHour(Number(event.target.value))}>
            {hours.map(start => <option key={start} value={start}>{hourLabel(start)}{start === hours[0] ? ' (сейчас)' : ''}</option>)}
          </Select>
        </label>
        <div className="station-numbers">
          <label>Годных<input ref={goodInput} name="good" type="number" inputMode="numeric" min={0} max={100000} placeholder="0" /></label>
          <label>Брак<input name="defects" type="number" inputMode="numeric" min={0} max={100000} placeholder="0" /></label>
        </div>
        <label>Причина, если час просел (необязательно)
          <input name="note" maxLength={200} autoComplete="off" placeholder="Например: стоял пресс 40 мин" />
        </label>
        {error && <p role="alert" className="station-error">{error}</p>}
        {notice && !error && <p role="status" className="station-notice">{notice}</p>}
        <button className="station-primary" disabled={busy || !selected}>{selected ? `Записать в «${selected.name}»` : 'Выберите, что считаем'}</button>
      </form>

      <section className="station-card station-today" aria-label="Последние записи">
        <h2>Последние записи</h2>
        {recent.length === 0 && <p>Записей за сегодня пока нет.</p>}
        <ul className="station-recent">{recent.map(entry => <li key={entry.id}>
          <span><b>{hourLabel(new Date(entry.hourStart).getTime())} · {entry.counterName}</b>: {entry.good} шт.{entry.defects ? ` · брак ${entry.defects}` : ''}
            <small>{entry.memberName ? `${entry.memberName} (${entry.memberNumber})` : ''}{entry.note && ` — ${entry.note}`}</small></span>
          {entry.removable && pinOk && String(entry.memberNumber) === number && <button type="button" onClick={() => void remove(entry)} disabled={busy}>Удалить</button>}
        </li>)}</ul>
      </section>
    </main>}
  </div>
}
