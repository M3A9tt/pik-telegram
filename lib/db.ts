import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import type { Action, Batch, CountState, Counter, DefectDetails, DuplicateItem, LastAddition, Member, ShiftBreak, ShiftCounts } from './types'
import { manager } from './types'
import { contributionsSql } from './count-contributions'
import { palletCandidateSql } from './pallet-queries'

const globalDatabase = globalThis as typeof globalThis & { pikPool?: Pool }

export function database() {
  const preview = process.env.VERCEL_ENV === 'preview' || process.env.VERCEL_TARGET_ENV === 'preview'
  const connectionString = preview ? process.env.PIK_PREVIEW_DATABASE_URL_20261205C : process.env.DATABASE_URL
  if (!connectionString) throw new Error(preview ? 'PIK_PREVIEW_DATABASE_URL_20261205C is required' : 'DATABASE_URL is required')
  if (preview && connectionString === process.env.DATABASE_URL) throw new Error('Preview must use an isolated database')
  if (globalDatabase.pikPool) return globalDatabase.pikPool
  const pool = new Pool({
    // Neon сам закрывает простаивающие соединения; держим их недолго, чтобы не брать из пула уже закрытое.
    connectionString, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30_000,
  })
  // Без обработчика обрыв простаивающего соединения (Neon, сеть) — необработанное событие 'error',
  // и Node завершает весь серверный процесс. Пул сам выбросит такое соединение и откроет новое.
  pool.on('error', error => console.error('Pik DB idle connection', error.message))
  return globalDatabase.pikPool = pool
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public duplicate?: DuplicateItem) { super(message) }
}

export async function transaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await database().connect()
  let result: T
  try {
    await db.query('BEGIN')
    result = await run(db)
    await db.query('COMMIT')
  } catch (error) {
    // Если соединение оборвалось, ROLLBACK тоже упадёт — наружу должна уйти исходная ошибка, а соединение — из пула.
    let broken: Error | undefined
    await db.query('ROLLBACK').catch(problem => { broken = problem })
    db.release(broken)
    throw error
  }
  db.release()
  return result
}

export const countEditPermission = `(role IN ('admin', 'master') OR COALESCE(count_edit_until > clock_timestamp(), false)) AS can_edit_counts`

export async function member(db: Pool | PoolClient, id: string, lock = false) {
  return (await db.query<Member>(`SELECT *, ${countEditPermission} FROM members WHERE id = $1${lock ? ' FOR SHARE' : ''}`, [id])).rows[0]
}

export async function currentBatch(db: PoolClient, counterId: string, actorId?: string) {
  const { rows: [batch] } = await db.query<Batch>(`
    SELECT b.id,b.number,b.label,b.target,b.good,b.defects,b.mode,b.mode_version AS "modeVersion",
      CASE WHEN last.actor=$2 AND NOT last.removed THEN last.id END AS "lastItem",
      COALESCE(last.actor=$2 AND last.defect,false) AS "lastItemDefect",
      CASE WHEN last.actor=$2 AND NOT last.removed THEN last.serial END AS "lastItemSerial"
    FROM batches b
    LEFT JOIN LATERAL (
      SELECT u.id,u.actor,u.serial,
        EXISTS (SELECT FROM events d WHERE d.item_id=u.id AND d.kind='defect') AS defect,
        EXISTS (SELECT FROM count_correction_entries e WHERE e.source_id=u.id AND e.good_delta<0) AS removed
      -- Своя последняя штука, а не последняя в партии: на общем счётчике тап напарника
      -- не отнимает права отметить брак своей штуки. Индекс events_batch_actor.
      FROM events u WHERE u.batch_id=b.id AND u.actor=$2 AND u.kind='unit'
      ORDER BY u.seq DESC LIMIT 1
    ) last ON true
    WHERE b.counter_id=$1 AND b.closed_at IS NULL AND b.deleted_at IS NULL
  `, [counterId, actorId ?? null])
  if (!batch) throw new HttpError(404, 'Счётчик не найден')
  return batch
}

// Read the next identity without reserving it or moving the shared sequence.
export const nextPalletNumberSql = '(SELECT (CASE WHEN is_called THEN last_value+1 ELSE last_value END)::text FROM pallets_number_seq)'

