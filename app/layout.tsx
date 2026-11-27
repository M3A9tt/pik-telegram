import type { Metadata, Viewport } from 'next'
import './style.css'

// Reopening the Mini App must load the current HTML and its versioned assets.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: 'Пик', description: 'Учёт штук, партий и брака в Telegram' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#10182A', viewportFit: 'cover' }

const startup = `
  (() => {
    try {
      const event = { eventType: 'web_app_ready', eventData: '' };
      if (window.TelegramWebviewProxy?.postEvent) {
        window.TelegramWebviewProxy.postEvent(event.eventType, JSON.stringify(event.eventData));
      } else if (typeof window.external?.notify === 'function') {
        window.external.notify(JSON.stringify(event));
      } else if (window.parent !== window) {
        window.parent.postMessage(JSON.stringify(event), 'https://web.telegram.org');
      }
    } catch {}
    window.setTimeout(() => {
      const notice = document.getElementById('pik-startup-help');
      if (notice && !notice.dataset.mounted) notice.hidden = false;
    }, 12000);
  })();
`

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="ru"><body>
    <script dangerouslySetInnerHTML={{ __html: startup }} />
    {children}
    <aside id="pik-startup-help" className="entry card" hidden suppressHydrationWarning>
      <h2>«Пик» долго загружается</h2>
      <p>Закройте окно и откройте приложение снова. Если загрузка повторится, проверьте доступ к адресу «Пика» в браузере телефона.</p>
      <a href="/connection">Проверить соединение</a>
    </aside>
  </body></html>
}
