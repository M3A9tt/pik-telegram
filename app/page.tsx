'use client'

import Script from 'next/script'
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Activity, BarChart3, Barcode, ChevronDown, CircleAlert, Clock3, ExternalLink, Ellipsis, Layers3, Pencil, Plus, ScanLine, Settings2, UserRound, UsersRound } from 'lucide-react'
import { ApiError, api, duration, message, onBreak, projected, projectShift, timerBreaks, workingElapsed, notifyTelegramReady, telegramLaunchData, type Queued } from '../lib/client'
import type { Batch, BatchClosure, CountEdit, CountState, Counter, DefectDetails, DuplicateItem, JoinForm, Kind, Member, ShiftBreak, ShiftCounts, ShiftKind, ShiftState } from '../lib/types'
import { AddCountEditor, BatchCloseEditor, BatchFillEditor, CountEditor, CounterEditor, DefectEditor, Join, SummaryPanel, Team } from './panels'
import { SerialCountEditor } from './serial'
import { Profile } from './profile'
import { acknowledgeAction, completeAction, loadActions, saveAction, type RejectedAction } from '../lib/action-store'
import { ActionJournal, PickDefectTap } from './operations'
import { Dialog } from './dialog'
import { ShiftPanel } from './shifts'
import { browserPath } from '../lib/site'

type Tab = 'count' | 'summary' | 'team' | 'profile'
type Bootstrap = { user: Member; counters: Counter[] } | JoinForm
type Notice = { text: string; tone: 'error' | 'info'; duplicate?: DuplicateItem; rejectedId?: string }

function BrowserLink({ className, pending = 0 }: { className?: string; pending?: number }) {
  return <a className={className} href={browserPath} target="_blank" rel="noreferrer"
    onClick={event => {
      const app = window.Telegram?.WebApp
      try {
        if (app?.openLink) {
          app.openLink(event.currentTarget.href, { try_instant_view: false })
          event.preventDefault()
        } else if (window.TelegramWebviewProxy?.postEvent) {
          window.TelegramWebviewProxy.postEvent('web_app_open_link', JSON.stringify({ url: event.currentTarget.href }))
          event.preventDefault()
        }
      } catch { /* The HTTPS link also works as a regular link. */ }
    }}><ExternalLink size={17} /> Открыть в браузере{pending > 0 && <span aria-hidden> · {pending}</span>}</a>
}

