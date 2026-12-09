'use client'

import { useEffect, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { api } from '../lib/client'
import type { DefectDetails, DefectGroup, PieceDefect } from '../lib/types'
import { Select } from './select'

const blank = { subject: '', detail: '' }

export function defectEntered({ subject, detail }: DefectDetails) {
  return Boolean(subject.trim() && detail.trim())
}

export function cleanDefect({ subject, detail }: DefectDetails) {
  return { subject: subject.trim(), detail: detail.trim() }
}

export function DefectPicker({ counter, value, onChange, onQuick, onAdd, adding }: {
  counter: string; value: DefectDetails; onChange: (value: DefectDetails) => void
  /** Частый дефект одним нажатием: сразу записать, без «Подтвердить». */
  onQuick?: (value: DefectDetails) => void
  /** «+» на частом дефекте: добавить причину и выбрать ещё. */
  onAdd?: (value: DefectDetails) => void
  /** Причины уже набираются «+»: нажатие на частый дефект тоже добавляет. */
  adding?: boolean
}) {
  const [query, setQuery] = useState('')
  const [manual, setManual] = useState(false)
  const [selected, setSelected] = useState(false)
  const [result, setResult] = useState<{ query: string; items: DefectDetails[] }>()
  const items = result?.query === query ? result.items : undefined

  useEffect(() => {
    if (selected || manual) return
    let active = true
    const timer = window.setTimeout(() => {
      void api<DefectDetails[]>(`counters/${counter}/defect-suggestions?` + new URLSearchParams({ q: query }))
        .then(items => { if (active) setResult({ query, items }) })
        .catch(() => { if (active) setResult({ query, items: [] }) })
    }, query ? 180 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [counter, manual, query, selected])

  if (selected) return <div className="defect-selection">
    <div><b>{value.subject}</b><small>{value.detail}</small></div>
    <button className="link-button" type="button" onClick={() => {
      setSelected(false)
      setQuery('')
      onChange(blank)
    }}>Заменить описание</button>
  </div>

  return <div className="defect-picker">
    {!manual && <>
      <label>Найти похожий дефект<input type="search" value={query} maxLength={100} autoComplete="off"
        placeholder="Деталь или описание" onChange={event => setQuery(event.target.value)} /></label>
      {!query && onQuick && !!items?.length && <small className="defect-quick-hint">{adding ? 'Нажмите ещё, чтобы добавить' : onAdd ? 'Нажмите — брак запишется сразу; «+» — несколько причин' : 'Частый дефект — нажмите, и брак запишется сразу'}</small>}
      {!!items?.length && <div className={'defect-suggestions' + (!query && onQuick ? ' defect-quick' : '')} role="group" aria-label={query ? 'Совпадения' : 'Частые дефекты'}>
        {(!query && onQuick ? items.slice(0, 4) : items).map(item => <div key={JSON.stringify(item)} className="defect-suggestion">
          <button type="button" className="secondary" onClick={() => {
            if (!query && onQuick) { onQuick(item); return }
            onChange(item)
            setSelected(true)
          }}><b>{item.subject}</b><small>{item.detail}</small></button>
          {onAdd && !adding && <button type="button" className="defect-add" aria-label="Добавить ещё причину"
            onClick={() => onAdd(item)}><Plus size={18} aria-hidden="true" /></button>}
        </div>)}
      </div>}
      {query && items?.length === 0 && <small>Совпадений нет</small>}
      <button className="link-button" type="button" onClick={() => setManual(true)}>Новый дефект</button>
    </>}
    {manual && <>
      <label>Что забраковано<input maxLength={80} required value={value.subject}
        onChange={event => onChange({ ...value, subject: event.target.value })} /></label>
      <label>Что не так<textarea rows={2} maxLength={300} required value={value.detail}
        onChange={event => onChange({ ...value, detail: event.target.value })} /></label>
      <button type="button" className="link-button" onClick={() => setManual(false)}>Найти в базе</button>
    </>}
  </div>
}

const same = (a: DefectDetails, b: DefectDetails) => a.subject === b.subject && a.detail === b.detail

/** Брак одной штуки: частые дефекты «+» набираются списком, ниже можно найти или вписать ещё. До шести причин. */
export function usePieceDefect() {
  const [first, setFirst] = useState<DefectDetails>(blank)
  const [picked, setPicked] = useState<DefectDetails[]>([])
  const more = useMoreReasons()
  const all = [...picked, ...(defectEntered(first) ? [cleanDefect(first)] : []), ...(more.more ?? [])]
  const ready = all.length > 0 && all.length <= 6 && more.ready
  const report: PieceDefect | undefined = ready ? { ...all[0], more: all.length > 1 ? all.slice(1) : undefined } : undefined
  return { first, setFirst, picked, setPicked, more, ready, report, adding: picked.length > 0 }
}

export function PieceDefectFields({ counter, entry, onQuick }: {
  counter: string; entry: ReturnType<typeof usePieceDefect>; onQuick?: (value: DefectDetails) => void
}) {
  const add = (item: DefectDetails) => entry.setPicked(list =>
    list.some(other => same(other, item)) || list.length >= 6 ? list : [...list, cleanDefect(item)])
  return <>
    {entry.adding && <div className="defect-chips" aria-label="Выбранные причины">
      {entry.picked.map(item => <span key={item.subject + '\n' + item.detail} className="filter-chip">{item.subject} · {item.detail}
        <button type="button" aria-label="Убрать причину" onClick={() => entry.setPicked(list => list.filter(other => !same(other, item)))}><X size={13} /></button>
      </span>)}
    </div>}
    <DefectPicker counter={counter} value={entry.first} onChange={entry.setFirst} onQuick={entry.adding ? add : onQuick}
      onAdd={add} adding={entry.adding} />
    <MoreReasons counter={counter} entry={entry.more} />
  </>
}

type Reason = DefectDetails & { key: number }

/** Ещё дефекты той же штуки: на мониторе их бывает несколько. Каждая причина выбирается так же, как первая. */
export function useMoreReasons() {
  const [rows, setRows] = useState<Reason[]>([])
  return {
    rows,
    ready: rows.every(defectEntered),
    more: rows.length ? rows.map(cleanDefect) : undefined,
    add: () => setRows(current => [...current, { ...blank, key: Math.max(0, ...current.map(row => row.key)) + 1 }]),
    update: (key: number, value: DefectDetails) => setRows(current => current.map(row => row.key === key ? { ...value, key } : row)),
    remove: (key: number) => setRows(current => current.filter(row => row.key !== key)),
  }
}

export function MoreReasons({ counter, entry }: { counter: string; entry: ReturnType<typeof useMoreReasons> }) {
  return <>
    {entry.rows.map((row, index) => <fieldset key={row.key} className="defect-group">
      <legend>Причина {index + 2}</legend>
      <DefectPicker counter={counter} value={row} onChange={value => entry.update(row.key, value)} />
      <button type="button" className="link-button" onClick={() => entry.remove(row.key)}>Убрать причину</button>
    </fieldset>)}
    {entry.rows.length < 5 && <button type="button" className="link-button" onClick={entry.add}>Ещё причина</button>}
  </>
}

type GroupDraft = DefectGroup & { key: number }
const first = { ...blank, key: 0, quantity: 0 }

export function useDefectGroups(total: number) {
  const [drafts, setDrafts] = useState<GroupDraft[]>([first])
  const rows = drafts.length === 1 ? [{ ...drafts[0], quantity: total }] : drafts
  const sum = rows.reduce((total, row) => total + row.quantity, 0)
  return {
    rows, total, sum,
    ready: total === 0 || (sum === total && rows.every(group => group.quantity > 0 && defectEntered(group))),
    groups: total > 0 ? rows.map(row => ({ ...cleanDefect(row), quantity: row.quantity })) : undefined,
    update: (key: number, values: Partial<DefectGroup>) =>
      setDrafts(current => current.map(row => row.key === key ? { ...row, ...values } : row)),
    add: () => {
      const split = rows.findIndex(row => row.quantity > 1)
      const key = Math.max(...rows.map(row => row.key)) + 1
      setDrafts([...rows.map((row, index) => index === split && sum >= total ? { ...row, quantity: row.quantity - 1 } : row),
        { ...blank, key, quantity: 1 }])
    },
    remove: (key: number) => setDrafts(current => current.filter(row => row.key !== key)),
  }
}

export function DefectGroupsFields({ counter, entry }: { counter: string; entry: ReturnType<typeof useDefectGroups> }) {
  if (!(entry.total > 0)) return null
  return <div className="defect-groups">
    {entry.rows.map((row, index) => <fieldset key={row.key} className="defect-group">
      <legend>{entry.rows.length === 1 ? 'Описание брака' : `Вид брака ${index + 1}`}</legend>
      {entry.rows.length > 1 && <div className="group-quantity">
        <label>Количество<input type="number" inputMode="numeric" value={row.quantity || ''} min={1} max={entry.total} required
          onChange={event => entry.update(row.key, { quantity: Number(event.target.value) })} /></label>
        <button type="button" className="link-button" onClick={() => entry.remove(row.key)}>Убрать вид</button>
      </div>}
      <DefectPicker counter={counter} value={row} onChange={value => entry.update(row.key, value)} />
    </fieldset>)}
    {(entry.rows.length > 1 || entry.total > 1) && <div className="group-quantity">
      <small aria-live="polite">Указано {entry.sum} из {entry.total}</small>
      {entry.rows.length < Math.min(30, entry.total) &&
        <button type="button" className="link-button" onClick={entry.add}>Добавить вид брака</button>}
    </div>}
  </div>
}

export function CorrectionReason() {
  const [reason, setReason] = useState('')
  return <div className="defect-picker">
    <label>Причина правки<Select name="reasonChoice" value={reason} required onChange={event => setReason(event.target.value)}>
      <option value="">Выберите причину</option>
      {['Сверка фактического количества', 'Двойная запись', 'Ошибочный счётчик', 'Начинаем заново'].map(text =>
        <option key={text}>{text}</option>)}
      <option value="custom">Своя причина</option>
    </Select></label>
    {reason === 'custom' && <label>Пояснение<input name="reason" minLength={3} maxLength={300} required /></label>}
  </div>
}
