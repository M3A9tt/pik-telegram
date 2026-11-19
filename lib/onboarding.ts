import type { Pool, PoolClient } from 'pg'
import { countEditPermission, HttpError, member } from './db'
import type { JoinForm, Member, Role } from './types'

type Applicant = { id: string; invite: string | null; name?: string }
type Invite = { role: Role | null; approval_required: boolean }
type RequestState = { status: 'pending' | 'approved' | 'rejected'; invite_key: string }

async function inviteFor(db: Pool | PoolClient, key: string | null) {
  if (!key) return
  return (await db.query<Invite>(
    'SELECT role,approval_required FROM invites WHERE key=$1 AND used_by IS NULL AND expires_at > now()', [key],
  )).rows[0]
}

async function requestFor(db: Pool | PoolClient, id: string) {
  return (await db.query<RequestState>('SELECT status,invite_key FROM join_requests WHERE id=$1', [id])).rows[0]
}

export async function joinStatus(db: Pool, identity: Applicant): Promise<JoinForm> {
  const request = await requestFor(db, identity.id)
  if (request?.status === 'pending') return { user: null, requestStatus: 'pending' }
  const invite = await inviteFor(db, identity.invite)
  if (request?.status === 'rejected' && (!invite || request.invite_key === identity.invite)) {
    return { user: null, requestStatus: 'rejected' }
  }
  return { user: null, canJoin: Boolean(invite), approvalRequired: invite?.approval_required }
}

export async function joinTeam(db: PoolClient, identity: Applicant, input: { name: string; job: string }) {
  await db.query('SELECT pg_advisory_xact_lock(741060118, hashtext($1))', [identity.id])
  const existing = await member(db, identity.id, true)
  if (existing?.active) return existing
  if (existing) throw new HttpError(403, 'Доступ к команде закрыт.')
  const request = await requestFor(db, identity.id)
  if (request?.status === 'pending') return { requestStatus: 'pending' }
  if (request?.status === 'rejected' && request.invite_key === identity.invite) {
    throw new HttpError(403, 'Заявку отклонили. Для новой заявки нужна новая ссылка.')
  }
  const invite = await inviteFor(db, identity.invite)
  if (!invite) throw new HttpError(403, 'Приглашение недействительно или уже использовано.')

  if (invite.approval_required) {
    await db.query(`INSERT INTO join_requests (id,invite_key,name,job,telegram_name) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT(id) DO UPDATE SET invite_key=EXCLUDED.invite_key, name=EXCLUDED.name, job=EXCLUDED.job,
        telegram_name=EXCLUDED.telegram_name, status='pending', submitted_at=clock_timestamp(),
        reviewed_at=NULL, reviewed_by=NULL`,
    [identity.id, identity.invite, input.name, input.job, identity.name ?? ''])
    return { requestStatus: 'pending' }
  }

  const claimed = (await db.query<{ role: Role }>(`SELECT role FROM invites
    WHERE key=$1 AND used_by IS NULL AND expires_at > now() AND NOT approval_required FOR UPDATE`, [identity.invite])).rows[0]
  if (!claimed) throw new HttpError(403, 'Приглашение недействительно или уже использовано.')
  const result = (await db.query<Member>(`INSERT INTO members (id,name,job,role) VALUES ($1,$2,$3,$4)
    RETURNING *, ${countEditPermission}`, [identity.id, input.name, input.job, claimed.role])).rows[0]
  await db.query('UPDATE invites SET used_by=$2 WHERE key=$1', [identity.invite, identity.id])
  return result
}

export async function decideRequest(db: PoolClient, editor: Member, id: string, decision:
  { decision: 'approve'; name: string; job: string; role: Role } | { decision: 'reject' },
) {
  await db.query('SELECT pg_advisory_xact_lock(741060118, hashtext($1))', [id])
  const request = await requestFor(db, id)
  if (!request) throw new HttpError(404, 'Заявка не найдена.')
  if (request.status !== 'pending') throw new HttpError(409, 'Заявку уже обработали.')
  let approved: Member | null = null
  if (decision.decision === 'approve') {
    if (decision.role === 'admin' && editor.id !== process.env.PIK_ADMIN_TELEGRAM_ID) {
      throw new HttpError(403, 'Назначать администраторов может только владелец.')
    }
    approved = (await db.query<Member>(`INSERT INTO members (id,name,job,role) VALUES ($1,$2,$3,$4)
      ON CONFLICT DO NOTHING RETURNING *, ${countEditPermission}`, [id, decision.name, decision.job, decision.role])).rows[0]
    if (!approved) throw new HttpError(409, 'У этого аккаунта уже есть профиль в команде.')
  }
  await db.query('UPDATE join_requests SET status=$2,reviewed_by=$3,reviewed_at=clock_timestamp() WHERE id=$1',
    [id, approved ? 'approved' : 'rejected', editor.id])
  return { member: approved }
}
