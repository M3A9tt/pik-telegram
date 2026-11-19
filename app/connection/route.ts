const page = `<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Пик · Проверка соединения</title>
<style>
  body{margin:0;background:#f4f6f9;color:#121e32;font:16px/1.5 system-ui,sans-serif}
  main{max-width:530px;margin:0 auto;padding:24px 18px}
  h1{font-size:26px;margin:0}
  dl{padding:12px 16px;border-radius:14px;background:#fff}
  dt{font-weight:700;margin-top:10px}
  dd{margin:0 0 8px;overflow-wrap:anywhere}
  dd[data-result=ok]{color:#21622e}
  dd[data-result=error]{color:#952a24}
  button,a{font:inherit}
  button{padding:9px 12px;border:0;border-radius:9px;background:#cfef8b;color:#142009;font-weight:700}
  small{display:block;margin:12px 0;overflow-wrap:anywhere;color:#425168}
</style>
<main>
  <h1>Проверка соединения с «Пиком»</h1>
  <p>Откройте эту страницу в сети, где возникла проблема. Для проверки входить в команду не нужно.</p>
  <dl>
    <dt>Главная страница</dt><dd id="home" aria-live="polite">Ожидает проверки</dd>
    <dt>Файлы приложения</dt><dd id="files" aria-live="polite">Ожидает проверки</dd>
    <dt>API и база данных</dt><dd id="api" aria-live="polite">Ожидает проверки</dd>
    <dt>Скрипт Telegram</dt><dd id="telegram" aria-live="polite">Ожидает проверки</dd>
  </dl>
  <button id="retry" type="button">Проверить снова</button>
  <small id="reference"></small>
  <noscript>Браузер отключил JavaScript. <a href="/api/health">Открыть проверку API</a></noscript>
</main>
<script>
(() => {
  const ids = ['home', 'files', 'api', 'telegram'];
  const retry = document.getElementById('retry');
  const reference = document.getElementById('reference');

  function set(id, result, message) {
    const element = document.getElementById(id);
    element.dataset.result = result;
    element.textContent = message;
  }

  async function check(url, mode, inspect) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const response = await fetch(url, { cache: 'no-store', mode, signal: controller.signal });
      if (!response.ok && response.type !== 'opaque') throw new Error('HTTP ' + response.status);
      return inspect ? await inspect(response) : response;
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Нет ответа за 9 секунд');
      if (error instanceof TypeError) throw new Error('Соединение не установлено');
      throw error;
    } finally { clearTimeout(timer); }
  }

  async function files() {
    let assets;
    try {
      assets = await check('/', 'same-origin', async response => {
        const html = new DOMParser().parseFromString(await response.text(), 'text/html');
        if (!html.getElementById('pik-startup-help')) throw new Error('Получена другая страница');
        return [...new Set([...html.querySelectorAll('script[src]')]
          .map(script => new URL(script.getAttribute('src'), location.origin))
          .filter(url => url.origin === location.origin && url.pathname.startsWith('/_next/static/'))
          .map(url => url.href))];
      });
      set('home', 'ok', 'Открывается');
    } catch (error) {
      set('home', 'error', error.message);
      set('files', 'error', 'Главная страница недоступна');
      return;
    }

    const results = await Promise.allSettled(assets.map(url => check(url, 'same-origin', async response => {
      if (!/(?:java|ecma)script/i.test(response.headers.get('content-type') || '')) {
        throw new Error('Получен не JavaScript');
      }
      await response.arrayBuffer();
    })));
    const failed = results.filter(result => result.status === 'rejected').length;
    if (failed || !assets.length) {
      set('files', 'error', assets.length ? 'Не загрузились ' + failed + ' из ' + assets.length + ' файлов' : 'Файлы не найдены');
    } else {
      set('files', 'ok', 'Загрузились все ' + assets.length + ' файлов');
    }
  }

  async function run() {
    retry.disabled = true;
    ids.forEach(id => set(id, 'pending', 'Проверяем…'));
    reference.textContent = 'Время проверки UTC · ' + new Date().toISOString();
    try {
      await Promise.all([
        files(),
        check('/api/health', 'same-origin', async response => {
          const data = await response.json();
          if (data.status !== 'ok') throw new Error('API ответил с ошибкой');
          const id = response.headers.get('x-vercel-id');
          if (id) reference.textContent += ' · Запрос ' + id;
        }).then(() => set('api', 'ok', 'Работают')).catch(error => set('api', 'error', error.message)),
        check('https://telegram.org/js/telegram-web-app.js', 'no-cors')
          .then(() => set('telegram', 'ok', 'Получен ответ с telegram.org'))
          .catch(error => set('telegram', 'error', error.message)),
      ]);
    } finally { retry.disabled = false; }
  }

  retry.addEventListener('click', run);
  void run();
})();
</script>`

export function GET() {
  return new Response(page, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  })
}
