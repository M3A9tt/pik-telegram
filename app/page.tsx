'use client'

import Script from 'next/script'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, Barcode, ChartLine, Factory, ListChecks, ChevronDown, ChevronRight, CircleAlert, Clock3, ExternalLink, Layers3, MoreHorizontal, Package, Pencil, Plus, ScanLine, Settings2, UserRound, UsersRound } from 'lucide-react'
import { HomeScreenHint } from './home-screen'
import { BackSwipe } from './back-swipe'
import { ApiError, api, duration, message, onBreak, projected, projectShift, timerBreaks, workingElapsed, notifyTelegramReady, telegramLaunchData, type Queued } from '../lib/client'
import { manager } from '../lib/types'
import type { Batch, BatchClosure, CountEdit, CountState, Counter, CounterTotals, DuplicateItem, JoinForm, JoinRequest, Kind, Lunch, Member, PieceDefect, ShiftBreak, ShiftKind, ShiftState } from '../lib/types'
import { AddCountEditor, BatchCloseEditor, BatchFillEditor, CountEditor, CounterEditor, DefectEditor, Join, EditMemberButton, SummaryPanel, Team, WorkshopSettings, type ReportView } from './panels'
import { Workshop, WorkshopSubscription } from './workshop'
import { SerialCountEditor } from './serial'
import { Profile } from './profile'
import { acknowledgeAction, completeAction, loadActions, saveAction, type RejectedAction } from '../lib/action-store'
import { ActionJournal, PickDefectTap } from './operations'
import { Dialog } from './dialog'
import { NoteDialog } from './notes'
import { NudgePrompt, RollCallPrompt } from './roll-call'
import { startTelemetry, track } from '../lib/telemetry'
import { ShiftPanel } from './shifts'
import { useZones } from './zones'
import { CounterPicker } from './counter-picker'
import { PikMark, RatioBar } from './art'
import { Tour, tourSeen } from './tour'
import { browserPath } from '../lib/site'
import { forgetSession, rememberSession } from '../lib/session-token'

type Tab = 'count' | 'workshop' | 'summary' | 'team' | 'profile'
type Bootstrap = { user: Member; counters: Counter[] } | JoinForm
type Notice = { text: string; tone: 'error' | 'info'; duplicate?: DuplicateItem }

