'use client'

import { useCallback, useEffect, useState } from 'react'
import { Smartphone } from 'lucide-react'
import { telegramPhoneApp, type HomeScreenStatus } from '../lib/client'

/** Есть ли значок «Пика» на главном экране телефона. Без Telegram 8.0 на телефоне — 'unsupported'. */
export function useHomeScreen() {
  const [status, setStatus] = useState<HomeScreenStatus>('unsupported')

  useEffect(() => {
    let stopped = false
    let tries = 0
    let webApp: ReturnType<typeof telegramPhoneApp>
    const added = () => setStatus('added')
    // Скрипт Telegram грузится после страницы: ждём его до 10 секунд.
    const timer = window.setInterval(() => {
      webApp = telegramPhoneApp()
      if (!webApp && ++tries < 20 && !window.Telegram?.WebApp?.platform) return
      clearInterval(timer)
      if (!webApp?.checkHomeScreenStatus) return
      webApp.onEvent?.('homeScreenAdded', added)
      try { webApp.checkHomeScreenStatus(next => { if (!stopped) setStatus(next) }) } catch { /* остаётся 'unsupported' */ }
    }, 500)
    return () => {
      stopped = true
      clearInterval(timer)
      webApp?.offEvent?.('homeScreenAdded', added)
    }
  }, [])

  const add = useCallback(() => {
    try { telegramPhoneApp()?.addToHomeScreen?.() } catch { /* Telegram сам покажет, если не получилось */ }
  }, [])

  return { status, add }
}

const hintKey = 'pik-home-hint:v1'

/** Одна подсказка на экране подсчёта: добавить значок, чтобы открывать «Пик» в одно касание, без чатов. */
export function HomeScreenHint() {
  const { status, add } = useHomeScreen()
  const [dismissed, setDismissed] = useState(true)
  useEffect(() => { try { setDismissed(localStorage.getItem(hintKey) === '1') } catch { setDismissed(false) } }, [])
  if (status !== 'missed' || dismissed) return null
  const hide = () => {
    setDismissed(true)
    try { localStorage.setItem(hintKey, '1') } catch { /* подсказка просто вернётся в следующий раз */ }
  }
  return <div className="card home-hint" role="status">
    <Smartphone size={22} aria-hidden />
    <p><b>Значок «Пика» на телефон</b><span>Открывайте «Пик» в одно касание, без поиска чата.</span></p>
    <div className="home-hint-actions">
      <button type="button" className="primary" onClick={() => { add(); hide() }}>Добавить значок</button>
      <button type="button" className="secondary" onClick={hide}>Не сейчас</button>
    </div>
  </div>
}

/** Строка в «Моём профиле»: добавить значок или показать, что он уже есть. */
export function HomeScreenRow() {
  const { status, add } = useHomeScreen()
  if (status === 'unsupported') return null
  if (status === 'added') return <div className="profile-row">
    <b>Значок на главном экране</b><span className="profile-ok">добавлен</span>
  </div>
  return <button type="button" className="profile-row" onClick={add}>
    <b>Добавить значок на главный экран</b><Smartphone size={18} aria-hidden />
  </button>
}
