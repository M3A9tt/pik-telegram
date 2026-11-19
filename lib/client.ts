import type { Action, CountState, Member, ShiftAction, ShiftState } from './types'

declare global {
  interface Window {
    Telegram?: { WebApp?: {
      initData: string
      ready: () => void
      expand: () => void
      HapticFeedback?: { impactOccurred: (style: 'soft' | 'light') => void }
    } }
  }
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function api<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const result = await fetch('/api/' + path, {
    method, cache: 'no-store', signal: AbortSignal.timeout(12000),
    ...(data !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  })
  const payload = await result.json()
  if (!result.ok) throw new ApiError(result.status, payload.error || 'Не удалось сохранить действие.')
  return payload
}

type CounterEntry = Action & { counter: string }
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
