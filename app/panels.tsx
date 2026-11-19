'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { ArrowDown, Clipboard, Pencil, Plus } from 'lucide-react'
import { ApiError, api, message } from '../lib/client'
import { roles, type CountEdit, type Counter, type Member, type Role, type Summary } from '../lib/types'

import { Dialog } from './dialog'
import { ShiftHistory } from './shifts'

type Person = Pick<Member, 'id' | 'name' | 'job'>

function useSubmit() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(event: FormEvent, action: () => Promise<void>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() } catch (problem) { setError(message(problem)) }
    finally { setBusy(false) }
  }
  return { run, busy, error }
}

export function Join({ name, onJoined }: { name: string; onJoined: () => Promise<void> }) {
  const form = useSubmit()
  return <><h1>Вход в команду</h1><p>Укажите, как вас увидят в статистике.</p>
    <form className="form" onSubmit={event => {
      const values = new FormData(event.currentTarget)
      void form.run(event, async () => {
        await api('join', 'POST', { name: values.get('name'), job: values.get('job') })
        await onJoined()
      })
    }}>
      <label>Имя<input name="name" defaultValue={name} maxLength={80} required autoComplete="name" /></label>
      <label>Должность<input name="job" maxLength={80} required autoComplete="organization-title" /></label>
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>Войти в команду</button>
    </form>
  </>
}

export function CounterEditor({ edit, onClose, onSaved }: {
  edit?: Counter; onClose: () => void; onSaved: (counter: Counter) => Promise<void>
}) {
  const form = useSubmit()
  const [piece, setPiece] = useState(edit?.target === null)
  return <Dialog title={edit ? 'Настройки счётчика' : 'Новый счётчик'} onClose={onClose}>
    <form className="form" onSubmit={event => {
      const values = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const input = { name: values.get('name'), target: piece ? null : Number(values.get('target')) }
        const saved = edit
          ? await api<Counter>(`counters/${edit.id}`, 'PATCH', input)
          : await api<Counter>('counters', 'POST', input)
        await onSaved(saved)
      })
    }}>
      <label>Название счётчика<input name="name" maxLength={80} defaultValue={edit?.name} required /></label>
      {!edit && <label>Режим подсчёта<select value={piece ? 'piece' : 'batch'} onChange={event => setPiece(event.target.value === 'piece')}>
        <option value="batch">По партиям</option><option value="piece">Поштучно</option>
      </select></label>}
      {!piece && <label>{edit ? 'Норма для следующих партий' : 'Годных штук в партии'}<input name="target" type="number" inputMode="numeric" min={1} max={1_000_000} defaultValue={edit?.target ?? 100} required /></label>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>{edit ? 'Сохранить' : 'Создать счётчик'}</button>
    </form>
  </Dialog>
}

export function CountEditor({ edit, onClose, onSaved }: {
  edit: CountEdit; onClose: () => void; onSaved: () => void
}) {
  const form = useSubmit()
  const piece = edit.values.target === null
  return <Dialog title={piece ? 'Исправить поштучный подсчёт' : `Редактировать партию №${edit.number}`} onClose={onClose}>
    <p className="edit-hint">Правка сохранится в истории вашей смены.</p>
    <form className="form" onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        await api(`batches/${edit.id}`, 'PATCH', {
          expected: { ...edit.values, closed: edit.closed },
          values: {
            good: Number(fields.get('good')), defects: Number(fields.get('defects')),
            label: fields.get('label') ?? '', target: piece ? null : Number(fields.get('target')),
          },
          reason: fields.get('reason'),
        })
        onSaved()
      })
    }}>
      {!piece && <>
        <label>Название партии<input name="label" defaultValue={edit.values.label} maxLength={80} /></label>
        <label>Норма партии<input name="target" type="number" inputMode="numeric" min={1} max={1_000_000} defaultValue={edit.values.target ?? 100} required /></label>
      </>}
      <div className="quantity-fields">
        <label>Годные<input name="good" type="number" inputMode="numeric" min={0} max={2_147_483_647} defaultValue={edit.values.good} required /></label>
        <label>Брак<input name="defects" type="number" inputMode="numeric" min={0} max={2_147_483_647} defaultValue={edit.values.defects} required /></label>
      </div>
      <label>Причина правки<textarea name="reason" rows={2} minLength={3} maxLength={300} required /></label>
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>Сохранить правку</button>
    </form>
  </Dialog>
}

