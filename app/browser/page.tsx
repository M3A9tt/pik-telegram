import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { browserSessionCookie, readSession } from '../../lib/auth'
import { telegramAppUrl } from '../../lib/site'
import { telegramLoginConfig } from '../../lib/telegram-login'

const loginErrors: Record<string, string> = {
  cancelled: 'Вход через Telegram отменён. Можно попробовать ещё раз.',
  failed: 'Не удалось подтвердить вход. Начните вход заново.',
  access: 'У этого аккаунта нет доступа к команде. Войдите под рабочим аккаунтом или обратитесь к администратору.',
  unavailable: 'Вход через Telegram временно недоступен. Попробуйте позже.',
}

export default async function BrowserEntry({ searchParams }: { searchParams: Promise<{ login?: string }> }) {
  const { login } = await searchParams
  const cookie = (await cookies()).get(browserSessionCookie)?.value
  if (!login && readSession(cookie)) redirect('/?browser=1')

  const enabled = Boolean(telegramLoginConfig())
  const miniApp = telegramAppUrl()
  const error = typeof login === 'string' && Object.hasOwn(loginErrors, login) ? loginErrors[login] : undefined
  return <div className="shell">
    <header className="header"><div className="brand">Пик</div></header>
    <main className="entry card">
      <h1>«Пик» в браузере</h1>
      <p>Войдите под тем же аккаунтом Telegram, который используете на работе.</p>
      {error && <p role="alert">{error}</p>}
      {!enabled && !error && <p>Вход в браузере пока не настроен.</p>}
      <div className="entry-actions">
        {enabled && <a className="primary" href="/api/telegram-login/start">Войти через Telegram</a>}
        {miniApp && <a href={miniApp}>Открыть в Telegram</a>}
        <a href="/connection">Проверить соединение</a>
      </div>
    </main>
  </div>
}
