# Данные и миграции

PostgreSQL 16–17 (прод — Neon через Vercel). ORM нет: SQL пишется вручную в `lib/`.
Полная схема — это сумма файлов `lib/*.sql` и `lib/*-schema.mjs` в порядке из `scripts/migrate.mjs`.
Чтобы увидеть точные колонки, читайте эти файлы или `\d имя_таблицы` в локальной базе после `npm run migrate`.

## Основа учёта

| Таблица | Что хранит | Файл |
| --- | --- | --- |
| `members` | Участники: `id` = Telegram id (text), имя, должность, роль (`admin`/`master`/`operator`/`viewer`), `active`, `count_edit_until`, личный номер станции | `schema.sql`, `roles.sql`, `stations.sql` |
| `invites`, `join_requests` | Приглашения с ролью и заявки по общей ссылке | `schema.sql`, `mass-invites.sql` |
| `counters` | Счётчики: название, норма, режим (`piece` штуки / `set` комплекты / `batch` партии), автор, позиция `zone_id`, `final_product`, напоминание о сканере | `schema.sql`, `counter-modes.sql`, `zones.sql`, `final-products.sql` |
| `batches` | Партии счётчика; открытая партия у счётчика ровно одна (`one_open_batch`) | `schema.sql` |
| `events` | **Главная таблица**: каждый пик (`unit`), брак штуки (`defect`, ссылается на `item_id`) и закрытие партии (`close`). `id` задаёт клиент. `tapped_at` — время нажатия, `recorded_at` — время записи | `schema.sql` |
| `undone_taps` | Отменённые пики | `undo.sql` |
| `count_corrections`, `count_correction_entries` | Правки подсчёта с причиной и значениями до/после | `count-corrections.sql` |
| `bulk_requests` | Результаты идемпотентных запросов `once()`, включая подтверждение палетов | `bulk-entry.sql`, `pallet-requests.sql` |
| `item_notes`, `item_serial_edits` | Замечания к изделию и история правок серийника | `item-notes.sql`, `serial-edits-schema.mjs` |

## Брак и ремонт

| Таблица | Что хранит |
| --- | --- |
| `defect_lists`, `defect_counter_lists`, `defect_list_ranges`, `defect_list_aliases`, `defect_list_positions`, `defect_position_serials` | Нумерация брака по счётчикам (номер вида `Б-Мониторы-16`) и единицы группового брака |
| `defect_ticket_aliases`, `defect_public_ranges`, `defect_public_aliases`, `defect_public_cursor` | Старые и сквозные номера брака, ручная нумерация; функция `assign_defect_number()` |
| `defect_ticket_edits` | История правок карточки брака |
| `defect_workflow`, `defect_accounting_exclusions` | Ремонт: статус (`new`, `repair`, `inspection`, `good`, `scrapped`), ответственный; снятие с учёта |
| `defect_alerts` | Когда уже отправлен сигнал о высоком браке (не чаще раза в день на счётчик) |

## Смены и цех

| Таблица | Что хранит |
| --- | --- |
| `shifts`, `shift_breaks`, `shift_actions` | Смены каждого человека, обед, журнал отметок (для очереди и версий) |
| `shift_schedule` | Рабочий день и обед (по умолчанию 09:00–18:00 МСК) |
| `zones`, `shift_zones` | Позиции цеха и на какой позиции человек был в смене |
| `attendance` | Явка, отмеченная мастером |
| `roll_calls`, `roll_call_marks` | Переклички и отметки «Я на месте» |
| `nudges` | Просьбы мастера («Позвать») и ответы |
| `workshop_subscribers`, `workshop_optouts`, `workshop_deliveries` | Кто получает сводки цеха и что уже отправлено |
| `pallets`, `pallet_items` | Палеты (сквозная нумерация `pallets_number_seq`) и их состав |
| `boxes`, `box_items` | Коробки перед палетом (своя сквозная нумерация); `boxes.pallet_id` — на каком палете коробка, `released_at` — отменена |
| `ui_events` | Телеметрия интерфейса (хранится 120 дней) |

