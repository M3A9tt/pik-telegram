import type { Metadata, Viewport } from 'next'
import { browserPath } from '../lib/site'
import './style.css'

// Reopening the Mini App must load the current HTML and its versioned assets.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: 'Пик', description: 'Учёт штук, партий и брака в Telegram' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#222522', viewportFit: 'cover' }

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
    document.addEventListener('click', (event) => {
      const link = event.target?.closest?.('#pik-startup-browser');
      if (!link || !window.TelegramWebviewProxy?.postEvent) return;
      try {
        window.TelegramWebviewProxy.postEvent('web_app_open_link', JSON.stringify({ url: link.href }));
        event.preventDefault();
      } catch {}
    });
  })();
`

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="ru"><body>
    <script dangerouslySetInnerHTML={{ __html: startup }} />
    {children}
    <aside id="pik-startup-help" className="entry card" hidden suppressHydrationWarning>
      <h2>«Пик» долго загружается</h2>
      <p>Можно продолжить работу в обычном браузере.</p>
      <div className="entry-actions">
        <a id="pik-startup-browser" className="primary" href={browserPath} target="_blank" rel="noreferrer">Открыть в браузере</a>
        <a href="/connection">Проверить соединение</a>
      </div>
    </aside>
  </body></html>
}
