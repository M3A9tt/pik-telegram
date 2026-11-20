import type { Action, CountState, Member, ShiftAction, ShiftBreak, ShiftState } from './types'

declare global {
  interface Window {
    TelegramWebviewProxy?: { postEvent: (event: string, data: string) => void }
    Telegram?: { WebApp?: {
      initData: string
      platform?: string
      ready: () => void
      expand: () => void
      HapticFeedback?: { impactOccurred: (style: 'soft' | 'light') => void }
    } }
  }
}

export function telegramLaunchData() {
  const webApp = window.Telegram?.WebApp
  if (webApp?.initData) return webApp.initData

  // Telegram delivers the signed payload in the launch fragment. The server still verifies it.
  return telegramLaunchParams().get('tgWebAppData') ?? ''
}

function telegramLaunchParams() {
  const hash = window.location.hash.slice(1)
  const queryStart = hash.indexOf('?')
  return new URLSearchParams(queryStart < 0 ? hash : hash.slice(queryStart + 1))
}

export function isTelegramAndroid() {
  const platform = window.Telegram?.WebApp?.platform || telegramLaunchParams().get('tgWebAppPlatform')
  return platform === 'android' || (/Android/i.test(navigator.userAgent) &&
    Boolean(window.TelegramWebviewProxy || /Telegram-Android/i.test(navigator.userAgent)))
}

export function notifyTelegramReady(initData: string) {
  try {
    const webApp = window.Telegram?.WebApp
    if (webApp) {
      webApp.ready()
      webApp.expand()
    } else if (initData) {
      window.TelegramWebviewProxy?.postEvent('web_app_ready', JSON.stringify(''))
    }
  } catch { /* Native interface signals are optional for sign-in. */ }
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function api<T>(path: string, method = 'GET', data?: unknown, timeout = 12000): Promise<T> {
  const result = await fetch('/api/' + path, {
    method, cache: 'no-store', signal: AbortSignal.timeout(timeout),
    ...(data !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  })
  const payload = await result.json()
  if (!result.ok) throw new ApiError(result.status, payload.error || 'Не удалось сохранить действие.')
  return payload
}

type CounterEntry = Action & { counter: string; batchNumber?: number }
export type Queued = CounterEntry | ShiftAction

export function onBreak(state: ShiftState | undefined) {
  return state?.last?.endedAt === null && state.last.breaks.some(period => period.endedAt === null)
}

export function projectShift(base: ShiftState, queue: Queued[], member: Member): ShiftState {
  let state = base
  for (const event of queue) {
    if ('counter' in event || state.version !== event.expected) continue
    const at = new Date(event.tappedAt).toISOString()
    const shift = state.last
    if (event.kind === 'start') {
      state = { version: event.id, last: { id: event.id, name: member.name, job: member.job, startedAt: at, endedAt: null, breaks: [] } }
    } else if (shift?.endedAt === null) {
      const breaks = event.kind === 'pause' ? [...shift.breaks, { id: event.id, startedAt: at, endedAt: null }] :
        shift.breaks.map(item => item.endedAt === null ? { ...item, endedAt: at } : item)
      state = { version: event.id, last: { ...shift, breaks, endedAt: event.kind === 'end' ? at : null } }
    }
  }
  return state
}

export function projected(base: CountState, queue: Queued[], counter: string) {
  const state = { ...base, batch: { ...base.batch }, unit: [...base.unit], close: [...base.close] }
  for (const event of queue) {
    if (!('counter' in event) || event.counter !== counter || event.batchId !== state.batch.id || (event.modeVersion ?? 0) !== state.batch.modeVersion) continue
    if (event.kind === 'unit') {
      state.batch.good++
      state.batch.lastItem = event.id
      state.batch.lastItemDefect = false
      state.batch.lastItemSerial = event.serial ?? null
      state.unit = [new Date(event.tappedAt).toISOString(), ...state.unit].slice(0, 2)
    }
    if (event.kind === 'defect' && state.batch.good > 0) {
      state.batch.good--
      state.batch.defects++
      if (state.batch.lastItem === event.itemId) state.batch.lastItemDefect = true
    }
  }
  return state
}

export function message(error: unknown) {
  return error instanceof ApiError ? error.message : 'Нет связи. Попробуйте ещё раз.'
}

export function timerBreaks(saved: ShiftBreak[], current: ShiftBreak[], pending: boolean) {
  const merged = new Map(saved.map(period => [period.id, period]))
  for (const period of current) {
    const previous = merged.get(period.id)
    if (pending || !previous || previous.endedAt === null) merged.set(period.id, period)
  }
  return [...merged.values()]
}

export function workingElapsed(from: number, to: number, breaks: ShiftBreak[]) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return NaN
  const resting = breaks.reduce((sum, period) => {
    const start = Math.max(from, Date.parse(period.startedAt))
    const end = Math.min(to, period.endedAt === null ? to : Date.parse(period.endedAt))
    return sum + Math.max(0, end - start)
  }, 0)
  return Math.max(0, to - from - resting)
}

export function duration(ms: number, precise = false) {
  if (!Number.isFinite(ms)) return '—'
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) {
    const value = precise ? Math.floor(Math.max(0, ms) / 100) / 10 : seconds
    return `${value.toLocaleString('ru-RU')} с`
  }
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} мин ${seconds % 60} с`
  return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`
}
