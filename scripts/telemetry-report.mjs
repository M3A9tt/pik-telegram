// Сводка телеметрии «Пика»: npm run telemetry [дней=14] > telemetry.txt — этот файл можно прислать на разбор.
// Имена сотрудников заменены на роль и номер, чтобы файл можно было пересылать.
import pg from 'pg'

const days = Number(process.argv[2] ?? 14)
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const since = `now() - make_interval(days => ${Math.max(1, Math.min(120, days))})`
const sections = [
  ['Сессии по ролям: сколько открывают и сколько минут держат открытым', `
    SELECT coalesce(m.role,'—') AS role, count(DISTINCT e.session) AS sessions, count(DISTINCT e.member_id) AS people,
      round(sum((e.props->>'seconds')::numeric) FILTER (WHERE e.name='hide') / 60 / nullif(count(DISTINCT e.session),0), 1) AS min_per_session
    FROM ui_events e LEFT JOIN members m ON m.id=e.member_id WHERE e.at > ${since} GROUP BY 1 ORDER BY 2 DESC`],
  ['Экраны: сколько раз открывали', `
    SELECT props->>'tab' AS tab, count(*) FROM ui_events WHERE name='view' AND at > ${since} GROUP BY 1 ORDER BY 2 DESC`],
  ['Кнопки: топ-40 нажатий (где и что)', `
    SELECT props->>'place' AS place, props->>'label' AS label, count(*), count(DISTINCT member_id) AS people
    FROM ui_events WHERE name='click' AND at > ${since} GROUP BY 1,2 ORDER BY 3 DESC LIMIT 40`],
  ['Нажатия по неактивным кнопкам (человек ждал, что сработает)', `
    SELECT props->>'place' AS place, props->>'label' AS label, count(*) FROM ui_events
    WHERE name='click' AND props->>'disabled'='true' AND at > ${since} GROUP BY 1,2 ORDER BY 3 DESC LIMIT 20`],
  ['Серии нажатий: сколько тапов подряд и за сколько секунд', `
    SELECT props->>'kind' AS kind, count(*) AS series, round(avg((props->>'count')::numeric),1) AS avg_taps,
      max((props->>'count')::int) AS max_taps, round(avg((props->>'seconds')::numeric),1) AS avg_seconds
    FROM ui_events WHERE name='tap_series' AND at > ${since} GROUP BY 1 ORDER BY 2 DESC`],
  ['Быстрые способы: долгое нажатие и «До нормы»', `
    SELECT name, count(*), count(DISTINCT member_id) AS people FROM ui_events
    WHERE name IN ('long_press','quick_fill') AND at > ${since} GROUP BY 1`],
  ['Запись на сервер: сколько ждёт нажатие (мс), по дням', `
    SELECT (at AT TIME ZONE 'Europe/Moscow')::date AS day, count(*) AS requests, sum((props->>'units')::int) AS units,
      percentile_cont(.5) WITHIN GROUP (ORDER BY (props->>'ms')::int) AS p50_ms,
      percentile_cont(.95) WITHIN GROUP (ORDER BY (props->>'ms')::int) AS p95_ms,
      percentile_cont(.95) WITHIN GROUP (ORDER BY (props->>'waitedMs')::int) AS p95_queue_ms
    FROM ui_events WHERE name='sync' AND at > ${since} GROUP BY 1 ORDER BY 1`],
  ['Медленные и неудачные запросы', `
    SELECT props->>'route' AS route, props->>'method' AS method, props->>'status' AS status, count(*),
      percentile_cont(.5) WITHIN GROUP (ORDER BY (props->>'ms')::int) AS p50_ms
    FROM ui_events WHERE name='request' AND at > ${since} GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 25`],
  ['Отклонённые действия (сервер не принял)', `
    SELECT props->>'kind' AS kind, props->>'reason' AS reason, count(*) FROM ui_events
    WHERE name='rejected' AND at > ${since} GROUP BY 1,2 ORDER BY 3 DESC LIMIT 20`],
  ['Ошибки в приложении', `
    SELECT props->>'message' AS message, count(*), count(DISTINCT member_id) AS people FROM ui_events
    WHERE name='error' AND at > ${since} GROUP BY 1 ORDER BY 2 DESC LIMIT 20`],
  ['Связь: сколько раз пропадал интернет', `
    SELECT (at AT TIME ZONE 'Europe/Moscow')::date AS day, count(*) FILTER (WHERE props->>'online'='false') AS offline
    FROM ui_events WHERE name='network' AND at > ${since} GROUP BY 1 ORDER BY 1`],
  ['Устройства', `
    SELECT props->>'platform' AS platform, CASE WHEN (props->>'width')::int >= 900 THEN 'широкий' ELSE 'телефон' END AS screen,
      count(DISTINCT member_id) AS people FROM ui_events WHERE name='open' AND at > ${since} GROUP BY 1,2 ORDER BY 3 DESC`],
  ['По людям (обезличено): сессии, клики, серии тапов, ошибки', `
    SELECT coalesce(m.role,'—') || ' #' || dense_rank() OVER (ORDER BY e.member_id) AS person,
      count(DISTINCT e.session) AS sessions, count(*) FILTER (WHERE e.name='click') AS clicks,
      count(*) FILTER (WHERE e.name='tap_series') AS series, count(*) FILTER (WHERE e.name IN ('error','rejected')) AS problems
    FROM ui_events e LEFT JOIN members m ON m.id=e.member_id WHERE e.at > ${since} GROUP BY e.member_id, m.role ORDER BY 2 DESC`],
]
console.log(`Телеметрия «Пика» за ${days} дн. · ${new Date().toISOString()}`)
for (const [title, sql] of sections) {
  console.log(`\n## ${title}`)
  try { const { rows } = await db.query(sql); rows.length ? console.table(rows) : console.log('(пусто)') }
  catch (error) { console.log('ошибка:', error.message) }
}
await db.end()
