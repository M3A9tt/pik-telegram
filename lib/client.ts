import type { Action, CountState, DuplicateItem, Member, ShiftAction, ShiftBreak, ShiftState } from './types'

export type HomeScreenStatus = 'unsupported' | 'unknown' | 'added' | 'missed'

declare global {
  interface Window {
    TelegramWebviewProxy?: { postEvent: (event: string, data: string) => void }
    Telegram?: { WebApp?: {
      initData: string
      initDataUnsafe?: { user?: { id?: number; first_name?: string; photo_url?: string } }
      colorScheme?: 'light' | 'dark'
      disableVerticalSwipes?: () => void
      addToHomeScreen?: () => void
      checkHomeScreenStatus?: (callback: (status: HomeScreenStatus) => void) => void
      onEvent?: (event: string, handler: () => void) => void
      offEvent?: (event: string, handler: () => void) => void
      ready: () => void
      expand: () => void
      platform?: string
      isFullscreen?: boolean
      isVersionAtLeast?: (version: string) => boolean
      requestFullscreen?: () => void
      exitFullscreen?: () => void
      openLink?: (url: string, options?: { try_instant_view?: boolean }) => void
      enableClosingConfirmation?: () => void
      disableClosingConfirmation?: () => void
      BackButton?: { show: () => void; hide: () => void; onClick: (handler: () => void) => void }
      HapticFeedback?: { impactOccurred: (style: 'soft' | 'light' | 'medium') => void; notificationOccurred?: (type: 'success' | 'error' | 'warning') => void }
    } }
  }
}

import { trackRequest } from './telemetry'
import { sessionHeaders } from './session-token'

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

export function notifyTelegramReady(initData: string) {
  try {
    const webApp = window.Telegram?.WebApp
    if (webApp) {
      webApp.ready()
      webApp.expand()
      keepOpenOnSwipe(webApp)
      startFullscreen()
    } else if (initData) {
      window.TelegramWebviewProxy?.postEvent('web_app_ready', JSON.stringify(''))
    }
  } catch { /* Native interface signals are optional for sign-in. */ }
}

type TelegramWebApp = NonNullable<NonNullable<Window['Telegram']>['WebApp']>

/** Телефон с Telegram, который умеет Mini Apps 2.0 (полный экран, значок на главном экране). */
export function telegramPhoneApp(webApp = window.Telegram?.WebApp) {
  const phone = webApp?.platform === 'android' || webApp?.platform === 'ios'
  return phone && webApp?.isVersionAtLeast?.('8.0') ? webApp : undefined
}

/** На телефоне случайный свайп вниз при прокрутке больше не сворачивает «Пик». */
function keepOpenOnSwipe(webApp: TelegramWebApp) {
  try { telegramPhoneApp(webApp)?.disableVerticalSwipes?.() } catch { /* необязательно */ }
}

// Полноэкранный режим Telegram (Bot API 8.0+). На компьютере и на телефоне «Пик» сразу разворачивается
// во весь экран (на телефоне пропадает шапка Telegram), пока человек сам не выключит это в профиле.
const fullscreenPlatforms = new Set(['tdesktop', 'macos', 'weba', 'webk', 'web', 'unigram', 'android', 'ios'])
const fullscreenKey = 'pik-fullscreen'

export function fullscreenSupported() {
  const webApp = window.Telegram?.WebApp
  return Boolean(webApp?.requestFullscreen && webApp.isVersionAtLeast?.('8.0'))
}

export function fullscreenPreferred() {
  const saved = localStorage.getItem(fullscreenKey)
  if (saved) return saved === 'on'
  return fullscreenPlatforms.has(window.Telegram?.WebApp?.platform ?? '')
}

export function setFullscreen(on: boolean) {
  const webApp = window.Telegram?.WebApp
  if (!webApp || !fullscreenSupported()) return
  localStorage.setItem(fullscreenKey, on ? 'on' : 'off')
  try {
    if (on && !webApp.isFullscreen) webApp.requestFullscreen?.()
    if (!on && webApp.isFullscreen) webApp.exitFullscreen?.()
  } catch { /* Старый Telegram просто останется в обычном окне. */ }
}

