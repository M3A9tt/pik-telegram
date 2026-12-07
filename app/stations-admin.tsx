'use client'

import { useCallback, useEffect, useState } from 'react'
import { Clipboard, ExternalLink, Plus } from 'lucide-react'
import { api, message } from '../lib/client'
import type { StationEntry, StationSummary } from '../lib/stations'
import type { BoardLink } from '../lib/station-board'
import { useZones, workZones } from './zones'
import { StationTable } from './station-table'
import type { Member } from '../lib/types'

// Станции постов (черновик): общий компьютер без Telegram для почасового ввода.

type Pairing = { station: string; code: string; url: string; expiresAt: string }

function time(value: string) {
  return new Date(value).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
}

export function StationsAdmin({ owner }: { owner: boolean }) {
  const zones = useZones()
  const [stations, setStations] = useState<StationSummary[]>([])
  const [entries, setEntries] = useState<StationEntry[]>([])
  const [members, setMembers] = useState<Member[]>([])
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
    setMembers(await api<Member[]>('members'))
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
      <p className="edit-hint">Выключено. Пока станции выключены, страница станции не работает, а личные номера не видны сотрудникам.
        Станция — общий компьютер без Telegram (например, в чистой зоне), где раз в час вносят, сколько сделано.</p>
      {owner ? <button className="primary" disabled={busy} onClick={() => void toggle(true)}>Включить станции постов</button>
        : <p className="edit-hint">Включить их может владелец.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  </>

  return <>
    <h2>Станции постов · черновик</h2>
    {owner && <button type="button" className="secondary" disabled={busy} onClick={() => void toggle(false)}>Выключить станции постов</button>}
    <p className="edit-hint">Общий компьютер без Telegram, например в чистой зоне. Ответственные раз в час вносят, сколько сделано,
      и при необходимости причину просадки. Записи входят в «Цех», сводку и рассылку как выпуск счётчика поста.</p>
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
      <label>Позиция<select name="zoneId" defaultValue="">
        <option value="">Все счётчики</option>
        {workZones(zones).map(zone => <option key={zone.id} value={zone.id}>{zone.name}</option>)}
      </select></label>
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
    <h2>Почасовой ввод сегодня</h2>
    <div className="card form"><StationTable entries={entries} showStation /></div>
    <BoardShare />
    <h2>Номера сотрудников для станции</h2>
    <p className="edit-hint">Номер вводится при каждой записи на станции вместо входа. Это подпись, а не пароль. Сотрудник видит свой номер в профиле.</p>
    <div className="card form station-table"><table>
      <thead><tr><th>Номер</th><th>Сотрудник</th><th>Должность</th></tr></thead>
      <tbody>{members.filter(person => person.active && person.station_number).map(person => <tr key={person.id}>
        <td className="num">{person.station_number}</td><td>{person.name}</td><td>{person.job}</td>
      </tr>)}</tbody>
    </table></div>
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
    <p className="edit-hint">Почасовую таблицу всех станций можно открыть по ссылке, без Telegram: для начальника, на экран в цехе
      или в общий чат. По ссылке видны часы, количество, брак и причины просадки. Имён и номеров сотрудников там нет.</p>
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