export async function countState(db: Pool | PoolClient, counterId: string, actor: Member): Promise<CountState> {
  const result = await db.query<Batch & { unit: string[]; close: string[]; breaks: ShiftBreak[]; scanReminder: boolean; lastAddition: LastAddition | null; counterTotals: CountState['counterTotals']; shiftTotals: ShiftCounts | null; nextPalletNumber: string | null; pendingPalletSets: number | null }>(`
    WITH scoped_batches AS (
      SELECT id, counter_id, mode, closed_at, good, defects FROM batches WHERE counter_id=$1 AND deleted_at IS NULL
    ), counter_totals AS (
      SELECT count(*) FILTER (WHERE closed_at IS NOT NULL) AS closed,
        coalesce(sum(good) FILTER (WHERE mode <> 'set'),0) AS piece_good,
        coalesce(sum(defects) FILTER (WHERE mode <> 'set'),0) AS piece_defects,
        coalesce(sum(good) FILTER (WHERE mode = 'set'),0) AS set_good,
        coalesce(sum(defects) FILTER (WHERE mode = 'set'),0) AS set_defects
      FROM scoped_batches
    ), current_shift AS (
      SELECT s.id, s.started_at, s.ended_at
      FROM shifts s JOIN shift_actions a ON a.id = s.id
      WHERE s.actor = $2
      ORDER BY a.seq DESC LIMIT 1
    ), contributions AS (
      ${contributionsSql('(SELECT started_at FROM current_shift)')}
    ), shift_totals AS (
      SELECT
        COALESCE(sum(closed),0) AS closed,
        COALESCE(sum(good) FILTER (WHERE mode <> 'set'),0) AS good,
        COALESCE(sum(defects) FILTER (WHERE mode <> 'set'),0) AS defects,
        COALESCE(sum(good) FILTER (WHERE mode = 'set'),0) AS sets_good,
        COALESCE(sum(defects) FILTER (WHERE mode = 'set'),0) AS sets_defects
      FROM contributions CROSS JOIN current_shift
      WHERE source_at >= current_shift.started_at
        AND source_at < COALESCE(current_shift.ended_at, statement_timestamp())
    ), state AS MATERIALIZED (
      SELECT b.id, b.number, b.label, b.target, b.mode, b.mode_version AS "modeVersion", (b.mode<>'set' AND c.scan_reminder) AS "scanReminder",
        b.good, b.defects, CASE WHEN last.actor=$2 AND NOT last.removed THEN last.id END AS "lastItem",
        COALESCE(last.actor=$2 AND last.defect, false) AS "lastItemDefect",
        CASE WHEN last.actor=$2 AND NOT last.removed THEN last.serial END AS "lastItemSerial",
        ARRAY(SELECT e.tapped_at FROM events e JOIN batches p ON p.id = e.batch_id
          WHERE p.counter_id = b.counter_id AND p.deleted_at IS NULL AND e.actor = $2 AND e.kind = 'unit'
            AND e.tapped_at > statement_timestamp() - interval '1 day' ORDER BY e.tapped_at DESC, e.seq DESC LIMIT 2) AS unit,
        ARRAY(SELECT e.tapped_at FROM events e JOIN batches p ON p.id = e.batch_id
          WHERE p.counter_id = b.counter_id AND p.deleted_at IS NULL AND e.actor = $2 AND e.kind = 'close'
            AND e.tapped_at > statement_timestamp() - interval '1 day' ORDER BY e.tapped_at DESC, e.seq DESC LIMIT 2) AS close
      FROM batches b JOIN counters c ON c.id = b.counter_id
      LEFT JOIN LATERAL (SELECT u.id,u.actor,u.serial, EXISTS (SELECT FROM events d WHERE d.item_id = u.id AND d.kind = 'defect') AS defect,
        EXISTS (SELECT FROM count_correction_entries e WHERE e.source_id = u.id AND e.good_delta < 0) AS removed
        FROM events u WHERE u.batch_id = b.id AND u.actor = $2 AND u.kind = 'unit'
        ORDER BY u.seq DESC LIMIT 1) last ON true
      WHERE b.counter_id = $1 AND b.closed_at IS NULL AND b.deleted_at IS NULL
    )
    SELECT state.*, COALESCE((
      SELECT json_agg(json_build_object('id', r.id, 'startedAt', r.started_at, 'endedAt', r.ended_at))
      FROM shifts s JOIN shift_breaks r ON r.shift_id = s.id
      WHERE s.actor = $2 AND (r.ended_at IS NULL OR r.ended_at > LEAST(state.unit[1], state.unit[2], state.close[1], state.close[2]))
    ), '[]'::json) AS breaks, (
      SELECT json_build_object('name',m.name,'job',m.job,'at',addition.at)
      FROM (
        SELECT actor,at FROM (
          SELECT e.actor,e.tapped_at AS at FROM batches b
          CROSS JOIN LATERAL (
            SELECT actor,tapped_at FROM events
            WHERE batch_id=b.id AND kind='unit' ORDER BY tapped_at DESC,seq DESC LIMIT 1
          ) e WHERE b.counter_id=$1 AND b.deleted_at IS NULL
          UNION ALL
          SELECT a.editor,a.recorded_at FROM batches b
          CROSS JOIN LATERAL (
            SELECT editor,recorded_at FROM count_corrections
            WHERE batch_id=b.id AND
              (after_values->>'good')::bigint + (after_values->>'defects')::bigint >
              (before_values->>'good')::bigint + (before_values->>'defects')::bigint
            ORDER BY recorded_at DESC,id DESC LIMIT 1
          ) a WHERE b.counter_id=$1 AND b.deleted_at IS NULL
        ) additions ORDER BY at DESC LIMIT 1
      ) addition JOIN members m ON m.id=addition.actor
    ) AS "lastAddition", json_build_object(
      'closed',counter_totals.closed,
      'pieces',json_build_object('good',counter_totals.piece_good,'defects',counter_totals.piece_defects,'total',counter_totals.piece_good+counter_totals.piece_defects),
      'sets',json_build_object('good',counter_totals.set_good,'defects',counter_totals.set_defects,'total',counter_totals.set_good+counter_totals.set_defects)
    ) AS "counterTotals", CASE WHEN current_shift.id IS NOT NULL THEN json_build_object(
      'shiftId',current_shift.id,'closed',shift_totals.closed,
      -- Общий счётчик: сколько за эту смену насчитал каждый, кто в нём считал.
      'mine',(SELECT json_build_object('good',COALESCE(sum(c.good),0),'defects',COALESCE(sum(c.defects),0))
        FROM contributions c WHERE c.actor = $2 AND (c.mode = 'set') = (state.mode = 'set')
        AND c.source_at >= current_shift.started_at AND c.source_at < COALESCE(current_shift.ended_at, statement_timestamp())),
      'crew',(SELECT COALESCE(json_agg(json_build_object('name',p.name,'good',p.good,'defects',p.defects) ORDER BY p.since),'[]'::json) FROM (
        SELECT m.name, sum(c.good) AS good, sum(c.defects) AS defects, min(c.source_at) AS since
        FROM contributions c JOIN members m ON m.id = c.actor WHERE c.actor <> $2 AND (c.mode = 'set') = (state.mode = 'set')
          AND c.source_at >= current_shift.started_at AND c.source_at < COALESCE(current_shift.ended_at, statement_timestamp())
        GROUP BY m.id, m.name) p),
      'pieces', json_build_object('good',shift_totals.good,'defects',shift_totals.defects,'total',shift_totals.good+shift_totals.defects),
      'sets', json_build_object('good',shift_totals.sets_good,'defects',shift_totals.sets_defects,'total',shift_totals.sets_good+shift_totals.sets_defects)
    ) END AS "shiftTotals",
    CASE WHEN state.mode='set' THEN ${nextPalletNumberSql} END AS "nextPalletNumber",
    CASE WHEN state.mode='set' THEN (
      SELECT count(*)::int ${palletCandidateSql('$1', '$3', '$2')}
    ) END AS "pendingPalletSets"
    FROM state CROSS JOIN counter_totals CROSS JOIN shift_totals LEFT JOIN current_shift ON true
  `, [counterId, actor.id, manager(actor.role)])
  if (!result.rows[0]) throw new HttpError(404, 'Счётчик не найден')
  const { unit, close, breaks, scanReminder, lastAddition, counterTotals, shiftTotals, nextPalletNumber, pendingPalletSets, ...batch } = result.rows[0]
  return { batch, unit, close, breaks, scanReminder, lastAddition, counterTotals, shiftTotals: shiftTotals ?? undefined, nextPalletNumber: nextPalletNumber ?? undefined, pendingPalletSets: pendingPalletSets ?? undefined }
}

