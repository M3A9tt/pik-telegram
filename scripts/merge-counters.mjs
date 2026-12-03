// Сливает лишние счётчики в настоящие, не теряя ни одной записи.
//
//   node --env-file=.env.local scripts/merge-counters.mjs "Тест 1 декабря=>Мониторы" "Удали это=>Корыто"
//       — проверка: всё делается в транзакции, печатается отчёт, транзакция откатывается.
//   ... --apply — то же самое, но транзакция фиксируется.
//
// Что происходит с каждой парой «источник => цель»:
//   • закрытые и удалённые партии источника переезжают в цель с новыми номерами после последней партии цели;
//     в подпись партии дописывается, откуда она пришла («Тест Мониторы №3»);
//   • открытая партия источника вливается в открытую партию цели (записи, годные и брак), если у цели она есть;
//   • номера брака не меняются: они хранятся по номеру записи, а не по счётчику (Б-Корыта-1 останется Б-Корыта-1);
//   • серийники брака переходят к цели; источник удаляется, когда в нём не осталось ни одной записи.
// Скрипт останавливается и ничего не меняет, если слияние не может сохранить итоги (разные единицы счёта,
// правки на открытой партии, открытая партия цели — партия с нормой, конфликт старой нумерации брака).

import pg from 'pg'

const apply = process.argv.includes('--apply')
const pairs = process.argv.slice(2).filter(arg => arg !== '--apply').map(arg => {
  const [source, target] = arg.split('=>').map(part => part?.trim())
  if (!source || !target || source === target) throw new Error(`Неверная пара «${arg}». Формат: "Источник=>Цель"`)
  return { source, target }
})
if (!pairs.length) throw new Error('Укажите хотя бы одну пару "Источник=>Цель"')
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const db = await pool.connect()

async function totals(ids) {
  const { rows: [row] } = await db.query(`
    SELECT
      COALESCE(SUM(b.good) FILTER (WHERE b.deleted_at IS NULL),0)::int AS good,
      COALESCE(SUM(b.defects) FILTER (WHERE b.deleted_at IS NULL),0)::int AS defects,
      COUNT(*) FILTER (WHERE b.closed_at IS NOT NULL AND b.deleted_at IS NULL)::int AS closed,
      (SELECT COUNT(*) FROM events e JOIN batches x ON x.id=e.batch_id WHERE x.counter_id = ANY($1) AND e.kind='unit')::int AS units,
      (SELECT COUNT(*) FROM events e JOIN batches x ON x.id=e.batch_id WHERE x.counter_id = ANY($1) AND e.kind='defect')::int AS defect_events,
      (SELECT COUNT(*) FROM events e JOIN batches x ON x.id=e.batch_id WHERE x.counter_id = ANY($1) AND e.kind='close')::int AS closes
    FROM batches b WHERE b.counter_id = ANY($1)`, [ids])
  return row
}

// Номер брака, как его показывает приложение (тот же запрос, что defectCode в lib/db.ts).
async function defectCodes() {
  const { rows } = await db.query(`
    SELECT e.defect_number::text AS number, 'Б-' || l.name || '-' || COALESCE(
      (SELECT number FROM defect_list_positions WHERE defect_number=e.defect_number AND unit=0),
      (SELECT list_number FROM defect_ticket_edits WHERE defect_number=e.defect_number AND unit=0 ORDER BY revision DESC LIMIT 1),
      lower(r.span)-r.first_unit) AS code
    FROM events e JOIN defect_list_ranges r ON r.defect_number=e.defect_number JOIN defect_lists l ON l.key=r.list_key
    WHERE e.defect_number IS NOT NULL AND r.first_unit=0`)
  return new Map(rows.map(row => [row.number, row.code]))
}