Позиции цеха по умолчанию (`lib/zones.sql`): Шлюз (приёмка), Зона заготовок, Большой конвейер (выпуск, сам тестирует) с ремонтом,
Малый конвейер (уходит на тест) с ремонтом, Тест (выпуск), Серая зона (упаковка). Брак Теста уходит в ремонт малого конвейера.

Путь до палета (`lib/zones.sql`): `zones.pallet_zone` — на какой позиции годные со счётчиков этой позиции ждут палета,
`zones.boxes` — сначала в коробки. Значения по умолчанию (Тест → Серая зона, через коробки) ставятся один раз, когда колонки
ещё нет; дальнейшие правки администратора migrate не перетирает.
Готовые коробки сохраняются при выключении режима или снятии маршрута. При сборке палета в его состав идут
актуальные годные изделия. Если изделие стало браком или снято с учёта, связь с коробкой на палете закрывается
через `box_items.released_at`, чтобы при возврате в годные изделие могло снова попасть в очередь.

## Станции постов

| Таблица | Что хранит |
| --- | --- |
| `app_features` | Флаги функций; `stations` включает владелец |
| `stations` | Станции (компьютеры поста), позиция, код и ключ привязки |
| `station_entries` | Почасовые записи станций; **пока не входят в общую сводку** |
| `station_people` | Номера людей без аккаунта в «Пике» (заняли номер на станции); номер участника — `members.station_number` (номера из чата обедов, 1000+) |
| `station_board_links` | Ссылка на публичную таблицу станций |
| `pik_once` | Отметки «разовое действие уже выполнено» внутри идемпотентных схем |

## Как устроены миграции

`npm run migrate` (`scripts/migrate.mjs`) в одной транзакции под блокировкой `741060112`:

1. **Нумерованные миграции** — массив `migrations`; номер = позиция (с 1). Применённые записаны в `pik_migrations(version)`.
   Элемент — имя файла в `lib/` или объект `{ name, sql, table }` из `*-schema.mjs` (`table` — если таблица уже есть,
   SQL пропускается, версия всё равно записывается).
2. **Идемпотентные схемы** — выполняются каждый раз после нумерованных: `shift-schedule.sql`, `zones.sql`, `undo.sql`,
   `workshop-subscribers.sql`, `roles.sql`, `attendance.sql`, `final-products.sql`, `item-notes.sql`, `roll-call.sql`,
   `nudges.sql`, `telemetry.sql`, `defect-alerts.sql`, `perf.sql`, `pallets.sql`, `stations.sql`.

Дополнительно `lib/repair-readiness.ts` (`ensureRepairSchema`) при первом запросе к отчётам проверяет и при нужде
дописывает схему ремонта — на случай базы, где миграции применили не полностью.

### Правила изменения схемы

- Новая таблица или колонка для новой функции — **новый идемпотентный файл** `lib/<тема>.sql`
  (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, данные — `ON CONFLICT DO NOTHING`),
  добавленный в конец списка идемпотентных в `migrate.mjs`. Так делают все свежие изменения.
- Одноразовое преобразование данных — новый элемент **в конец** массива `migrations`. Никогда не переставлять и не удалять
  элементы: номера уже записаны в рабочей базе.
- Миграция не должна удалять данные прода и не должна долго блокировать таблицы (она идёт при каждой сборке Vercel).
- Предпросмотр (preview) Vercel использует отдельную базу `PIK_PREVIEW_DATABASE_URL_20261205C`; код (`lib/db.ts`, `migrate.mjs`)
  отказывается работать, если она совпадает с рабочей.
- После изменения схемы обновите этот документ.

## Разовые скрипты (опасно)

- `npm run merge:check` / `merge:apply` — слить лишние счётчики (`scripts/merge-counters.mjs`). `apply` пишет в базу.
- `npm run members:merge -- <лишний id> <основной id>` (с `--apply` — запись) — слить два аккаунта одного человека.
- `scripts/migrate-pallets.mjs` — применить только `lib/pallets.sql` отдельно от общего migrate.

Запускать с `--apply` только по прямой просьбе владельца и после копии базы в Neon.
