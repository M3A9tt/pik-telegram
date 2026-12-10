import type { Metadata, Viewport } from 'next'
import { browserPath } from '../lib/site'
import './style.css'
import './theme.css'
import './desktop.css'

// Reopening the Mini App must load the current HTML and its versioned assets.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: 'Пик', description: 'Учёт штук, партий и брака в Telegram' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#efede6', viewportFit: 'cover' }

// Старые встроенные браузеры Android (WebView, который не обновлялся) не знают части новых функций.
// Без AbortSignal.timeout любой запрос падал, и человек видел «Нет связи» в любой сети, с VPN и без.
// Пишем без нового синтаксиса: этот скрипт не проходит через сборку.
const polyfills = `
  (function () {
    try {
      if (window.AbortSignal && !AbortSignal.timeout && window.AbortController) {
        AbortSignal.timeout = function (ms) {
          var controller = new AbortController();
          setTimeout(function () { controller.abort(); }, ms);
          return controller.signal;
        };
      }
      if (window.crypto && !crypto.randomUUID && crypto.getRandomValues) {
        crypto.randomUUID = function () {
          var b = crypto.getRandomValues(new Uint8Array(16)), h = [];
          b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
          for (var i = 0; i < 16; i++) h.push((b[i] + 256).toString(16).slice(1));
          h = h.join('');
          return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
        };
      }
      if (!Array.prototype.findLast) {
        Object.defineProperty(Array.prototype, 'findLast', { configurable: true, writable: true, value: function (test, self) {
          for (var i = this.length - 1; i >= 0; i--) if (test.call(self, this[i], i, this)) return this[i];
        } });
      }
    } catch (error) {}
  })();
`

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
    <script dangerouslySetInnerHTML={{ __html: polyfills }} />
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
