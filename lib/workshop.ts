import type { Pool } from 'pg'
import { contributionsSql } from './count-contributions'
import { good, packingRouteJoins, statusJoins, unpackedPalletItemsSql } from './pallet-queries'
import type { WorkshopReport } from './types'

/**
 * Часы на графиках — в поясе устройства (tz), если экран его передал; рассылки и всё остальное считают по Москве.
 * Пояс проверяется по справочнику PostgreSQL: неизвестный тихо заменяется Москвой, отчёт не падает.
 */
const knownZones = new Map<string, boolean>()
export async function reportZone(db: Pool, tz?: string) {
  if (!tz || tz === 'Europe/Moscow' || !/^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+){0,2}$/.test(tz)) return 'Europe/Moscow'
  if (!knownZones.has(tz)) {
    if (knownZones.size > 200) knownZones.clear()
    knownZones.set(tz, (await db.query('SELECT EXISTS (SELECT FROM pg_timezone_names WHERE name=$1) AS ok', [tz])).rows[0].ok)
  }
  return knownZones.get(tz) ? tz : 'Europe/Moscow'
}

export async function workshopReport(db: Pool, input: { from: string; to: string; counter?: string; tz?: string }) {
  const { rows: [result] } = await db.query<{ report: WorkshopReport }>(`
    WITH scoped_batches AS (
      SELECT id,counter_id,mode,closed_at FROM batches
      WHERE deleted_at IS NULL AND ($3::uuid IS NULL OR counter_id=$3)
    ), contributions AS (
      ${contributionsSql('$1::timestamptz')}
    ), rolled AS (
      SELECT counter_id,actor,GROUPING(counter_id,actor) AS g,
        coalesce(sum(good) FILTER (WHERE mode <> 'set'),0) AS good,
        coalesce(sum(defects) FILTER (WHERE mode <> 'set'),0) AS defects,
        coalesce(sum(good) FILTER (WHERE mode = 'set'),0) AS "setsGood",
        coalesce(sum(defects) FILTER (WHERE mode = 'set'),0) AS "setsDefects",
        coalesce(sum(closed),0) AS closed,
        coalesce(sum(good + defects) FILTER (WHERE manual),0) AS manual,
        coalesce(sum(good + defects) FILTER (WHERE NOT manual),0) AS tapped
      FROM contributions
      WHERE source_at >= $1 AND source_at < $2
      -- (counter_id, actor): что именно сделал каждый — по изделиям, а не одной суммой.
      GROUP BY GROUPING SETS ((), (counter_id), (actor), (counter_id, actor))
    ), by_hour AS (
      SELECT h AS hour, coalesce(sum(x.good + x.defects) FILTER (WHERE NOT x.manual),0) AS tapped,
        coalesce(sum(x.good + x.defects) FILTER (WHERE x.manual),0) AS manual
      FROM generate_series(0,23) h LEFT JOIN contributions x
        ON x.source_at >= $1 AND x.source_at < $2 AND extract(hour FROM x.source_at AT TIME ZONE $4)=h
      GROUP BY h
    ), by_output AS (
      SELECT h AS hour, coalesce(sum(x.good),0) AS good
      FROM generate_series(0,23) h LEFT JOIN contributions x
        ON x.source_at >= $1 AND x.source_at < $2 AND extract(hour FROM x.source_at AT TIME ZONE $4)=h
        AND ($3::uuid IS NOT NULL OR x.counter_id IN (SELECT id FROM counters WHERE final_product))
      GROUP BY h
    ), pallet_routes AS MATERIALIZED (
      SELECT dest.id AS zone, c.id
      FROM counters c ${packingRouteJoins}
      WHERE ($3::uuid IS NULL OR c.id=$3)
    ), pallet_unpacked AS MATERIALIZED (
      ${unpackedPalletItemsSql('SELECT id FROM pallet_routes', false)}
    ), pallet_waiting AS (
      SELECT r.zone,count(*) AS waiting
      FROM pallet_unpacked e JOIN pallet_routes r ON r.id=e.counter_id ${statusJoins}
      WHERE fix.total>=0 AND ${good}
      GROUP BY r.zone
    ), pallet_packed AS (
      SELECT r.zone,count(*) AS palletized
      FROM pallet_routes r JOIN pallets p ON p.counter_id=r.id AND p.released_at IS NULL
      JOIN pallet_items pi ON pi.pallet_id=p.id AND pi.released_at IS NULL
      WHERE p.created_at >= $1 AND p.created_at < $2 GROUP BY r.zone
    ), active AS (
      SELECT s.actor AS id,s.name,s.job,m.role,s.started_at AS "startedAt",rest.started_at AS "onBreakSince",s.zone_id AS "zoneId",
        (SELECT max(e.recorded_at) FROM events e WHERE e.actor=s.actor AND e.recorded_at >= s.started_at) AS "lastAt"
      FROM shifts s JOIN members m ON m.id=s.actor AND m.active
      LEFT JOIN shift_breaks rest ON rest.shift_id=s.id AND rest.ended_at IS NULL
      WHERE s.ended_at IS NULL
    ), zoned AS (
      SELECT c.zone_id, x.* FROM contributions x JOIN counters c ON c.id=x.counter_id
      WHERE c.zone_id IS NOT NULL AND x.source_at >= $1 AND x.source_at < $2
    ), zone_totals AS (
      SELECT zone_id,
        coalesce(sum(good) FILTER (WHERE mode <> 'set'),0) AS good,
        coalesce(sum(defects) FILTER (WHERE mode <> 'set'),0) AS defects,
        coalesce(sum(good) FILTER (WHERE mode = 'set'),0) AS "setsGood",
        coalesce(sum(defects) FILTER (WHERE mode = 'set'),0) AS "setsDefects",
        coalesce(sum(closed),0) AS closed, max(source_at) AS "lastAt"
      FROM zoned GROUP BY zone_id
    ), zone_hours AS (
      SELECT zone_id, array_agg(good ORDER BY hour) AS hourly FROM (
        SELECT z.id AS zone_id, h.hour, coalesce(sum(x.good),0) AS good
        FROM zones z CROSS JOIN generate_series(0,23) h(hour)
        LEFT JOIN zoned x ON x.zone_id=z.id AND extract(hour FROM x.source_at AT TIME ZONE $4)=h.hour
        GROUP BY z.id, h.hour) t GROUP BY zone_id
    ), zone_defects AS (
      SELECT e.defect_number, c.zone_id FROM events e JOIN batches b ON b.id=e.batch_id JOIN counters c ON c.id=b.counter_id
      WHERE e.defect_number IS NOT NULL AND c.zone_id IS NOT NULL
      UNION ALL
      SELECT k.defect_number, c.zone_id FROM count_corrections k JOIN batches b ON b.id=k.batch_id JOIN counters c ON c.id=b.counter_id
      WHERE k.defect_number IS NOT NULL AND c.zone_id IS NOT NULL
    ), fixes AS (
      SELECT d.zone_id, w.status FROM (
        SELECT DISTINCT ON (defect_number,unit) defect_number,status,at FROM defect_workflow ORDER BY defect_number,unit,version DESC
      ) w JOIN zone_defects d ON d.defect_number=w.defect_number
      WHERE w.at >= $1 AND w.at < $2 AND w.status IN ('good','scrapped')
    ), zone_stats AS (
      SELECT z.id, z.position, coalesce(t.good,0) AS good, coalesce(t.defects,0) AS defects,
        coalesce(t."setsGood",0) AS "setsGood", coalesce(t."setsDefects",0) AS "setsDefects", coalesce(t.closed,0) AS closed,
        t."lastAt", h.hourly,
        (SELECT count(*) FROM active a WHERE a."zoneId"=z.id) AS people,
        (SELECT count(*) FROM active a WHERE a."zoneId"=z.id AND a."onBreakSince" IS NOT NULL) AS resting,
        (SELECT count(*) FROM fixes f WHERE f.zone_id=z.id AND f.status='good') AS repaired,
        (SELECT count(*) FROM fixes f WHERE f.zone_id=z.id AND f.status='scrapped') AS scrapped,
        -- Пост со станцией: людей со сменой там может не быть, живость видна по последней почасовой записи.
        EXISTS (SELECT FROM stations st WHERE st.zone_id=z.id AND st.revoked_at IS NULL AND st.paired_at IS NOT NULL) AS station,
        (SELECT max(se.recorded_at) FROM station_entries se JOIN stations st ON st.id=se.station_id
          WHERE st.zone_id=z.id AND se.removed_at IS NULL AND se.recorded_at >= $1 AND se.recorded_at < $2) AS "stationAt"
      FROM zones z LEFT JOIN zone_totals t ON t.zone_id=z.id LEFT JOIN zone_hours h ON h.zone_id=z.id
      WHERE NOT z.archived AND $3::uuid IS NULL
    )
    SELECT jsonb_build_object(
      'zones',coalesce((SELECT jsonb_agg(to_jsonb(z)-'position' ORDER BY z.position,z.id) FROM zone_stats z),'[]'::jsonb),
      -- Общий выпуск — только конечные изделия; по одному выбранному счётчику — он сам.
      'totals',CASE WHEN $3::uuid IS NOT NULL THEN (SELECT to_jsonb(r)-'counter_id'-'actor'-'g' FROM rolled r WHERE r.g=3)
        ELSE (SELECT jsonb_build_object('good',coalesce(sum(r.good),0),'defects',coalesce(sum(r.defects),0),
          'setsGood',coalesce(sum(r."setsGood"),0),'setsDefects',coalesce(sum(r."setsDefects"),0),'closed',coalesce(sum(r.closed),0))
          FROM rolled r JOIN counters c ON c.id=r.counter_id AND c.final_product WHERE r.g=1) END,
      'finalNames',(SELECT coalesce(jsonb_agg(name ORDER BY name),'[]'::jsonb) FROM counters WHERE final_product),
      'counters',coalesce((SELECT jsonb_agg(to_jsonb(r)-'counter_id'-'actor'-'g' ||
        jsonb_build_object('id',c.id,'name',c.name,'final',c.final_product) ORDER BY c.final_product DESC,c.name,c.id)
        FROM rolled r JOIN counters c ON c.id=r.counter_id WHERE r.g=1),'[]'::jsonb),
      'people',coalesce((SELECT jsonb_agg(to_jsonb(r)-'counter_id'-'actor'-'g' ||
        jsonb_build_object('id',m.id,'name',m.name,'job',m.job,'items',(
          SELECT coalesce(jsonb_agg(jsonb_build_object('id',i.counter_id,'good',i.good,'defects',i.defects,'setsGood',i."setsGood",'setsDefects',i."setsDefects")
            ORDER BY i.good + i."setsGood" DESC),'[]'::jsonb)
          FROM rolled i WHERE i.g=0 AND i.actor=r.actor AND i.counter_id IS NOT NULL)) ORDER BY m.name,m.id)
        FROM rolled r JOIN members m ON m.id=r.actor WHERE r.g=2),'[]'::jsonb),
      -- По часам МСК: нажатия и внесённое вручную — видно, считают по ходу дня или переносят пачкой под конец.
      'hourly',(SELECT jsonb_agg(tapped ORDER BY hour) FROM by_hour),
      'hourlyManual',(SELECT jsonb_agg(manual ORDER BY hour) FROM by_hour),
      'manual',(SELECT jsonb_build_object('manual',r.manual,'tapped',r.tapped) FROM rolled r WHERE r.g=3),
      -- Готовые конечные изделия по часам: кривая темпа дня и сравнение с прошлым рабочим днём.
      'hourlyOutput',(SELECT jsonb_agg(good ORDER BY hour) FROM by_output),
      'schedule',(SELECT jsonb_build_object('starts',to_char(starts,'HH24:MI'),'ends',to_char(ends,'HH24:MI'),
        'lunchStarts',to_char(lunch_starts,'HH24:MI'),'lunchEnds',to_char(lunch_ends,'HH24:MI')) FROM shift_schedule LIMIT 1),
      -- Путь до палета (настраивается у позиций): сколько годных ждут палета сейчас и сколько легло на палеты за период,
      -- всего и по позициям, где палет собирают. Палет относится к позиции по текущей настройке позиции его счётчика.
      'pallet',(SELECT jsonb_build_object('waiting',coalesce(sum(waiting),0),'palletized',coalesce(sum(palletized),0),
        'zones',coalesce(jsonb_agg(jsonb_build_object('id',zone,'waiting',waiting,'palletized',palletized) ORDER BY zone) FILTER (WHERE zone IS NOT NULL),'[]'::jsonb))
        FROM (SELECT groups.zone,coalesce(w.waiting,0) AS waiting,coalesce(p.palletized,0) AS palletized
          FROM (SELECT DISTINCT dest.id AS zone FROM zones src
            JOIN zones dest ON dest.id=src.pallet_zone AND NOT dest.archived WHERE NOT src.archived) groups
          LEFT JOIN pallet_waiting w ON w.zone=groups.zone LEFT JOIN pallet_packed p ON p.zone=groups.zone) q),
      'active',coalesce((SELECT jsonb_agg(a ORDER BY a."startedAt",a.id) FROM active a),'[]'::jsonb)
    ) AS report
  `, [input.from, input.to, input.counter ?? null, input.tz ?? 'Europe/Moscow'])
  return result.report
}
