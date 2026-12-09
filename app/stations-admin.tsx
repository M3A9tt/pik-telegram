'use client'

import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, Clipboard, ExternalLink, KeyRound, Plus, Trash2 } from 'lucide-react'
import { api, message } from '../lib/client'
import type { StationEntry, StationSummary } from '../lib/stations'
import type { BoardLink } from '../lib/station-board'
import type { NumberImport, StationNumber } from '../lib/stations'
import { useZones, workZones } from './zones'
import { hourLabel, StationTable } from './station-table'
import { DefectChip } from './art'
import { Select } from './select'

// Станции постов (черновик): общий компьютер без Telegram для почасового ввода.

type Pairing = { station: string; code: string; url: string; expiresAt: string }

function time(value: string) {
  return new Date(value).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
}

export function StationsAdmin({ owner }: { owner: boolean }) {
  const zones = useZones()
  const [stations, setStations] = useState<StationSummary[]>([])
  const [entries, setEntries] = useState<StationEntry[]>([])
  const [enabled, setEnabled] = useState<boolean>()
  const [pairing, setPairing] = useState<Pairing>()
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const result = await api<{ enabled: boolean; stations: StationSummary[]; entries: StationEntry[] }>('stations')
    setEnabled(result.enabled)
    if (!result.enabled) return
    setStations(result.stations)
    setEntries(result.entries)
  }, [])

  useEffect(() => { void load().catch(problem => setError(message(problem))) }, [load])

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() } catch (problem) { setError(message(problem)) } finally { setBusy(false) }
  }

  const code = (station: StationSummary) => run(async () => {
    const result = await api<{ code: string; url: string; expiresAt: string }>(`stations/${station.id}/code`, 'POST')
    setPairing({ station: station.name, ...result })
    setCopied(false)
    await load()
  })

  const toggle = (value: boolean) => run(async () => {
    if (!value && !window.confirm('Выключить станции постов? Компьютеры постов перестанут принимать записи, номера скроются из профилей. Записи и привязки сохранятся.')) return
    await api('stations/feature', 'PATCH', { enabled: value })
    await load()
  })

  if (enabled === undefined) return null
  if (!enabled) return <>
    <h2>Станции постов</h2>
    <div className="card form">
      <p className="edit-hint">Станции выключены.
        Станция — общий компьютер без Telegram (например, в чистой зоне), где раз в час вносят, сколько сделано.</p>
      {owner ? <button className="primary" disabled={busy} onClick={() => void toggle(true)}>Включить станции постов</button>
        : <p className="edit-hint">Включить их может владелец.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  </>

  return <>
    <h2>Станции постов · черновик</h2>
    {owner && <button type="button" className="secondary" disabled={busy} onClick={() => void toggle(false)}>Выключить станции постов</button>}
    <p className="edit-hint">Общий ПК без Telegram. Раз в час вносят выпуск и причину простоя.</p>
    <h2>Почасовой ввод сегодня</h2>
    <div className="card form"><StationTable entries={entries} showStation /></div>
    <h2>Станции</h2>
    <form className="card form" onSubmit={event => {
      event.preventDefault()
      const form = event.currentTarget
      const values = new FormData(form)
      void run(async () => {
        await api('stations', 'POST', { name: String(values.get('name')), zoneId: String(values.get('zoneId') || '') || null })
        form.reset()
        await load()
      })
    }}>
      <label>Название станции<input name="name" required maxLength={60} placeholder="Например: ПК в чистой зоне" /></label>
      <label>Позиция<Select name="zoneId" defaultValue="">
        <option value="">Все счётчики</option>
        {workZones(zones).map(zone => <option key={zone.id} value={zone.id}>{zone.name}</option>)}
      </Select></label>
      <button className="primary" disabled={busy}><Plus size={17} /> Добавить станцию</button>
    </form>
    {pairing && <div className="card form invite-result">
      <label>Код для «{pairing.station}» · до {time(pairing.expiresAt)}<input readOnly value={pairing.code} /></label>
      <label>Или откройте ссылку на компьютере поста<input readOnly value={pairing.url} onFocus={event => event.target.select()} /></label>
      <button type="button" className="secondary" onClick={() => {
        void navigator.clipboard.writeText(pairing.url).then(() => setCopied(true)).catch(() => setCopied(false))
      }}><Clipboard size={16} /> {copied ? 'Скопировано' : 'Копировать ссылку'}</button>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="list">{stations.map(station => <div className="card list-row" key={station.id}>
      <div><b>{station.name}</b><small>{station.zoneName ?? 'Все счётчики'} · {station.pairedAt ? 'привязана' : 'не привязана'}</small></div>
      <button type="button" className="secondary" disabled={busy} onClick={() => void code(station)}>Код привязки</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
        if (!window.confirm(`Отключить станцию «${station.name}»? Компьютер потеряет доступ.`)) return
        await api(`stations/${station.id}`, 'DELETE')
        await load()
      })}>Отключить</button>
    </div>)}</div>
    <BoardShare />
    <h2>Номера для станции</h2>
    <StationNumbers />
  </>
}

