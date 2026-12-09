'use client'

import { useEffect, useRef, useState } from 'react'
import type { RejectedAction } from '../lib/action-store'
import { api, message } from '../lib/client'
import { repairActions, repairStatuses, type Counter, type DefectTicket, type ItemHistory, type Member } from '../lib/types'
import { cleanDefect, defectEntered, DefectPicker, MoreReasons, useMoreReasons } from './defect-entry'
import { Dialog } from './dialog'
import { lastSerialDigits, SerialInput } from './serial'
import { useZones, ZoneCode } from './zones'
import { ZoneIcon } from './art'
import type { Zone, ZoneKind } from '../lib/types'
import { Select } from './select'

export function ActionJournal({ entries,counters,onCounter,onAcknowledge,onClose }: {
  entries: RejectedAction[]; counters: Counter[]; onCounter:(id:string)=>void
  onAcknowledge:(entry:RejectedAction)=>void; onClose:()=>void
}) {
  const names = { unit:'Добавление',defect:'Брак',close:'Закрытие партии',start:'Начало смены',pause:'Обед',resume:'С обеда',end:'Конец смены' }
  return <Dialog title="Несохранённые действия" onClose={onClose}>
    {!entries.length && <p>Отклонённых действий пока нет.</p>}
    <div className="list">{entries.map(({entry,reason,acknowledged}) => <article className="card operation-card" key={entry.id}>
      <b>{names[entry.kind]}{'counter' in entry && entry.extraUnitIds ? ` · +${entry.extraUnitIds.length + 1}` : ''}</b>
      <div>{new Date(entry.tappedAt).toLocaleString('ru-RU')}</div>
      {'counter' in entry && <>
        <div>{counters.find(item=>item.id===entry.counter)?.name ?? entry.counter}</div>
        <small>Партия · {entry.batchNumber ?? entry.batchId}</small>
        {entry.serial && <div>Серийный номер · {entry.serial}</div>}
        <button className="link-button" onClick={()=>onCounter(entry.counter)}>Открыть счётчик</button>
      </>}
      <div>{reason}</div>
      {acknowledged ? <small>Разобрано</small> : <button className="link-button"
        onClick={()=>onAcknowledge({ entry,reason,acknowledged })}>Отметить разобранным</button>}
    </article>)}</div>
  </Dialog>
}

export function ItemSearch({ onDefect, initialItem }: { onDefect:(code:string)=>void; initialItem?: string }) {
  const [items,setItems] = useState<ItemHistory[]>([])
  const [active,setActive] = useState<ItemHistory>()
  const [serialEdit, setSerialEdit] = useState<ItemHistory>()
  const [replacement, setReplacement] = useState<string>()
  const [searched,setSearched] = useState('')
  const [more,setMore] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  useEffect(() => {
    if (!initialItem) return
    let active = true
    void api<{items: ItemHistory[]}>('items?' + new URLSearchParams({ item: initialItem }))
      .then(data => { if (active) setItems(data.items) })
      .catch(problem => { if (active) setError(message(problem)) })
    return () => { active = false }
  }, [initialItem])
  async function search(serial:string,offset=0) {
    setBusy(true)
    setError('')
    try {
      const result = await api<{items:ItemHistory[];more:boolean}>('items?'+new URLSearchParams({serial,offset:String(offset)}))
      setItems(current=>offset ? [...current,...result.items] : result.items)
      setSearched(serial)
      setMore(result.more)
    } catch(error) { setError(message(error)) }
    finally { setBusy(false) }
  }
  return <section>
    <h2>Поиск изделия</h2>
    <form className="form card operation-card" onSubmit={event=>{
      event.preventDefault()
      const serial=String(new FormData(event.currentTarget).get('serial')).trim()
      if (serial) void search(serial)
    }}>
      <SerialInput required search key={replacement ?? ''} initial={replacement} />
      <button className="primary" disabled={busy}>Найти изделие</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {searched && !items.length && <p>Совпадений не найдено.</p>}
    <ItemPath items={items} />
    <div className="list">{items.map(item=><article className="card operation-card" key={item.id}>
      <b>{item.serial} · {item.counter} · пик №{item.number}</b>
      <div>{item.operator} · {new Date(item.at).toLocaleString('ru-RU')}{item.mode === 'batch' && ` · Партия №${item.batch}`}</div>
      {item.removed && <div>Снято с учёта</div>}
      {item.defects.map(code=><button className="link-button" key={code} onClick={()=>onDefect(code)}>{code}</button>)}
      {item.canReport && <button className="link-button" onClick={()=>setActive(item)}>Перевести в брак</button>}
      {item.canEditSerial && <button className="link-button" onClick={() => setSerialEdit(item)}>Изменить 7 цифр</button>}
      {item.serialEdits.length > 0 && <details><summary>История серийного номера</summary>
        <ul>{item.serialEdits.map((edit, index) => <li key={index}>
          {edit.editor} · {new Date(edit.at).toLocaleString('ru-RU')}
          <div>{edit.previous ?? 'Номер отсутствовал'} → {edit.serial}</div>
        </li>)}</ul>
      </details>}
      {!!item.corrections.length && <details><summary>Правки подсчёта</summary>
        <ul>{item.corrections.map((entry,index)=><li key={index}>{entry.author} · {new Date(entry.at).toLocaleString('ru-RU')}
          <div>{entry.reason} · годные {entry.good}, брак {entry.defects}</div></li>)}</ul>
      </details>}
    </article>)}</div>
    {more && <button className="secondary" disabled={busy} onClick={()=>void search(searched,items.length)}>Ещё изделия</button>}
    {serialEdit && <SerialEditor item={serialEdit} onClose={() => setSerialEdit(undefined)} onSaved={serial => {
      setSerialEdit(undefined)
      const digits = lastSerialDigits(serial)
      setReplacement(digits)
      void search(digits || serial)
    }} />}
    {active && <LateDefect key={active.id} item={active} onClose={()=>setActive(undefined)} onSaved={()=>{
      setActive(undefined)
      void search(searched)
    }} />}
  </section>
}