/** Вторая и дальше причины брака штуки. Повтор действия их не удваивает: ключ — номер брака и место в списке. */
export async function saveMoreReasons(db: Pick<PoolClient, 'query'>, defectNumber: string, more: DefectDetails[] = []) {
  if (!more.length) return
  await db.query(`
    INSERT INTO defect_reasons (defect_number,position,subject,detail)
    SELECT $1,position,subject,detail FROM unnest($2::text[],$3::text[]) WITH ORDINALITY AS r(subject,detail,position)
    ON CONFLICT DO NOTHING
  `, [defectNumber, more.map(reason => reason.subject), more.map(reason => reason.detail)])
}

export async function defectCode(db: PoolClient, number: string | null, unit = 0) {
  if (!number) return undefined
  const { rows } = await db.query<{ code: string }>(`
    SELECT 'Б-' || l.name || '-' || COALESCE(
      (SELECT number FROM defect_list_positions WHERE defect_number=$1 AND unit=$2),
      (SELECT list_number FROM defect_ticket_edits WHERE defect_number=$1 AND unit=$2 ORDER BY revision DESC LIMIT 1),
      lower(r.span)+$2::int-r.first_unit
    ) AS code
    FROM defect_list_ranges r JOIN defect_lists l ON l.key=r.list_key
    WHERE r.defect_number=$1 AND $2::int>=r.first_unit AND $2::int-r.first_unit<upper(r.span)-lower(r.span)
  `, [number, unit])
  return rows[0]?.code
}

