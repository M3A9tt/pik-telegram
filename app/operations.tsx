'use client'

import { useEffect, useRef, useState } from 'react'
import type { RejectedAction } from '../lib/action-store'
import { api, message } from '../lib/client'
import { repairStatuses, type Counter, type DefectTicket, type ItemHistory, type Member } from '../lib/types'
import { Dialog } from './dialog'
import { lastSerialDigits, SerialInput } from './serial'

export function ActionJournal({ entries,counters,onCounter,onAcknowledge,onClose }: {
  entries: RejectedAction[]; counters: Counter[]; onCounter:(id:string)=>void
  onAcknowledge:(entry:RejectedAction)=>void; onClose:()=>void
}) {
  const names = { unit:'Добавление',defect:'Брак',close:'Закрытие партии',start:'Начало смены',pause:'Перерыв',resume:'Возобновление',end:'Конец смены' }
  return <Dialog title="Несохранённые действия" onClose={onClose}>
    {!entries.length && <p>Отклонённых действий пока нет.</p>}
    <div className="list">{entries.map(({entry,reason,acknowledged}) => <article className="card operation-card" key={entry.id}>
      <b>{names[entry.kind]}</b>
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

export function ItemSearch({ onDefect }: { onDefect:(code:string)=>void }) {
  const [items,setItems] = useState<ItemHistory[]>([])
  const [active,setActive] = useState<ItemHistory>()
  const [serialEdit, setSerialEdit] = useState<ItemHistory>()
  const [replacement, setReplacement] = useState<string>()
  const [searched,setSearched] = useState('')
  const [more,setMore] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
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
    <div className="list">{items.map(item=><article className="card operation-card" key={item.id}>
      <b>{item.serial} · {item.counter} · пик №{item.number}</b>
      <div>{item.operator} · {new Date(item.at).toLocaleString('ru-RU')}{item.mode === 'batch' && ` · Партия №${item.batch}`}</div>
      {item.removed && <div>Снято с учёта</div>}
      {item.defects.map(code=><button className="link-button" key={code} onClick={()=>onDefect(code)}>{code}</button>)}
      {item.canReport && <button className="link-button" onClick={()=>setActive(item)}>Оформить поздний брак</button>}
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
      {item.canReport && <button className="link-button" onClick={() => setActive(item)}>Отметить этот пик как брак</button>}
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
  return <Dialog title="Оформить поздний брак" onClose={onClose}>
    <p>Пик №{item.number} · {item.operator} · {new Date(item.at).toLocaleString('ru-RU')} · {item.counter}
      {item.mode === 'batch' && ` · Партия №${item.batch}`}{item.serial && ` · ${item.serial}`}</p>
    <form className="form" onSubmit={event=>{
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      setBusy(true)
      setError('')
      void api<{ defectCode?: string }>('items/'+item.id+'/defect','POST',{
        id, subject: String(form.get('subject')).trim(), detail: String(form.get('detail')).trim(),
        serial: String(form.get('serial') ?? '').trim() || undefined,
      })
        .then(result => onSaved(result.defectCode)).catch(error=>setError(message(error))).finally(()=>setBusy(false))
    }}>
      <label>Что забраковано<input name="subject" maxLength={80} required /></label>
      <label>Что не так<textarea name="detail" maxLength={300} required /></label>
      {!item.serial && <SerialInput />}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy}>Оформить брак</button>
    </form>
  </Dialog>
}

export function RepairEditor({ ticket,user,people,onSaved }: {
  ticket:DefectTicket; user:Pick<Member,'id'|'role'>; people:{id:string;name:string}[]; onSaved:(ticket:DefectTicket)=>void
}) {
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const requestRef = useRef<{ data:string; id:string }>(undefined)
  const canAssign = user.role==='admin' || ticket.reporterId===user.id
  const canWork = user.role==='admin' || ticket.assigneeId===user.id
  const initial = ticket.status==='new' || ticket.status==='legacyClosed'
  const actions = initial ? (canAssign ? [['repair','Принять в ремонт']] : []) :
    ticket.status === 'repair' ? (canWork ? [['inspection','Передать на проверку'],['repair','Обновить назначение']] :
      canAssign ? [['repair','Обновить назначение']] : []) :
    ticket.status === 'inspection' ? (canWork ? [['good','Подтвердить годность'],['repair','Вернуть в ремонт'],
      ['scrapped','Списать'],['inspection','Обновить назначение']] : canAssign ? [['inspection','Обновить назначение']] : []) : []
  return <section className="repair-workflow">
    <h3>Ремонт · {repairStatuses[ticket.status]}</h3>
    {ticket.assigneeName && <p>Ответственный · {ticket.assigneeName}</p>}
    {!!ticket.workflow.length && <ol>{ticket.workflow.map((step,index)=><li key={index}>
      <b>{repairStatuses[step.status]}</b> · {step.actorName} · {new Date(step.at).toLocaleString('ru-RU')}
      <div>{step.comment}</div>
    </li>)}</ol>}
    {!ticket.removed && user.role!=='viewer' && actions.length>0 && <form className="form" key={ticket.workflowVersion} onSubmit={event=>{
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      setBusy(true)
      setError('')
      const assignee=String(form.get('assignee')??'')
      const request={revision:ticket.workflowVersion,status:form.get('step'),
        comment:String(form.get('comment')).trim(),assignee:assignee||undefined}
      const data = JSON.stringify(request)
      if (requestRef.current?.data!==data) requestRef.current = {data,id:crypto.randomUUID()}
      void api<DefectTicket>('defects/'+encodeURIComponent(ticket.code)+'/workflow','POST',{...request,id:requestRef.current.id})
        .then(onSaved).catch(error=>setError(message(error))).finally(()=>setBusy(false))
    }}>
      {canAssign && <label>Ответственный<select name="assignee" defaultValue={ticket.assigneeId??user.id}>
        <option value="">Назначить себя</option>{people.map(person=><option key={person.id} value={person.id}>{person.name}</option>)}
      </select></label>}
      <label>Действие<select name="step">{actions.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
      <label>Комментарий<textarea name="comment" required maxLength={240} /></label>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy}>Сохранить этап</button>
    </form>}
  </section>
}
