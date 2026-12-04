'use client'

import { useEffect, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { api, message } from '../lib/client'
import type { Counter, WorkshopReport, WorkshopTotals } from '../lib/types'
import { useZones, ZoneCode, ZoneMap } from './zones'

type Subscription = { enabled: boolean; bot?: string; lastDelivery?: string }
const formatter = new Intl.NumberFormat('ru-RU')
const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' })
const number = (n: number) => formatter.format(n)

function periodBounds(period: string) {
  const now = Date.now()
  const moscowDay = new Date(now + 3 * 3_600_000).toISOString().slice(0, 10)
  const day = Date.parse(moscowDay + 'T00:00:00+03:00')
  const days = period === 'yesterday' ? 1 : period === 'week' ? 6 : 0
  return {
    from: new Date(day - days * 86_400_000).toISOString(),
    to: new Date(period === 'yesterday' ? day : now).toISOString(),
  }
}

function Output({ totals }: { totals: WorkshopTotals }) {
  return <div className="workshop-output">
    <span>Штуки <b>{number(totals.good)}</b> годных · <b>{number(totals.defects)}</b> брак</span>
    {Boolean(totals.setsGood || totals.setsDefects) &&
      <span>Комплекты <b>{number(totals.setsGood)}</b> годных · <b>{number(totals.setsDefects)}</b> брак</span>}
    <span>Закрыто партий <b>{number(totals.closed)}</b></span>
  </div>
}

function WorkshopHeadline({ totals, showPieces, showSets }: { totals: WorkshopTotals; showPieces: boolean; showSets: boolean }) {
  const groups = [
    ...(showPieces ? [{ title: 'Штуки', good: totals.good, defects: totals.defects }] : []),
    ...(showSets ? [{ title: 'Комплекты', good: totals.setsGood, defects: totals.setsDefects }] : []),
  ]
  return <section className="card workshop-panel workshop-headline" aria-labelledby="workshop-output-title">
    <h2 id="workshop-output-title">Выпуск за период</h2>
    <div className="workshop-metric-grid">{groups.map(group => <div className="workshop-metric" key={group.title}>
      <h3>{group.title}</h3>
      <dl><div><dt>Годные</dt><dd>{number(group.good)}</dd></div>
        <div><dt>Брак</dt><dd>{number(group.defects)}</dd></div></dl>
    </div>)}</div>
    <p>Закрыто партий: <b>{number(totals.closed)}</b></p>
  </section>
}

export function Workshop({ counters, onBack }: { counters: Counter[]; onBack: () => void }) {
  const [counter, setCounter] = useState('')
  const [period, setPeriod] = useState('today')
  const [revision, setRevision] = useState(0)
  const [report, setReport] = useState<{ key: string; data: WorkshopReport }>()
  const [error, setError] = useState('')
  const [subscription, setSubscription] = useState<Subscription>()
  const [subscriptionError, setSubscriptionError] = useState('')
  const [saving, setSaving] = useState(false)
  const zones = useZones()
  const key = period + ':' + counter
  const data = report?.key === key ? report.data : undefined
  useEffect(() => {
    let active = true
    let loading = false
    const load = async () => {
      if (loading || document.hidden) return
      loading = true
      const params = new URLSearchParams(periodBounds(period))
      if (counter) params.set('counter', counter)
      try {
        const data = await api<WorkshopReport>('summary/workshop?' + params)
        if (active) { setReport({ key, data }); setError('') }
      } catch (problem) {
        if (active) setError(message(problem))
      } finally { loading = false }
    }
    void load()
    const interval = window.setInterval(load, 30_000)
    const visible = () => { if (!document.hidden) void load() }
    document.addEventListener('visibilitychange', visible)
    return () => { active = false; clearInterval(interval); document.removeEventListener('visibilitychange', visible) }
  }, [counter, key, period, revision])
  useEffect(() => {
    let active = true
    void api<Subscription>('workshop/subscription')
      .then(result => { if (active) setSubscription(result) })
      .catch(problem => { if (active) setSubscriptionError(message(problem)) })
    return () => { active = false }
  }, [])

  async function changeSubscription(enabled: boolean) {
    setSaving(true)
    setSubscriptionError('')
    try { setSubscription(await api<Subscription>('workshop/subscription', 'POST', { enabled })) }
    catch (problem) { setSubscriptionError(message(problem)) }
    finally { setSaving(false) }
  }

  const selectedMode = counters.find(item => item.id === counter)?.mode
  const showPieces = counter ? selectedMode !== 'set' : counters.some(item => item.mode !== 'set')
  const showSets = counter ? selectedMode === 'set' : counters.some(item => item.mode === 'set')

  return <section className="workshop">
    <button className="link-button workshop-back" onClick={onBack}><ArrowLeft size={17} /> Назад к сводке</button>
    <h1>Сводка цеха</h1>
    <div className="filters card">
      <label>Период (МСК)<select value={period} onChange={event => { setError(''); setPeriod(event.target.value) }}>
        <option value="today">Сегодня</option><option value="yesterday">Вчера</option><option value="week">Последние 7 дней</option>
      </select></label>
      <label>Счётчик<select value={counter} onChange={event => { setError(''); setCounter(event.target.value) }}>
        <option value="">Весь цех</option>{counters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
    </div>
    {error && <p className="form-error" role="alert">{error} <button type="button" className="link-button" onClick={() => setRevision(n => n + 1)}>Повторить</button></p>}
    {!data && !error && <p role="status">Загружаем выпуск цеха…</p>}
    {data && <>
      <WorkshopHeadline totals={data.totals}
        showPieces={showPieces || !showSets || Boolean(data.totals.good || data.totals.defects)}
        showSets={showSets || Boolean(data.totals.setsGood || data.totals.setsDefects)} />
      {!counter && data.zones && <ZoneMap stats={data.zones} counters={counters} totals={data.counters} />}
      <h2>По счётчикам</h2>
      <div className="list">
        {!data.counters.length && <p className="card empty">За период выпуска нет.</p>}
        {data.counters.map(item => <article className="card workshop-panel" key={item.id}><b>{item.name}</b><Output totals={item} /></article>)}
      </div>
      <h2>Смены сейчас · весь цех</h2>
      <div className="list">
        {!data.active.length && <p className="card empty">Открытых смен нет.</p>}
        {data.active.map(person => <article className="card list-row" key={person.id}>
          <div><b>{person.name}</b><small>{person.job}</small></div>
          {person.zoneId && <ZoneCode zone={zones?.find(zone => zone.id === person.zoneId)} />}
          <div><b>{person.onBreakSince ? 'Обед' : 'В работе'}</b>
            <small>с {clock.format(new Date(person.onBreakSince ?? person.startedAt))} МСК</small></div>
        </article>)}
      </div>
      <h2>По сотрудникам</h2>
      <div className="list">{data.people.map(person => <article className="card workshop-panel" key={person.id}>
        <b>{person.name}</b><small>{person.job}</small><Output totals={person} />
      </article>)}</div>
    </>}
    <section className="card workshop-panel workshop-subscription">
      <h2>Сводки в Telegram</h2>
      <p>Будни, 11:00, 13:00, 16:00 и 18:00 МСК. За интервал и с начала дня.</p>
      {subscription?.bot && <a className="link-button" href={`https://t.me/${subscription.bot}`} target="_blank" rel="noreferrer">Открыть чат бота и нажать «Старт»</a>}
      {subscription && <button type="button" className={subscription.enabled ? 'secondary' : 'primary'} disabled={saving}
        onClick={() => void changeSubscription(!subscription.enabled)}>
        {subscription.enabled ? 'Отключить рассылку' : 'Подключить рассылку'}
      </button>}
      {subscription?.lastDelivery === 'blocked' && <p>Telegram не принял последнее сообщение. Проверьте, что бот запущен и разблокирован.</p>}
      {subscriptionError && <p className="form-error" role="alert">{subscriptionError}</p>}
    </section>
  </section>
}