export async function ensureSerialAvailable(db: PoolClient, counterId: string, serial: string, except?: string, defect?: { number: string; unit: number }) {
  // A legacy four-digit entry is too short to identify an individual item.
  if (/^[0-9]{4}$/.test(serial)) return
  const { rows: [existing] } = await db.query<{ item: string | null; defect: string | null; unit: number }>(`
    SELECT * FROM (
    SELECT e.id AS item, d.defect_number AS defect, 0 AS unit
    FROM events e JOIN batches b ON b.id=e.batch_id LEFT JOIN events d ON d.item_id=e.id AND d.kind='defect'
    WHERE b.counter_id=$1 AND b.deleted_at IS NULL AND e.kind='unit' AND e.serial IS NOT NULL
      AND (upper(e.serial)=upper($2)
        OR ($2 ~ '^[0-9]{7}$' AND right(e.serial,7)=$2)
        OR (e.serial ~ '^[0-9]{7}$' AND upper(e.serial)=right($2,7)))
      AND ($3::uuid IS NULL OR e.id<>$3)
      AND COALESCE((SELECT SUM(r.good_delta+r.defects_delta) FROM count_correction_entries r WHERE r.source_id=e.id),0)>=0
    UNION ALL
    SELECT NULL::uuid, p.defect_number, p.unit FROM defect_position_serials p
    JOIN count_corrections c ON c.defect_number=p.defect_number JOIN batches b ON b.id=c.batch_id
    WHERE p.counter_id=$1 AND b.deleted_at IS NULL AND (upper(p.serial)=upper($2)
      OR ($2 ~ '^[0-9]{7}$' AND right(p.serial,7)=$2)
      OR (p.serial ~ '^[0-9]{7}$' AND upper(p.serial)=right($2,7)))
      AND ($4::bigint IS NULL OR (p.defect_number,p.unit)<>($4,$5))
      AND NOT EXISTS (SELECT FROM defect_accounting_exclusions x
        WHERE x.defect_number=p.defect_number AND NOT x.repaired AND x.units @> p.unit::bigint)
      AND NOT EXISTS (SELECT FROM defect_workflow w JOIN count_correction_entries x ON x.source_id=w.id
        WHERE w.defect_number=p.defect_number AND w.unit=p.unit AND w.status='good' AND x.good_delta<0)
    ) matches ORDER BY (defect IS NOT NULL) DESC,defect,unit,item LIMIT 1
  `, [counterId, serial, except ?? null, defect?.number ?? null, defect?.unit ?? null])
  if (existing) {
    const code = await defectCode(db, existing.defect, existing.unit)
    throw new HttpError(409, 'Этот серийный номер уже учтён в счётчике.', {
      itemId: existing.item ?? undefined, defectCode: code,
    })
  }
}

