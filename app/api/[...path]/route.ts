import { randomBytes, randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { session, setSession, telegramIdentity } from '../../../lib/auth'
import { countState, database, HttpError, member, record, transaction } from '../../../lib/db'
import { summary } from '../../../lib/summary'
import { recordShift, shiftReport, shiftState } from '../../../lib/shifts'
import { shiftKinds, type Member, type Role } from '../../../lib/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const id = z.uuid()
const text = z.string().trim().min(1).max(80)
const label = z.string().trim().max(80)
const target = z.number().int().min(1).max(1_000_000)
const role = z.enum(['admin', 'operator', 'viewer'])
const todayCutoff = Date.UTC(2020, 0, 1)
const tapTime = z.number().int().min(todayCutoff).max(8_640_000_000_000_000)
const action = z.object({
  id, batchId: id, kind: z.enum(['unit', 'defect', 'close']),
  tappedAt: tapTime,
  itemId: id.optional(),
}).refine(value => (value.kind === 'defect') === Boolean(value.itemId))

function allow(user: Member | undefined, required?: Role) {
  if (!user?.active) throw new HttpError(403, 'Доступ к команде закрыт.')
  if (required && user.role !== 'admin' && user.role !== required) throw new HttpError(403, 'Недостаточно прав.')
  return user
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function body(request: NextRequest) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    throw new HttpError(415, 'Ожидаются данные JSON.')
  }
  try { return await request.json() } catch { throw new HttpError(400, 'Некорректные данные запроса.') }
}

type Context = { params: Promise<{ path: string[] }> }