export default function Home() {
  const [loadTelegramSdk, setLoadTelegramSdk] = useState(false)
  const [boot, setBoot] = useState<Bootstrap>()
  const [name, setName] = useState('')
  const [fatal, setFatal] = useState('')
  const [browserSignIn, setBrowserSignIn] = useState<'required' | 'access'>()
  const [insideTelegram, setInsideTelegram] = useState(false)
  const [telegramAppUrl, setTelegramAppUrl] = useState<string>()
  const [notice, notify] = useState<Notice>()
  const [tab, setTab] = useState<Tab>('count')
  const [summaryView, setSummaryView] = useState<'count' | 'defects' | 'corrections' | 'items'>('count')
  const [summaryDuplicate, setSummaryDuplicate] = useState<DuplicateItem>()
  const [summaryBatch, setSummaryBatch] = useState<{ id: string; number: number }>()
  const [recentDefect, setRecentDefect] = useState<{ counter: string; code: string }>()
  const [profileId, setProfileId] = useState('')
  const [profileBack, setProfileBack] = useState<Exclude<Tab, 'profile'>>('count')
  const [counter, setCounter] = useState('')
  const [states, setStates] = useState<Record<string, CountState>>({})
  const [rejected, setRejected] = useState<RejectedAction[]>([])
  const unacknowledged = rejected.filter(item => !item.acknowledged).length
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [journal, setJournal] = useState<true | string>()
  const [queueReady, setQueueReady] = useState(false)
  const writes = useRef(new Map<string,Promise<void>>())
  const [queue, setQueue] = useState<Queued[]>([])
  const [shift, setShift] = useState<ShiftState>()
  const [shiftError, setShiftError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [modal, setModal] = useState<'create' | 'countActions' | { edit: Counter } | { correction: CountEdit; counterId: string; kind: 'edit' | 'add' | 'fill' } | { item: string; batch: string; serial?: string } | { scan: string } | { closing: Batch } | { defectHistory: Counter }>()
  const [clock, setClock] = useState(() => Date.now())
  const launchData = useRef('')
  const connectAttempt = useRef(0)
  const queueRef = useRef<Queued[]>([])
  const worker = useRef(false)
  const version = useRef(0)
  const shiftVersion = useRef(0)
  const user = boot?.user
  const counters = boot?.user ? boot.counters : []
  const selected = counters.find(item => item.id === counter) ?? counters[0]
  const counterId = selected?.id
  const mayConfigure = user?.role === 'admin' || selected?.owner_id === user?.id
  const account = user?.id
  const storeKey = account && 'pik-taps:v1:' + account + ':'

  const refresh = useCallback(async () => {
    const next = await api<Bootstrap>('bootstrap')
    setBoot(next)
    return next.user
  }, [])

  const connect = useCallback(async () => {
    const attempt = ++connectAttempt.current
    const browser = new URLSearchParams(window.location.search).get('browser') === '1'
    const initData = browser ? '' : telegramLaunchData()
    launchData.current = initData
    setFatal('')
    setBrowserSignIn(undefined)
    setInsideTelegram(!browser && Boolean(initData || window.TelegramWebviewProxy || window.parent !== window))
    setTelegramAppUrl(undefined)
    let identityVerified = false
    try {
      notifyTelegramReady(initData)
      if (initData) {
        const result = await api<{ name: string }>('auth', 'POST', { initData })
        if (attempt !== connectAttempt.current) return
        setName(result.name)
        identityVerified = true
      }
      const member = await refresh()
      if (attempt === connectAttempt.current && member?.role === 'viewer') setTab('summary')
    } catch (error) {
      if (attempt !== connectAttempt.current) return
      if (error instanceof ApiError && error.status === 403 && !initData) setBrowserSignIn('access')
      if (error instanceof ApiError && error.status === 401) {
        setTelegramAppUrl(error.telegramAppUrl)
        if (!initData) {
          setBrowserSignIn('required')
          setFatal('Войдите через Telegram под своим рабочим аккаунтом.')
          return
        }
        if (identityVerified) {
          setFatal('Telegram подтвердил аккаунт, но браузер не сохранил вход. Попробуйте открыть «Пик» в приложении Telegram.')
          return
        }
      }
      setFatal(message(error))
    }
  }, [refresh])

  useEffect(() => {
    const notice = document.getElementById('pik-startup-help')
    if (notice) {
      notice.dataset.mounted = 'true'
      notice.hidden = true
    }
    setLoadTelegramSdk(new URLSearchParams(window.location.search).get('browser') !== '1')
    void connect()
  }, [connect])
  const refreshApplication = useCallback(async () => {
    const member = await refresh()
    if (member?.role === 'viewer') setTab('summary')
  }, [refresh])

  const awaitingApproval = boot?.user === null && boot.requestStatus === 'pending'
  useEffect(() => {
    if (!awaitingApproval) return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshApplication().catch(() => {})
    }, 5000)
    return () => clearInterval(timer)
  }, [awaitingApproval, refreshApplication])

  useEffect(() => {
    if (!storeKey || !account) return
    let active = true
    setQueueReady(false)
    try { setCounter(localStorage.getItem(storeKey + 'selected') ?? '') } catch {}
    void loadActions(account,storeKey).then(data => {
      if (!active) return
      queueRef.current = data.pending
      setQueue(data.pending)
      setRejected(data.rejected)
      setQueueReady(true)
    }).catch(() => {
      if (active) notify({ text:'Хранилище очереди недоступно. Откройте приложение заново.',tone:'error' })
    })
    return () => { active = false }
  }, [storeKey,account])

  useEffect(() => {
    if (tab !== 'count') return
    const timer = window.setInterval(() => setClock(Date.now()), 500)
    return () => clearInterval(timer)
  }, [tab])

  const persist = useCallback((pending: Queued[]) => {
    if (!account) return
    const entry = pending[pending.length-1]
    const saving = saveAction(account,entry)
    writes.current.set(entry.id,saving)
    void saving.catch(() => notify({ text:'Не удалось сохранить действие на устройстве.',tone:'error' }))
    queueRef.current = pending
    setQueue(pending)
  }, [account])

  const drain = useCallback(async () => {
    if (!account || !queueReady || user?.role === 'viewer' || worker.current || !queueRef.current.length) return
    worker.current = true
    const failures: { id: string; reason: string }[] = []
    let duplicate: DuplicateItem | undefined
    try {
      while (queueRef.current.length) {
        const [entry] = queueRef.current
        try { await writes.current.get(entry.id) } catch {
          const saving = saveAction(account,entry)
          writes.current.set(entry.id,saving)
          try { await saving } catch { break }
        }
        let rejection: string | undefined
        const revision = 'counter' in entry ? version : shiftVersion
        revision.current++
        try {
          if ('counter' in entry) {
            const { counter: target, batchNumber: _batchNumber, ...action } = entry
            const state = await api<CountState & { defectCode?: string }>(`counters/${target}/actions`, 'POST', action)
            if (state.defectCode) setRecentDefect({ counter: target, code: state.defectCode })
            setStates(current => ({ ...current, [target]: state }))
          } else {
            setShift(await api<ShiftState>('shift/actions', 'POST', entry))
            setShiftError('')
          }
        } catch (error) {
          if (!(error instanceof ApiError) || error.status >= 500 || error.status === 401 || error.status === 429) {
            setRetrying(true)
            if (error instanceof ApiError && error.status === 401) {
              notify({ text: 'Откройте «Пик» заново из Telegram, чтобы отправить ожидающие действия.', tone: 'error' })
            }
            break
          }
          rejection = message(error)
          duplicate = error.duplicate ?? duplicate
          if ('counter' in entry) {
            const { counter: target } = entry
            const state = await api<CountState>(`counters/${target}`).catch(() => null)
            if (state) setStates(current => ({ ...current, [target]: state }))
          } else {
            const state = await api<ShiftState>('shift').catch(() => null)
            if (state) setShift(state)
          }
          if (error.status === 403) {
            const member = await refresh().catch(() => null)
            if (!member) setFatal('Доступ к команде закрыт. Обратитесь к администратору.')
            else if (member.role === 'viewer') setTab('summary')
          }
        }
        try { await completeAction(account,entry,rejection) } catch {
          notify({ text:'Не удалось обновить журнал на устройстве. Действие осталось в очереди.',tone:'error' })
          break
        }
        if (rejection) {
          const reason = rejection
          failures.push({ id: entry.id, reason })
          const rejectedEntry = { entry,reason,acknowledged:false }
          setRejected(current=>[rejectedEntry,...current.filter(value=>value.entry.id!==entry.id)])
        }
        writes.current.delete(entry.id)
        queueRef.current = queueRef.current.slice(1)
        setQueue(queueRef.current)
        setRetrying(false)
      }
    } finally {
      worker.current = false
      if (failures.length) notify({
        duplicate, rejectedId: failures[0].id,
        text: failures.length === 1 ? failures[0].reason : `Не сохранено действий: ${failures.length}. ${failures[0].reason}`, tone: 'error',
      })
    }
  }, [account, queueReady, refresh, user?.role])

  useEffect(() => {
    void drain()
    const timer = window.setInterval(drain, 3000)
    window.addEventListener('online', drain)
    return () => { clearInterval(timer); window.removeEventListener('online', drain) }
  }, [drain])

  const currentShiftId = shift?.last?.id
  const currentShiftEndedAt = shift?.last?.endedAt

  const loadCounter = useCallback(async (id: string) => {
    if (worker.current || queueRef.current.some(item => 'counter' in item && item.counter === id)) return
    const before = version.current
    const state = await api<CountState>(`counters/${id}`)
    if (before === version.current && !worker.current) setStates(current => ({ ...current, [id]: state }))
  }, [])

  useEffect(() => {
    if (!counterId || !user || user.role === 'viewer' || tab !== 'count') return
    const update = () => {
      if (document.visibilityState === 'hidden') return
      void loadCounter(counterId).catch(error => {
        if (error instanceof ApiError && error.status === 403) {
          void refresh().then(member => { if (member?.role === 'viewer') setTab('summary') })
            .catch(problem => setFatal(message(problem)))
        } else notify({ text: message(error), tone: 'error' })
      })
    }
    update()
    const timer = window.setInterval(update, 3000)
    return () => clearInterval(timer)
  }, [counterId, currentShiftId, currentShiftEndedAt, loadCounter, refresh, tab, user])

  const canTrackShift = Boolean(user && user.role !== 'viewer' && !fatal)
  useEffect(() => {
    if (!canTrackShift || tab !== 'count') return
    let active = true
    const load = async () => {
      if (document.visibilityState === 'hidden' || queueRef.current.some(item => !('counter' in item))) return
      const revision = shiftVersion.current
      try {
        const state = await api<ShiftState>('shift')
        if (active && revision === shiftVersion.current) {
          setShift(state)
          setShiftError('')
        }
      } catch (error) {
        if (active && revision === shiftVersion.current) setShiftError(message(error))
      }
    }
    void load()
    const timer = window.setInterval(load, 3000)
    return () => { active = false; clearInterval(timer) }
  }, [canTrackShift, tab])

  function markShift(kind: ShiftKind, expected: string | null) {
    if (!queueReady || !user || !shift || projectShift(shift, queueRef.current, user).version !== expected) {
      notify({ text: 'Состояние смены изменилось. Повторите действие.', tone: 'error' })
      return
    }
    const tappedAt = Date.now()
    shiftVersion.current++
    setClock(tappedAt)
    setShiftError('')
    persist([...queueRef.current, { id: crypto.randomUUID(), kind, expected, tappedAt }])
    void drain()
  }

  function selectCounter(id: string) {
    setCounter(id)
    try { if (storeKey) localStorage.setItem(storeKey + 'selected', id) } catch {}
  }

  function add(kind: Kind, batchId: string, itemId?: string, report?: DefectDetails, closure?: BatchClosure, serial?: string) {
    if (!queueReady || !counterId || !states[counterId] || !shift || !user || onBreak(projectShift(shift, queueRef.current, user))) return
    const view = projected(states[counterId], queueRef.current, counterId)
    const pendingClose = queueRef.current.some(entry => 'counter' in entry && entry.batchId === batchId && entry.kind === 'close')
    if (pendingClose || view.batch.id !== batchId) return
    if (kind === 'unit' && view.batch.target !== null && view.batch.good + view.batch.defects >= view.batch.target) return
    if (kind === 'defect' && (view.batch.lastItem !== itemId || view.batch.lastItemDefect)) {
      notify({ text: 'Последняя штука изменилась. Откройте подтверждение снова.', tone: 'error' })
      return
    }
    if (kind === 'close' && queueRef.current.some(entry => 'counter' in entry && entry.batchId === batchId)) return
    if (kind === 'unit' && view.scanReminder && !serial) {
      setModal({ scan: batchId })
      return
    }
    const tappedAt = Date.now()
    version.current++
    setClock(tappedAt)
    persist([...queueRef.current, { id: crypto.randomUUID(), counter: counterId, batchId, batchNumber:view.batch.number, kind, tappedAt, itemId, report, closure, serial, modeVersion: view.batch.modeVersion }])
    if (kind === 'unit') window.Telegram?.WebApp?.HapticFeedback?.impactOccurred('light')
    void drain()
  }

  function requestClose(batch: Batch) {
    if (batch.target === null) return
    if (batch.good + batch.defects < batch.target || batch.defects > 0) setModal({ closing: batch })
    else add('close', batch.id)
  }

  const base = counterId ? states[counterId] : undefined
  const view = base && counterId ? projected(base, queue, counterId) : undefined
  const batch = view?.batch
  const lastTap = batch && queue.findLast(item => 'counter' in item && item.counter === counterId &&
    item.batchId === batch.id && item.kind === 'unit' && (item.modeVersion ?? 0) === batch.modeVersion)
  const savedAddition = view?.lastAddition
  const lastAddition = lastTap && user && (!savedAddition || lastTap.tappedAt > Date.parse(savedAddition.at))
    ? { name: user.name, job: user.job, at: new Date(lastTap.tappedAt).toISOString() }
    : savedAddition
  const pendingClose = queue.some(item => 'counter' in item && item.batchId === batch?.id && item.kind === 'close')
  const pendingHere = queue.some(item => 'counter' in item && item.batchId === batch?.id)
  const target = batch?.target ?? null
  const sets = batch?.mode === 'set'
  const total = batch ? batch.good + batch.defects : 0
  const full = target !== null && total >= target
  const shiftView = shift && user ? projectShift(shift, queue, user) : undefined
  const paused = onBreak(shiftView)
  const shiftPending = queue.some(item => !('counter' in item))
  const breaks = timerBreaks(view?.breaks ?? [], shiftView?.last?.breaks ?? [], shiftPending)
  const countBlocked = !queueReady || !shiftView || paused
  const requiresSerial = Boolean(view?.scanReminder)
  const canAdjust = user && user.role !== 'viewer'
  const canEdit = Boolean(user && (user.role === 'admin' ||
    (user.count_edit_until && Date.parse(user.count_edit_until) > clock)))

  function openProfile(id: string) {
    if (tab !== 'profile') setProfileBack(tab)
    setProfileId(id)
    setTab('profile')
  }

  function editCount(kind: 'edit' | 'add' | 'fill') {
    if (!selected || !batch) return
    setModal({ kind, counterId: selected.id, correction: { id: batch.id, counterId: selected.id, counterName: selected.name, number: batch.number,
      closed: false, mode: batch.mode, modeVersion: batch.modeVersion, scanReminder: view?.scanReminder,
      values: { label: batch.label, target: batch.target, good: batch.good, defects: batch.defects },
    } })
  }

  function finishCountEdit(id: string) {
    setModal(undefined)
    version.current++
    void Promise.all([refresh(), loadCounter(id)]).catch(error => notify({ text: message(error), tone: 'error' }))
  }

  const correction = typeof modal === 'object' && 'correction' in modal ? modal : undefined
  const CorrectionEditor = correction?.kind === 'add' ? AddCountEditor : CountEditor
  return <div className="shell">
    {loadTelegramSdk && <Script src="https://telegram.org/js/telegram-web-app.js" strategy="afterInteractive" onReady={() => {
      const readyData = telegramLaunchData()
      if (readyData && readyData !== launchData.current) void connect()
      else notifyTelegramReady(readyData)
    }} />}
    <header className="header">
      <div className="brand"><span className="brand-icon"><Barcode size={21} /></span><span>Пик</span></div>
      {user && !fatal && <button className="operator operator-profile" aria-label="Открыть мой профиль" onClick={() => openProfile(user.id)}>
        <span aria-hidden>{user.name[0]?.toUpperCase()}</span><span className="profile-label"><b>{user.name}</b><small>{user.job}</small></span>
      </button>}
    </header>
    {fatal || !boot ? <main className="entry card">
      <h1>{fatal ? 'Откройте «Пик»' : 'Загрузка'}</h1>
      <p>{fatal || 'Подключаемся к счётчику.'}</p>
      {fatal && <>
        <div className="entry-actions">
          {browserSignIn && !insideTelegram
            ? <a className="primary" href={browserPath + (browserSignIn === 'access' ? '?login=access' : '')}>Войти через Telegram</a>
            : <BrowserLink className="primary" pending={queue.length} />}
          {telegramAppUrl && <a href={telegramAppUrl} target="_blank" rel="noreferrer">Открыть в Telegram</a>}
          <button className="secondary" onClick={connect}>Повторить</button>
          <a href="/connection" target="_blank" rel="noreferrer">Проверить соединение</a>
        </div>
        {queue.length > 0 && <p>В этом окне ожидают отправки записи · {queue.length}. Они отправятся после восстановления связи.</p>}
      </>}
    </main> : !user ? <main className="entry card">
      {boot.user === null && (boot.requestStatus === 'pending'
        ? <><h1>Заявка отправлена</h1><p>Администратор проверит имя, должность и назначит роль.</p>
          <button className="secondary" onClick={() => void refreshApplication().catch(error => setFatal(message(error)))}>Проверить статус</button></>
        : boot.requestStatus === 'rejected'
          ? <><h1>Заявку отклонили</h1><p>Обратитесь к администратору команды за новой ссылкой.</p></>
          : boot.canJoin
            ? <Join name={name} approvalRequired={boot.approvalRequired} onJoined={refreshApplication} />
            : <><h1>Доступ по приглашению</h1><p>Попросите администратора прислать ссылку, чтобы присоединиться к команде.</p></>)}
    </main> : <>
      <main className="content">
        {notice && <div className={'notice ' + notice.tone} role={notice.tone === 'error' ? 'alert' : 'status'}>
          <CircleAlert size={18} /><div><span>{notice.text}</span>
          {notice.rejectedId && <button className="notice-duplicate" onClick={() => setJournal(notice.rejectedId)}>Открыть запись</button>}
          {notice.duplicate && <button type="button" className="notice-duplicate" onClick={() => {
            setSummaryDuplicate(notice.duplicate)
            setSummaryBatch(undefined)
            setSummaryView(notice.duplicate?.defectCode ? 'defects' : 'items')
            setTab('summary')
            notify(undefined)
          }}>Открыть экземпляр</button>}</div><button aria-label="Закрыть сообщение" onClick={() => notify(undefined)}>×</button>
        </div>}
        {queue.length > 0 && !(tab === 'count' && pendingHere) && <div className="pending" role="status">{retrying ? 'Ожидает отправки' : 'Сохраняем'} · {queue.length}</div>}
        {((tab === 'count' && unacknowledged > 0) || (tab === 'profile' && profileId === account)) &&
          <button className="link-button" onClick={() => setJournal(true)}>Несохранённые действия
            {unacknowledged > 0 && ` · ${unacknowledged}`}
          </button>}
        {tab === 'count' && <section>
          <h1 className="sr-only">Подсчёт</h1>
          {selected ? <div className="counter-select">
            <label><span>Рабочий счётчик</span><select aria-label="Счётчик" value={selected.id} onChange={event => selectCounter(event.target.value)}>
              {counters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select><ChevronDown size={18} /></label>
            {batch && <button className="icon-button" aria-label="Действия" onClick={() => setModal('countActions')}><Ellipsis size={22} /></button>}
          </div> : <div className="card empty"><h2>Пока нет счётчиков</h2><p>Создайте счётчик по штукам, комплектам или партиям.</p></div>}
          <ShiftPanel state={shiftView} clock={clock}
            error={shiftError} pending={shiftPending} resumeInCounter={Boolean(batch)} onMark={markShift} />
          {batch && view && <div className="count-card">
            <div className="batch-top"><span><Layers3 size={16} /> {target === null ? (sets ? 'Подсчёт комплектов' : 'Поштучный подсчёт') : `Партия №${batch.number}${batch.label ? ' · ' + batch.label : ''}`}</span><span className={'status ' + (full ? 'ready' : '')}>{paused ? 'Перерыв' : full ? 'Норма набрана' : 'В работе'}</span></div>
            <div className="production-readout">
              <div><div className="score"><strong>{(target === null ? batch.good : total).toLocaleString('ru-RU')}</strong>{target !== null && <span>из {target.toLocaleString('ru-RU')}</span>}</div>
                <div className="score-label">{target !== null ? 'Всего в партии, включая брак' : sets ? 'Годные комплекты' : 'Годные штуки'}</div>
              </div>
              {target !== null && <div className="remaining"><small>До нормы</small><b>{Math.max(0, target - total).toLocaleString('ru-RU')} шт.</b></div>}
            </div>
            {target !== null && <progress className={target <= 32 ? 'segmented' : undefined} style={{ '--segment': (100 / target) + '%' } as CSSProperties} value={Math.min(total, target)} max={target} aria-label="Готовность партии" />}
            <div className="count-details"><span>{target === null ? 'Всего' : 'Годные'} <b>{target === null ? total : batch.good}</b></span><span>Брак <b className="warning">{batch.defects}</b></span></div>
            <div className="actions">
              <button className="defect-action" disabled={countBlocked || pendingClose || (pendingHere && (!batch.lastItem || batch.lastItemDefect))}
                onClick={() => {
                  if (batch.lastItem && !batch.lastItemDefect) setModal({ item: batch.lastItem, batch: batch.id, serial: batch.lastItemSerial ?? undefined })
                  else if (selected && !pendingHere) setModal({ defectHistory: selected })
                }}><CircleAlert size={19} /> Брак</button>
              {paused
                ? <button className="primary tap" disabled={!queueReady || !shiftView} onClick={() => shiftView && markShift('resume', shiftView.version)}>Продолжить смену</button>
                : full
                ? <button className="primary tap" disabled={countBlocked || pendingHere} onClick={() => requestClose(batch)}><Layers3 size={24} />{pendingHere ? 'Сохраняем…' : 'Закрыть партию'}</button>
                : <button className="primary tap" disabled={countBlocked || pendingClose} onClick={() => add('unit', batch.id)}>{requiresSerial ? <Barcode size={24} /> : <Plus size={24} />}{requiresSerial ? 'Ввести 7 цифр' : sets ? '1 комплект' : '1 штука'}</button>}
            </div>
            <div className="quantity-actions">
              {!requiresSerial && <button className="link-button" disabled={pendingHere} onClick={() => editCount('add')}>
                <Plus size={17} /> Прибавить количество
              </button>}
              <button className="link-button" disabled={pendingHere} onClick={() => editCount('edit')}>
                <Pencil size={17} /> Исправить итог
              </button>
            </div>
            {pendingHere && <div className="pending" role="status">{retrying ? 'Ожидает отправки' : 'Сохраняем'} · в итоге уже учтено</div>}
            <details className="count-more" open={detailsOpen} onToggle={event => setDetailsOpen(event.currentTarget.open)}><summary>Подробнее</summary>
              <div className="last-addition">
                <UserRound size={17} />
                {lastAddition ? <div>
                  <span>Последним добавил</span>
                  <b>{lastAddition.name}</b>
                  <small>{lastAddition.job} · <time dateTime={lastAddition.at}>{new Date(lastAddition.at).toLocaleString('ru-RU', {
                    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
                  })}</time></small>
                </div> : <span>Добавлений пока нет</span>}
              </div>
              {view.shiftTotals && (!shift || view.shiftTotals.shiftId === currentShiftId) &&
                <ShiftTotal counts={view.shiftTotals} sets={sets} byBatch={target !== null} />}
              <div className={target === null ? "time-grid single" : "time-grid"}>
                <Timer title="Тапы" icon={<Activity size={16} />} stamps={view.unit} clock={clock} breaks={breaks} paused={paused} />
                {target !== null && <Timer title="Партии" icon={<Clock3 size={16} />} stamps={view.close} clock={clock} breaks={breaks} paused={paused} />}
              </div>
            </details>
          </div>}
          {recentDefect && recentDefect.counter === counterId && <div className="card recent-defect" aria-live="polite">
            <strong>Брак записан · {recentDefect.code}</strong>
            <button className="link-button" onClick={() => { setSummaryDuplicate({ defectCode: recentDefect.code }); setSummaryBatch(undefined); setSummaryView('defects'); setTab('summary') }}>Карточка брака</button>
          </div>}
          {selected && !batch && <div className="card empty">Загружаем счётчик…</div>}
          {!selected && <>
            <button className="link-button" onClick={() => setModal('create')}><Plus size={17} /> Новый счётчик</button>
            {insideTelegram && <BrowserLink className="link-button" pending={queue.length} />}
          </>}
        </section>}
        {tab === 'summary' && <SummaryPanel key={summaryDuplicate?.defectCode ?? summaryDuplicate?.itemId ?? 'summary'} user={user} counters={counters} canAdjust={Boolean(canAdjust)} canEdit={canEdit} initialCounter={user.role === 'viewer' ? undefined : counterId} initialView={summaryView} initialBatch={summaryBatch} initialDuplicate={summaryDuplicate} onChanged={() => { version.current++; void refresh().catch(error => notify({ text: message(error), tone: 'error' })) }} onForbidden={setFatal} />}
        {tab === 'team' && user.role === 'admin' && <Team user={user} onOpenProfile={openProfile} />}
        {tab === 'profile' && <>
          <Profile key={profileId} id={profileId} own={profileId === user.id} onBack={() => setTab(profileBack)} />
          {insideTelegram && user.role === 'viewer' && <BrowserLink className="link-button" />}
        </>}
      </main>
      <div className="dock">
        <nav aria-label="Разделы">
          {user.role !== 'viewer' && <button aria-current={tab === 'count' ? 'page' : undefined} onClick={() => { setSummaryDuplicate(undefined); setTab('count') }}><ScanLine size={21} />Подсчёт</button>}
          <button aria-current={tab === 'summary' ? 'page' : undefined} onClick={() => { if (tab !== 'summary') { setSummaryDuplicate(undefined); setSummaryBatch(undefined); setSummaryView('count') } setTab('summary'); void refresh().catch(error => setFatal(message(error))) }}><BarChart3 size={21} />Сводка</button>
          {user.role === 'admin' && <button aria-current={tab === 'team' ? 'page' : undefined} onClick={() => setTab('team')}><UsersRound size={21} />Команда</button>}
          <button aria-current={tab === 'profile' && profileId === user.id ? 'page' : undefined} onClick={() => openProfile(user.id)}><UserRound size={21} />Профиль</button>
        </nav>
      </div>
    </>}
    {journal && account && <ActionJournal entries={journal === true ? rejected : rejected.filter(item => item.entry.id === journal)} counters={counters}
      onClose={()=>setJournal(undefined)} onCounter={id=>{
        selectCounter(id)
        setTab(user?.role==='viewer'?'summary':'count')
        setJournal(undefined)
      }} onAcknowledge={entry=>void acknowledgeAction(account,entry)
        .then(()=>setRejected(current=>current.map(item=>item.entry.id===entry.entry.id?{...item,acknowledged:true}:item)))
        .catch(()=>notify({text:'Не удалось обновить журнал.',tone:'error'}))} />}
    {modal === 'countActions' && selected && batch && <Dialog title="Действия" onClose={() => setModal(undefined)}>
      <div className="count-menu">
        {!requiresSerial && !full && !paused && <button className="link-button" disabled={countBlocked || pendingClose}
          onClick={() => setModal({ scan: batch.id })}><Barcode size={17} /> Добавить с 7 цифрами</button>}
        {batch.mode === 'batch' && !requiresSerial && <button className="link-button" disabled={pendingHere || shiftPending} onClick={() => editCount('fill')}>
          <Layers3 size={17} /> Заполнить до нормы
        </button>}
        {!paused && !full && target !== null && (batch.good > 0 || batch.defects > 0) &&
          <button className="link-button" disabled={countBlocked || pendingHere} onClick={() => requestClose(batch)}>
            <Layers3 size={17} /> Закрыть партию досрочно
          </button>}
        <button className="link-button" onClick={() => {
          setSummaryDuplicate(undefined); setModal(undefined); setSummaryBatch(undefined); setSummaryView('corrections'); setTab('summary')
        }}><Clock3 size={17} /> История правок</button>
        {mayConfigure && <button className="link-button" onClick={() => setModal({ edit: selected })}><Settings2 size={17} /> Настройки счётчика</button>}
        <button className="link-button" onClick={() => setModal('create')}><Plus size={17} /> Новый счётчик</button>
        {insideTelegram && <BrowserLink className="link-button" pending={queue.length} />}
      </div>
      {insideTelegram && queue.length > 0 && <p className="muted" role="status">В этом окне ожидают отправки записи · {queue.length}. Они отправятся после восстановления связи.</p>}
    </Dialog>}
    {(modal === 'create' || (typeof modal === 'object' && 'edit' in modal)) && <CounterEditor edit={typeof modal === 'object' && 'edit' in modal ? modal.edit : undefined}
      onClose={() => setModal(undefined)} onSaved={async item => {
        await refresh()
        selectCounter(item.id)
        await loadCounter(item.id)
        setModal(undefined)
      }} />}
    {correction && (!shift?.last || shift.last.endedAt || shiftPending) && <Dialog title="Для записи нужна открытая смена" onClose={() => setModal(undefined)}>
      <p>Количество и автор записи войдут в историю вашей смены.</p>
      {shiftPending ? <p role="status">Ожидаем подтверждения смены</p> :
        <button className="primary" disabled={!shift || !queueReady} onClick={() => shift && markShift('start', shift.version)}>Начать смену</button>}
    </Dialog>}
    {shift?.last?.endedAt === null && !shiftPending && correction?.kind === 'fill' && <BatchFillEditor counter={correction.counterId} edit={correction.correction}
      paused={paused} onClose={() => setModal(undefined)} onSaved={(state, closed) => {
        version.current++
        setStates(current => ({ ...current, [correction.counterId]: state }))
        setModal(undefined)
        notify({ text: closed ? `Закрыто партий · ${closed}` : 'Партия заполнена до нормы', tone: 'info' })
      }} />}
    {shift?.last?.endedAt === null && !shiftPending && correction && correction.kind !== 'fill' && <CorrectionEditor edit={correction.correction} advanced={canEdit}
      onClose={() => setModal(undefined)} onSaved={() => finishCountEdit(correction.counterId)} />}
    {typeof modal === 'object' && 'closing' in modal && <BatchCloseEditor batch={modal.closing} onDefects={() => {
      setSummaryBatch({ id: modal.closing.id, number: modal.closing.number })
      setSummaryView('defects')
      setTab('summary')
      setModal(undefined)
    }} onClose={() => setModal(undefined)} onSave={closure => {
        if (!batch || batch.id !== modal.closing.id || batch.good !== closure.good || batch.defects !== closure.defects) {
          notify({ text: 'Партия изменилась. Проверьте количество и откройте закрытие снова.', tone: 'error' })
        } else {
          add('close', modal.closing.id, undefined, undefined, closure)
        }
        setModal(undefined)
      }} />}
    {typeof modal === 'object' && 'scan' in modal && <SerialCountEditor sets={sets} onClose={() => setModal(undefined)} onSave={serial => {
      if (batch?.id === modal.scan && !full && !countBlocked) add('unit', modal.scan, undefined, undefined, undefined, serial)
      else notify({ text: 'Подсчёт изменился. Нажмите кнопку добавления ещё раз.', tone: 'error' })
      setModal(undefined)
    }} />}
    {typeof modal === 'object' && 'defectHistory' in modal && <PickDefectTap counter={modal.defectHistory}
      onClose={() => setModal(undefined)} onSaved={code => {
        if (code) setRecentDefect({ counter: modal.defectHistory.id, code })
        finishCountEdit(modal.defectHistory.id)
      }} />}
    {typeof modal === 'object' && 'item' in modal && selected && batch && <DefectEditor counter={selected.id} context={selected.name + (batch.mode === 'batch' ? ' · Партия №' + batch.number : '')}
      onChooseEarlier={pendingHere ? undefined : () => setModal({ defectHistory: selected })} sets={sets} serial={modal.serial}
      onClose={() => setModal(undefined)} onSave={(report, serial) => {
        add('defect', modal.batch, modal.item, report, undefined, serial)
        setModal(undefined)
      }} />}
  </div>
}