const stepVerb: Record<ZoneKind, string> = {
  intake: 'принята', blanks: 'заготовлена', output: 'собрана и проверена', pretest: 'собрана',
  test: 'проверена', packing: 'упакована', repair: 'отремонтирована', other: 'учтена',
}
const clock = (at: string) => new Date(at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** Путь одного изделия по цеху: все пики одного серийника по времени — где собрано, проверено, упаковано, что с браком. */
function ItemPath({ items }: { items: ItemHistory[] }) {
  const zones = useZones()
  const serials = new Set(items.map(item => item.serial).filter(Boolean))
  if (serials.size !== 1 || items.length < 1) return null
  const steps = [...items].filter(item => !item.removed).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  if (!steps.length) return null
  const zoneOf = (item: ItemHistory): Zone | undefined => zones?.find(zone => zone.id === item.zoneId)
  return <section className="card item-path" aria-label="Путь изделия">
    <h3>Путь изделия <span className="mono">{[...serials][0]}</span></h3>
    <ol>{steps.map(item => {
      const zone = zoneOf(item)
      const defect = item.defects.length > 0
      return <li key={item.id} className={defect ? 'path-defect' : ''}>
        <span className="path-dot">{zone ? <ZoneIcon kind={zone.kind} size={16} /> : null}</span>
        <div>
          <b>{zone && <ZoneCode zone={zone} small />} {defect ? 'брак' : zone ? stepVerb[zone.kind] : 'учтена'} · {item.counter}</b>
          <small>{clock(item.at)} · {item.operator}</small>
          {defect && <small className="path-repair">{item.defects.join(', ')}{item.repair && item.repair.status !== 'new'
            ? ` · ${repairStatuses[item.repair.status]} · ${clock(item.repair.at)} · ${item.repair.by}` : ' · ждёт ремонта'}</small>}
        </div>
      </li>
    })}</ol>
  </section>
}

export function PickDefectTap({ counter, onClose, onSaved }: {
  counter: Counter; onClose: () => void; onSaved: (code?: string) => void
}) {
  const [offset, setOffset] = useState(0)
  const [result, setResult] = useState<{ items: ItemHistory[]; more: boolean }>()
  const [error, setError] = useState('')
  const [active, setActive] = useState<ItemHistory>()
  const [serialEdit, setSerialEdit] = useState<ItemHistory>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let current = true
    void api<{ items: ItemHistory[]; more: boolean }>('items?' + new URLSearchParams({
      counter: counter.id, offset: String(offset),
    })).then(data => { if (current) setResult(data) }).catch(problem => { if (current) setError(message(problem)) })
    return () => { current = false }
  }, [counter.id, offset, revision])

  function changePage(next: number) {
    setResult(undefined)
    setError('')
    setOffset(next)
  }

  if (serialEdit) return <SerialEditor item={serialEdit} onClose={() => setSerialEdit(undefined)} onSaved={() => {
    setSerialEdit(undefined)
    setResult(undefined)
    setRevision(current => current + 1)
  }} />
  if (active) return <LateDefect key={active.id} item={active} onClose={() => setActive(undefined)} onSaved={onSaved} />
  return <Dialog title="Выбрать пик для брака" onClose={onClose}>
    <p>{counter.name}</p>
    {!result && !error && <p>Загружаем пики…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {result && !result.items.length && <p>Сохранённых пиков пока нет.</p>}
    <div className="list">{result?.items.map(item => <article className="card operation-card" key={item.id}>
      <b>Пик №{item.number}</b>
      <div>{item.operator} · <time dateTime={item.at}>{new Date(item.at).toLocaleString('ru-RU')}</time>
        {item.mode === 'batch' && ` · Партия №${item.batch}`}</div>
      {item.serial && <small>Серийный номер · {item.serial}</small>}
      {item.removed && <small>Снято с учёта</small>}
      {item.defects.length > 0 && <small>Брак · {item.defects.join(', ')}</small>}
      {item.canReport && <button className="link-button" onClick={() => setActive(item)}>Перевести в брак</button>}
      {item.canEditSerial && <button className="link-button" onClick={() => setSerialEdit(item)}>{item.serial ? 'Изменить 7 цифр' : 'Добавить 7 цифр'}</button>}
    </article>)}</div>
    {(offset > 0 || result?.more) && <div className="pagination">
      <button className="secondary" disabled={offset === 0} onClick={() => changePage(offset - 30)}>Назад</button>
      <button className="secondary" disabled={!result?.more} onClick={() => changePage(offset + 30)}>Ещё пики</button>
    </div>}
  </Dialog>
}