/** Отмена своего последнего тапа: в течение двух минут, пока партия открыта и тап ни к чему не привязан (брак, правки). */
export async function undoTap(db: PoolClient, counterId: string, actor: Member, itemId: string) {
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [counterId])
  if ((await db.query('SELECT 1 FROM undone_taps WHERE id=$1 AND actor=$2', [itemId, actor.id])).rowCount) return
  const tap = (await db.query<{ batch_id: string; serial: string | null; tapped_at: Date; recorded_at: Date; last: boolean }>(`
    SELECT e.batch_id, e.serial, e.tapped_at, e.recorded_at,
      e.seq = (SELECT max(seq) FROM events WHERE batch_id = e.batch_id AND actor = e.actor AND kind IN ('unit','defect')) AS last
    FROM events e JOIN batches b ON b.id = e.batch_id
    WHERE e.id=$1 AND e.actor=$2 AND e.kind='unit' AND b.counter_id=$3 AND b.closed_at IS NULL AND b.deleted_at IS NULL`,
    [itemId, actor.id, counterId])).rows[0]
  if (!tap) throw new HttpError(409, 'Этот тап уже нельзя отменить: партия закрыта или тап не ваш.')
  if (Date.now() - tap.recorded_at.getTime() > 120_000) throw new HttpError(409, 'Отменить можно только в первые две минуты. Дальше — через правку подсчёта.')
  if (!tap.last) throw new HttpError(409, 'После этого тапа вы уже тапали ещё. Исправьте через правку подсчёта.')
  const linked = await db.query(`SELECT 1 FROM events WHERE item_id=$1 AND kind='defect' UNION ALL SELECT 1 FROM item_serial_edits WHERE item_id=$1
    UNION ALL SELECT 1 FROM count_correction_entries WHERE source_id=$1 LIMIT 1`, [itemId])
  if (linked.rowCount) throw new HttpError(409, 'К тапу уже привязан брак или правка. Исправьте через правку подсчёта.')
  // Монитор уже упаковали: отмена оставила бы в коробке или на палете то, чего нет в подсчёте.
  const packed = await db.query(`SELECT 1 FROM box_items WHERE item_id=$1 AND released_at IS NULL
    UNION ALL SELECT 1 FROM pallet_items WHERE item_id=$1 AND released_at IS NULL LIMIT 1`, [itemId])
  if (packed.rowCount) throw new HttpError(409, 'Этот монитор уже в коробке или на палете. Исправьте через правку подсчёта.')
  await db.query('INSERT INTO undone_taps (id, actor, batch_id, serial, tapped_at) VALUES ($1,$2,$3,$4,$5)',
    [itemId, actor.id, tap.batch_id, tap.serial, tap.tapped_at])
  await db.query('DELETE FROM events WHERE id=$1', [itemId])
  await db.query('UPDATE batches SET good = good - 1 WHERE id=$1', [tap.batch_id])
}

/**
 * Смена начинается сама с первой штуки, даже если телефон не успел отправить «Начать смену»
 * (старое состояние, вторая вкладка, сбой). Только для свежего тапа: отложенный тап из прошлого
 * смену задним числом не открывает. Вызывается под замком смены этого человека.
 */