function ShiftTotal({ counts, sets, byBatch }: { counts: ShiftCounts; sets: boolean; byBatch: boolean }) {
  const hasPieces = counts.pieces.good !== 0 || counts.pieces.defects !== 0
  const hasSets = counts.sets.good !== 0 || counts.sets.defects !== 0
  const rows = [
    { key: 'pieces', label: 'Штуки', totals: counts.pieces, show: hasPieces || (!hasSets && !sets) },
    { key: 'sets', label: 'Комплекты', totals: counts.sets, show: hasSets || (!hasPieces && sets) },
  ]
  const showUnits = (hasPieces && hasSets) || (sets ? hasPieces : hasSets)
  return <div className="shift-total" role="group" aria-label="За смену">
    <span className="shift-total-title">За смену</span>
    <div className="shift-total-values">{rows.filter(row => row.show).map(({ key, label, totals }) =>
      <div className="shift-total-row" key={key}>
        {showUnits && <span className="shift-total-unit">{label}</span>}
        <span>Годные <b>{totals.good.toLocaleString('ru-RU')}</b></span>
        <span>Брак <b className="shift-total-defects">{totals.defects.toLocaleString('ru-RU')}</b></span>
      </div>
    )}
      {(byBatch || counts.closed > 0) && <div className="shift-total-row">
        <span>Закрыто партий <b>{(counts.closed ?? 0).toLocaleString('ru-RU')}</b></span>
      </div>}
    </div>
  </div>
}

function Timer({ title, icon, stamps, clock, breaks, paused }: {
  title: string; icon: React.ReactNode; stamps: string[]; clock: number; breaks: ShiftBreak[]; paused: boolean
}) {
  const last = Date.parse(stamps[0])
  return <div className="timer card">
    <div>{icon}{title}{paused && <small className="timer-pause">На паузе</small>}</div>
    <strong>{duration(workingElapsed(last, clock, breaks))}</strong>
    <small>Между: {duration(workingElapsed(Date.parse(stamps[1]), last, breaks), true)}</small>
    <span className="sr-only">С последнего события</span>
  </div>
}