function day(value: string) {
  return new Date(value).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
}

/** Таблица по ссылке: администратор решает, открыть ли её без Telegram. */
function BoardShare() {
  const [link, setLink] = useState<BoardLink | null>()
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void api<{ link: BoardLink | null }>('stations/board').then(result => setLink(result.link)).catch(problem => setError(message(problem)))
  }, [])

  async function run(action: () => Promise<{ link: BoardLink | null }>) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setLink((await action()).link)
      setCopied(false)
    } catch (problem) { setError(message(problem)) } finally { setBusy(false) }
  }

  const url = link ? `${window.location.origin}/board/${link.token}` : ''

  return <section aria-label="Таблица по ссылке">
    <h2>Таблица по ссылке</h2>
    <p className="edit-hint">Таблица всех станций без Telegram, без имён.</p>
    {link === undefined && !error && <p className="edit-hint">Загрузка…</p>}
    {link === null && <div className="card form board-share">
      <p>Сейчас таблица видна только на станциях и здесь.</p>
      <button type="button" className="primary" disabled={busy} onClick={() => void run(() => api('stations/board', 'POST'))}>Открыть по ссылке</button>
    </div>}
    {link && <div className="card form invite-result board-share">
      <label>Ссылка работает с {day(link.createdAt)}{link.createdBy ? `, открыл(а) ${link.createdBy}` : ''}
        <input readOnly value={url} onFocus={event => event.target.select()} />
      </label>
      <button type="button" className="secondary" onClick={() => {
        void navigator.clipboard.writeText(url).then(() => setCopied(true)).catch(() => setCopied(false))
      }}><Clipboard size={16} /> {copied ? 'Скопировано' : 'Копировать ссылку'}</button>
      <a className="secondary" href={url} target="_blank" rel="noreferrer"><ExternalLink size={16} /> Открыть таблицу</a>
      <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
        if (!window.confirm('Сделать новую ссылку? Старая сразу перестанет работать.')) return { link }
        return api('stations/board', 'POST')
      })}>Новая ссылка</button>
      <button type="button" className="secondary danger-link" disabled={busy} onClick={() => void run(async () => {
        if (!window.confirm('Закрыть таблицу? Ссылка перестанет работать у всех.')) return { link }
        return api('stations/board', 'DELETE')
      })}>Закрыть доступ</button>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}

// Подпись только там, где она что-то меняет: номер сотрудника «Пика» и номер, который человек вписал сам.
const sources: Partial<Record<StationNumber['source'], string>> = { pik: 'в «Пике»', station: 'вписал сам на станции' }

