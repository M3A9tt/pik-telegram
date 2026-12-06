import type { Pool } from 'pg'
import { telegramSend } from './workshop-delivery'
import { telegramAppUrl } from './site'

/**
 * Брак выше обычного — сразу мастеру, пока можно что-то поменять, а не вечером в итогах.
 * Срабатывает, когда за сегодня на счётчике не меньше 10 штук, не меньше 3 брака,
 * и доля брака не ниже 15% и вдвое выше обычной за 30 дней. Не чаще раза в день на счётчик.
 */
let checkedAt = 0
export async function alertDefects(db: Pool, send = telegramSend, force = false) {
  // Проверка раз в минуту на экземпляр сервера: запрос смотрит 30 дней событий.
  if (!force && Date.now() - checkedAt < 60_000) return 0
  checkedAt = Date.now()
  const { rows } = await db.query<{ counter_id: string; name: string; defects: number; total: number; usual: string }>(`
    WITH today AS (
      SELECT b.counter_id, count(*) FILTER (WHERE e.kind='defect')::int AS defects,
        count(*) FILTER (WHERE e.kind='unit')::int AS total
      FROM events e JOIN batches b ON b.id=e.batch_id AND b.deleted_at IS NULL
      WHERE e.kind IN ('unit','defect') AND e.recorded_at >= ((now() AT TIME ZONE 'Europe/Moscow')::date)::timestamp AT TIME ZONE 'Europe/Moscow'
      GROUP BY b.counter_id
    ), usual AS (
      SELECT b.counter_id, count(*) FILTER (WHERE e.kind='defect')::numeric / nullif(count(*) FILTER (WHERE e.kind='unit'),0) AS rate
      FROM events e JOIN batches b ON b.id=e.batch_id AND b.deleted_at IS NULL
      WHERE e.kind IN ('unit','defect') AND e.recorded_at >= now() - interval '30 days'
        AND e.recorded_at < ((now() AT TIME ZONE 'Europe/Moscow')::date)::timestamp AT TIME ZONE 'Europe/Moscow'
      GROUP BY b.counter_id
    ), hot AS (
      SELECT t.counter_id, t.defects, t.total, coalesce(u.rate,0) AS usual FROM today t LEFT JOIN usual u USING (counter_id)
      WHERE t.total >= 10 AND t.defects >= 3 AND t.defects::numeric / t.total >= GREATEST(0.15, 2 * coalesce(u.rate,0))
    )
    INSERT INTO defect_alerts (day, counter_id, defects, total, usual)
    SELECT (now() AT TIME ZONE 'Europe/Moscow')::date, counter_id, defects, total, usual FROM hot
    ON CONFLICT DO NOTHING
    RETURNING counter_id, (SELECT name FROM counters WHERE id=counter_id) AS name, defects, total, usual`)
  if (!rows.length || !process.env.TELEGRAM_BOT_TOKEN) return 0
  // Кому: мастера и подписчики сводки цеха.
  const { rows: recipients } = await db.query<{ id: string }>(`
    SELECT DISTINCT m.id FROM members m LEFT JOIN workshop_subscribers s ON s.member_id=m.id
    WHERE m.active AND (m.role='master' OR (s.member_id IS NOT NULL AND m.role IN ('admin','master')))`)
  let sent = 0
  for (const alert of rows) {
    const rate = Math.round(alert.defects / alert.total * 100)
    const usual = Math.round(Number(alert.usual) * 100)
    const text = `Брак выше обычного · ${alert.name}\n\nСегодня ${alert.defects} брака на ${alert.total} шт. — ${rate}%` +
      (usual ? `, обычно около ${usual}%.` : '.') + '\n\nПосмотрите причины в «Пике», пока смена идёт.'
    for (const { id } of recipients) {
      const url = telegramAppUrl()
      if (await send(id, text, url ? { text: 'Открыть «Пик»', url } : undefined).catch(() => 'uncertain') === 'sent') sent++
    }
  }
  return sent
}
