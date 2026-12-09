'use client'

import { useEffect, useState } from 'react'
import { ArrowLeft, ChevronRight, Package, Plus, RotateCw } from 'lucide-react'
import { api, ApiError, message } from '../lib/client'
import type { Counter, Pallet, PalletMember, PalletSet } from '../lib/types'
import { Dialog } from './dialog'
import { Select } from './select'
import { useBack } from '../lib/back'

const time = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })
const states = { good: 'Годно', defect: 'Брак', removed: 'Снят с учёта' }
const limit = 500
function boxWord(count: number) {
  const tail = count % 10, tens = count % 100
  return count + ' ' + (tail === 1 && tens !== 11 ? 'коробка' : tail >= 2 && tail <= 4 && (tens < 12 || tens > 14) ? 'коробки' : 'коробок')
}
type Data<T> = { entries: T[]; next: string | null }
type SetData = Data<PalletSet> & { nextNumber: string; total?: number }
type Contents = { info: Pallet; entries: PalletMember[] }
type QueueModel = { id: string; name: string; waiting: number; boxes: number; boxed: number; boxIds: string[]; useBoxes: boolean }
type QueueZone = { id: string; name: string; models: QueueModel[] }

export function Pallets({ counters, initialCounter, startCreating, canCreate, onBack }: {
  counters: Counter[]; initialCounter?: string; startCreating: boolean; canCreate: boolean; onBack: () => void
}) {
  // В палет идут комплекты, отдельные изделия и штуки из партий — с любого счётчика.
  const available = counters
  const firstCounter = available[0]?.id ?? ''
  const [creating, setCreating] = useState(startCreating && canCreate)
  const [counter, setCounter] = useState(startCreating
    ? available.find(item => item.id===initialCounter)?.id ?? '' : '')
  // Очередь палета: годные с позиций, где настроен путь до палета. Без выбранного счётчика начинаем с модели, где ждут больше всего.
  const [queue, setQueue] = useState<QueueZone[]>()
  // По умолчанию — одна кнопка «Палет готов» на модель: всё, что ждёт, уходит на палет, считать не нужно.
  // Выбор по одному — только по ссылке или когда палет открыли со своего счётчика комплектов.
  const [picking, setPicking] = useState(Boolean(startCreating && initialCounter && available.some(item => item.id === initialCounter)))
  const [pages, setPages] = useState<string[]>([])
  const [selection, setSelection] = useState<Set<string>>(new Set())
  const [activePallet, setActivePallet] = useState<string>()
  const [releasing, setReleasing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)
  const [data, setData] = useState<{ key: string; sets?: SetData; pallets?: Data<Pallet>; contents?: Contents; error?: string }>()
  useEffect(() => {
    if (!creating) return
    let current = true
    void api<{ zones: QueueZone[] }>('pallets/queue').then(result => {
      if (!current) return
      setQueue(result.zones)
      const models = result.zones.flatMap(zone => zone.models).filter(model => !model.useBoxes).sort((a, b) => b.waiting - a.waiting)
      setCounter(value => value || models.find(model => model.waiting > 0)?.id || firstCounter)
    }, () => { if (current) setCounter(value => value || firstCounter) })
    return () => { current = false }
  }, [creating, firstCounter, revision])
  const before = pages.at(-1)
  const key = JSON.stringify([creating, counter, before, activePallet, revision])
  const loaded = data?.key === key ? data : undefined
  useEffect(() => {
    if (creating && !counter) return
    let current = true
    const params = new URLSearchParams()
    if (counter) params.set('counter', counter)
    if (before) params.set('before', before)
    const result = creating ? api<SetData>('pallets/candidates?' + params).then(sets => ({ sets }))
      : activePallet ? api<Contents>('pallets/' + activePallet).then(contents => ({ contents }))
        : api<Data<Pallet>>('pallets?' + params).then(pallets => ({ pallets }))
    void result.then(body => { if (current) setData({ key, ...body }) },
      reason => { if (current) setData({ key, error: message(reason) }) })
    return () => { current = false }
  }, [activePallet, before, counter, creating, key])

  // На палет уходит ровно то, что оператор подтвердил: те же записи, а не то, что успело добавиться за 5 секунд.
  async function packAll(model: QueueModel, ids: string[]) {
    if (busy) return
    setBusy(true); setError(''); setNotice(''); setLastBox(undefined)
    try {
      const result = await api<{ id: string; number: string }>('pallets', 'POST', { counter: model.id, items: ids })
      setNotice(`Палет №${result.number} готов: ${model.name}, ${ids.length.toLocaleString('ru-RU')} шт.`)
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false); setRevision(value => value + 1) }
  }
  const [lastBox, setLastBox] = useState<string>()
  // «Палет готов» — с проверкой: окно с количеством, подтвердить можно только через 5 секунд.
  const [confirm, setConfirm] = useState<{ model: QueueModel; ids: string[]; left: number }>()
  useEffect(() => {
    if (!confirm || confirm.left <= 0) return
    const timer = window.setTimeout(() => setConfirm(value => value && { ...value, left: value.left - 1 }), 1000)
    return () => clearTimeout(timer)
  }, [confirm])
  async function askPallet(model: QueueModel) {
    if (busy) return
    setError('')
    if (model.useBoxes) { setConfirm({ model, ids: model.boxIds, left: 5 }); return }
    try {
      const { ids } = await api<{ ids: string[] }>('pallets/candidates/ids?' + new URLSearchParams({ counter: model.id }))
      if (ids.length) setConfirm({ model, ids, left: 5 }); else setRevision(value => value + 1)
    } catch (reason) { setError(message(reason)) }
  }
  async function packBox(model: QueueModel) {
    if (busy) return
    setBusy(true); setError(''); setNotice(''); setLastBox(undefined)
    try {
      const box = await api<{ id: string; number: string; quantity: number }>('boxes', 'POST', { counter: model.id })
      setNotice(`Коробка №${box.number}: ${model.name}, ${box.quantity.toLocaleString('ru-RU')} шт.`)
      setLastBox(box.id)
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false); setRevision(value => value + 1) }
  }
  async function undoBox() {
    if (busy || !lastBox) return
    setBusy(true); setError('')
    try { await api('boxes/' + lastBox, 'PATCH', { action: 'release' }); setNotice('Коробка отменена, мониторы снова ждут.'); setLastBox(undefined) }
    catch (reason) { setError(message(reason)) }
    finally { setBusy(false); setRevision(value => value + 1) }
  }
  async function palletBoxes(model: QueueModel, boxes: string[]) {
    if (busy) return
    setBusy(true); setError(''); setNotice(''); setLastBox(undefined)
    try {
      const pallet = await api<{ number: string; boxes: number; quantity: number }>('pallets/boxed', 'POST', { counter: model.id, boxes, quantity: model.boxed })
      setNotice(`Палет №${pallet.number} готов: ${model.name}, ${boxWord(pallet.boxes)}, ${pallet.quantity.toLocaleString('ru-RU')} шт.`)
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false); setRevision(value => value + 1) }
  }
  useBack((creating || Boolean(activePallet)) && (() => { if (!busy) { showList(); setNotice('') } }), 2)
  function showList() {
    setPicking(false)
    setCreating(false)
    setActivePallet(undefined)
    setSelection(new Set())
    setPages([])
    setError('')
    setRevision(value => value + 1)
  }
  async function save() {
    if (busy || !selection.size || !counter || !loaded?.sets) return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await api<{ id: string; number: string }>('pallets', 'POST', { counter, items: [...selection], expectedNumber: loaded.sets.nextNumber })
      showList()
      setActivePallet(result.id)
      setNotice('Палет №' + result.number + ' создан. Итоги подсчёта не изменились.')
    } catch (reason) {
      setError(message(reason))
      if (reason instanceof ApiError && reason.status === 409) setRevision(value => value + 1)
    }
    finally { setBusy(false) }
  }
  async function release() {
    if (busy || !activePallet) return
    setBusy(true); setError('')
    try {
      await api('pallets/' + activePallet, 'PATCH', { action: 'release' })
      setReleasing(false)
      showList()
      setNotice('Палет расформирован. Комплекты остались в подсчёте.')
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }
  const rows = loaded?.sets?.entries ?? []
  const unit = counters.find(item => item.id === counter)?.mode === 'set' ? 'компл.' : 'шт'
  const free = loaded?.sets?.total ?? rows.length
  async function selectAll(batch?: number) {
    if (busy || !counter) return
    setError('')
    try {
      const params = new URLSearchParams({ counter })
      if (batch) params.set('batch', String(batch))
      const { ids } = await api<{ ids: string[] }>('pallets/candidates/ids?' + params)
      setSelection(previous => new Set([...previous, ...ids].slice(0, limit)))
    } catch (reason) { setError(message(reason)) }
  }
  const batches = [...new Set(rows.filter(row => row.mode === 'batch' && row.batch).map(row => row.batch!))]
  const allSelected = rows.length > 0 && rows.every(item => selection.has(item.id))
  const next = loaded?.sets?.next ?? loaded?.pallets?.next
  const heading = creating ? 'Собрать палет' + (loaded?.sets?.nextNumber ? ' №' + loaded.sets.nextNumber : '') : loaded?.contents ? 'Палет №' + loaded.contents.info.number : 'Палеты'
  const quick = creating && !picking && Boolean(queue?.some(zone => zone.models.length))
  // Счётчики на экране растут сами: мониторы с теста приходят, пока упаковщик работает.
  useEffect(() => {
    if (!quick) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void api<{ zones: QueueZone[] }>('pallets/queue').then(result => setQueue(result.zones)).catch(() => {})
    }, 8000)
    return () => clearInterval(timer)
  }, [quick])
  return <section className="serial-register pallets-view" aria-label="Палеты">
    <header className="serial-register-heading">
      <button type="button" className="serial-back" disabled={busy} onClick={() => {
        if (creating || activePallet) { showList(); setNotice('') } else onBack()
      }}><ArrowLeft size={17} aria-hidden /> {creating || activePallet ? 'К палетам' : 'К сводке'}</button>
      <h1>{heading}</h1>
    </header>
    {!activePallet && !quick && <div className="pallet-toolbar">
      <Select aria-label="Счётчик палетов" value={counter} disabled={busy} onChange={event => {
        setCounter(event.target.value); setSelection(new Set()); setPages([]); setError('')
      }}>
        {!creating && <option value="">Все счётчики</option>}
        {creating && !available.length && <option value="">Нет счётчиков комплектов</option>}
        {(creating ? available : counters).map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </Select>
      {!creating && canCreate && available.length > 0 && <button type="button" className="primary" onClick={() => {
        setCounter(available.find(item => item.id===counter)?.id ?? '')
        setCreating(true); setPages([]); setError(''); setNotice('')
      }}><Plus size={18} aria-hidden /> Собрать палет</button>}
    </div>}
    {notice && <p className="serial-notice" role="status">{notice}{quick && lastBox && <> <button type="button" className="link-button" disabled={busy} onClick={() => void undoBox()}>Отменить</button></>}</p>}
    {error && !releasing && <p className="form-error" role="alert">{error}</p>}
    {loaded?.error && <p className="form-error" role="alert">{loaded.error}</p>}
    {!loaded && !quick && !(creating && !counter) && <p>Загружаем…</p>}
    {quick && queue?.filter(zone => zone.models.length).map(zone => <section className="pallet-quick" key={zone.id} aria-label={zone.name}>
      <h2>{zone.name}</h2>
      <ul>{zone.models.map(model => <li key={model.id} className="card">
        <span className="pallet-quick-name"><b>{model.name}</b></span>
        {model.useBoxes ? <>
          {/* Живые счётчики: сколько сейчас в открытой коробке и на собираемом палете. Считает приложение, а не человек. */}
          <dl className="pallet-live">
            <div><dt>В коробке сейчас</dt><dd>{model.waiting.toLocaleString('ru-RU')} шт</dd></div>
            <div><dt>На палете сейчас</dt><dd>{model.boxed.toLocaleString('ru-RU')} шт<small>{boxWord(model.boxes)}</small></dd></div>
          </dl>
          <button type="button" className="primary" disabled={busy || !model.waiting} onClick={() => void packBox(model)}>
            <Package size={20} aria-hidden /> Коробка готова</button>
          {model.boxes > 0 && <button type="button" className="pallet-ready" disabled={busy} onClick={() => void askPallet(model)}>
            Палет готов</button>}
        </> : <>
          <dl className="pallet-live"><div><dt>На палете сейчас</dt><dd>{model.waiting.toLocaleString('ru-RU')} шт</dd></div></dl>
          <button type="button" className="primary" disabled={busy || !model.waiting} onClick={() => void askPallet(model)}>
            <Package size={20} aria-hidden /> Палет готов</button>
          {/* Коробки, закрытые до того, как администратор выключил «Сначала в коробки», не застревают. */}
          {model.boxes > 0 && <button type="button" className="pallet-ready" disabled={busy} onClick={() => void askPallet({ ...model, useBoxes: true })}>
            Палет из коробок · {boxWord(model.boxes)}</button>}
          {model.waiting > 0 && <button type="button" className="link-button" disabled={busy} onClick={() => {
            setCounter(model.id); setSelection(new Set()); setPages([]); setError(''); setNotice(''); setPicking(true)
          }}>Не все — выбрать по одному</button>}
        </>}
      </li>)}</ul>
    </section>)}
    {creating && !quick && <>
      <p className="edit-hint">Выберите годные {unit === 'компл.' ? 'комплекты' : 'изделия'} — все сразу, целой партией или по одному. Серийные номера не обязательны.</p>
      {free > 0 && <div className="pallet-bulk" role="group" aria-label="Выбрать сразу">
        <button type="button" className="secondary" disabled={busy} onClick={() => void selectAll()}>Все свободные · {Math.min(free, limit)} {unit}</button>
        {batches.map(batch => <button type="button" className="secondary" key={batch} disabled={busy} onClick={() => void selectAll(batch)}>Вся партия №{batch}</button>)}
        {selection.size > 0 && <button type="button" className="link-button" disabled={busy} onClick={() => setSelection(new Set())}>Снять выбор</button>}
      </div>}
      {loaded?.sets && !rows.length && <p className="empty card">Нет свободных комплектов. Отметьте их на экране подсчёта.</p>}
      {rows.length > 0 && <ul className="serial-register-list">
        <li className="pallet-row">
          <label><input type="checkbox" checked={allSelected} disabled={busy || (!allSelected && selection.size + rows.filter(row => !selection.has(row.id)).length > limit)}
            onChange={() => setSelection(previous => {
              const next = new Set(previous)
              for (const row of rows) if (allSelected) next.delete(row.id); else next.add(row.id)
              return next
            })} /><b>Все на этой странице</b></label>
        </li>
        {rows.map(item => <li className="pallet-row" key={item.id}>
          <label><input type="checkbox" checked={selection.has(item.id)} disabled={busy || (!selection.has(item.id) && selection.size >= limit)} onChange={event => {
            const checked = event.target.checked
            setSelection(previous => { const next = new Set(previous); if (checked) next.add(item.id); else next.delete(item.id); return next })
          }} />
          <span className="serial-row-primary">
            <b>{item.serial ?? (item.mode === 'set' || !item.mode ? 'Комплект' : 'Штука') + ' · запись №' + item.recordNumber}</b>
            <small>{time.format(new Date(item.at))} · {item.operator}{item.mode === 'batch' && item.batch ? ` · партия №${item.batch}` : ''}{!item.serial && ' · Без серийника'}</small>
          </span></label>
        </li>)}
      </ul>}
    </>}
    {loaded?.pallets && (loaded.pallets.entries.length > 0 ? <ul className="serial-register-list">
      {loaded.pallets.entries.map(item => <li className="pallet-row" key={item.id}>
        <button type="button" className="pallet-open" onClick={() => { setActivePallet(item.id); setNotice('') }}>
          <Package size={20} aria-hidden />
          <span className="serial-row-primary"><b>Палет №{item.number}</b>
            <small>{item.counter} · {item.quantity} компл. · {time.format(new Date(item.at))}</small>
          </span>
          <ChevronRight size={17} aria-hidden />
        </button>
      </li>)}
    </ul> : <p className="empty card">Здесь появятся собранные палеты.</p>)}
    {loaded?.contents && <>
      <p className="edit-hint">{loaded.contents.info.counter} · {loaded.contents.info.creator} · {loaded.contents.info.quantity} компл.</p>
      <ul className="serial-register-list">
        {loaded.contents.entries.map(item => <li className="pallet-row pallet-content-item" key={item.id}>
          <span className="serial-row-primary"><b>{item.serial ?? 'Комплект · запись №' + item.recordNumber}</b>
            {!item.serial && <small>Без серийника</small>}</span>
          <span className="serial-status" data-status={item.status}>{states[item.status]}</span>
        </li>)}
      </ul>
      {loaded.contents.info.canRelease && <button type="button" className="danger-link pallet-release" onClick={() => { setError(''); setReleasing(true) }}>Расформировать палет</button>}
    </>}
    {!activePallet && !quick && (pages.length > 0 || next) && <div className="pagination">
      <button type="button" className="secondary" disabled={!pages.length || busy} onClick={() => setPages(value => value.slice(0,-1))}>Назад</button>
      <button type="button" className="secondary" disabled={!next || busy} onClick={() => { if (next) setPages(value => [...value, next]) }}>Дальше</button>
    </div>}
    {creating && !quick && counter && <div className="pallet-save">
      <button type="button" className="secondary" aria-label="Обновить свободные комплекты" disabled={busy} onClick={() => {
        setPages([]); setSelection(new Set()); setError(''); setRevision(value => value + 1)
      }}><RotateCw size={18} aria-hidden /></button>
      <button type="button" className="primary" disabled={!selection.size || busy || !loaded?.sets} onClick={() => void save()}>
        {busy ? 'Сохраняем…' : 'Собрать палет' + (selection.size ? ' · ' + selection.size + ' ' + unit : '')}
      </button>
    </div>}
    {confirm && <Dialog title="Палет готов?" locked={busy} onClose={() => { if (!busy) setConfirm(undefined) }}>
      <p>Проверьте, что на палете столько же:</p>
      <p className="pallet-confirm-count"><b>{(confirm.model.useBoxes ? confirm.model.boxed : confirm.ids.length).toLocaleString('ru-RU')} шт</b>
        {confirm.model.useBoxes && <span>{boxWord(confirm.model.boxes)}</span>}<small>{confirm.model.name}</small></p>
      <button className="primary" type="button" disabled={busy || confirm.left > 0} onClick={() => {
        const { model, ids } = confirm; setConfirm(undefined)
        void (model.useBoxes ? palletBoxes(model, ids) : packAll(model, ids))
      }}>{confirm.left > 0 ? `Проверьте количество · ${confirm.left}` : 'Да, палет готов'}</button>
      <button className="secondary" type="button" disabled={busy} onClick={() => setConfirm(undefined)}>Нет, вернуться</button>
    </Dialog>}
    {releasing && <Dialog title="Расформировать палет?" locked={busy} onClose={() => { if (!busy) setReleasing(false) }}>
      <p>Комплекты останутся в подсчёте, их можно будет собрать в другой палет.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="destructive" type="button" disabled={busy} onClick={() => void release()}>Расформировать</button>
    </Dialog>}
  </section>
}
