'use client'

/**
 * Телеметрия интерфейса. Пишет только действия: что нажали, какой экран, сколько ждали ответа, где ошибка.
 * Никаких введённых текстов, комментариев и номеров — только подписи кнопок и технические числа.
 * События копятся в памяти и уходят пачкой раз в 15 секунд и при сворачивании.
 */
import { sessionHeaders } from './session-token'

type Event = { name: string; props: Record<string, unknown>; at: number }

const buffer: Event[] = []
let session = ''
let started = false
let visibleSince = 0

const clean = (text: string | null | undefined, limit = 48) => (text ?? '').replace(/\s+/g, ' ').trim()
  // Числа в подписях («Все свободные · 14») ничего не говорят о поведении, а порождают тысячи разных меток.
  .replace(/\d+/g, '#').slice(0, limit)

export function track(name: string, props: Record<string, unknown> = {}) {
  if (typeof window === 'undefined') return
  buffer.push({ name, props, at: Date.now() })
  if (buffer.length > 300) buffer.splice(0, buffer.length - 300)
}

function flush(leaving = false) {
  if (!buffer.length) return
  const events = buffer.splice(0, 50)
  void fetch('/api/telemetry', {
    method: 'POST', keepalive: leaving, cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...sessionHeaders() }, body: JSON.stringify({ session, events }),
  }).catch(() => {})
  if (buffer.length && !leaving) setTimeout(() => flush(), 1000)
}

/** Где на экране нажали: ближайший подписанный блок или заголовок. */
function place(element: Element) {
  const region = element.closest('[aria-label], section, dialog, details')
  return clean(region?.getAttribute('aria-label') ?? region?.querySelector('h1, h2, h3, summary')?.textContent, 40)
}

export function startTelemetry(context: Record<string, unknown>) {
  if (started || typeof window === 'undefined') return
  started = true
  session = crypto.randomUUID()
  visibleSince = performance.now()
  track('open', { ...context, width: window.innerWidth, height: window.innerHeight,
    platform: (window as { Telegram?: { WebApp?: { platform?: string } } }).Telegram?.WebApp?.platform ?? 'web' })

  document.addEventListener('click', event => {
    const target = (event.target as Element | null)?.closest('button, a, summary, [role="tab"], input[type="checkbox"]')
    if (!target) return
    const label = clean(target.getAttribute('aria-label') || target.textContent || (target as HTMLInputElement).name)
    track('click', { label, place: place(target), disabled: (target as HTMLButtonElement).disabled || undefined })
  }, { capture: true })

  window.addEventListener('error', event => track('error', { message: clean(event.message, 160) }))
  window.addEventListener('unhandledrejection', event => track('error', { message: clean(String(event.reason?.message ?? event.reason), 160) }))
  window.addEventListener('online', () => track('network', { online: true }))
  window.addEventListener('offline', () => track('network', { online: false }))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      track('hide', { seconds: Math.round((performance.now() - visibleSince) / 1000) })
      flush(true)
    } else {
      visibleSince = performance.now()
      track('show')
    }
  })
  setInterval(() => flush(), 15_000)
}

/** Медленные и неудачные запросы: путь без идентификаторов, статус и время. */
export function trackRequest(path: string, method: string, status: number, ms: number) {
  if (path === 'telemetry') return
  const route = path.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id').replace(/\/\d+(?=\/|$)/g, '/:n')
  if (status >= 400 || ms > 1500) track('request', { route, method, status, ms: Math.round(ms) })
}