async function startShiftByTap(db: PoolClient, actor: Member, tappedAt: Date) {
  if (Date.now() - tappedAt.getTime() > 15 * 60_000) return false
  if ((await db.query('SELECT 1 FROM shifts WHERE actor=$1 AND ended_at IS NULL', [actor.id])).rowCount) return false
  const { rows: [last] } = await db.query<{ at: Date | null }>('SELECT max(happened_at) AS at FROM shift_actions WHERE actor=$1', [actor.id])
  if (last?.at && last.at > tappedAt) return false
  const id = randomUUID()
  await db.query('INSERT INTO shifts (id, actor, name, job, started_at, planned_end) VALUES ($1,$2,$3,$4,$5,pik_planned_end($5))',
    [id, actor.id, actor.name, actor.job, tappedAt])
  await db.query("INSERT INTO shift_actions (id, actor, kind, happened_at) VALUES ($1,$2,'start',$3)", [id, actor.id, tappedAt])
  // Начал работать во время переклички — значит, на месте.
  await db.query(`INSERT INTO roll_call_marks (roll_call_id, member_id)
    SELECT id, $1 FROM roll_calls WHERE deadline > now() AND started_by <> $1 ON CONFLICT DO NOTHING`, [actor.id])
  return true
}

export async function record(db: PoolClient, counterId: string, actor: Member, action: Action) {
  // A tap and a shift transition by the same operator must agree about the break boundary.
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
  const counter = (await db.query<Pick<Counter, 'target' | 'mode' | 'scan_reminder'>>(
    'SELECT target, mode, scan_reminder FROM counters WHERE id=$1 FOR UPDATE',
    [counterId],
  )).rows[0]
  if (!counter) throw new HttpError(404, 'Счётчик не найден')
  const prior = (await db.query(`SELECT e.actor, e.batch_id, e.kind, e.item_id, e.serial, e.defect_number, b.counter_id, b.close_defect_note,
    (SELECT previous_serial FROM item_serial_edits WHERE item_id=COALESCE(e.item_id,e.id) ORDER BY id LIMIT 1) AS original_serial
    FROM events e JOIN batches b ON b.id = e.batch_id WHERE e.id = $1`, [action.id])).rows[0]
  if (!prior && (await db.query('SELECT 1 FROM undone_taps WHERE id=$1 AND actor=$2', [action.id, actor.id])).rowCount) return undefined
  if (prior) {
    if (prior.counter_id !== counterId || prior.actor !== actor.id || prior.batch_id !== action.batchId ||
        prior.kind !== action.kind || prior.item_id !== (action.itemId ?? null) ||
        (action.serial !== undefined && prior.serial !== action.serial && prior.original_serial !== action.serial) ||
        (action.kind === 'close' && prior.close_defect_note !== (action.closure?.defectType ?? null))) {
      throw new HttpError(409, 'Идентификатор действия уже использован')
    }
    return await defectCode(db, prior.defect_number)
  }
  const tappedAt = new Date(Math.min(action.tappedAt, Date.now()))
  const paused = await db.query(`SELECT 1 FROM shifts s JOIN shift_breaks b ON b.shift_id = s.id
    WHERE s.actor=$1 AND (b.ended_at IS NULL OR (b.started_at <= $2 AND $2 < b.ended_at)) LIMIT 1`, [actor.id, tappedAt])
  if (paused.rowCount) throw new HttpError(409, 'Действие не учтено: сейчас обед. Нажмите «С обеда», чтобы считать.')
  // Пик учитывается только внутри смены. Отложенный тап (без связи) проходит, если был сделан до конца смены.
  // Часы телефона могут отставать: тап до пяти минут раньше начала открытой смены относится к ней.
  const working = await db.query(`SELECT 1 FROM shifts WHERE actor=$1 AND (
    (started_at <= $2 AND (ended_at IS NULL OR $2 < ended_at)) OR
    (ended_at IS NULL AND $2 >= started_at - interval '5 minutes')) LIMIT 1`, [actor.id, tappedAt])
  if (!working.rowCount && !(action.kind === 'unit' && await startShiftByTap(db, actor, tappedAt))) {
    throw new HttpError(409, 'Действие не учтено: смена не идёт. Начните смену, чтобы считать.')
  }
  const batch = await currentBatch(db, counterId, action.kind === 'defect' ? actor.id : undefined)
  if (batch.id !== action.batchId) {
    if (action.kind === 'close' && (await db.query(
      'SELECT 1 FROM batches WHERE id=$1 AND counter_id=$2 AND closed_at IS NOT NULL AND deleted_at IS NULL',
      [action.batchId, counterId],
    )).rowCount) throw new HttpError(409, 'Эту партию уже закрыли. Открыта следующая.')
    throw new HttpError(409, 'Подсчёт изменился. Действие не учтено.')
  }
  if (batch.modeVersion !== (action.modeVersion ?? 0)) {
    throw new HttpError(409, 'Режим счётчика изменился. Действие не учтено.')
  }
  const total = batch.good + batch.defects
  if (action.kind === 'unit' && batch.target !== null && total >= batch.target) {
    throw new HttpError(409, 'Норма уже набрана. Штука не учтена.')
  }
  // Seven typed digits, or a full scanned label that ends with them (SN-4726L00014041).
  if (action.kind === 'unit' && batch.mode !== 'set' && counter.scan_reminder && !/[0-9]{7}$/.test(action.serial ?? '')) {
    throw new HttpError(400, 'Введите последние 7 цифр серийного номера.')
  }
  if (action.kind === 'defect' && (batch.lastItem !== action.itemId || batch.lastItemDefect)) {
    throw new HttpError(409, 'Брак может отметить только автор последнего тапа.')
  }
  if (action.kind === 'close') {
    if (batch.target === null) throw new HttpError(409, 'У поштучного счётчика нет партий.')
    if (!batch.good && !batch.defects) throw new HttpError(409, 'Пустую партию закрыть нельзя.')
    const confirmation = action.closure
    if ((confirmation && (confirmation.good !== batch.good || confirmation.defects !== batch.defects)) ||
        (!confirmation && (total < batch.target || batch.defects > 0))) {
      throw new HttpError(409, 'Проверьте количество и подтвердите закрытие партии.')
    }
  }
  if (action.kind === 'defect' && !action.report) throw new HttpError(400, 'Заполните отчёт о браке.')
  const serial = action.kind === 'defect' ? batch.lastItemSerial ?? action.serial : action.serial
  if (action.kind === 'defect' && batch.lastItemSerial && action.serial && batch.lastItemSerial !== action.serial) {
    throw new HttpError(409, 'У последнего тапа уже другой серийный номер.')
  }
  if (serial && (action.kind === 'unit' || !batch.lastItemSerial)) {
    await ensureSerialAvailable(db, counterId, serial)
    if (action.kind === 'defect') {
      await db.query('UPDATE events SET serial=$2 WHERE id=$1', [action.itemId, serial])
    }
  }
  const event = (await db.query<{ defect_number: string | null }>(`INSERT INTO events
    (id,batch_id,actor,kind,item_id,tapped_at,defect_subject,defect_detail,serial)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    RETURNING defect_number`,
    [action.id, batch.id, actor.id, action.kind, action.itemId ?? null, tappedAt, action.report?.subject, action.report?.detail, serial])).rows[0]
  if (action.kind === 'unit') await db.query('UPDATE batches SET good = good + 1 WHERE id = $1', [batch.id])
  if (action.kind === 'defect') {
    await db.query('UPDATE batches SET good = good - 1, defects = defects + 1 WHERE id = $1', [batch.id])
    if (event.defect_number) await saveMoreReasons(db, event.defect_number, action.report?.more)
  }
  if (action.kind === 'close') {
    await db.query(`UPDATE batches SET closed_at=clock_timestamp(),closed_by=$2,closer_name=$3,closer_job=$4,close_defect_note=$5
      WHERE id=$1`, [batch.id, actor.id, actor.name, actor.job, action.closure?.defectType ?? null])
    await db.query('INSERT INTO batches (id,counter_id,number,target,mode) VALUES (gen_random_uuid(),$1,$2,$3,$4)',
      [counterId, batch.number + 1, counter.target, counter.mode])
  }
  return await defectCode(db, event.defect_number)
}

