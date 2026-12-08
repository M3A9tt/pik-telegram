'use client'

import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Package, Plus, RotateCw } from 'lucide-react'
import { api, ApiError, message } from '../lib/client'
import type { Counter, Pallet, PalletMember, PalletPackingMode, PalletPreview, PalletQueue, PalletQueueModel, PalletSet } from '../lib/types'
import { Dialog } from './dialog'
import { Select } from './select'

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
type Confirmation = { model: PalletQueueModel; mode: PalletPackingMode; preview: PalletPreview; requestId: string; left: number }

function quickPreview(counter: string, mode: PalletPackingMode) {
  return api<PalletPreview>('pallets/quick?' + new URLSearchParams({ counter, mode }))
}

export function Pallets({ counters, initialCounter, startCreating, canCreate, onBack }: {
  counters: Counter[]; initialCounter?: string; startCreating: boolean; canCreate: boolean; onBack: () => void
}) {
  // В палет идут комплекты, отдельные изделия и штуки из партий — с любого счётчика.
  const available = counters
  const firstCounter = available[0]?.id ?? ''
  const [creating, setCreating] = useState(startCreating && canCreate)
  const [counter, setCounter] = useState(startCreating
    ? available.find(item => item.id===initialCounter)?.id ?? '' : '')
  const [queue, setQueue] = useState<PalletQueue>()
  const queueRequest = useRef<Promise<PalletQueue> | undefined>(undefined)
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
  const choosingQueue = creating && !picking && !queue
  const quick = creating && !picking && Boolean(queue?.zones.length)
  const manual = creating && !choosingQueue && !quick
  useEffect(() => {
    if (!creating || picking) return
    let current = true
    let timer: number | undefined
    async function load() {
      if (document.visibilityState !== 'hidden') {
        // После изменения ждём окончания старого запроса, но его ответ уже не применяем.
        await queueRequest.current?.catch(() => {})
        if (!current) return
        const request = api<PalletQueue>('pallets/queue')
        queueRequest.current = request
        try {
          const result = await request
          if (current) {
            setQueue(result)
            if (!result.zones.length) setCounter(value => value || firstCounter)
          }
        } catch {
          if (current) {
            setQueue(value => value ?? { zones: [] })
            setCounter(value => value || firstCounter)
          }
        } finally {
          if (queueRequest.current === request) queueRequest.current = undefined
        }
      }
      if (current) timer = window.setTimeout(load, 8000)
    }
    void load()
    return () => { current = false; clearTimeout(timer) }
  }, [creating, firstCounter, picking, revision])
  const before = pages.at(-1)
  const key = JSON.stringify([creating, counter, before, activePallet, revision])
  const loaded = data?.key === key ? data : undefined
  useEffect(() => {
    if (creating && (!manual || !counter)) return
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
  }, [activePallet, before, counter, creating, key, manual])

  const [lastBox, setLastBox] = useState<string>()
  const [confirm, setConfirm] = useState<Confirmation>()
  useEffect(() => {
    if (!confirm || confirm.left <= 0) return
    const timer = window.setTimeout(() => setConfirm(value => value && { ...value, left: value.left - 1 }), 1000)
    return () => clearTimeout(timer)
  }, [confirm])
  async function askPallet(model: PalletQueueModel, mode: PalletPackingMode) {
    if (busy) return
    setBusy(true); setError('')
    try {
      const preview = await quickPreview(model.id, mode)
      if (preview.quantity) setConfirm({ model, mode, preview, requestId: crypto.randomUUID(), left: 5 })
      else {
        setError('Нет годных изделий, которые можно поставить на палет.')
        setRevision(value => value + 1)
      }
    } catch (reason) {
      setError(message(reason)); setRevision(value => value + 1)
    } finally { setBusy(false) }
  }
  async function packBox(model: PalletQueueModel) {
    if (busy) return
    setBusy(true); setError(''); setNotice(''); setLastBox(undefined)
    try {
      const box = await api<{ id: string; number: string; quantity: number }>('boxes', 'POST', { counter: model.id })
      setNotice(`Коробка №${box.number}: ${model.name}, ${box.quantity.toLocaleString('ru-RU')} шт.`)
      setLastBox(box.id)
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false); setRevision(value => value + 1) }
  }
  async function undoBox(box: string) {
    if (busy) return
    setBusy(true); setError('')
    try {
      await api('boxes/' + box, 'PATCH', { action: 'release' })
      setNotice('Коробка отменена, годные изделия снова ждут.')
      setLastBox(undefined)
    }
    catch (reason) { setError(message(reason)) }
    finally { setBusy(false); setRevision(value => value + 1) }
  }
  async function submitQuickPallet() {
    if (busy || !confirm || confirm.left > 0 || !confirm.preview.quantity) return
    const { model, mode, preview, requestId } = confirm
    setBusy(true); setError(''); setNotice(''); setLastBox(undefined)
    try {
      const pallet = await api<{ number: string; boxes: number; quantity: number }>('pallets/quick', 'POST',
        { counter: model.id, mode, revision: preview.revision, requestId })
      const boxes = pallet.boxes ? boxWord(pallet.boxes) + ', ' : ''
      setNotice(`Палет №${pallet.number} готов: ${model.name}, ${boxes}${pallet.quantity.toLocaleString('ru-RU')} шт.`)
      setConfirm(undefined)
    } catch (reason) {
      setError(message(reason))
      if (reason instanceof ApiError && reason.status === 409) {
        try {
          const current = await quickPreview(model.id, mode)
          if (!current.quantity) setError('Нет годных изделий, которые можно поставить на палет.')
          setConfirm({ model, mode, preview: current, requestId: crypto.randomUUID(), left: current.quantity ? 5 : 0 })
        } catch (problem) {
          setConfirm(undefined)
          setError(message(problem))
        }
      }
    } finally { setBusy(false); setRevision(value => value + 1) }
  }
  function showList() {
    setPicking(false)
    setCreating(false)
    setQueue(undefined)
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
  return <section className="serial-register pallets-view" aria-label="Палеты">
    <header className="serial-register-heading">
      <button type="button" className="serial-back" disabled={busy} onClick={() => {
        if (creating || activePallet) { showList(); setNotice('') } else onBack()
      }}><ArrowLeft size={17} aria-hidden /> {creating || activePallet ? 'К палетам' : 'К сводке'}</button>
      <h1>{heading}</h1>
    </header>
    {!activePallet && !quick && !choosingQueue && <div className="pallet-toolbar">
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
    {notice && <p className="serial-notice" role="status">{notice}{quick && lastBox && <> <button type="button" className="link-button" disabled={busy} onClick={() => void undoBox(lastBox)}>Отменить</button></>}</p>}
    {error && !releasing && !confirm && <p className="form-error" role="alert">{error}</p>}
    {!quick && !choosingQueue && loaded?.error && <p className="form-error" role="alert">{loaded.error}</p>}
    {(choosingQueue || (!loaded && !quick && !(creating && !counter))) && <p>Загружаем…</p>}
    {quick && queue?.zones.map(zone => <section className="pallet-quick" key={zone.id ?? 'ready-boxes'} aria-label={zone.name}>
      <h2>{zone.name}</h2>
      <ul>{zone.models.map(model => <li key={model.id} className="card">
        <span className="pallet-quick-name"><b>{model.name}</b></span>
        <dl className="pallet-live">
          {zone.id && (model.useBoxes || model.waiting > 0 || !model.boxes) &&
            <div><dt>{model.useBoxes ? 'В коробке сейчас' : model.boxes ? 'Россыпью' : 'На палете сейчас'}</dt><dd>{model.waiting.toLocaleString('ru-RU')} шт</dd></div>}
          {(model.useBoxes || model.boxes > 0) &&
            <div><dt>На палете сейчас</dt><dd>{model.boxed.toLocaleString('ru-RU')} шт<small>{boxWord(model.boxes)}</small></dd></div>
          }
        </dl>
        {model.useBoxes && <button type="button" className="primary" disabled={busy || !model.waiting} onClick={() => void packBox(model)}>
          <Package size={20} aria-hidden /> Коробка готова</button>}
        {model.boxes > 0 && <button type="button" className="pallet-ready" disabled={busy} onClick={() => void askPallet(model, 'boxed')}>
          {!model.useBoxes && model.waiting > 0 ? 'Палет из коробок готов' : 'Палет готов'}</button>}
        {zone.id && !model.useBoxes && (model.waiting > 0 || !model.boxes) &&
          <button type="button" className="primary" disabled={busy || !model.waiting} onClick={() => void askPallet(model, 'loose')}>
            <Package size={20} aria-hidden /> {model.boxes ? 'Палет россыпью готов' : 'Палет готов'}</button>}
        {!model.useBoxes && model.waiting > 0 && <button type="button" className="link-button" disabled={busy} onClick={() => {
            setCounter(model.id); setSelection(new Set()); setPages([]); setError(''); setNotice(''); setPicking(true)
          }}>Не все — выбрать по одному</button>}
        {model.releasableBoxes.map(box => <button key={box.id} type="button" className="link-button"
          disabled={busy} onClick={() => void undoBox(box.id)}>Отменить коробку №{box.number}</button>)}
      </li>)}</ul>
    </section>)}
    {manual && <>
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
    {!activePallet && !quick && !choosingQueue && (pages.length > 0 || next) && <div className="pagination">
      <button type="button" className="secondary" disabled={!pages.length || busy} onClick={() => setPages(value => value.slice(0,-1))}>Назад</button>
      <button type="button" className="secondary" disabled={!next || busy} onClick={() => { if (next) setPages(value => [...value, next]) }}>Дальше</button>
    </div>}
    {manual && counter && <div className="pallet-save">
      <button type="button" className="secondary" aria-label="Обновить свободные комплекты" disabled={busy} onClick={() => {
        setPages([]); setSelection(new Set()); setError(''); setRevision(value => value + 1)
      }}><RotateCw size={18} aria-hidden /></button>
      <button type="button" className="primary" disabled={!selection.size || busy || !loaded?.sets} onClick={() => void save()}>
        {busy ? 'Сохраняем…' : 'Собрать палет' + (selection.size ? ' · ' + selection.size + ' ' + unit : '')}
      </button>
    </div>}
    {confirm && <Dialog title="Палет готов?" locked={busy} onClose={() => { if (!busy) { setConfirm(undefined); setError('') } }}>
      <p>Проверьте, что на палете столько же:</p>
      <p className="pallet-confirm-count"><b>{confirm.preview.quantity.toLocaleString('ru-RU')} шт</b>
        {confirm.mode === 'boxed' && <span>{boxWord(confirm.preview.boxes)}</span>}<small>{confirm.model.name}</small></p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary" type="button" disabled={busy || confirm.left > 0 || !confirm.preview.quantity}
        onClick={() => void submitQuickPallet()}>{confirm.left > 0 ? `Проверьте количество · ${confirm.left}` : 'Да, палет готов'}</button>
      <button className="secondary" type="button" disabled={busy} onClick={() => { setConfirm(undefined); setError('') }}>Нет, вернуться</button>
    </Dialog>}
    {releasing && <Dialog title="Расформировать палет?" locked={busy} onClose={() => { if (!busy) setReleasing(false) }}>
      <p>Комплекты останутся в подсчёте, их можно будет собрать в другой палет.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="destructive" type="button" disabled={busy} onClick={() => void release()}>Расформировать</button>
    </Dialog>}
  </section>
}
