import type { Metadata, Viewport } from 'next'
import { browserPath } from '../lib/site'
import './style.css'
import './theme.css'
import './desktop.css'

// Reopening the Mini App must load the current HTML and its versioned assets.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: 'Пик', description: 'Учёт штук, партий и брака в Telegram' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#10182A', viewportFit: 'cover' }

const startup = `
  (() => {
    try {
      const saved = localStorage.getItem('pik-theme');
      let tg = window.Telegram?.WebApp?.colorScheme;
      if (!tg) {
        // Telegram passes its theme in the launch URL before its SDK loads.
        const raw = new URLSearchParams(location.hash.slice(1)).get('tgWebAppThemeParams');
        const bg = raw && JSON.parse(raw).bg_color;
        if (bg && /^#[0-9a-f]{6}$/i.test(bg)) {
          const n = parseInt(bg.slice(1), 16), l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
          tg = l < 0.5 ? 'dark' : 'light';
        }
      }
      const theme = saved === 'light' || saved === 'dark' ? saved : tg || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      document.documentElement.dataset.theme = theme;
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