/** Номера станции: кто под каким номером. Добавить, поправить фамилию, удалить; чат обедов — быстрое заполнение. */
function StationNumbers() {
  const [numbers, setNumbers] = useState<StationNumber[]>()
  const [number, setNumber] = useState('')
  const [name, setName] = useState('')
  const [filter, setFilter] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => setNumbers(await api<StationNumber[]>('stations/people')), [])
  useEffect(() => { void load().catch(problem => setError(message(problem))) }, [load])

  async function run(action: () => Promise<StationNumber[]>) {
    if (busy) return
    setBusy(true)
    setError('')
    try { setNumbers(await action()) } catch (problem) { setError(message(problem)) } finally { setBusy(false) }
  }
  const query = filter.trim().toLocaleLowerCase('ru-RU')
  const shown = (numbers ?? []).filter(item => !query || String(item.number).includes(query) || item.name.toLocaleLowerCase('ru-RU').includes(query))

  return <>
    <section aria-label="Номера для станции" className="card form station-numbers">
      <form className="station-number-add" onSubmit={event => {
        event.preventDefault()
        if (!number || !name.trim()) return
        void run(async () => {
          const next = await api<StationNumber[]>('stations/people', 'POST', { number: Number(number), name })
          setNumber('')
          setName('')
          return next
        })
      }}>
        <label>Номер<input inputMode="numeric" value={number} onChange={event => setNumber(event.target.value.replace(/\D/g, '').slice(0, 7))} /></label>
        <label>Фамилия и имя<input maxLength={80} autoComplete="off" value={name} onChange={event => setName(event.target.value)} /></label>
        <button type="submit" className="primary" disabled={busy || !number || !name.trim()}>Сохранить</button>
      </form>
      {numbers && numbers.length > 8 && <input type="search" aria-label="Найти номер" placeholder="Найти по номеру или фамилии"
        value={filter} onChange={event => setFilter(event.target.value)} />}
      {numbers && !numbers.length && <p className="edit-hint">Номеров пока нет.</p>}
      <ul className="station-number-list">{shown.map(item => <li key={item.number}>
        <b>{item.number}</b>
        {item.inPik
          ? <span>{item.name}<small>{sources.pik}</small></span>
          : <button type="button" className="station-number-name" disabled={busy} aria-label={`Изменить ${item.number}: ${item.name}`}
            onClick={() => { setNumber(String(item.number)); setName(item.name) }}>
            {item.name}{sources[item.source] && <small>{sources[item.source]}</small>}</button>}
        {item.pin ? <button type="button" className="icon-button" disabled={busy} aria-label={`Сбросить пин ${item.number}`} onClick={() => {
          if (window.confirm(`Сбросить пин номера ${item.number} (${item.name})? Новый пин он задаст на станции.`)) {
            void run(() => api<StationNumber[]>(`stations/pins/${item.number}`, 'DELETE'))
          }
        }}><KeyRound size={18} aria-hidden /></button> : <span aria-hidden />}
        <button type="button" className="icon-button" disabled={busy} aria-label={`Удалить номер ${item.number}`} onClick={() => {
          if (window.confirm(`Удалить номер ${item.number} (${item.name})? На станции он перестанет работать.`)) {
            void run(() => api<StationNumber[]>(`stations/people/${item.number}`, 'DELETE'))
          }
        }}><Trash2 size={18} aria-hidden /></button>
      </li>)}</ul>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
    <details className="card lunch-fill"><summary>Заполнить из чата обедов</summary>
      <LunchNumbers onSaved={load} />
    </details>
  </>
}

