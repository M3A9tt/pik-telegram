'use client'

import { useEffect, useState } from 'react'
import { ArrowLeft, GraduationCap, UserRound } from 'lucide-react'
import { api, message } from '../lib/client'
import { roles, type ProfileActivity, type ProfileView } from '../lib/types'

const activityTitle: Record<ProfileActivity['kind'], string> = {
  unit: 'Добавление единицы', defect: 'Отметка брака', close: 'Закрытие партии',
  edit: 'Правка подсчёта', mode: 'Смена типа подсчёта', delete: 'Удаление партии', add: 'Готовый подсчёт',
  start: 'Начало смены', pause: 'Начало обеда', resume: 'Конец обеда', end: 'Конец смены',
}

function dateTime(at: string) {
  return new Date(at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
}

export function Profile({ id, own, onBack, onTour }: { id: string; own: boolean; onBack: () => void; onTour?: () => void }) {
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState<ProfileView>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    void api<ProfileView>(`profiles/${id}?offset=${offset}`)
      .then(result => { if (active) setData(result) })
      .catch(problem => { if (active) setError(message(problem)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [id, offset, revision])

  const stats = data && [
    ['Годные штуки', data.totals.good],
    ['Брак', data.totals.defects + data.totals.sets.defects],
    ['Годные комплекты', data.totals.sets.good],
    ['Закрыто партий', data.totals.closed],
  ] as const
  return <section>
    <button className="link-button" onClick={onBack}><ArrowLeft size={17} /> Назад</button>
    <h1>{own ? 'Мой профиль' : 'Профиль сотрудника'}</h1>
    {error && <div className="card empty" role="alert"><p>{error}</p><button className="secondary" onClick={() => setRevision(value => value + 1)}>Повторить</button></div>}
    {!data && loading && <p>Загружаем профиль…</p>}
    {data && <>
      <div className="card profile-card">
        <UserRound size={28} />
        <div><h2>{data.person.name}</h2><p>{data.person.job}</p>
          <span className="number-tag">{data.person.active ? roles[data.person.role] : 'Доступ закрыт'}</span>
          {data.person.stationNumber !== null && <p className="station-number">Номер для станции поста: <b>{data.person.stationNumber}</b></p>}
        </div>
      </div>
      {own && onTour && <button className="secondary tour-again" onClick={onTour}><GraduationCap size={18} /> Пройти обучение заново</button>}
      <div className="stats-grid">{stats?.map(([label, value]) =>
        <div className="stat card" key={label}><span>{label}</span><strong>{value.toLocaleString('ru-RU')}</strong></div>,
      )}</div>
      {data.shift && <div className="card profile-shift">
        <b>{data.shift.endedAt ? 'Последняя смена' : 'Текущая смена'}</b>
        <small>Начало {dateTime(data.shift.startedAt)}{data.shift.endedAt && ` · Конец ${dateTime(data.shift.endedAt)}`}</small>
      </div>}
      <h2>Журнал действий</h2>
      {loading && <p>Загружаем действия…</p>}
      {!loading && !error && data.activity.length === 0 && <p className="empty card">Действий пока нет.</p>}
      {!loading && !error && <div className="list">{data.activity.map(item => <ProfileAction item={item} key={item.id} />)}</div>}
      {(offset > 0 || data.more) && <div className="pagination">
        <button className="secondary" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - 30))}>Предыдущие</button>
        <button className="secondary" disabled={!data.more || loading} onClick={() => setOffset(offset + 30)}>Ещё действия</button>
      </div>}
    </>}
  </section>
}

function ProfileAction({ item }: { item: ProfileActivity }) {
  const { before, after } = item
  return <article className="list-row card profile-action">
    <div>
      <b>{activityTitle[item.kind]}</b>
      {item.counterName && <small>{item.counterName}{item.mode === 'batch' ? ` · Партия №${item.number}` : ''}{item.label ? ` · ${item.label}` : ''}</small>}
      {item.deleted && <small>Партия удалена</small>}
      {item.serial && <small>Серийный номер · {item.serial}</small>}
      {item.subject && <p>{item.subject}{item.detail && ` · ${item.detail}`}</p>}
      {before && after && (before.good !== after.good || before.defects !== after.defects) &&
        <small>Годные {before.good} → {after.good} · Брак {before.defects} → {after.defects}</small>}
      {after?.scanReminder !== undefined && <small>Обязательный ввод 7 цифр {after.scanReminder ? 'включён' : 'выключен'}</small>}
      {item.reason && <small>Причина · {item.reason}</small>}
      <small>{dateTime(item.at)}</small>
    </div>
  </article>
}
