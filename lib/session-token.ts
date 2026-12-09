'use client'

/**
 * Вход мини-приложения, который сервер выдал после проверки подписи Telegram. Дублирует cookie: встроенные браузеры
 * Telegram (Telegram Web в Safari, WebView на iPhone, Desktop на Mac) иногда не сохраняют её, и без заголовка
 * человек после подтверждённого входа видел «Откройте «Пик»».
 * Хранится и в localStorage: если «Пик» открыли без данных запуска (ссылка, значок, перезапуск WebView),
 * прежний вход на этом устройстве продолжает работать, а не просит войти заново.
 */
const key = 'pik-session-token'
let current = ''

function stored() {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}

export function rememberSession(token: unknown) {
  if (typeof token !== 'string' || !token) return
  current = token
  try { localStorage.setItem(key, token) } catch { /* Без хранилища вход живёт до перезагрузки страницы. */ }
}

/** Сервер не принял сохранённый вход (истёк или доступ закрыт): не присылаем его снова. */
export function forgetSession() {
  current = ''
  try { localStorage.removeItem(key) } catch {}
}

export function sessionHeaders(): Record<string, string> {
  const token = current || stored()
  return token ? { Authorization: 'Bearer ' + token } : {}
}