function startFullscreen() {
  if (!fullscreenSupported() || !fullscreenPreferred()) return
  const webApp = window.Telegram!.WebApp!
  const request = () => { try { if (!webApp.isFullscreen && fullscreenPreferred()) webApp.requestFullscreen?.() } catch { /* необязательно */ } }
  request()
  // Если Telegram ждёт действия человека, развернёмся по первому нажатию.
  window.addEventListener('pointerdown', request, { once: true })
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public telegramAppUrl?: string, public duplicate?: DuplicateItem) { super(message) }
}

export async function api<T>(path: string, method = 'GET', data?: unknown, timeout = 12000, keepalive = false): Promise<T> {
  const began = performance.now()
  let result: Response
  try {
    result = await fetch('/api/' + path, {
      method, cache: 'no-store', keepalive, signal: AbortSignal.timeout(timeout),
      headers: { ...sessionHeaders(), ...((data !== undefined || method !== 'GET') && { 'Content-Type': 'application/json' }) },
      // Изменения всегда уходят как JSON, даже без данных: сервер принимает только такие (защита от подделки запросов).
      ...((data !== undefined || method !== 'GET') && { body: JSON.stringify(data ?? {}) }),
    })
  } catch (error) {
    trackRequest(path, method, 0, performance.now() - began)
    throw error
  }
  trackRequest(path, method, result.status, performance.now() - began)
  const payload = await result.json()
  if (!result.ok) throw new ApiError(result.status, payload.error || 'Не удалось сохранить действие.', payload.telegramAppUrl, payload.duplicate)
  return payload
}

type CounterEntry = Action & { counter: string; batchNumber?: number; extraUnitIds?: string[] }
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
      state = { ...state, version: event.id, last: { id: event.id, name: member.name, job: member.job, startedAt: at, endedAt: null, breaks: [], zoneId: event.zoneId ?? null } }
    } else if (shift?.endedAt === null) {
      const breaks = event.kind === 'pause' ? [...shift.breaks, { id: event.id, startedAt: at, endedAt: null }] :
        event.kind === 'end' && event.lunch !== undefined ? (event.lunch ? [{ id: event.id, startedAt: new Date(event.lunch.from).toISOString(),
          endedAt: new Date(event.lunch.to).toISOString() }] : []) :
        shift.breaks.map(item => item.endedAt === null ? { ...item, endedAt: at } : item)
      state = { ...state, version: event.id, last: { ...shift, breaks, endedAt: event.kind === 'end' ? at : null, autoClosed: false } }
    }
  }
  return state
}

export function projected(base: CountState, queue: Queued[], counter: string) {
  const state = { ...base, batch: { ...base.batch }, unit: [...base.unit], close: [...base.close] }
  for (const event of queue) {
    if (!('counter' in event) || event.counter !== counter || event.batchId !== state.batch.id || (event.modeVersion ?? 0) !== state.batch.modeVersion) continue
    if (event.kind === 'unit') {
      const units = 1 + (event.extraUnitIds?.length ?? 0)
      state.batch.good += units
      state.batch.lastItem = event.extraUnitIds?.at(-1) ?? event.id
      state.batch.lastItemDefect = false
      state.batch.lastItemSerial = event.serial ?? null
      state.unit = [...Array(Math.min(units, 2)).fill(new Date(event.tappedAt).toISOString()), ...state.unit].slice(0, 2)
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

/** Москва без перехода на летнее время: UTC+3. */
const moscowOffset = 3 * 3_600_000
export function moscowDay(at: number) { return new Date(at + moscowOffset).toISOString().slice(0, 10) }
export function moscowMinutes(at: number) { const date = new Date(at + moscowOffset); return date.getUTCHours() * 60 + date.getUTCMinutes() }
export function moscowWeekday(at: number) { return new Date(at + moscowOffset).getUTCDay() }
export function clockMinutes(value: string) { const [hours, minutes] = value.split(':').map(Number); return hours * 60 + minutes }
export function moscowAt(day: string, clock: string) { return Date.parse(`${day}T${clock}:00+03:00`) }
