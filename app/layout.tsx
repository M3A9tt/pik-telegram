import type { Metadata, Viewport } from 'next'
import { browserPath } from '../lib/site'
import './style.css'
import './theme.css'
import './desktop.css'

// Reopening the Mini App must load the current HTML and its versioned assets.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: 'Пик', description: 'Учёт штук, партий и брака в Telegram' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#efede6', viewportFit: 'cover' }

const startup = `
  (() => {
    try {
      // Одна тема — светлая «Маркировка». Прежний выбор темы больше не нужен.
      document.documentElement.dataset.theme = 'light';
      localStorage.removeItem('pik-theme');
    } catch {}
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
  return <html lang="ru"><head>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Golos+Text:wght@500;600;700;800&family=Unbounded:wght@700;800&family=JetBrains+Mono:wght@600;700&display=swap" />
  </head><body>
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
