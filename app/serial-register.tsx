'use client'

import { useEffect, useState } from 'react'
import { api, message } from '../lib/client'
import { repairStatuses, type Counter, type SerialRegisterEntry } from '../lib/types'

type Result = { entries: SerialRegisterEntry[]; more: boolean }
const labels = { ...repairStatuses, good: 'Годно', new: 'Брак', defect: 'Брак' }
const timeFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' })

export function SerialRegister({ counters, initialCounter, initialShift, latestShift }: {
  counters: Counter[]; initialCounter?: string; initialShift?: string; latestShift?: string
}) {
  const [counter, setCounter] = useState(initialCounter ?? '')
  const [shift, setShift] = useState(initialShift ?? '')
  const [query, setQuery] = useState('')
  const [serial, setSerial] = useState('')
  const [offset, setOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [response, setResponse] = useState<{ key: string; result?: Result; error?: string }>()
  const key = JSON.stringify([counter, shift, serial, offset, revision])
  const result = response?.key === key ? response.result : undefined
  const error = response?.key === key ? response.error : undefined

  useEffect(() => {
    let active = true
    const params = new URLSearchParams({ offset: String(offset) })
    if (counter) params.set('counter', counter)
    if (shift) params.set('shift', shift)
    if (serial) params.set('serial', serial)
    async function load() {
      try {
        const result = await api<Result>('serial-register?' + params)
        if (active) setResponse({ key, result })
      } catch (problem) {
        if (active) setResponse({ key, error: message(problem) })
      }
    }
    void load()
    const timer = offset === 0 ? setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 10000) : undefined
    return () => { active = false; clearInterval(timer) }
  }, [counter, key, offset, serial, shift])

  return <section aria-label="Серийники">
    <form className="filters card" onSubmit={event => {
      event.preventDefault()
      setOffset(0)
      setSerial(query.trim())
      setRevision(value => value + 1)
    }}>
      <label>Счётчик<select value={counter} onChange={event => { setCounter(event.target.value); setOffset(0) }}>
        <option value="">Все счётчики</option>
        {counters.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
      <label>Период<select value={shift ? 'shift' : 'all'} onChange={event => {
        setShift(event.target.value === 'shift' ? latestShift ?? initialShift ?? '' : '')
        setOffset(0)
      }}>
        <option value="all">За всё время</option>
        <option value="shift" disabled={!latestShift && !initialShift}>За смену</option>
      </select></label>
      <label>Серийный номер<input value={query} onChange={event => setQuery(event.target.value)} maxLength={120}
        placeholder="Полный номер или последние 4/7 цифр" /></label>
      <button className="secondary" type="submit">{query.trim() ? 'Найти' : 'Обновить список'}</button>
    </form>
    {error ? <p className="form-error" role="alert">{error}</p> : !result ? <p>Загружаем серийники…</p>
      : result.entries.length === 0 ? <p className="empty card">Серийников по этим фильтрам нет.</p> : <>
        <ul className="serial-register-list">
          {result.entries.map(entry => <li className="card serial-register-entry" key={entry.id}>
            <details>
              <summary><b className="mono">{entry.serial}</b><span data-status={entry.status}>{labels[entry.status]}</span></summary>
              <p>{entry.counter} · {entry.operator}</p>
              <p>{timeFormat.format(new Date(entry.at))} МСК{entry.mode === 'batch'
                ? ` · Партия №${entry.batch} (${entry.batchOpen ? 'открыта' : 'закрыта'})` : ''}</p>
            </details>
          </li>)}
        </ul>
      </>}
    {result && (offset > 0 || result.more) && <div className="pager">
          <button type="button" className="secondary" disabled={!offset} onClick={() => setOffset(value => value - 30)}>Назад</button>
          <button type="button" className="secondary" disabled={!result.more} onClick={() => setOffset(value => value + 30)}>Дальше</button>
        </div>}
  </section>
}
