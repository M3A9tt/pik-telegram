'use client'

/**
 * Вход мини-приложения, который сервер выдал после проверки подписи Telegram. Дублирует cookie: встроенные браузеры
 * Telegram (Telegram Web в Safari, WebView на iPhone, Desktop на Mac) иногда не сохраняют её, и без заголовка
 * человек после подтверждённого входа видел «Откройте «Пик»». Живёт только в памяти открытой страницы:
 * после перезагрузки Telegram снова присылает данные запуска, и вход выдаётся заново.
 */
let current = ''

export function rememberSession(token: unknown) {
  if (typeof token === 'string' && token) current = token
}

export function sessionHeaders(): Record<string, string> {
  return current ? { Authorization: 'Bearer ' + current } : {}
}