function SerialEditor({ item, onClose, onSaved }: { item: ItemHistory; onClose: () => void; onSaved: (serial: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <Dialog title="Серийный номер изделия" onClose={onClose}>
    <form className="form" onSubmit={event => {
      event.preventDefault()
      if (busy) return
      const serial = String(new FormData(event.currentTarget).get('serial') ?? '').trim()
      setBusy(true)
      setError('')
      void api<{ serial: string }>(`items/${item.id}/serial`, 'PATCH', { serial, expected: item.serial })
        .then(result => onSaved(result.serial)).catch(problem => setError(message(problem))).finally(() => setBusy(false))
    }}>
      <SerialInput initial={item.serial ?? undefined} required />
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>Сохранить номер</button>
    </form>
  </Dialog>
}

function LateDefect({ item,onClose,onSaved }: { item:ItemHistory; onClose:()=>void;onSaved:(code?:string)=>void }) {
  const [id] = useState(()=>crypto.randomUUID())
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [defect, setDefect] = useState({ subject: '', detail: '' })
  const more = useMoreReasons()
  return <Dialog title="Перевести в брак" onClose={onClose}>
    <p>Пик №{item.number} · {item.operator} · {new Date(item.at).toLocaleString('ru-RU')} · {item.counter}
      {item.mode === 'batch' && ` · Партия №${item.batch}`}{item.serial && ` · ${item.serial}`}</p>
    <form className="form" onSubmit={event=>{
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      setBusy(true)
      setError('')
      void api<{ defectCode?: string }>('items/'+item.id+'/defect','POST',{
        id, ...cleanDefect(defect), more: more.more,
        serial: String(form.get('serial') ?? '').trim() || undefined,
      })
        .then(result => onSaved(result.defectCode)).catch(error=>setError(message(error))).finally(()=>setBusy(false))
    }}>
      <DefectPicker counter={item.counterId} value={defect} onChange={setDefect} />
      <MoreReasons counter={item.counterId} entry={more} />
      {!item.serial && <SerialInput />}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy || !defectEntered(defect) || !more.ready}>Перевести в брак</button>
    </form>
  </Dialog>
}

export function RepairEditor({ ticket,user,onSaved }: {
  ticket:DefectTicket; user:Pick<Member,'role'>; onSaved:(ticket:DefectTicket)=>void
}) {
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const requestRef = useRef<{ data:string; id:string }>(undefined)
  const actions = repairActions[ticket.status]
  return <section className="repair-workflow">
    <h3>Ремонт · {repairStatuses[ticket.status]}</h3>
    {ticket.assigneeName && <p>Ответственный · {ticket.assigneeName}</p>}
    {!!ticket.workflow.length && <ol>{ticket.workflow.map((step,index)=><li key={index}>
      <b>{repairStatuses[step.status]}</b> · {step.actorName} · {new Date(step.at).toLocaleString('ru-RU')}
      {step.comment && <div>{step.comment}</div>}
    </li>)}</ol>}
    {!ticket.removed && user.role!=='viewer' && actions.length>0 && <form className="form" key={ticket.workflowVersion} onSubmit={event=>{
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      setBusy(true)
      setError('')
      const request={revision:ticket.workflowVersion,status:form.get('step')}
      const data = JSON.stringify(request)
      if (requestRef.current?.data!==data) requestRef.current = {data,id:crypto.randomUUID()}
      void api<DefectTicket>('defects/'+encodeURIComponent(ticket.code)+'/workflow','POST',{...request,id:requestRef.current.id})
        .then(onSaved).catch(error=>setError(message(error))).finally(()=>setBusy(false))
    }}>
      <label>Решение по ремонту<Select name="step" required defaultValue=""><option value="" disabled>Выберите решение</option>{actions.map(([value,label])=><option key={value} value={value}>{label}</option>)}</Select></label>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy}>Сохранить этап</button>
    </form>}
  </section>
}