const report = []
let failed = false
try {
  await db.query('BEGIN')
  await db.query('SELECT pg_advisory_xact_lock(741060119)')
  const codesBefore = await defectCodes()
  const everything = await db.query('SELECT array_agg(id) AS ids FROM counters')
  const globalBefore = await totals(everything.rows[0].ids)

  for (const { source, target } of pairs) {
    const found = (await db.query('SELECT id, name, mode, target FROM counters WHERE name = ANY($1) FOR UPDATE', [[source, target]])).rows
    const src = found.find(row => row.name === source), dst = found.find(row => row.name === target)
    if (!src) throw new Error(`Нет счётчика «${source}»`)
    if (!dst) throw new Error(`Нет счётчика «${target}»`)
    const before = await totals([src.id, dst.id])

    const conflicts = (await db.query(`
      SELECT right(a.serial,7) AS serial, a.tapped_at AS source_at, b.tapped_at AS target_at
      FROM events a JOIN batches ab ON ab.id=a.batch_id, events b JOIN batches bb ON bb.id=b.batch_id
      WHERE ab.counter_id=$1 AND bb.counter_id=$2 AND a.kind='unit' AND b.kind='unit'
        AND ab.deleted_at IS NULL AND bb.deleted_at IS NULL AND a.serial IS NOT NULL AND b.serial IS NOT NULL
        AND right(a.serial,7)=right(b.serial,7) AND a.serial !~ '^[0-9]{4}$'
      ORDER BY 1`, [src.id, dst.id])).rows

    const open = (await db.query(`SELECT * FROM batches WHERE counter_id=$1 AND closed_at IS NULL AND deleted_at IS NULL`, [dst.id])).rows[0]
    const batches = (await db.query(`SELECT * FROM batches WHERE counter_id=$1 ORDER BY number FOR UPDATE`, [src.id])).rows
    let next = (await db.query('SELECT COALESCE(MAX(number),0)+1 AS next FROM batches WHERE counter_id=$1', [dst.id])).rows[0].next
    const moved = [], poured = []
    for (const batch of batches) {
      const isOpen = batch.closed_at === null && batch.deleted_at === null
      if (isOpen && open) {
        // Две открытые партии быть не может: записи открытой партии источника вливаются в открытую партию цели.
        if (open.mode === 'batch') throw new Error(`«${target}»: открытая партия цели с нормой ${open.target} — сначала закройте её`)
        if ((batch.mode === 'set') !== (open.mode === 'set')) throw new Error(`«${source}» считает ${batch.mode === 'set' ? 'комплекты' : 'штуки'}, а «${target}» — ${open.mode === 'set' ? 'комплекты' : 'штуки'}`)
        const corrections = (await db.query('SELECT COUNT(*)::int AS n FROM count_corrections WHERE batch_id=$1', [batch.id])).rows[0].n
        if (corrections) throw new Error(`«${source}» №${batch.number}: на открытой партии есть правки — слейте вручную`)
        await db.query('UPDATE events SET batch_id=$1 WHERE batch_id=$2', [open.id, batch.id])
        await db.query('UPDATE batches SET good=good+$1, defects=defects+$2 WHERE id=$3', [batch.good, batch.defects, open.id])
        await db.query('DELETE FROM batches WHERE id=$1', [batch.id])
        poured.push(`№${batch.number} (годные ${batch.good}, брак ${batch.defects}) → открытая №${open.number}`)
      } else {
        const label = (batch.label ? batch.label + ' · ' : '') + `${source} №${batch.number}`
        await db.query('UPDATE batches SET counter_id=$1, number=$2, label=$3 WHERE id=$4', [dst.id, next, label.slice(0, 80), batch.id])
        moved.push(`№${batch.number} → №${next}`)
        next++
      }
    }
    await db.query('UPDATE defect_position_serials SET counter_id=$1 WHERE counter_id=$2', [dst.id, src.id])
    if ((await db.query("SELECT to_regclass('defect_counter_numbers') IS NOT NULL AS present")).rows[0].present) {
      const legacy = (await db.query('SELECT COUNT(*)::int AS n FROM defect_counter_numbers WHERE counter_id=$1', [src.id])).rows[0].n
      if (legacy) throw new Error(`«${source}»: есть старая нумерация брака по счётчику (${legacy}) — нужна ручная проверка`)
    }
    if (await db.query('SELECT to_regclass($1) IS NOT NULL AS present', ['production_crews']).then(r => r.rows[0].present)) {
      await db.query('UPDATE production_crews SET counter_id=$1 WHERE counter_id=$2', [dst.id, src.id])
    }
    await db.query('DELETE FROM defect_counter_lists WHERE counter_id=$1', [src.id])
    await db.query('DELETE FROM counters WHERE id=$1', [src.id])

    const after = await totals([dst.id])
    const same = ['good', 'defects', 'closed', 'units', 'defect_events', 'closes'].every(key => before[key] === after[key])
    if (!same) throw new Error(`«${source}» → «${target}»: итоги разошлись ${JSON.stringify({ before, after })}`)
    report.push({ source, target, before, after, moved, poured, conflicts })
  }

  const globalAfter = await totals((await db.query('SELECT array_agg(id) AS ids FROM counters')).rows[0].ids)
  const codesAfter = await defectCodes()
  const changedCodes = [...codesBefore].filter(([number, code]) => codesAfter.get(number) !== code)
  if (JSON.stringify(globalBefore) !== JSON.stringify(globalAfter)) throw new Error(`Итоги цеха разошлись ${JSON.stringify({ globalBefore, globalAfter })}`)
  if (changedCodes.length) throw new Error(`Изменились номера брака: ${changedCodes.slice(0, 5).map(([n, c]) => c + ' → ' + codesAfter.get(n)).join(', ')}`)

  for (const item of report) {
    console.log(`\n«${item.source}» → «${item.target}»`)
    console.log(`  годные ${item.after.good}, брак ${item.after.defects}, закрытых партий ${item.after.closed}, записей ${item.after.units} — совпадает с суммой до слияния`)
    if (item.moved.length) console.log(`  партии: ${item.moved.join(', ')}`)
    if (item.poured.length) console.log(`  влито: ${item.poured.join(', ')}`)
    if (item.conflicts.length) console.log(`  ВНИМАНИЕ: ${item.conflicts.length} серийн. уже были в «${item.target}» (одно изделие посчитано дважды): ${item.conflicts.map(c => c.serial).join(', ')}`)
  }
  console.log(`\nИтоги цеха не изменились: годные ${globalAfter.good}, брак ${globalAfter.defects}. Номера брака не изменились (${codesAfter.size}).`)
  await db.query(apply ? 'COMMIT' : 'ROLLBACK')
  console.log(apply ? 'Готово: изменения сохранены.' : 'Проверка: ничего не сохранено. Для применения добавьте --apply.')
} catch (error) {
  failed = true
  await db.query('ROLLBACK').catch(() => {})
  console.error('Остановлено, база не изменена:', error.message)
} finally {
  db.release()
  await pool.end()
  if (failed) process.exitCode = 1
}
