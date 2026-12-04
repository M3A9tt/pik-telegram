'use client'

import { useEffect, useState } from 'react'
import { ArrowLeft, ChevronDown, RotateCw, ScanBarcode, Search } from 'lucide-react'
import { api, message } from '../lib/client'
import { Dialog } from './dialog'
import { BarcodeScanner } from './scanner'
import { lastSerialDigits } from './serial'
import { repairStatuses, type Counter, type SerialRegisterEntry } from '../lib/types'

type Result = { entries: SerialRegisterEntry[]; more: boolean }
const labels = { ...repairStatuses, good: 'Годно', new: 'Брак', defect: 'Брак' }
const compactTime = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })
const timeFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' })

export function SerialRegister({ counters, initialCounter, initialShift, latestShift, onBack, onChanged }: {
  counters: Counter[]; initialCounter?: string; initialShift?: string; latestShift?: string; onBack: () => void; onChanged: () => void
}) {
  const [counter, setCounter] = useState(initialCounter ?? '')
  const [shift, setShift] = useState(initialShift ?? '')
  const [query, setQuery] = useState('')
  const [serial, setSerial] = useState('')
  const [scanning, setScanning] = useState(false)
  const [selected, setSelected] = useState<{ entry: SerialRegisterEntry; action: 'edit' | 'remove' }>()
  const [notice, setNotice] = useState('')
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

  return <section className="serial-register" aria-label="Серийники">
    <header className="serial-register-heading">
      <button type="button" className="serial-back" onClick={onBack}><ArrowLeft size={17} aria-hidden /> К сводке</button>
      <h1>Серийники</h1>
    </header>
    <form className="serial-register-controls" onSubmit={event => {
      event.preventDefault()
      setOffset(0)
      setSerial(query.trim())
      setRevision(value => value + 1)
    }}>
      <div className="serial-register-filters">
        <select aria-label="Счётчик" value={counter} onChange={event => { setCounter(event.target.value); setOffset(0) }}>
          <option value="">Все счётчики</option>
          {counters.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
        <select aria-label="Период" value={shift ? 'shift' : 'all'} onChange={event => {
          setShift(event.target.value === 'shift' ? latestShift ?? initialShift ?? '' : '')
          setOffset(0)
        }}>
          <option value="all">За всё время</option>
          <option value="shift" disabled={!latestShift && !initialShift}>За смену</option>
        </select>
      </div>
      <div className="serial-search">
        <input id="serial-register-input" aria-label="Серийный номер" type="search" enterKeyHint="search" value={query}
          onChange={event => {
            const value = event.target.value
            setQuery(value)
            if (!value) { setSerial(''); setOffset(0) }
          }} maxLength={120} placeholder="Серийный номер" />
        <button type="button" className="serial-search-scan" aria-label="Сканировать штрихкод" onClick={() => setScanning(true)}>
          <ScanBarcode size={20} aria-hidden />
        </button>
        <button type="submit" aria-label={query.trim() ? 'Найти' : 'Обновить список'}>
          {query.trim() ? <Search size={19} aria-hidden /> : <RotateCw size={18} aria-hidden />}
        </button>
      </div>
    </form>
    {scanning && <BarcodeScanner onClose={() => setScanning(false)} onManual={() => {
      setScanning(false)
      requestAnimationFrame(() => document.getElementById('serial-register-input')?.focus())
    }} onDetected={value => {
      const digits = lastSerialDigits(value)
      setScanning(false)
      if (!digits) return
      setQuery(digits)
      setSerial(digits)
      setOffset(0)
      setRevision(current => current + 1)
    }} />}
    {notice && <p className="serial-notice" role="status">{notice}</p>}
    {error ? <p className="form-error" role="alert">{error}</p> : !result ? <p>Загружаем серийники…</p>
      : result.entries.length === 0 ? <p className="empty card">Серийников по этим фильтрам нет.</p> :
        <ul className="serial-register-list">
          {result.entries.map(entry => <li className="serial-register-entry" key={entry.id}>
            <details>
              <summary>
                <span className="serial-row-primary">
                  <b className="mono">{entry.serial}</b>
                  <small>{compactTime.format(new Date(entry.at))}{!counter && ` · ${entry.counter}`}</small>
                </span>
                <span className="serial-status" data-status={entry.status}>{labels[entry.status]}</span>
                <ChevronDown size={16} className="serial-chevron" aria-hidden />
              </summary>
              <div className="serial-row-details">
                <p>{entry.counter} · {entry.operator}</p>
                <p>{timeFormat.format(new Date(entry.at))} МСК{entry.mode === 'batch'
                  ? ` · Партия №${entry.batch} (${entry.batchOpen ? 'открыта' : 'закрыта'})` : ''}</p>
                {entry.canManage && <div className="serial-entry-actions">
                  <button type="button" className="secondary" onClick={() => setSelected({ entry, action: 'edit' })}>Редактировать</button>
                  <button type="button" className="danger-link" onClick={() => setSelected({ entry, action: 'remove' })}>Удалить</button>
                </div>}
              </div>
            </details>
          </li>)}
        </ul>}
    {selected && <RegisterEdit entry={selected.entry} action={selected.action} onClose={() => setSelected(undefined)}
      onSaved={newSerial => {
        setSelected(undefined)
        setNotice(newSerial ? 'Серийный номер сохранён.' : 'Запись снята с учёта. Итоги обновлены.')
        if (newSerial && serial) { setSerial(newSerial); setQuery(newSerial) }
        setOffset(0)
        setRevision(value => value + 1)
        onChanged()
      }} />}
    {result && (offset > 0 || result.more) && <div className="pagination">
      <button type="button" className="secondary" disabled={!offset} onClick={() => setOffset(value => value - 30)}>Назад</button>
      <button type="button" className="secondary" disabled={!result.more} onClick={() => setOffset(value => value + 30)}>Дальше</button>
    </div>}
  </section>
}

function RegisterEdit({ entry, action, onClose, onSaved }: {
  entry: SerialRegisterEntry; action: 'edit' | 'remove'; onClose: () => void; onSaved: (serial?: string) => void
}) {
  const remove = action === 'remove'
  const [value, setValue] = useState(remove ? '' : entry.serial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <Dialog title={remove ? 'Снять изделие с учёта?' : 'Редактировать серийный номер'} onClose={() => { if (!busy) onClose() }} locked={busy}>
    <p className="edit-hint mono">{entry.serial}</p>
    {remove && <p className="edit-hint">Из подсчёта вычтется одна единица ({entry.status === 'good' ? 'годное' : 'брак'}). Причина останется в истории правок.</p>}
    <form className="form" onSubmit={async event => {
      event.preventDefault()
      if (busy) return
      setBusy(true)
      setError('')
      try {
        const response = await api<{ serial?: string }>('serial-register/' + encodeURIComponent(entry.id), 'PATCH',
          remove ? { action, expected: entry.serial, status: entry.status, reason: value.trim() } :
            { action, expected: entry.serial, serial: value.trim() })
        onSaved(response.serial)
      } catch (problem) {
        setError(message(problem))
      } finally {
        setBusy(false)
      }
    }}>
      <label>{remove ? 'Причина удаления' : 'Новый серийный номер'}
        <input value={value} onChange={event => setValue(event.target.value)} required minLength={remove ? 3 : 1}
          maxLength={remove ? 150 : 120} disabled={busy} autoComplete="off" />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className={remove ? 'destructive' : 'primary'} disabled={busy || value.trim().length < (remove ? 3 : 1)}>
        {busy ? 'Сохраняем…' : remove ? 'Удалить одну запись' : 'Сохранить номер'}
      </button>
      <button type="button" className="secondary" disabled={busy} onClick={onClose}>Отмена</button>
    </form>
  </Dialog>
}
