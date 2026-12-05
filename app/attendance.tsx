'use client'

import { useEffect, useState } from 'react'
import { Send } from 'lucide-react'
import { api, message } from '../lib/client'
import { RollCallPanel } from './roll-call'

type Row = { id: string; name: string; job: string; present: boolean | null; shiftStartedAt: string | null; zoneCode: string | null; taps: number; rollCallAt?: string | null }

const today = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
const time = (at: string) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })

/** Утренняя явка: мастер отмечает, кто вышел, и отправляет себе сводку в Telegram. Утром раскрыта, днём свёрнута. */
export function Attendance() {
  const day = today()
  const [rows, setRows] = useState<Row[]>()
  const [error, setError] = useState('')
  const [report, setReport] = useState<{ text: string; sent: boolean }>()
  const [sending, setSending] = useState(false)
  const morning = new Date(Date.now() + 3 * 3_600_000).getUTCHours() < 12
  useEffect(() => { void api<Row[]>('attendance?day=' + day).then(setRows).catch(problem => setError(message(problem))) }, [day])
  if (!rows) return error ? <p className="form-error" role="alert">{error}</p> : null
  const came = rows.filter(row => row.present === true || (row.present === null && (row.shiftStartedAt || row.rollCallAt))).length
  const mark = async (row: Row, present: boolean) => {
    setError('')
    try { setRows(await api<Row[]>('attendance', 'PATCH', { day, memberId: row.id, present: row.present === present ? null : present })) }
    catch (problem) { setError(message(problem)) }
  }
  const send = async () => {
    setSending(true); setError('')
    try { setReport(await api<{ text: string; sent: boolean }>('attendance/report', 'POST', { day })) }
    catch (problem) { setError(message(problem)) }
    finally { setSending(false) }
  }
  return <><RollCallPanel /><details className="card attendance" open={morning}>
    <summary><b>Явка сегодня</b><span className="attendance-count">{came} из {rows.length}</span></summary>
    <p className="edit-hint">Отметьте, кто вышел. Кто начал смену — уже считается вышедшим, пока вы не отметите иначе.</p>
    <ul>{rows.map(row => {
      const auto = row.present === null && (row.shiftStartedAt || row.rollCallAt)
      return <li key={row.id}>
        <span className="attendance-person"><b>{row.name}</b>
          <small>{row.shiftStartedAt ? `смена с ${time(row.shiftStartedAt)}${row.zoneCode ? ' · ' + row.zoneCode : ''}${row.taps ? ` · пиков ${row.taps}` : ''}` : 'смену не начал'}</small></span>
        <span className="attendance-toggle" role="group" aria-label={row.name}>
          <button aria-pressed={row.present === true || Boolean(auto)} className={auto ? 'auto' : ''} onClick={() => void mark(row, true)}>Вышел</button>
          <button aria-pressed={row.present === false} onClick={() => void mark(row, false)}>Нет</button>
        </span>
      </li>
    })}</ul>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button className="primary" disabled={sending} onClick={() => void send()}><Send size={17} /> Сводка в Telegram</button>
    {report && <div className="attendance-report">
      <p>{report.sent ? 'Отправлено вам в Telegram.' : 'Telegram не принял сообщение — откройте чат бота и нажмите «Старт». Текст ниже можно скопировать.'}</p>
      <pre>{report.text}</pre>
    </div>}
  </details></>
}
