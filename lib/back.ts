'use client'

import { useEffect, useRef } from 'react'

// «Назад» одной кнопкой на всё приложение: кнопка Telegram в шапке, системный «назад» Android и свайп от левого края
// ведут туда же, куда ссылка «← Назад» на экране. Уровень нужен, потому что React монтирует вложенный экран раньше
// родителя: окно (3) закрывается раньше шага внутри экрана (2), а тот — раньше выхода из раздела (1).
type Entry = { level: number; run: () => void }
const entries: Entry[] = []
let listening = false

function top() {
  return entries.reduce<Entry | undefined>((best, entry) => !best || entry.level >= best.level ? entry : best, undefined)
}

export function canGoBack() {
  return entries.length > 0
}

export function goBack() {
  const entry = top()
  entry?.run()
  return Boolean(entry)
}

function telegramBackButton() {
  const webApp = window.Telegram?.WebApp
  return webApp?.isVersionAtLeast?.('6.1') ? webApp.BackButton : undefined
}

function sync() {
  const button = telegramBackButton()
  if (!button) return
  try {
    if (!listening) { button.onClick(goBack); listening = true }
    if (entries.length) button.show()
    else button.hide()
  } catch { /* Старый Telegram: остаются ссылка на экране и свайп. */ }
}

/** Пока onBack задан, «Назад» Telegram и свайп от края вызывают его. */
export function useBack(onBack: (() => void) | false | undefined, level = 1) {
  const handler = useRef(onBack)
  useEffect(() => { handler.current = onBack })
  const active = Boolean(onBack)
  useEffect(() => {
    if (!active) return
    const entry = { level, run: () => { if (handler.current) handler.current() } }
    entries.push(entry)
    sync()
    return () => {
      entries.splice(entries.indexOf(entry), 1)
      sync()
    }
  }, [active, level])
}
