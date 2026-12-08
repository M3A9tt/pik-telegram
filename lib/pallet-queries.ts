export const statusJoins = `
  LEFT JOIN events d ON d.item_id=e.id AND d.kind='defect'
  LEFT JOIN LATERAL (
    SELECT status FROM defect_workflow WHERE defect_number=d.defect_number AND unit=0 ORDER BY version DESC LIMIT 1
  ) w ON true
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(good_delta+defects_delta),0) AS total,COALESCE(sum(defects_delta),0) AS defects
    FROM count_correction_entries WHERE source_id=e.id
  ) fix
`
export const good = "(fix.defects + (d.id IS NOT NULL)::int <= 0 OR w.status='good')"

/** Счётчики позиций, у которых настроен путь до палета («Годные идут на палет в…»): их годные сразу ждут палета. */
export const palletSourceSql = `SELECT c.id FROM counters c JOIN zones z ON z.id=c.zone_id WHERE z.pallet_zone IS NOT NULL AND NOT z.archived`

/** Годные изделия, которые ещё не в палете. */
export const freeGoodSql = `
  FROM events e JOIN batches b ON b.id=e.batch_id
  JOIN members m ON m.id=e.actor
  ${statusJoins}
  WHERE b.deleted_at IS NULL AND e.kind='unit' AND fix.total>=0 AND ${good}
    AND NOT EXISTS (SELECT FROM pallet_items pi WHERE pi.item_id=e.id AND pi.released_at IS NULL)
`

/** Не лежит в коробке (коробку целиком кладут на палет отдельно). */
export const looseSql = `AND NOT EXISTS (SELECT FROM box_items bi WHERE bi.item_id=e.id AND bi.released_at IS NULL)`

// Своё оператор пакует сам; изделия с позиций, где настроен путь до палета, пакует любой — палет собирают другие люди.
export const palletCandidateSql = (counter: string, admin: string, viewer: string) => `
  ${freeGoodSql}
    AND b.counter_id=${counter}
    AND (${admin}::boolean OR e.actor=${viewer} OR b.counter_id IN (${palletSourceSql}))
    ${looseSql}
`