function openTelegramOnce() {
  try {
    const last = Number(sessionStorage.getItem('pik-open-telegram') || 0)
    if (Date.now() - last < 2 * 60_000) return false
    sessionStorage.setItem('pik-open-telegram', String(Date.now()))
    return true
  } catch { return false }
}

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
  useEffect(() => { track('view', { tab }) }, [tab])
  const [summaryView, setSummaryView] = useState<ReportView>('menu')
  const [defectPeople, setDefectPeople] = useState<string[]>()
  const [summarySerialShift, setSummarySerialShift] = useState<string>()
  const [summaryDuplicate, setSummaryDuplicate] = useState<DuplicateItem>()
  const [summaryBatch, setSummaryBatch] = useState<{ id: string; number: number }>()
  const [recentDefect, setRecentDefect] = useState<{ counter: string; code: string }>()
  const [profileId, setProfileId] = useState('')
  const [profileRevision, setProfileRevision] = useState(0)
  const [joinRequests, setJoinRequests] = useState(0)
  const [profileBack, setProfileBack] = useState<Exclude<Tab, 'profile'>>('count')
  const [counter, setCounter] = useState('')
  const [states, setStates] = useState<Record<string, CountState>>({})
  const [rejected, setRejected] = useState<RejectedAction[]>([])
  const unacknowledged = rejected.filter(item => !item.acknowledged).length
  const [journal, setJournal] = useState(false)
  const [queueReady, setQueueReady] = useState(false)
  const writes = useRef(new Map<string,Promise<void>>())
  const [queue, setQueue] = useState<Queued[]>([])
  const [shift, setShift] = useState<ShiftState>()
  const [shiftError, setShiftError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [tour, setTour] = useState<'required' | 'again'>()
  const [amountFor, setAmountFor] = useState<string>()
  const [noteFor, setNoteFor] = useState<string>()
  const pressTimer = useRef<number>(undefined)
  const pressStart = useRef({ x: 0, y: 0 })
  const moved = (event: { clientX: number; clientY: number }) =>
    Math.hypot(event.clientX - pressStart.current.x, event.clientY - pressStart.current.y) > 12
  const longPressed = useRef(false)
  const [undoable, setUndoable] = useState<{ id: string; counter: string; until: number; extraUnitIds?: string[] }>()
  const [modal, setModal] = useState<'create' | 'countActions' | { edit: Counter } | { correction: CountEdit; counterId: string; kind: 'edit' | 'add' | 'fill' } | { item: string; batch: string; serial?: string } | { scan: string } | { closing: Batch } | { defectHistory: Counter }>()
  const [clock, setClock] = useState(() => Date.now())
  const zones = useZones()
  const launchData = useRef('')
  const connectAttempt = useRef(0)
  const networkRetries = useRef(0)
  const [offline, setOffline] = useState(false)
  const queueRef = useRef<Queued[]>([])
  const worker = useRef(false)
  const version = useRef(0)
  const shiftVersion = useRef(0)
  const user = boot?.user
  // Бейдж заявок на вкладке «Команда»: админ видит новые заявки, не открывая вкладку.
  const requestsAdmin = user?.role === 'admin' && user.active
  useEffect(() => {
    if (!requestsAdmin) return
    const load = () => { if (document.visibilityState !== 'hidden') void api<JoinRequest[]>('join-requests').then(list => setJoinRequests(list.length)).catch(() => {}) }
    load()
    const timer = window.setInterval(load, 30_000)
    return () => window.clearInterval(timer)
  }, [requestsAdmin])
  useEffect(() => { if (user?.active) startTelemetry({ role: user.role }) }, [user?.active, user?.role])
  const counters = boot?.user ? boot.counters : []
  // Позиция смены идёт за изделием: после тапа по счётчику другой позиции подтягиваем смену с новой позицией.
  const zoneFollow = useRef({ shiftZone: undefined as string | null | undefined, counters: new Map<string, string | null>() })
  zoneFollow.current.shiftZone = shift?.last && !shift.last.endedAt ? shift.last.zoneId ?? null : undefined
  zoneFollow.current.counters = new Map(counters.map(item => [item.id, item.zone_id ?? null]))
  const selected = counters.find(item => item.id === counter) ?? counters[0]
  const counterId = selected?.id
  const mayConfigure = manager(user?.role) || selected?.owner_id === user?.id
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
        try {
          const result = await api<{ name: string; token?: string }>('auth', 'POST', { initData })
          if (attempt !== connectAttempt.current) return
          rememberSession(result.token)
          setName(result.name)
          identityVerified = true
        } catch (error) {
          // Telegram не подтвердил данные запуска (например, приложение давно открыто). Если вход на этом устройстве
          // уже есть, работаем дальше; если нет — ответ bootstrap ниже покажет, как открыть «Пик» заново.
          if (!(error instanceof ApiError) || error.status !== 401) throw error
        }
      }
      const member = await refresh()
      networkRetries.current = 0
      setOffline(false)
      if (attempt === connectAttempt.current && member?.role === 'viewer') setTab('workshop')
    } catch (error) {
      if (attempt !== connectAttempt.current) return
      // Сервер не ответил (связь в цеху пропадает на секунды): сначала тихо пробуем ещё, а не пугаем «Откройте «Пик»».
      if (!(error instanceof ApiError) && networkRetries.current < 3) {
        networkRetries.current++
        window.setTimeout(() => { if (attempt === connectAttempt.current) void connectRef.current() }, 2000 * networkRetries.current)
        return
      }
      setOffline(!(error instanceof ApiError))
      if (error instanceof ApiError && error.status === 403 && !initData) setBrowserSignIn('access')
      if (error instanceof ApiError && error.status === 401) {
        setTelegramAppUrl(error.telegramAppUrl)
        if (!initData) {
          forgetSession()
          // Открыли не через бота (ссылка из чата, закладка, браузер): сразу уходим в Telegram, где вход проходит сам.
          // Раз в две минуты, чтобы не зациклиться, если Telegram вернёт сюда же без данных запуска.
          if (error.telegramAppUrl && !browser && openTelegramOnce()) {
            window.location.href = error.telegramAppUrl
            return
          }
          setBrowserSignIn('required')
          setFatal(error.telegramAppUrl ? 'Откройте «Пик» через Telegram: кнопка ниже.' : 'Войдите через Telegram под своим рабочим аккаунтом.')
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
  const connectRef = useRef(connect)
  connectRef.current = connect

  // Связь вернулась, а на экране ошибка связи — подключаемся сами, без «Повторить».
  useEffect(() => {
    if (!offline) return
    const retry = () => { networkRetries.current = 0; void connect() }
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [offline, connect])

  // Одна тема — светлая «Маркировка», независимо от темы Telegram.
  useEffect(() => { document.documentElement.dataset.theme = 'light' }, [])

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
    if (member?.role === 'viewer') setTab('workshop')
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
    // Keep an immediate backup until the asynchronous IndexedDB transaction commits.
    const backup = storeKey ? storeKey + entry.id : undefined
    try { if (backup) localStorage.setItem(backup, JSON.stringify(entry)) } catch {}
    const saving = saveAction(account, entry).then(() => {
      try { if (backup) localStorage.removeItem(backup) } catch {}
    })
    writes.current.set(entry.id,saving)
    void saving.catch(() => notify({ text:'Не удалось сохранить действие на устройстве.',tone:'error' }))
    queueRef.current = pending
    setQueue(pending)
  }, [account, storeKey])

  const drain = useCallback(async () => {
    if (!account || !queueReady || user?.role === 'viewer' || worker.current || !queueRef.current.length) return
    worker.current = true
    const failures: string[] = []
    let duplicate: DuplicateItem | undefined
    // Подряд идущие «+1» по одной партии уходят одним запросом. Если сервер такой пакет не принял — шлём по одному.
    let single = false
    const plainUnit = (item: Queued) => 'counter' in item && item.kind === 'unit' && !item.itemId && !item.report && !item.closure && !item.serial
    const stored = async (item: Queued) => {
      try { await writes.current.get(item.id); return true } catch {
        const saving = saveAction(account,item)
        writes.current.set(item.id,saving)
        try { await saving; return true } catch { return false }
      }
    }
    try {
      while (queueRef.current.length) {
        const [entry] = queueRef.current
        if (!await stored(entry)) break
        const group: Queued[] = [entry]
        if (!single && plainUnit(entry) && 'counter' in entry) {
          let ids = 1 + (entry.extraUnitIds?.length ?? 0)
          for (const next of queueRef.current.slice(1)) {
            if (!plainUnit(next) || !('counter' in next) || next.counter !== entry.counter || next.batchId !== entry.batchId ||
              next.modeVersion !== entry.modeVersion) break
            const size = 1 + (next.extraUnitIds?.length ?? 0)
            if (ids + size > 200 || !await stored(next)) break
            group.push(next); ids += size
          }
        }
        const sentAt = performance.now()
        let rejection: string | undefined
        const revision = 'counter' in entry ? version : shiftVersion
        revision.current++
        try {
          if ('counter' in entry) {
            const { counter: target, batchNumber: _batchNumber, extraUnitIds, ...action } = entry
            const ids = group.flatMap(item => 'counter' in item ? [item.id, ...(item.extraUnitIds ?? [])] : [])
            const endpoint = ids.length > 1 ? 'quick-add' : 'actions'
            const payload = ids.length > 1 ? {
              ids, batchId: action.batchId, tappedAt: action.tappedAt, modeVersion: action.modeVersion,
            } : action
            const state = await api<CountState & { defectCode?: string }>(`counters/${target}/${endpoint}`, 'POST', payload, 12000, true)
            if (state.defectCode) setRecentDefect({ counter: target, code: state.defectCode })
            setStates(current => ({ ...current, [target]: state }))
            const zone = zoneFollow.current.counters.get(target)
            // Сервер мог сам начать смену с этой штуки или перевести её на позицию счётчика — подтянуть смену.
            const known = zoneFollow.current.shiftZone
            if (entry.kind !== 'close' && (known === undefined || (zone && known !== zone))) {
              zoneFollow.current.shiftZone = zone ?? null
              void api<ShiftState>('shift').then(setShift).catch(() => {})
            }
            track('sync', { kind: entry.kind, units: ids.length, requests: 1, ms: Math.round(performance.now() - sentAt),
              waitedMs: Math.max(0, Date.now() - entry.tappedAt) })
          } else {
            setShift(await api<ShiftState>('shift/actions', 'POST', entry, 12000, true))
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
          if (group.length > 1) { single = true; continue }
          rejection = message(error)
          track('rejected', { kind: entry.kind, status: error.status, reason: rejection.slice(0, 80) })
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
            else if (member.role === 'viewer') setTab('workshop')
          }
        }
        let journaled = 0
        try { for (const item of group) { await completeAction(account,item,rejection); journaled++ } } catch {
          notify({ text:'Не удалось обновить журнал на устройстве. Действие осталось в очереди.',tone:'error' })
        }
        if (!journaled) break
        group.splice(journaled)
        if (rejection) {
          const reason = rejection
          failures.push(reason)
          const rejectedEntry = { entry,reason,acknowledged:false }
          setRejected(current=>[rejectedEntry,...current.filter(value=>value.entry.id!==entry.id)])
        }
        for (const item of group) {
          try { if (storeKey) localStorage.removeItem(storeKey + item.id) } catch {}
          writes.current.delete(item.id)
        }
        queueRef.current = queueRef.current.slice(group.length)
        setQueue(queueRef.current)
        setRetrying(false)
        single = false
      }
    } finally {
      worker.current = false
      if (failures.length) notify({
        duplicate,
        text: failures.length === 1 ? failures[0] : `Не сохранено действий: ${failures.length}. ${failures[0]}`, tone: 'error',
      })
    }
  }, [account, queueReady, refresh, storeKey, user?.role])

  useEffect(() => {
    void drain()
    const timer = window.setInterval(drain, 3000)
    window.addEventListener('online', drain)
    window.addEventListener('pagehide', drain)
    document.addEventListener('visibilitychange', drain)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', drain)
      window.removeEventListener('pagehide', drain)
      document.removeEventListener('visibilitychange', drain)
    }
  }, [drain])

  function openSerials(shiftId?: string) {
    setSummaryDuplicate(undefined)
    setSummaryBatch(undefined)
    setSummarySerialShift(shiftId)
    setSummaryView('serials')
    setTab('summary')
  }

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
          void refresh().then(member => { if (member?.role === 'viewer') setTab('workshop') })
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

  function markShift(kind: ShiftKind, expected: string | null, at?: number, zoneId?: string, lunch?: Lunch | null) {
    if (!queueReady || !user || !shift || projectShift(shift, queueRef.current, user).version !== expected) {
      notify({ text: 'Состояние смены изменилось. Повторите действие.', tone: 'error' })
      return
    }
    const tappedAt = Math.min(at ?? Date.now(), Date.now())
    shiftVersion.current++
    setClock(Date.now())
    setShiftError('')
    persist([...queueRef.current, { id: crypto.randomUUID(), kind, expected, tappedAt, ...(zoneId && { zoneId }), ...(lunch !== undefined && { lunch }) }])
    void drain()
  }

  async function moveShift(zoneId: string) {
    shiftVersion.current++
    try { setShift(await api<ShiftState>('shift/zone', 'POST', { zoneId })) }
    catch (error) { notify({ text: message(error), tone: 'error' }) }
  }

  async function extendShift(minutes: number) {
    shiftVersion.current++
    try {
      setShift(await api<ShiftState>('shift/extend', 'POST', { minutes }))
      notify({ text: minutes === 60 ? 'Смена продлена на час.' : `Смена продлена на ${minutes} мин.`, tone: 'info' })
    } catch (error) {
      notify({ text: message(error), tone: 'error' })
    }
  }

  // За компьютером: пробел — то же, что нажать плиту «+1» (если фокус не в поле и не открыто окно).
  useEffect(() => {
    if (tab !== 'count') return
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, select, textarea, button, a, [contenteditable="true"]') || document.querySelector('dialog[open]')) return
      const pad = document.querySelector<HTMLButtonElement>('.actions > .tap')
      if (!pad || pad.disabled) return
      event.preventDefault()
      pad.click()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tab])

  function selectCounter(id: string) {
    setCounter(id)
    try { if (storeKey) localStorage.setItem(storeKey + 'selected', id) } catch {}
  }

  // Серия нажатий: сколько подряд и за сколько — видно, где люди тапают десятками вместо «До нормы» или числа.
  const series = useRef<{ kind: string; count: number; first: number; last: number }>(undefined)
  function noteTap(kind: string, amount: number) {
    const now = Date.now(), run = series.current
    if (run && run.kind === kind && now - run.last < 4000) { run.count += amount; run.last = now; return }
    if (run && run.count > 1) track('tap_series', { kind: run.kind, count: run.count, seconds: Math.round((run.last - run.first) / 100) / 10 })
    series.current = { kind, count: amount, first: now, last: now }
  }
  function add(kind: Kind, batchId: string, itemId?: string, report?: PieceDefect, closure?: BatchClosure, serial?: string, amount = 1) {
    if (!queueReady || !counterId || !states[counterId] || !shift || !user || onBreak(projectShift(shift, queueRef.current, user))) return
    // Смена не начата — первое «+1» начинает её само: позиция берётся из изделия, иначе вчерашняя.
    const current = projectShift(shift, queueRef.current, user)
    if (current.last?.endedAt !== null) {
      if (kind !== 'unit') return
      const zone = [counters.find(item => item.id === counterId)?.zone_id, current.last?.zoneId]
        .find(candidate => candidate && zones?.some(item => item.id === candidate && !item.archived)) ?? undefined
      persist([...queueRef.current, { id: crypto.randomUUID(), kind: 'start', expected: current.version, tappedAt: Date.now() - 1, ...(zone && { zoneId: zone }) }])
      shiftVersion.current++
      track('auto_start', { zone: Boolean(zone) })
      notify({ text: 'Смена началась с первого нажатия.', tone: 'info' })
    }
    const view = projected(states[counterId], queueRef.current, counterId)
    const pendingClose = queueRef.current.some(entry => 'counter' in entry && entry.batchId === batchId && entry.kind === 'close')
    if (pendingClose || view.batch.id !== batchId) return
    if (kind === 'unit' && view.batch.target !== null && view.batch.good + view.batch.defects + amount > view.batch.target) return
    if (kind === 'defect' && (view.batch.lastItem !== itemId || view.batch.lastItemDefect)) {
      notify({ text: 'Последняя штука изменилась. Откройте подтверждение снова.', tone: 'error' })
      return
    }
    if (kind === 'close' && queueRef.current.some(entry => 'counter' in entry && entry.batchId === batchId)) return
    if (kind === 'unit' && view.batch.mode !== 'set' && view.scanReminder && !serial) {
      if (amount === 1) setModal({ scan: batchId })
      return
    }
    const tappedAt = Date.now()
    version.current++
    setClock(tappedAt)
    const actionId = crypto.randomUUID()
    const extraUnitIds = amount > 1 ? Array.from({ length: amount - 1 }, () => crypto.randomUUID()) : undefined
    persist([...queueRef.current, { id: actionId, counter: counterId, batchId, batchNumber:view.batch.number, kind, tappedAt, itemId, report, closure, serial, modeVersion: view.batch.modeVersion, extraUnitIds }])
    noteTap(kind, amount)
    if (kind === 'unit') {
      window.Telegram?.WebApp?.HapticFeedback?.impactOccurred('light')
      setUndoable({ id: actionId, counter: counterId, until: tappedAt + 5000, extraUnitIds })
    } else setUndoable(undefined)
    void drain()
  }

  // Пока есть неотправленные действия, Telegram переспросит перед закрытием приложения — действие не потеряется.
  useEffect(() => {
    const webApp = window.Telegram?.WebApp
    if (queue.length) webApp?.enableClosingConfirmation?.()
    else webApp?.disableClosingConfirmation?.()
  }, [queue.length])

  // Обучение — каждому при первом входе после обновления (в автотестах только по явной просьбе).
  useEffect(() => {
    if (!user) return
    const automated = navigator.webdriver && !(window as { __pikTour?: boolean }).__pikTour
    if (!automated && !tourSeen(user.id)) setTour('required')
  }, [user?.id])

  // «Отменить» живёт 5 секунд после тапа: неотправленный тап просто убирается из очереди, отправленный — отменяется на сервере.
  useEffect(() => {
    if (!undoable) return
    const timer = window.setTimeout(() => setUndoable(undefined), Math.max(0, undoable.until - Date.now()))
    return () => clearTimeout(timer)
  }, [undoable])

  async function undoTap() {
    const target = undoable
    setUndoable(undefined)
    if (!target) return
    version.current++
    try {
      // Если запрос в полёте, даём очереди закончить отправку.
      for (let wait = 0; wait < 40 && worker.current && queueRef.current.some(entry => entry.id === target.id); wait++) {
        await new Promise(resolve => setTimeout(resolve, 250))
      }

      const queued = queueRef.current.find(entry => entry.id === target.id)
      if (account && queued && !worker.current) {
        worker.current = true
        try {
          await writes.current.get(queued.id)?.catch(() => undefined)
          await completeAction(account, queued)
          try { if (storeKey) localStorage.removeItem(storeKey + queued.id) } catch {}
          writes.current.delete(queued.id)
          queueRef.current = queueRef.current.filter(entry => entry.id !== queued.id)
          setQueue(queueRef.current)
        } finally {
          worker.current = false
        }
        notify({ text: 'Тап отменён.', tone: 'info' })
        return
      }
      const endpoint = target.extraUnitIds ? 'quick-undo' : 'undo'
      const payload = target.extraUnitIds ? { ids: [target.id, ...target.extraUnitIds] } : { itemId: target.id }
      const state = await api<CountState>(`counters/${target.counter}/${endpoint}`, 'POST', payload)
      setStates(current => ({ ...current, [target.counter]: state }))
      notify({ text: 'Тап отменён.', tone: 'info' })
    } catch (error) { notify({ text: message(error), tone: 'error' }) }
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
  const shiftOpen = shiftView?.last?.endedAt === null
  const myZone = shiftView?.last?.endedAt === null ? zones?.find(item => item.id === shiftView.last!.zoneId) : undefined
  // «+1» доступен и без начатой смены — он её начнёт. Брак и закрытие партии — только в идущей смене.
  const countBlocked = !queueReady || !shiftView || paused
  const actionBlocked = countBlocked || !shiftOpen
  const requiresSerial = !sets && Boolean(view?.scanReminder)
  const canAdjust = user && user.role !== 'viewer'
  const canSeeWorkshop = Boolean(user && (user.role === 'viewer' || manager(user.role)))
  const canEdit = Boolean(user && (manager(user.role) ||
    (user.count_edit_until && Date.parse(user.count_edit_until) > clock)))

  function openProfile(id: string) {
    if (tab !== 'profile') setProfileBack(tab)
    setProfileId(id)
    setTab('profile')
  }

  function editCount(kind: 'edit' | 'add' | 'fill') {
    if (!selected || !batch) return
    setModal({ kind, counterId: selected.id, correction: { id: batch.id, counterId: selected.id, number: batch.number,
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
    {tour && user && <Tour role={user.role} user={user.id} required={tour === 'required'} onClose={() => setTour(undefined)} />}
    {loadTelegramSdk && <Script src="https://telegram.org/js/telegram-web-app.js" strategy="afterInteractive" onReady={() => {
      const readyData = telegramLaunchData()
      if (readyData && readyData !== launchData.current) void connect()
      else notifyTelegramReady(readyData)
    }} />}
    <header className="header">
      <div className="brand"><span className="brand-icon"><PikMark size={21} /></span><span>Пик</span></div>
      {user && !fatal && <button className="operator operator-profile" aria-label="Открыть мой профиль" onClick={() => openProfile(user.id)}>
        <HeaderAvatar name={user.name} /><span className="profile-label"><b>{user.name}</b><small>{user.job}</small></span>
      </button>}
    </header>
    {fatal || !boot ? <main className="entry card">
      <h1>{fatal ? offline ? 'Нет связи с сервером' : 'Откройте «Пик»' : 'Загрузка'}</h1>
      <p>{fatal || 'Подключаемся к счётчику.'}</p>
      {fatal && <>
        <div className="entry-actions">
          {/* Без данных запуска (ссылка из чата, закладка, браузер) надёжнее всего открыть «Пик» через бота:
              вход в браузере настроен не везде, и человек упирался в «войдите через Telegram». */}
          {telegramAppUrl && browserSignIn === 'required' ? <>
            <a className="primary" href={telegramAppUrl}>Открыть в Telegram</a>
            {!insideTelegram && <a href={browserPath}>Войти в браузере</a>}
          </> : <>
            {browserSignIn && !insideTelegram
              ? <a className="primary" href={browserPath + (browserSignIn === 'access' ? '?login=access' : '')}>Войти через Telegram</a>
              : <BrowserLink className="primary" pending={queue.length} />}
            {telegramAppUrl && <a href={telegramAppUrl} target="_blank" rel="noreferrer">Открыть в Telegram</a>}
          </>}
          <button className="secondary" onClick={() => { networkRetries.current = 0; void connect() }}>Повторить</button>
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
          {notice.duplicate && <button type="button" className="notice-duplicate" onClick={() => {
            setSummaryDuplicate(notice.duplicate)
            setSummaryBatch(undefined)
            setSummaryView(notice.duplicate?.defectCode ? 'defects' : 'items')
            setTab('summary')
            notify(undefined)
          }}>Открыть экземпляр</button>}</div><button aria-label="Закрыть сообщение" onClick={() => notify(undefined)}>×</button>
        </div>}
        {queue.length > 0 && <div className="pending" role="status">{retrying ? 'Ожидают связи' : 'Сохраняются'} · {queue.length}</div>}
        {tab === 'count' && unacknowledged > 0 &&
          <button className="link-button" onClick={() => setJournal(true)}>Несохранённые действия
            {unacknowledged > 0 && ` · ${unacknowledged}`}
          </button>}
        {tab === 'count' && <section>
          <h1 className="sr-only">Подсчёт</h1>
          {user.role !== 'viewer' && <RollCallPrompt call={shift?.rollCall} />}
          {user.role !== 'viewer' && <NudgePrompt nudge={shift?.nudge} />}
          {!tour && <HomeScreenHint />}
          <ShiftPanel state={shiftView} clock={clock}
            error={shiftError} pending={shiftPending} onMark={markShift} onExtend={extendShift} onMove={moveShift}
            suggestedZone={selected?.zone_id} />
          {selected ? <div className="counter-select">
            <CounterPicker counters={counters} selected={selected} zones={zones} myZone={myZone} onSelect={selectCounter} />
            {mayConfigure && <button className="icon-button" aria-label="Настройки счётчика" onClick={() => setModal({ edit: selected })}><Settings2 size={20} /></button>}
            {batch && <button className="count-actions-button" aria-label="Действия" onClick={() => setModal('countActions')}>
              <MoreHorizontal size={20} /><span>Действия</span>
            </button>}
          </div> : <div className="card empty"><h2>Пока нет счётчиков</h2><p>Создайте счётчик по штукам, комплектам или партиям.</p></div>}
          {batch && view && <><div className="count-card">
            <div className="batch-top"><span><Layers3 size={16} /> {target === null ? (sets ? 'Подсчёт комплектов' : 'Поштучный подсчёт') : `Партия №${batch.number}${batch.label ? ' · ' + batch.label : ''}`}</span><span className={'status ' + (full ? 'ready' : '')}>{full ? 'Норма набрана' : 'В работе'}</span></div>
            <div className="score"><strong key={target === null ? batch.good : total} className="score-value">{(target === null ? batch.good : total).toLocaleString('ru-RU')}</strong>{target !== null && <span>/ {target.toLocaleString('ru-RU')}</span>}</div>
            {target === null && <div className="score-label">{sets ? 'Годные комплекты' : 'Годные штуки'}</div>}
            {target !== null && <BatchTape good={batch.good} defects={batch.defects} target={target} />}
            {target !== null && <progress className={target <= TAPE_LIMIT ? 'sr-only' : undefined} value={Math.min(total, target)} max={target} aria-label="Готовность партии" />}
            {target === null && batch.defects > 0 && <RatioBar good={batch.good} defects={batch.defects} unit={sets ? 'компл.' : 'шт'} />}
            <div className="count-details"><span>{target === null ? 'Всего' : 'Годные'} <b>{target === null ? total : batch.good}</b></span><span className={batch.defects ? 'has-defects' : undefined}>Брак <b className="warning">{batch.defects}</b></span>
              {target !== null && !full && <span>Осталось <b>{(target - total).toLocaleString('ru-RU')}</b></span>}</div>
            <div className="last-addition">
              {lastAddition ? <span className="avatar" aria-hidden>{lastAddition.name.trim()[0]?.toUpperCase()}</span> : <UserRound size={17} />}
              {lastAddition ? <p>
                Последним: <b title={lastAddition.job || undefined}>{lastAddition.name}</b>, <time dateTime={lastAddition.at}>{new Date(lastAddition.at).toLocaleString('ru-RU',
                  new Date(lastAddition.at).toDateString() === new Date().toDateString()
                    ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
                    : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
              </p> : <p>Добавлений пока нет</p>}
            </div>
            {!paused && !full && target !== null && (batch.good > 0 || batch.defects > 0) &&
              <button className="close-partial" disabled={actionBlocked || pendingHere} onClick={() => requestClose(batch)}>
                <Layers3 size={16} /> Закрыть партию досрочно
              </button>}
            {view.shiftTotals && (!shift || view.shiftTotals.shiftId === currentShiftId) &&
              (view.shiftTotals.crew?.length ? <CrewTotals crew={view.shiftTotals.crew} mine={view.shiftTotals.mine ?? { good: 0, defects: 0 }}
                total={sets ? view.shiftTotals.sets : view.shiftTotals.pieces} closed={target !== null ? view.shiftTotals.closed : undefined}
                onOpen={() => openSerials(view.shiftTotals?.shiftId)} />
              : <TotalsRow title="За смену" onOpen={() => openSerials(view.shiftTotals?.shiftId)} counts={view.shiftTotals} sets={sets} byBatch={target !== null} />)}
            {sets && <div className="pallet-on-counter"><button type="button" className="close-partial" onClick={() => {
              setSummaryDuplicate(undefined); setSummaryBatch(undefined); setSummaryView('pallet-create'); setTab('summary')
            }}><Package size={17} aria-hidden /> {view.nextPalletNumber ? `Следующий палет №${view.nextPalletNumber}` : 'Палет'}</button>
              {view.pendingPalletSets !== undefined && <p className="pallet-on-counter-count">
                Сейчас в палете: <b>{view.pendingPalletSets.toLocaleString('ru-RU')} компл.</b>
              </p>}
            </div>}
          </div>
          <div className={target === null ? "time-grid single" : "time-grid"}>
            <Timer title="Тапы" icon={<Activity size={16} />} stamps={view.unit} clock={clock} breaks={breaks} paused={paused} />
            {target !== null && <Timer title="Партии" icon={<Clock3 size={16} />} stamps={view.close} clock={clock} breaks={breaks} paused={paused} />}
          </div></>}
          {recentDefect && recentDefect.counter === counterId && <div className="card recent-defect" aria-live="polite">
            <strong>Брак записан · {recentDefect.code}</strong>
            <button className="link-button" onClick={() => { setSummaryBatch(undefined); setDefectPeople(undefined); setSummaryView('defects'); setTab('summary') }}>Отчёт о браке</button>
          </div>}
          {selected && !batch && <div className="card empty">Загружаем счётчик…</div>}
          {!selected && <>
            <button className="link-button" onClick={() => setModal('create')}><Plus size={17} /> Новый счётчик</button>
            {insideTelegram && <BrowserLink className="link-button" pending={queue.length} />}
          </>}
        </section>}
        {tab === 'summary' && <SummaryPanel key={(summaryDuplicate?.defectCode ?? summaryDuplicate?.itemId ?? 'summary') + ':' + summaryView + ':' + (defectPeople ?? []).join()} initialDefectPeople={defectPeople} user={user} counters={counters} canAdjust={Boolean(canAdjust)} canEdit={canEdit} initialCounter={user.role === 'viewer' ? undefined : counterId} initialView={summaryView} initialSerialShift={summarySerialShift} latestShift={currentShiftId} initialBatch={summaryBatch} initialDuplicate={summaryDuplicate} onChanged={() => { version.current++; void refresh().catch(error => notify({ text: message(error), tone: 'error' })) }} onForbidden={setFatal} />}
        {tab === 'workshop' && canSeeWorkshop && <Workshop counters={counters} canMark={manager(user.role)} me={user.id} onOpenProfile={openProfile}
          settings={manager(user.role) ? <WorkshopSettings user={user} /> : undefined}
          onOpenPallets={user.role !== 'viewer' ? () => { setSummaryDuplicate(undefined); setSummaryBatch(undefined); setSummaryView('pallet-grey'); setTab('summary') } : undefined}
          onOpenDefects={people => { setSummaryDuplicate(undefined); setSummaryBatch(undefined); setDefectPeople(people); setSummaryView('defects'); setTab('summary') }} />}
        {tab === 'team' && manager(user.role) && <Team user={user} onOpenProfile={openProfile} onRequests={setJoinRequests} />}
        {tab === 'profile' && <>
          <Profile key={profileId + ':' + profileRevision} id={profileId} own={profileId === user.id} onBack={() => setTab(profileBack)} onTour={() => setTour('again')}
            actions={user.role === 'admin' && profileId !== user.id ? <EditMemberButton user={user} id={profileId} onSaved={() => setProfileRevision(value => value + 1)} /> : undefined}
            onJournal={() => setJournal(true)} rejected={unacknowledged} />
          {profileId === user.id && canSeeWorkshop && <WorkshopSubscription />}
          {insideTelegram && user.role === 'viewer' && <BrowserLink className="link-button" />}
        </>}
      </main>
      <div className="dock">
        {tab === 'count' && batch && !full && !paused && requiresSerial && <div className="scan-reminder">
          <Barcode size={20} /> Для добавления нужны последние 7 цифр
        </div>}
        {tab === 'count' && undoable && undoable.counter === counterId && <div className="undo-bar" aria-live="polite">
          <span>+{1 + (undoable.extraUnitIds?.length ?? 0)} учтено</span>
          <button className="undo-note" aria-label="Замечание к последнему изделию" onClick={() => { setNoteFor(undoable.id); setUndoable(undefined) }}>Замечание</button>
          <button aria-label="Отменить последний тап" onClick={() => void undoTap()}>Отменить</button>
        </div>}
        {tab === 'count' && batch && <div className="actions">
          <button className="defect-action" disabled={actionBlocked || !batch.lastItem || batch.lastItemDefect || pendingClose}
            onClick={() => batch.lastItem && setModal({ item: batch.lastItem, batch: batch.id, serial: batch.lastItemSerial ?? undefined })}><CircleAlert size={19} /> Брак</button>
          {paused
            ? <button className="primary tap" disabled>Обед · подсчёт на паузе</button>
            : full
            ? <button className="primary tap" disabled={actionBlocked || pendingHere} onClick={() => requestClose(batch)}><Layers3 size={24} />{pendingHere ? 'Сохраняем…' : 'Закрыть партию'}</button>
            : <button className={'primary tap' + (requiresSerial ? ' tap-serial' : '')} disabled={countBlocked || pendingClose}
              // Короткое нажатие — +1; долгое (полсекунды) — ввод точного количества.
              onPointerDown={event => {
                longPressed.current = false
                pressStart.current = { x: event.clientX, y: event.clientY }
                if (requiresSerial) return
                clearTimeout(pressTimer.current)
                pressTimer.current = window.setTimeout(() => {
                  longPressed.current = true
                  window.Telegram?.WebApp?.HapticFeedback?.impactOccurred('medium')
                  setAmountFor(batch.id)
                  track('long_press')
                }, 550)
              }}
              // Удержание отменяет только отпущенный палец или заметный сдвиг (прокрутка). Встроенный браузер Android
              // присылает pointercancel и pointerleave и при неподвижном долгом касании — по ним ввод количества не сбрасываем.
              onPointerUp={() => clearTimeout(pressTimer.current)}
              onPointerMove={event => { if (moved(event)) clearTimeout(pressTimer.current) }}
              onPointerCancel={event => { if (moved(event)) clearTimeout(pressTimer.current) }}
              onContextMenu={event => event.preventDefault()}
              onClick={() => { if (longPressed.current) { longPressed.current = false; return } add('unit', batch.id) }}>
              <span className="tap-main"><Plus size={26} />{sets ? '1 комплект' : '1 штука'}</span>
              {requiresSerial ? <small className="tap-hint">сканировать или ввести 7 цифр</small> : <small className="tap-hint">удерживайте — ввести количество</small>}
            </button>}
          {noteFor && <NoteDialog item={noteFor} onClose={() => setNoteFor(undefined)}
            before={async () => { for (let wait = 0; wait < 40 && queueRef.current.some(entry => entry.id === noteFor); wait++) await new Promise(resolve => setTimeout(resolve, 250)) }}
            onSaved={() => { setNoteFor(undefined); notify({ text: 'Замечание сохранено. Изделие осталось годным.', tone: 'info' }) }} />}
          {amountFor === batch.id && <AmountDialog unit={sets ? 'комплектов' : 'штук'} max={target !== null ? target - total : 200}
            onClose={() => setAmountFor(undefined)}
            onSave={amount => { setAmountFor(undefined); add('unit', batch.id, undefined, undefined, undefined, undefined, amount) }} />}
          {!requiresSerial && !full && !paused && <div className="quick-count" role="group" aria-label="Быстрый подсчёт">
            {/* Партия по норме — одной кнопкой: добить до нормы, дальше «Закрыть партию». Вместо 12 тапов и правки задним числом. */}
            {target !== null && target - total > 1 && <button className="secondary quick-fill"
              disabled={countBlocked || pendingClose || target - total > 200}
              onClick={() => { track('quick_fill', { units: target - total }); add('unit', batch.id, undefined, undefined, undefined, undefined, target - total) }}>До нормы · +{target - total}</button>}
            {([5, 10] as const).map(amount => <button key={amount} className="secondary"
              disabled={countBlocked || pendingClose || (target !== null && total + amount > target)}
              onClick={() => add('unit', batch.id, undefined, undefined, undefined, undefined, amount)}>+{amount}</button>)}
          </div>}
        </div>}
        <nav aria-label="Разделы">
          {user.role !== 'viewer' && <button aria-current={tab === 'count' ? 'page' : undefined} onClick={() => { setSummaryDuplicate(undefined); setTab('count') }}><span className="nav-icon"><ScanLine size={21} /></span>Подсчёт</button>}
          {canSeeWorkshop && <button aria-current={tab === 'workshop' ? 'page' : undefined} onClick={() => setTab('workshop')}><span className="nav-icon"><Factory size={21} /></span>Цех</button>}
          {!manager(user.role) && <button aria-current={tab === 'profile' && profileId === user.id ? 'page' : undefined} onClick={() => openProfile(user.id)}><span className="nav-icon"><ChartLine size={21} /></span>Моё</button>}
          <button aria-current={tab === 'summary' ? 'page' : undefined} onClick={() => { setSummaryDuplicate(undefined); setSummaryBatch(undefined); setDefectPeople(undefined); setSummaryView('menu'); setTab('summary'); void refresh().catch(error => setFatal(message(error))) }}><span className="nav-icon"><ListChecks size={21} /></span>Отчёты</button>
          {manager(user.role) && <button aria-current={tab === 'team' ? 'page' : undefined} onClick={() => setTab('team')}
            title={joinRequests ? `Заявок: ${joinRequests}` : undefined}>
            <span className="nav-icon"><UsersRound size={21} />{joinRequests > 0 && <i className="nav-badge" aria-hidden>{joinRequests}</i>}</span>Команда</button>}
        </nav>
      </div>
      <BackSwipe />
    </>}
    {journal && account && <ActionJournal entries={rejected} counters={counters}
      onClose={()=>setJournal(false)} onCounter={id=>{
        selectCounter(id)
        setTab(user?.role==='viewer'?'workshop':'count')
        setJournal(false)
      }} onAcknowledge={entry=>void acknowledgeAction(account,entry)
        .then(()=>setRejected(current=>current.map(item=>item.entry.id===entry.entry.id?{...item,acknowledged:true}:item)))
        .catch(()=>notify({text:'Не удалось обновить журнал.',tone:'error'}))} />}
    {modal === 'countActions' && selected && batch && <Dialog title="Действия" onClose={() => setModal(undefined)}>
      <div className="count-menu">
        {!requiresSerial && !full && !paused && <button className="link-button" disabled={countBlocked || pendingClose}
          onClick={() => setModal({ scan: batch.id })}><Barcode size={17} /> Добавить с 7 цифрами</button>}
        <button className="link-button" disabled={pendingHere} onClick={() => editCount('edit')}>
          <Pencil size={17} /> {target === null || !canEdit ? 'Исправить подсчёт' : 'Редактировать партию'}
        </button>
        {!requiresSerial && <button className="link-button" disabled={pendingHere} onClick={() => editCount('add')}>
          <Plus size={17} /> Добавить подсчитанное
        </button>}
        <button className="link-button" disabled={pendingHere} onClick={() => setModal({ defectHistory: selected })}>
          <CircleAlert size={17} /> Брак из сохранённых пиков
        </button>
        {batch.mode === 'batch' && !requiresSerial && <button className="link-button" disabled={pendingHere || shiftPending} onClick={() => editCount('fill')}>
          <Layers3 size={17} /> Массовый ввод партий
        </button>}
        <button className="link-button" onClick={() => {
          setModal(undefined); setSummaryBatch(undefined); setSummaryView('corrections'); setTab('summary')
        }}><Clock3 size={17} /> История правок</button>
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
    {correction?.kind === 'fill' && <BatchFillEditor counter={correction.counterId} edit={correction.correction}
      paused={paused} onClose={() => setModal(undefined)} onSaved={(state, closed) => {
        version.current++
        setStates(current => ({ ...current, [correction.counterId]: state }))
        setModal(undefined)
        notify({ text: closed ? `Закрыто партий · ${closed}` : 'Партия заполнена до нормы', tone: 'info' })
      }} />}
    {correction && correction.kind !== 'fill' && <CorrectionEditor edit={correction.correction} advanced={canEdit} mayConfigureScan={mayConfigure}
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
    {typeof modal === 'object' && 'item' in modal && counterId && <DefectEditor counter={counterId} sets={sets} serial={modal.serial}
      onClose={() => setModal(undefined)} onSave={(report, serial) => {
        add('defect', modal.batch, modal.item, report, undefined, serial)
        setModal(undefined)
      }} />}
  </div>
}

/** Общий счётчик: за смену по каждому, кто в нём считал, и всего — маленькой таблицей. */
function CrewTotals({ crew, mine, total, closed, onOpen }: {
  crew: { name: string; good: number; defects: number }[]; mine: { good: number; defects: number }; total: { good: number; defects: number }; closed?: number; onOpen: () => void
}) {
  const n = (value: number) => value.toLocaleString('ru-RU')
  return <div className="crew-totals">
    <table>
      <thead><tr><th scope="col"><button className="shift-total-link" type="button" onClick={onOpen} aria-label="Серийники · За смену">
        <span className="shift-total-title">За смену</span><ChevronRight size={16} aria-hidden /></button></th>
        <th scope="col">Годные</th><th scope="col">Брак</th></tr></thead>
      <tbody>
        <tr><th scope="row">Вы</th><td>{n(mine.good)}</td><td className="crew-defects">{n(mine.defects)}</td></tr>
        {crew.map(person => <tr key={person.name}><th scope="row">{person.name}</th><td>{n(person.good)}</td><td className="crew-defects">{n(person.defects)}</td></tr>)}
        <tr className="crew-total"><th scope="row">Всего</th><td>{n(total.good)}</td><td className="crew-defects">{n(total.defects)}</td></tr>
      </tbody>
    </table>
    {closed !== undefined && <p className="crew-closed">Закрыто партий <b>{n(closed)}</b></p>}
  </div>
}

function TotalsRow({ title, counts, sets, byBatch, onOpen }: { title: string; counts: CounterTotals; sets: boolean; byBatch: boolean; onOpen: () => void }) {
  const hasPieces = counts.pieces.good !== 0 || counts.pieces.defects !== 0
  const hasSets = counts.sets.good !== 0 || counts.sets.defects !== 0
  const rows = [
    { key: 'pieces', label: 'Штуки', totals: counts.pieces, show: hasPieces || (!hasSets && !sets) },
    { key: 'sets', label: 'Комплекты', totals: counts.sets, show: hasSets || (!hasPieces && sets) },
  ]
  const showUnits = (hasPieces && hasSets) || (sets ? hasPieces : hasSets)
  return <div className="shift-total" role="group" aria-label={title}>
    <button className="shift-total-link" aria-label={`${sets ? 'Комплекты' : 'Серийники'} · ${title}`} onClick={onOpen} type="button">
      <span className="shift-total-title">{title}</span><ChevronRight size={16} aria-hidden />
    </button>
    <div className="shift-total-values">{rows.filter(row => row.show).map(({ key, label, totals }) =>
      <div className="shift-total-row" key={key}>
        {showUnits && <span className="shift-total-unit">{label}</span>}
        <span>Годные <b>{totals.good.toLocaleString('ru-RU')}</b></span>
        <span className={totals.defects ? 'has-defects' : undefined}>Брак <b className="shift-total-defects">{totals.defects.toLocaleString('ru-RU')}</b></span>
      </div>
    )}
      {(byBatch || counts.closed > 0) && <div className="shift-total-row">
        <span>Закрыто партий <b>{(counts.closed ?? 0).toLocaleString('ru-RU')}</b></span>
      </div>}
    </div>
  </div>
}

/** Партии до этой длины показываем лентой: одна клетка — одно изделие, видно, сколько осталось до нормы. */
const TAPE_LIMIT = 40

function BatchTape({ good, defects, target }: { good: number; defects: number; target: number }) {
  if (target > TAPE_LIMIT) return null
  const next = good + defects
  return <div className="batch-tape" aria-hidden="true" style={{ '--cells': target } as React.CSSProperties}>
    {Array.from({ length: target }, (_, index) => <i key={index}
      className={index < good ? 'good' : index < next ? 'defect' : index === next ? 'next' : undefined} />)}
  </div>
}

function Timer({ title, icon, stamps, clock, breaks, paused }: {
  title: string; icon: React.ReactNode; stamps: string[]; clock: number; breaks: ShiftBreak[]; paused: boolean
}) {
  const last = Date.parse(stamps[0])
  return <div className="timer card">
    <div>{icon}{title}{paused && <small className="timer-pause">На паузе</small>}</div>
    <strong>{duration(workingElapsed(last, clock, breaks))}</strong>
    <small className="timer-caption">с последнего</small>
    <small>Между: {duration(workingElapsed(Date.parse(stamps[1]), last, breaks), true)}</small>
  </div>
}

/** Долгое нажатие на «+1»: точное количество за один раз (до 200 или до конца партии). */
function AmountDialog({ unit, max, onClose, onSave }: { unit: string; max: number; onClose: () => void; onSave: (amount: number) => void }) {
  const limit = Math.max(1, Math.min(200, max))
  const [value, setValue] = useState('')
  const amount = Number(value)
  const valid = Number.isInteger(amount) && amount >= 1 && amount <= limit
  return <Dialog title={`Сколько ${unit}?`} onClose={onClose}>
    <form className="form" onSubmit={event => { event.preventDefault(); if (valid) onSave(amount) }}>
      <label>Количество<input type="number" inputMode="numeric" min={1} max={limit} autoFocus value={value}
        onChange={event => setValue(event.target.value)} placeholder={`от 1 до ${limit}`} /></label>
      <div className="amount-chips">{[2, 3, 5, 10, 20].filter(item => item <= limit).map(item =>
        <button type="button" key={item} className="secondary" onClick={() => onSave(item)}>+{item}</button>)}</div>
      {value && !valid && <p className="form-error" role="alert">{`Введите число от 1 до ${limit}.`}</p>}
      <button className="primary" disabled={!valid}>Добавить {valid ? amount : ''}</button>
    </form>
  </Dialog>
}

/** Фото из Telegram, если мини-приложение его передало; иначе — первая буква имени. */
function HeaderAvatar({ name }: { name: string }) {
  const [photo, setPhoto] = useState<string>()
  useEffect(() => {
    const url = window.Telegram?.WebApp?.initDataUnsafe?.user?.photo_url
    if (url && /^https:\/\//.test(url)) setPhoto(url)
  }, [])
  return <span className={'header-avatar' + (photo ? ' photo' : '')} aria-hidden>
    {photo ? <img src={photo} alt="" referrerPolicy="no-referrer" onError={() => setPhoto(undefined)} /> : name.trim()[0]?.toUpperCase()}
  </span>
}
