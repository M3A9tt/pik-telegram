# Разработка, тесты, скриншоты

## Требования

- Node.js ≥ 22 (на Vercel — 24), npm.
- PostgreSQL 16 или 17.
- Для тестов — Chromium для Playwright (`npx playwright install chromium` или свой через `PLAYWRIGHT_CHROMIUM_PATH`).

## Локальный запуск

```sh
cp .env.example .env.local      # заполнить DATABASE_URL, TELEGRAM_BOT_TOKEN, PIK_ADMIN_TELEGRAM_ID, SESSION_SECRET (≥ 32 символов)
npm ci
npm run migrate                  # схема в базе из DATABASE_URL
npm run dev                      # http://localhost:3000
```

Для входа по HTTP без Telegram поставьте в `.env.local` `PIK_LOCAL_HTTP=1` (только локально).

### Как войти локально без Telegram

Приложение пускает только с подписанным `initData`. Подпишите его тем же `TELEGRAM_BOT_TOKEN`, что у сервера, и
подложите странице `window.Telegram` до загрузки — так делают тесты (`telegram()` и `open()` в `tests/pik.spec.ts`):

```js
import { createHmac } from 'node:crypto'
function initData(id, botToken) {
  const values = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: 'Тест' }) })
  values.sort()
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  values.set('hash', createHmac('sha256', secret).update([...values].map(([k, v]) => `${k}=${v}`).join('\n')).digest('hex'))
  return values.toString()
}
// Playwright: await page.addInitScript(data => { window.Telegram = { WebApp: { initData: data, ready() {}, expand() {} } } }, initData(900100, token))
```

id, равный `PIK_ADMIN_TELEGRAM_ID`, войдёт владельцем. Другие id — сначала по приглашению владельца.

## Проверки перед PR

```sh
npm run typecheck
npm run build
```

### Тесты (Playwright)

- Файлы: `tests/pik.spec.ts` (основной, ~60 тестов), `station.spec.ts`, `telegram-auth.spec.ts`, `browser-login.spec.ts`.
- Устройство — эмуляция iPhone 13 в Chromium, 1 воркер. Конфигурация — `playwright.config.ts`. Playwright сам запускает
  `npm run migrate && npm run start -- --port 4387`, но не собирает приложение: **сначала `npm run build`**.
  Окружение сервера (тестовый токен бота, владелец `900100`, `PIK_SETTLE_EVERY_MS=0`) задано там же.
- Нужна отдельная **пустая** база. Тесты оставляют данные, повторный прогон на той же базе даёт ложные падения —
  пересоздавайте базу перед каждым полным прогоном:

```sh
# один раз: роль и база
sudo -u postgres psql -c "CREATE ROLE pik LOGIN SUPERUSER PASSWORD 'pik'"
# перед каждым полным прогоном
dropdb -h localhost -U pik --if-exists pik_test && createdb -h localhost -U pik pik_test
npm run build
TEST_DATABASE_URL=postgresql://pik:pik@localhost:5432/pik_test npx playwright test --trace off
```

- Один тест: `npx playwright test -g "часть названия" --trace off`. При исправлениях гоняйте только упавшие.
- Перед запуском остановите вручную запущенный сервер на порту 4387.
- Тесты, считающие «сегодня» по Москве, могут падать сразу после полуночи МСК — это не регрессия.
- CI с тестами на GitHub нет: прогоняйте локально или в своём окружении и пишите результат в PR.

## Скриншоты интерфейса

1. `npm run build`, затем сервер с окружением из `playwright.config.ts` (`npm start -- --port 4387`) на базе после migrate.
2. Войти, как в тестах (подписанный `initData` для `900100`), в Playwright с `devices['iPhone 13']`.
3. Снимать только светлую тему, на ширине телефона; для компьютера — от 960 px.

## Стиль и инструменты

- Линтера и форматтера в проекте нет. Пишите как соседний код: одинарные кавычки, без `;`, 2 пробела.
- `tsconfig.json` — `strict: true`. `any` и `@ts-ignore` не добавлять.
- Импорты внутри проекта — относительные пути (`../lib/db`), алиасов нет.
