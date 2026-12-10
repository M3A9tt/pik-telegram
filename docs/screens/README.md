# Скриншоты экранов

Как выглядит «Пик» на телефоне (эмуляция iPhone 13, светлая тема) на демо-данных.
Сняты 2026-12-08 с `main` (коммит `4642e06`; снимки «Цеха» — `0c70304`, с разбивкой по изделиям). Эталон дизайна у владельца — холст «Пик — полный дизайн»
(см. [docs/product.md](../product.md#где-смотреть-дизайн)); если снимок расходится с кодом, прав код.

## Подсчёт (рабочий)

| Снимок | Экран |
| --- | --- |
| [count-batch.png](count-batch.png) | Подсчёт по партиям: смена, выбор счётчика, партия 27/40, «+1 штука», «Брак», «До нормы», +5/+10 |
| [count-piece.png](count-piece.png) | Поштучный счётчик (без нормы) |
| [count-defect-dialog.png](count-defect-dialog.png) | Отметка брака: частые дефекты крупными кнопками, серийник, сканер |
| [count-operator.png](count-operator.png) | Подсчёт глазами оператора: нижняя панель Подсчёт / Моё / Отчёты |
| [count-new-counter.png](count-new-counter.png) | Новый счётчик: название, режим, позиция, норма |
| [count-same-counter-exists.png](count-same-counter-exists.png) | «Такой счётчик уже есть» → «Считать вместе» |
| [count-shared-counter.png](count-shared-counter.png) | Общий счётчик: кто сколько сделал за смену |

## Отчёты

| Снимок | Экран |
| --- | --- |
| [reports-menu.png](reports-menu.png) | Меню «Отчёты» списком и поиск изделия |
| [reports-station-entries.png](reports-station-entries.png) | «Отчёты» → «Записи станций»: каждая запись дня с именем |
| [profile-station-link.png](profile-station-link.png) | «Моё» → «Связать номер станции»: номер и пин со станции |
| [reports-defects.png](reports-defects.png) | Отчёт о браке: фильтры фишками, разбивка по причинам |
| [reports-defect-filters.png](reports-defect-filters.png) | Шторка фильтров брака |
| [reports-defect-serial.png](reports-defect-serial.png) | Поиск брака по серийнику: 7 цифр или сканер, карточки брака этого изделия |
| [reports-shifts.png](reports-shifts.png) | Смены: время работы и обеда, история, CSV |
| [reports-batch-totals.png](reports-batch-totals.png) | Итоги партий |
| [pallet-grey-zone.png](pallet-grey-zone.png) | Серая зона: «В коробке сейчас», «На палете сейчас», «Коробка готова», «Палет готов» (PR 21) |
| [pallet-confirm.png](pallet-confirm.png) | «Палет готов?»: количество крупно, подтвердить через 5 секунд |

## Цех (мастер)

| Снимок | Экран |
| --- | --- |
| [workshop.png](workshop.png) | Табло «Цех»: готово сегодня, брак, на смене, позиции |
| [workshop-full.png](workshop-full.png) | «Цех» целиком, вся прокрутка |
| [workshop-makers.png](workshop-makers.png) | Позиции: под изделием кто сделал сколько, полоса по выработке, значок станции у внесённого со станции |
| [workshop-pace.png](workshop-pace.png) | «Темп дня»: столбик на час, пунктир — прошлый рабочий день, текущий час заштрихован |
| [workshop-people.png](workshop-people.png) | Вкладка «Люди»: перекличка, явка, под человеком — что сделал по изделиям |
| [workshop-person-day.png](workshop-person-day.png) | «Люди»: строка человека раскрыта — смена и обед словами, профиль, брак |
| [workshop-station-people.png](workshop-station-people.png) | Позиция открыта: «Со станции» — кто вносил на станции, по изделиям |

## Команда, профиль, обучение

| Снимок | Экран |
| --- | --- |
| [team-people.png](team-people.png) | «Команда»: заявки, сотрудники с номерами станций |
| [team-invite.png](team-invite.png) | Приглашение в команду |
| [team-settings.png](team-settings.png) | «Цех → Настройки»: позиции, рабочий день, станции |
| [team-stations-admin.png](team-stations-admin.png) | Станции постов (администрирование) |
| [profile-own.png](profile-own.png) | Мой профиль (администратор) |
| [profile-more.png](profile-more.png) | Профиль ниже: журнал, сводки в Telegram |
| [profile-operator.png](profile-operator.png) | Профиль оператора |
| [profile-of-employee.png](profile-of-employee.png) | Профиль сотрудника глазами администратора |
| [tour.png](tour.png) | Обучение при первом входе |

## Станция поста и таблица по ссылке (без Telegram)

| Снимок | Экран |
| --- | --- |
| [station-empty.png](station-empty.png) | Станция: ввод за час, пусто |
| [station-entry.png](station-entry.png) | Станция: заполненная запись |
| [station-pin.png](station-pin.png) | Станция: номер узнан, первый ввод — «Придумайте пин» |
| [station-table.png](station-table.png) | Станция: таблица за сегодня |
| [board-desktop.png](board-desktop.png) | Таблица станций по ссылке, компьютер |
| [board-phone.png](board-phone.png) | Таблица станций по ссылке, телефон |

## Обновление снимков

Изменили экран — по возможности замените его снимок здесь в том же PR (как снять — [docs/development.md](../development.md#скриншоты-интерфейса)).
Не получилось — напишите в PR, какие снимки устарели.