/** Номера с обедов: вставить чат обедов как есть, проверить, кого «Пик» узнал, и сохранить номера. */
function LunchNumbers({ onSaved }: { onSaved: () => Promise<void> | void }) {
  const [text, setText] = useState('')
  const [onlyOurs, setOnlyOurs] = useState(true)
  const [result, setResult] = useState<NumberImport>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // Ручное сопоставление: номер из обедов → человек в «Пике» (зашёл под именем из Telegram).
  const [picks, setPicks] = useState<Record<number, string>>({})

  async function check(apply: boolean, chosen = picks) {
    if (busy || !text.trim()) return
    setBusy(true)
    setError('')
    try {
      const manual = Object.entries(chosen).filter(([, memberId]) => memberId).map(([number, memberId]) => ({ number: Number(number), memberId }))
      const next = await api<NumberImport>('stations/numbers', 'POST', { text, apply, onlyOurs, manual })
      setResult(next)
      if (apply) await onSaved()
    } catch (problem) { setError(message(problem)) } finally { setBusy(false) }
  }

  const changes = result?.matched.filter(item => item.previous !== item.number).length ?? 0
  return <section aria-label="Номера с обедов" className="card form lunch-numbers">
    <label>Номера с обедов
      <textarea rows={6} value={text} onChange={event => { setText(event.target.value); setResult(undefined); setPicks({}) }}
        placeholder={'Вставьте чат заказа обедов целиком, например:\nИванов (42) гречка, котлета 390р\nПетров 1015 плов'} />
    </label>
    <p className="edit-hint">Фамилия и номер в любом порядке. Еда и цены не мешают.</p>
    <label className="check"><input type="checkbox" checked={onlyOurs} onChange={event => { setOnlyOurs(event.target.checked); setResult(undefined) }} />
      Только наши номера (1000–1099)</label>
    <button type="button" className="secondary" disabled={busy || !text.trim()} onClick={() => void check(false)}>Проверить</button>
    {result && <div className="lunch-report">
      {result.applied
        ? <p role="status"><b>Сохранено номеров: {result.numbers}.</b> Теперь на станции вводят номер с обедов.</p>
        : <p><b>Номеров: {result.numbers}</b>, из них в «Пике»: {result.matched.length}{changes ? `, номер изменится у ${changes}` : ''}.
          {result.skipped ? ` Не из 1000–1099, пропущено: ${result.skipped}.` : ''}</p>}
      {!result.applied && result.numbers > 0 &&
        <button type="button" className="primary" disabled={busy} onClick={() => void check(true)}>Сохранить номера</button>}
      {!result.applied && result.pending.length > 0 && <details open className="lunch-pick"><summary>Нет в «Пике»: {result.pending.length}</summary>
        <p className="edit-hint">Номер на станции работает и так. Если человек есть в «Пике» под другим именем, выберите его.</p>
        <ul>{result.pending.map(item => {
          const similar = result.ambiguous.find(entry => entry.line === item.line)
          return <li key={item.line}><span>{item.line}{similar ? <small> · похожи: {similar.names.join(', ')}</small> : null}</span>
            <Select aria-label={'Кто это: ' + item.line} value={picks[item.number] ?? ''} disabled={busy} onChange={event => {
              const next = { ...picks, [item.number]: event.target.value }
              setPicks(next)
              void check(false, next)
            }}>
              <option value="">— нет в «Пике» —</option>
              {result.unlisted.slice().sort((a, b) => a.name.localeCompare(b.name, 'ru')).map(person =>
                <option key={person.id} value={person.id}>{person.name}{person.job ? ` · ${person.job}` : ''}</option>)}
            </Select></li>
        })}</ul></details>}
      {result.unlisted.length > 0 && <details open><summary>Есть в «Пике», нет в обедах: {result.unlisted.length}</summary>
        <ul>{result.unlisted.map(person => <li key={person.name + person.job}>{person.name}{person.job ? ` · ${person.job}` : ''}</li>)}</ul></details>}
      {result.invalid.length > 0 && <details open><summary>Проверьте вручную: {result.invalid.length}</summary>
        <p className="edit-hint">Один номер у разных фамилий или у одной фамилии разные номера.</p>
        <ul>{result.invalid.map(line => <li key={line}>{line}</li>)}</ul></details>}
      {result.matched.length > 0 && <details><summary>Кому какой номер</summary>
        <ul>{result.matched.map(item => <li key={item.memberId}>{item.name} — {item.number}{item.previous && item.previous !== item.number ? ` (был ${item.previous})` : ''}</li>)}</ul></details>}
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}

const shiftDay = (day: string, by: number) => {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + by)
  return date.toISOString().slice(0, 10)
}
const dayLabel = (day: string, today: string) => day === today ? 'Сегодня' : day === shiftDay(today, -1) ? 'Вчера'
  : new Date(`${day}T12:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'short', timeZone: 'UTC' })

/** «Отчёты» → «Записи станций»: кто, что и сколько внёс на ПК постов за день, отдельно от нажатий. */
export function StationEntries({ onBack }: { onBack: () => void }) {
  const [day, setDay] = useState('')
  const [report, setReport] = useState<{ day: string; today: string; earliest: string; entries: StationEntry[] }>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    const load = () => api<NonNullable<typeof report>>(`stations/entries${day ? `?day=${day}` : ''}`)
      .then(next => { if (active) { setReport(next); setError('') } })
      .catch(problem => { if (active) setError(message(problem)) })
    void load()
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load() }, 60_000)
    return () => { active = false; clearInterval(timer) }
  }, [day])
  const shown = report && (!day || report.day === day) ? report : undefined
  return <section className="serial-register" aria-label="Записи станций">
    <header className="serial-register-heading">
      <button type="button" className="serial-back" onClick={onBack}><ArrowLeft size={17} aria-hidden /> К сводке</button>
      <h1>Записи станций</h1>
    </header>
    {report && <div className="pagination station-days" role="group" aria-label="День">
      <button type="button" className="secondary" disabled={report.day <= report.earliest} onClick={() => setDay(shiftDay(report.day, -1))}>‹</button>
      <b>{dayLabel(report.day, report.today)}</b>
      <button type="button" className="secondary" disabled={report.day >= report.today} onClick={() => setDay(shiftDay(report.day, 1))}>›</button>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {shown ? shown.entries.length ? <ul className="card station-log">{[...shown.entries].reverse().map(entry => <li key={entry.id}>
      <span><b>{entry.memberName ?? '—'}</b>{entry.memberNumber !== null && <small> № {entry.memberNumber}</small>}
        <small>{entry.counterName} · {hourLabel(new Date(entry.hourStart).getTime())} · {entry.stationName}</small>
        {entry.note && <small>{entry.note}</small>}</span>
      <b className="station-log-good">{entry.good}</b>
      {entry.defects > 0 ? <DefectChip count={entry.defects} /> : <span />}
    </li>)}</ul>
      : <p className="card empty">{shown.day === shown.today ? 'Записей за сегодня пока нет.' : 'В этот день записей нет.'}</p>
      : !error && <p className="card empty">Загрузка…</p>}
  </section>
}