async function handle(request: NextRequest, context: Context) {
  const { path } = await context.params
  const route = path.join('/')
  const method = request.method
  try {
    if (route === 'health' && method === 'GET') {
      await database().query('SELECT 1 FROM members LIMIT 1')
      return json({ status: 'ok' })
    }

    if (route === 'auth' && method === 'POST') {
      const { initData } = z.object({ initData: z.string().min(1).max(8192) }).parse(await body(request))
      const identity = telegramIdentity(initData)
      if (!identity) throw new HttpError(401, 'Откройте приложение заново из Telegram.')
      if (identity.id === process.env.PIK_ADMIN_TELEGRAM_ID) {
        await database().query(`INSERT INTO members (id,name,job,role) VALUES ($1,$2,'Администратор','admin')
          ON CONFLICT (id) DO NOTHING`, [identity.id, identity.name])
      }
      const response = json({ name: identity.name })
      setSession(response, identity.id, identity.invite)
      return response
    }

    const identity = session(request)
    if (!identity) throw new HttpError(401, 'Откройте приложение из меню бота в Telegram.')
    const db = database()
    const user = await member(db, identity.id)

    if (route === 'bootstrap' && method === 'GET') {
      if (user?.active) {
        const counters = (await db.query('SELECT * FROM counters ORDER BY name, id')).rows
        return json({ user, counters })
      }
      if (user) throw new HttpError(403, 'Доступ к команде закрыт. Обратитесь к администратору.')
      const valid = identity.invite && (await db.query(
        'SELECT 1 FROM invites WHERE key=$1 AND used_by IS NULL AND expires_at > now()', [identity.invite],
      )).rowCount
      return json({ user: null, canJoin: Boolean(valid) })
    }

    if (route === 'join' && method === 'POST') {
      const input = z.object({ name: text, job: text }).parse(await body(request))
      const joined = await transaction(async client => {
        const existing = await member(client, identity.id, true)
        if (existing) return allow(existing)
        const invite = (await client.query(
          'SELECT role FROM invites WHERE key=$1 AND used_by IS NULL AND expires_at > now() FOR UPDATE', [identity.invite],
        )).rows[0]
        if (!invite) {
          const current = await member(client, identity.id, true)
          if (current) return allow(current)
          throw new HttpError(403, 'Приглашение недействительно или уже использовано.')
        }
        const result = await client.query<Member>(`INSERT INTO members (id,name,job,role)
          VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *`, [identity.id,input.name,input.job,invite.role])
        if (!result.rows[0]) return allow(await member(client, identity.id, true))
        await client.query('UPDATE invites SET used_by=$2 WHERE key=$1', [identity.invite, identity.id])
        return result.rows[0]
      })
      return json(joined)
    }

    allow(user)
    if (route === 'members' && method === 'GET') {
      const statement = user.role === 'admin' ? 'SELECT * FROM members ORDER BY name, id' :
        'SELECT id, name, job FROM members ORDER BY name, id'
      return json((await db.query(statement)).rows)
    }

    if (route === 'shift' && method === 'GET') {
      allow(user, 'operator')
      return json(await shiftState(db, identity.id))
    }

    if (route === 'shift/actions' && method === 'POST') {
      const input = z.object({ id, kind: z.enum(shiftKinds), expected: id.nullable(), tappedAt: tapTime }).parse(await body(request))
      return json(await transaction(async client => {
        const operator = allow(await member(client, identity.id, true), 'operator')
        return recordShift(client, operator, input)
      }))
    }

    if (route === 'summary' && method === 'GET') {
      const input = z.object({
        counter: id.optional(), actor: z.string().regex(/^\d{1,20}$/).optional(),
        from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(),
        shiftOffset: z.coerce.number().int().min(0).max(100000).default(0),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
      }).parse(Object.fromEntries(request.nextUrl.searchParams))
      const [counts, shifts] = await Promise.all([summary(input), shiftReport(db, input)])
      return json({ ...counts, shifts })
    }

    if (path[0] === 'counters' && path.length === 2 && method === 'GET') {
      allow(user, 'operator')
      return json(await countState(db, id.parse(path[1]), user.id))
    }

    if (path[0] === 'counters' && path.length === 3 && path[2] === 'actions' && method === 'POST') {
      const counter = id.parse(path[1])
      const input = action.parse(await body(request))
      return json(await transaction(async client => {
        const operator = allow(await member(client, identity.id, true), 'operator')
        return record(client, counter, operator, input)
      }))
    }

    if (route === 'counters' && method === 'POST') {
      allow(user, 'admin')
      const input = z.object({ name: text, target: target.nullable() }).parse(await body(request))
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'admin')
        const counter = (await client.query('INSERT INTO counters (id,name,target) VALUES ($1,$2,$3) RETURNING *',
          [randomUUID(), input.name, input.target])).rows[0]
        await client.query('INSERT INTO batches (id,counter_id,number,target) VALUES ($1,$2,1,$3)',
          [randomUUID(), counter.id, input.target])
        return counter
      }), 201)
    }

    if (path[0] === 'counters' && path.length === 2 && method === 'PATCH') {
      allow(user, 'admin')
      const counter = id.parse(path[1])
      const input = z.object({ name: text, target: target.nullable(), label, batchId: id }).parse(await body(request))
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'admin')
        if (!(await client.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [counter])).rowCount) {
          throw new HttpError(404, 'Счётчик не найден.')
        }
        const { batch } = await countState(client, counter, identity.id)
        if (batch.id !== input.batchId) throw new HttpError(409, 'Партию уже закрыли. Откройте настройки снова.')
        if ((input.target === null) !== (batch.target === null)) {
          throw new HttpError(409, 'Для другого режима создайте отдельный счётчик.')
        }
        if (input.target !== null && input.target < batch.good) throw new HttpError(409, 'Норма ниже числа уже набранных годных.')
        await client.query('UPDATE batches SET target=$2,label=$3 WHERE id=$1', [batch.id, input.target, input.target === null ? '' : input.label])
        return (await client.query('UPDATE counters SET name=$2,target=$3 WHERE id=$1 RETURNING *',
          [counter, input.name, input.target])).rows[0]
      }))
    }

    if (route === 'invites' && method === 'POST') {
      allow(user, 'admin')
      const { role: inviteRole } = z.object({ role }).parse(await body(request))
      const bot = process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/, '')
      if (!bot || !/^[A-Za-z0-9_]+$/.test(bot)) throw new HttpError(503, 'Администратор ещё не настроил имя бота.')
      const invite = randomBytes(24).toString('base64url')
      return json(await transaction(async client => {
        allow(await member(client, identity.id, true), 'admin')
        await client.query('INSERT INTO invites (key,role) VALUES ($1,$2)', [invite, inviteRole])
        return { url: `https://t.me/${bot}?startapp=${invite}` }
      }), 201)
    }

    if (path[0] === 'members' && path.length === 2 && method === 'PATCH') {
      allow(user, 'admin')
      const targetId = z.string().regex(/^\d{1,20}$/).parse(path[1])
      const input = z.object({ name: text, job: text, role, active: z.boolean() }).parse(await body(request))
      return json(await transaction(async client => {
        // Lock administrative changes in a consistent order before accessing member rows.
        await client.query('SELECT pg_advisory_xact_lock(741060113)')
        allow(await member(client, identity.id, true), 'admin')
        const protectedMember = targetId === identity.id || targetId === process.env.PIK_ADMIN_TELEGRAM_ID
        if (protectedMember && (!input.active || input.role !== 'admin')) {
          throw new HttpError(409, 'Этому администратору нужно сохранить доступ.')
        }
        const updated = (await client.query<Member>(
          'UPDATE members SET name=$2,job=$3,role=$4,active=$5 WHERE id=$1 RETURNING *',
          [targetId, input.name, input.job, input.role, input.active],
        )).rows[0]
        if (!updated) throw new HttpError(404, 'Сотрудник не найден.')
        return updated
      }))
    }

    throw new HttpError(404, 'Страница не найдена.')
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status)
    if (error instanceof z.ZodError) return json({ error: 'Проверьте введённые данные.' }, 400)
    console.error('Pik API', method, route, error)
    return json({ error: 'Сервер временно недоступен. Попробуйте ещё раз.' }, 503)
  }
}

export { handle as GET, handle as POST, handle as PATCH }
