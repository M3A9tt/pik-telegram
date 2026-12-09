'use client'

import { useMemo, useState } from 'react'
import type { StationEntry } from '../lib/stations'
import './station-table.css'

// Таблица почасового ввода станций: вкладка «Все» — часы × счётчики, вкладка счётчика — каждая запись.

const hourMs = 60 * 60 * 1000

export function hourLabel(start: number) {
  const format = (value: number) => new Date(value).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  return `${format(start)}–${format(start + hourMs)}`
}

function amount(good: number, defects: number) {
  return defects ? `${good} · брак ${defects}` : String(good)
}

function who(entry: StationEntry) {
  return entry.memberName ? `${entry.memberName} (${entry.memberNumber})` : '—'
}

export function StationTable({ entries, showStation = false }: { entries: StationEntry[]; showStation?: boolean }) {
  const counters = useMemo(() => {
    const names = new Map<string, string>()
    for (const entry of entries) names.set(entry.counterId, entry.counterName)
    return [...names.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'ru'))
  }, [entries])
  const [tab, setTab] = useState<string>('all')
  const active = tab === 'all' || counters.some(counter => counter.id === tab) ? tab : 'all'

  const hours = useMemo(() => [...new Set(entries.map(entry => new Date(entry.hourStart).getTime()))].sort((a, b) => a - b), [entries])
  const cell = (hour: number, counter: string) => {
    const rows = entries.filter(entry => entry.counterId === counter && new Date(entry.hourStart).getTime() === hour)
    if (!rows.length) return '—'
    return amount(rows.reduce((sum, row) => sum + row.good, 0), rows.reduce((sum, row) => sum + row.defects, 0))
  }
  const notes = (hour: number) => entries.filter(entry => new Date(entry.hourStart).getTime() === hour && entry.note)
    .map(entry => `${entry.counterName}: ${entry.note}`).join('; ')
  // Кто вносил за час — без этого записи станций в «Все» были безымянными.
  const people = (hour: number) => [...new Set(entries.filter(entry => new Date(entry.hourStart).getTime() === hour && entry.memberName)
    .map(entry => entry.memberName))].join(', ')
  const total = (counter: string) => {
    const rows = entries.filter(entry => entry.counterId === counter)
    return amount(rows.reduce((sum, row) => sum + row.good, 0), rows.reduce((sum, row) => sum + row.defects, 0))
  }

  if (!entries.length) return <p>Записей за сегодня пока нет.</p>

  return <div className="station-table">
    <div className="station-subtabs" role="tablist" aria-label="Счётчики">
      <button role="tab" aria-selected={active === 'all'} onClick={() => setTab('all')}>Все</button>
      {counters.map(counter => <button key={counter.id} role="tab" aria-selected={active === counter.id} onClick={() => setTab(counter.id)}>{counter.name}</button>)}
    </div>
    <div className="station-table-scroll">
      {active === 'all' ? <table>
        <thead><tr><th>Час</th>{counters.map(counter => <th key={counter.id}>{counter.name}</th>)}<th>Кто</th><th>Причины</th></tr></thead>
        <tbody>{hours.map(hour => <tr key={hour}>
          <td>{hourLabel(hour)}</td>
          {counters.map(counter => <td key={counter.id} className="num">{cell(hour, counter.id)}</td>)}
          <td>{people(hour)}</td>
          <td>{notes(hour)}</td>
        </tr>)}</tbody>
        <tfoot><tr><th>Итого</th>{counters.map(counter => <th key={counter.id} className="num">{total(counter.id)}</th>)}<th /><th /></tr></tfoot>
      </table> : <table>
        <thead><tr><th>Час</th><th>Годных</th><th>Брак</th><th>Кто</th><th>Причина</th>{showStation && <th>Станция</th>}<th>Записано</th></tr></thead>
        <tbody>{entries.filter(entry => entry.counterId === active).map(entry => <tr key={entry.id}>
          <td>{hourLabel(new Date(entry.hourStart).getTime())}</td>
          <td className="num">{entry.good}</td>
          <td className="num">{entry.defects}</td>
          <td>{who(entry)}</td>
          <td>{entry.note}</td>
          {showStation && <td>{entry.stationName}</td>}
          <td>{new Date(entry.recordedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</td>
        </tr>)}</tbody>
        <tfoot><tr><th>Итого</th>
          <th className="num">{entries.filter(entry => entry.counterId === active).reduce((sum, row) => sum + row.good, 0)}</th>
          <th className="num">{entries.filter(entry => entry.counterId === active).reduce((sum, row) => sum + row.defects, 0)}</th>
          <th colSpan={showStation ? 4 : 3} />
        </tr></tfoot>
      </table>}
    </div>
  </div>
}
