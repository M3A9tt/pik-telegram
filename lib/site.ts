export const browserPath = '/browser'
export const browserUrl = 'https://pik-telegram.vercel.app' + browserPath

export function telegramAppUrl() {
  const username = process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/, '')
  return username && /^[A-Za-z0-9_]+$/.test(username) ? `https://t.me/${username}?startapp` : undefined
}