export function SummaryPanel({ counters, canEdit, onForbidden }: { counters: Counter[]; canEdit: boolean; onForbidden: (text: string) => void }) {
  const [edit, setEdit] = useState<CountEdit>()
  const [revision, setRevision] = useState(0)
  const [view, setView] = useState<'count' | 'shift'>('count')
  const [counter, setCounter] = useState('')
  const [actor, setActor] = useState('')
  const [period, setPeriod] = useState('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [offset, setOffset] = useState(0)
  const [people, setPeople] = useState<Person[]>([])
  const [state, setState] = useState<Summary>()
  const [error, setError] = useState('')
  useEffect(() => { void api<Person[]>('members').then(setPeople).catch(() => {}) }, [])
  useEffect(() => {
    let active = true
    const load = async () => {
      if (document.visibilityState === 'hidden') return
      const params = new URLSearchParams({ [view === 'shift' ? 'shiftOffset' : 'offset']: String(offset) })
      if (view === 'count' && counter) params.set('counter', counter)
      if (actor) params.set('actor', actor)
      if (period === 'today' || period === 'week') {
        const date = new Date()
        date.setHours(0, 0, 0, 0)
        if (period === 'week') date.setDate(date.getDate() - 6)
        params.set('from', date.toISOString())
      }
      if (period === 'custom') {
        if (from && to && from > to) {
          setState(undefined)
          setError('Начало периода должно быть раньше окончания.')
          return
        }
        if (from) params.set('from', new Date(from + 'T00:00:00').toISOString())
        if (to) {
          const end = new Date(to + 'T00:00:00')
          end.setDate(end.getDate() + 1)
          params.set('to', end.toISOString())
        }
      }
      try {
        const result = await api<Summary>(`summary?${params}`)
        if (active) { setState(result); setError('') }
      } catch (problem) {
        if (!active) return
        if (problem instanceof ApiError && [401, 403].includes(problem.status)) onForbidden(message(problem))
        else setError(message(problem))
      }
    }
    void load()
    const timer = window.setInterval(load, 3000)
    return () => { active = false; clearInterval(timer) }
  }, [actor, counter, from, offset, onForbidden, period, revision, to, view])

  const pieceOnly = counters.some(item => item.id === counter && item.target === null)
  const share = state?.total ? (state.defects / state.total * 100).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) : '0'
  return <section>
    <h1>Сводка</h1>
    <div className="summary-switch" role="group" aria-label="Вид сводки">
      <button className="secondary" aria-pressed={view === 'count'} onClick={() => { setView('count'); setOffset(0) }}>Подсчёт и партии</button>
      <button className="secondary" aria-pressed={view === 'shift'} onClick={() => { setView('shift'); setOffset(0) }}>Смены</button>
    </div>
    <div className="filters card">
      {view === 'count' && <label>Счётчик<select value={counter} onChange={event => { setCounter(event.target.value); setOffset(0) }}>
        <option value="">Все счётчики</option>{counters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>}
      <label>Сотрудник<select value={actor} onChange={event => { setActor(event.target.value); setOffset(0) }}>
        <option value="">Вся команда</option>{people.map(person => <option key={person.id} value={person.id}>{person.name} · {person.job}</option>)}
      </select></label>
      <label>Период<select value={period} onChange={event => { setPeriod(event.target.value); setOffset(0) }}>
        <option value="all">Всё время</option><option value="today">Сегодня</option><option value="week">Последние 7 дней</option><option value="custom">Выбрать даты</option>
      </select></label>
      {period === 'custom' && <><label>С даты<input type="date" value={from} onChange={event => { setFrom(event.target.value); setOffset(0) }} /></label>
        <label>По дату<input type="date" value={to} onChange={event => { setTo(event.target.value); setOffset(0) }} /></label></>}
    </div>
    {error && <p role="alert" className="form-error">{error}</p>}
    {!state && !error && <p>Загружаем сводку…</p>}
    {state && view === 'shift' && <ShiftHistory report={state.shifts} offset={offset} setOffset={setOffset} />}
    {state && view === 'count' && <>
      <div className="stats-grid">
        {[
          { title: 'Всего штук', value: state.total },
          { title: 'Годные', value: state.good },
          { title: 'Брак', value: state.defects, foot: `${share}% от всех штук` },
          ...(pieceOnly ? [] : [{ title: 'Закрыто партий', value: state.closed }]),
        ].map(stat => <div className="stat card" key={stat.title}><span>{stat.title}</span><strong>{stat.value.toLocaleString('ru-RU')}</strong>{stat.foot && <small>{stat.foot}</small>}</div>)}
      </div>
      {!pieceOnly && <>
      <h2>Открытые партии</h2>
      {!state.open.length && <p className="empty card">Открытых партий пока нет.</p>}
      <div className="list">{state.open.map(batch => <article className="list-row card" key={batch.id}>
        <div><b>{batch.name} · №{batch.number}</b><small>{batch.label && batch.label + ' · '}Брак {batch.defects}</small></div>
        <div className="history-total"><span className="number-tag">{batch.good} / {batch.target}</span>
          {canEdit && <CountEditButton number={batch.number} onClick={() => setEdit({ id: batch.id, number: batch.number, closed: false,
            values: { label: batch.label, target: batch.target, good: batch.good, defects: batch.defects } })} />}</div>
      </article>)}</div>
      <h2>История партий</h2>
      {!state.batches.length && <p className="empty card">Закрытых партий за этот период нет.</p>}
      <div className="list">{state.batches.map(batch => <article className="list-row card" key={batch.id}>
        <div><b>{batch.counterName} · №{batch.number}{batch.label && ' · ' + batch.label}</b>
          <small>{batch.closerName} · {batch.closerJob}</small><small>{new Date(batch.closedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</small></div>
        <div className="history-total"><span className="number-tag">{batch.good} / {batch.target}</span><small>Брак {batch.defects}</small>
          {canEdit && <CountEditButton number={batch.number} onClick={() => setEdit({ id: batch.id, number: batch.number, closed: true,
            values: { label: batch.label, target: batch.target, good: batch.good, defects: batch.defects } })} />}</div>
      </article>)}</div>
      {(offset > 0 || state.more) && <div className="pagination">
        <button className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 30))}>Назад</button>
        <button className="secondary" disabled={!state.more} onClick={() => setOffset(offset + 30)}><ArrowDown size={16} /> Ещё партии</button>
      </div>}
      </>}
    </>}
    {edit && <CountEditor edit={edit} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); setRevision(current => current + 1) }} />}
  </section>
}

