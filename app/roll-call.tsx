'use client'

import { useEffect, useState } from 'react'
import { BellRing, Check, LifeBuoy } from 'lucide-react'
import { api, message } from '../lib/client'
import { nudgeAnswers, type Nudge } from '../lib/types'

type Person = { id: string; name: string; markedAt: string | null }
type Call = { id: string; startedBy: string; startedAt: string; deadline: string; reportedAt: string | null; people: Person[]; sent?: number }
type Mine = { id: string; startedBy: string; deadline: string; invited: boolean; markedAt: string | null }

const clock = (at: string) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
const left = (deadline: string, now: number) => {
  const seconds = Math.max(0, Math.ceil((Date.parse(deadline) - now) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** Мастер: кнопка «Перекличка» → две минуты все отмечаются → итог приходит в Telegram. */
export function RollCallPanel() {
  const [call, setCall] = useState<Call | null>()
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    const load = () => { if (document.visibilityState !== 'hidden') void api<Call | null>('roll-call').then(value => { if (active) setCall(value) }).catch(() => {}) }
    load()
    const timer = window.setInterval(() => { setNow(Date.now()); load() }, 3000)
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    return () => { active = false; clearInterval(timer); clearInterval(tick) }
  }, [])
  const running = call && Date.parse(call.deadline) > now
  const start = async () => {
    setBusy(true); setError('')
    try { setCall(await api<Call>('roll-call', 'POST')) } catch (problem) { setError(message(problem)) } finally { setBusy(false) }
  }
  const onTime = call?.people.filter(person => person.markedAt && Date.parse(person.markedAt) <= Date.parse(call.deadline)) ?? []
  const late = call?.people.filter(person => person.markedAt && Date.parse(person.markedAt) > Date.parse(call.deadline)) ?? []
  const missing = call?.people.filter(person => !person.markedAt) ?? []
  return <section className="card roll-call" aria-label="Перекличка">
    <div className="roll-call-head">
      <span><b>Перекличка</b><small>{running ? `идёт · осталось ${left(call.deadline, now)}` : call ? `была в ${clock(call.startedAt)} · ${call.startedBy}` : 'Все отмечаются за 2 минуты, итог — вам в Telegram'}</small></span>
      {!running && <button className="primary" disabled={busy} onClick={() => void start()}><BellRing size={18} /> {call ? 'Ещё раз' : 'Начать'}</button>}
    </div>
    {call && <>
      <div className="roll-call-bar" aria-hidden="true"><span style={{ width: `${call.people.length ? (onTime.length + late.length) / call.people.length * 100 : 0}%` }} /></div>
      <p className="roll-call-total"><b>{onTime.length + late.length}</b> из {call.people.length} отметились{running ? '' : call.reportedAt ? ' · итог отправлен в Telegram' : ''}</p>
      {!running && missing.length > 0 && <><h3>Не отметились</h3><ul>{missing.map(person => <li key={person.id}>{person.name}</li>)}</ul></>}
      {late.length > 0 && <><h3>Опоздали</h3><ul>{late.map(person => <li key={person.id}>{person.name} <small>· {clock(person.markedAt!)}</small></li>)}</ul></>}
      {running && <ul className="roll-call-live">{call.people.map(person => <li key={person.id} className={person.markedAt ? 'marked' : ''}>
        {person.markedAt ? <Check size={15} aria-hidden /> : <span className="roll-call-wait" aria-hidden />}{person.name}</li>)}</ul>}
    </>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}

/** Сотрудник: если идёт перекличка — крупная кнопка «Я на месте» вверху экрана. Данные приходят с опросом смены. */
export function RollCallPrompt({ call }: { call?: Mine | null }) {
  const [now, setNow] = useState(Date.now())
  const [done, setDone] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer) }, [])
  if (!call || !call.invited || call.markedAt || done === call.id) return null
  const late = Date.parse(call.deadline) < now
  return <section className="roll-call-prompt" aria-label="Перекличка" role="alert">
    <span><b>Перекличка</b><small>{late ? `Время вышло в ${clock(call.deadline)} — отметьтесь, мастер увидит, что вы опоздали` : `${call.startedBy} просит отметиться до ${clock(call.deadline)}`}</small></span>
    <button onClick={() => void api('roll-call/mark', 'POST').then(() => setDone(call.id), problem => setError(message(problem)))}><Check size={20} /> Я на месте</button>
    {error && <small className="form-error">{error}</small>}
  </section>
}

/** Сотрудник: мастер позвал через «Цех» — плашка с двумя ответами. Ответ уходит мастеру в «Цех» и в Telegram. */
export function NudgePrompt({ nudge }: { nudge?: Nudge | null }) {
  const [done, setDone] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!nudge || done === nudge.id) return null
  const answer = async (value: 'ok' | 'help') => {
    setBusy(true); setError('')
    try { await api(`nudges/${nudge.id}/answer`, 'POST', { answer: value }); setDone(nudge.id) }
    catch (problem) { setError(message(problem)) } finally { setBusy(false) }
  }
  return <section className="roll-call-prompt nudge-prompt" aria-label="Мастер зовёт" role="alert">
    <span><b>{nudge.sender}, {clock(nudge.sentAt)}</b><small>{nudge.text}</small></span>
    <span className="nudge-answers">
      <button disabled={busy} onClick={() => void answer('ok')}><Check size={20} /> {nudgeAnswers[nudge.kind]}</button>
      <button disabled={busy} className="nudge-help" onClick={() => void answer('help')}><LifeBuoy size={18} /> Нужна помощь</button>
    </span>
    {error && <small className="form-error">{error}</small>}
  </section>
}