/**
 * Пачка «+1» одним заходом: блокировки, смена, партия и норма проверяются один раз, вставка — одним запросом.
 * Раньше каждая штука шла через record() — около восьми запросов на штуку, 200 штук ≈ 1600 обращений к базе.
 * Уже записанные (повторная отправка) и отменённые идентификаторы пропускаются, как в record().
 */
export async function recordUnits(db: PoolClient, counterId: string, actor: Member,
  input: { ids: string[]; batchId: string; tappedAt: number; modeVersion?: number }) {
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
  const counter = (await db.query<Pick<Counter, 'mode' | 'scan_reminder'>>('SELECT mode, scan_reminder FROM counters WHERE id=$1 FOR UPDATE', [counterId])).rows[0]
  if (!counter) throw new HttpError(404, 'Счётчик не найден')
  const known = (await db.query<{ id: string; ok: boolean; undone: boolean }>(`
    SELECT x.id, e.id IS NOT NULL AND b.counter_id=$2 AND e.actor=$3 AND e.batch_id=$4 AND e.kind='unit' AND e.item_id IS NULL AS ok,
      e.id IS NULL AS undone
    FROM unnest($1::uuid[]) AS x(id)
    LEFT JOIN events e ON e.id=x.id LEFT JOIN batches b ON b.id=e.batch_id
    WHERE e.id IS NOT NULL OR EXISTS (SELECT FROM undone_taps u WHERE u.id=x.id AND u.actor=$3)`,
    [input.ids, counterId, actor.id, input.batchId])).rows
  if (known.some(row => !row.undone && !row.ok)) throw new HttpError(409, 'Идентификатор действия уже использован')
  const skip = new Set(known.map(row => row.id.toLowerCase()))
  const fresh = input.ids.filter(id => !skip.has(id.toLowerCase()))
  if (!fresh.length) return
  const tappedAt = new Date(Math.min(input.tappedAt, Date.now()))
  const { rows: [gate] } = await db.query<{ paused: boolean; working: boolean }>(`SELECT
    EXISTS (SELECT FROM shifts s JOIN shift_breaks b ON b.shift_id = s.id
      WHERE s.actor=$1 AND (b.ended_at IS NULL OR (b.started_at <= $2 AND $2 < b.ended_at))) AS paused,
    EXISTS (SELECT FROM shifts WHERE actor=$1 AND ((started_at <= $2 AND (ended_at IS NULL OR $2 < ended_at)) OR
      (ended_at IS NULL AND $2 >= started_at - interval '5 minutes'))) AS working`, [actor.id, tappedAt])
  if (gate.paused) throw new HttpError(409, 'Действие не учтено: сейчас обед. Нажмите «С обеда», чтобы считать.')
  if (!gate.working && !await startShiftByTap(db, actor, tappedAt)) {
    throw new HttpError(409, 'Действие не учтено: смена не идёт. Начните смену, чтобы считать.')
  }
  const batch = (await db.query<{ id: string; target: number | null; good: number; defects: number; mode: string; modeVersion: number }>(
    `SELECT id, target, good, defects, mode, mode_version AS "modeVersion" FROM batches
     WHERE counter_id=$1 AND closed_at IS NULL AND deleted_at IS NULL FOR UPDATE`, [counterId])).rows[0]
  if (!batch) throw new HttpError(404, 'Счётчик не найден')
  if (batch.id !== input.batchId) throw new HttpError(409, 'Подсчёт изменился. Действие не учтено.')
  if (batch.modeVersion !== (input.modeVersion ?? 0)) throw new HttpError(409, 'Режим счётчика изменился. Действие не учтено.')
  if (batch.mode !== 'set' && counter.scan_reminder) throw new HttpError(400, 'Введите последние 7 цифр серийного номера.')
  if (batch.target !== null && batch.good + batch.defects + fresh.length > batch.target) {
    throw new HttpError(409, `Норма ${batch.target}, набрано ${batch.good + batch.defects}. Столько штук не поместится.`)
  }
  // Порядок важен: последний идентификатор получает наибольший seq — его отменяет «Отменить последний тап».
  await db.query(`INSERT INTO events (id,batch_id,actor,kind,tapped_at)
    SELECT x.id, $2, $3, 'unit', $4 FROM unnest($1::uuid[]) WITH ORDINALITY AS x(id, n) ORDER BY n`,
    [fresh, batch.id, actor.id, tappedAt])
  await db.query('UPDATE batches SET good = good + $2 WHERE id = $1', [batch.id, fresh.length])
}