function CountEditButton({ number, onClick }: { number: number; onClick: () => void }) {
  return <button className="secondary history-edit" aria-label={`Редактировать партию №${number}`} onClick={onClick}><Pencil size={15} /> Правка</button>
}

export function Team({ user }: { user: Member }) {
  const form = useSubmit()
  const [members, setMembers] = useState<Member[]>([])
  const [error, setError] = useState('')
  const [invite, setInvite] = useState('')
  const [copied, setCopied] = useState(false)
  const [edit, setEdit] = useState<Member>()
  useEffect(() => {
    void api<Member[]>('members').then(setMembers).catch(problem => setError(message(problem)))
  }, [])

  return <section><h1>Команда</h1>
    <form className="card form team-invite" onSubmit={event => {
      const values = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const result = await api<{ url: string }>('invites', 'POST', { role: values.get('role') })
        setInvite(result.url)
        setCopied(false)
      })
    }}>
      <label>Роль по приглашению<select name="role" defaultValue="operator">
        {Object.entries(roles).filter(([key]) => key !== 'admin' || user.is_owner).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
      </select></label>
      <button className="primary" disabled={form.busy}><Plus size={17} /> Создать ссылку</button>
      {invite && <div className="invite-result">
        <label>Одноразовая ссылка · 7 дней<input readOnly value={invite} onFocus={event => event.target.select()} /></label>
        <button type="button" className="secondary" onClick={() => {
          void navigator.clipboard.writeText(invite).then(() => setCopied(true)).catch(() => setCopied(false))
        }}><Clipboard size={16} /> {copied ? 'Скопировано' : 'Копировать'}</button>
      </div>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
    </form>
    <h2>Сотрудники</h2>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="list">{members.map(member => <button className="list-row card member" key={member.id} disabled={!user.is_owner && member.role === 'admin' && member.id !== user.id} onClick={() => setEdit(member)}>
      <div><b>{member.name}</b><small>{member.job}{member.id === user.id ? ' · Вы' : ''}{member.role === 'operator' && member.can_edit_counts ? ' · Может править подсчёт' : ''}</small></div>
      <span className="number-tag">{member.active ? roles[member.role] : 'Доступ закрыт'}</span>
    </button>)}</div>
    {edit && <MemberEditor user={user} member={edit} onClose={() => setEdit(undefined)} onSaved={updated => {
      setMembers(current => current.map(item => item.id === updated.id ? updated : item))
      setEdit(undefined)
    }} />}
  </section>
}

function MemberEditor({ user, member, onClose, onSaved }: { user: Member; member: Member; onClose: () => void; onSaved: (member: Member) => void }) {
  const form = useSubmit()
  const self = user.id === member.id
  const [selectedRole, setSelectedRole] = useState(member.role)
  const hadPermission = member.role === 'operator' && member.can_edit_counts
  const [temporaryPermission, setTemporaryPermission] = useState(hadPermission)
  return <Dialog title="Профиль сотрудника" onClose={onClose}>
    <form className="form" onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const updated = await api<Member>(`members/${member.id}`, 'PATCH', {
          name: fields.get('name'), job: fields.get('job'),
          role: selectedRole, active: self || fields.has('active'), canEditCounts: selectedRole === 'operator' && (temporaryPermission !== hadPermission || fields.has('renewCountEdit'))
            ? temporaryPermission : undefined,
        })
        onSaved(updated)
      })
    }}>
      <label>Имя<input name="name" defaultValue={member.name} required maxLength={80} /></label>
      <label>Должность<input name="job" defaultValue={member.job} required maxLength={80} /></label>
      <label>Роль<select name="role" value={selectedRole} onChange={event => setSelectedRole(event.target.value as Role)} disabled={self}>
        {(Object.keys(roles) as Role[]).filter(role => role !== 'admin' || user.is_owner || self).map(role => <option key={role} value={role}>{roles[role]}</option>)}
      </select></label>
      <label className="check"><input type="checkbox" name="active" defaultChecked={member.active} disabled={self} /> Доступ к команде</label>
      {selectedRole === 'operator' && <>
        <label className="check"><input type="checkbox" checked={temporaryPermission} onChange={event => setTemporaryPermission(event.target.checked)} /> Может исправлять подсчёт</label>
        {temporaryPermission && hadPermission && member.count_edit_until ? <>
          <small>Доступ до {new Date(member.count_edit_until).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</small>
          <label className="check"><input type="checkbox" name="renewCountEdit" /> Продлить на 24 часа</label>
        </> : <small>Разрешение действует 24 часа с момента выдачи.</small>}
      </>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>Сохранить</button>
    </form>
  </Dialog>
}
