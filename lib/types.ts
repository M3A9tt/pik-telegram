export const roles = { admin: 'Администратор', master: 'Мастер', operator: 'Оператор', viewer: 'Наблюдатель' } as const
export type Role = keyof typeof roles
/** Администратор или мастер: все рабочие права. Управление доступом — только у администратора. */
export const manager = (role?: Role | null) => role === 'admin' || role === 'master'
export type Member = { id: string; name: string; job: string; role: Role; active: boolean; count_edit_until: string | null; can_edit_counts: boolean; is_owner?: boolean; station_number?: number | null }
export const counterModes = { piece: 'Штуки', set: 'Комплекты', batch: 'Партии' } as const
export type CounterMode = keyof typeof counterModes
export type Counter = { id: string; name: string; target: number | null; mode: CounterMode; owner_id: string | null; scan_reminder: boolean; zone_id?: string | null; final_product?: boolean }
export const zoneKinds = {
  intake: 'Приёмка — принято', blanks: 'Заготовки — заготовлено', output: 'Выпуск — готовые, тестирует сам',
  pretest: 'Сборка — уходит на тест', test: 'Тест — проверено, выпуск', packing: 'Упаковка — упаковано',
  repair: 'Ремонт', other: 'Другое',
} as const
export type ZoneKind = keyof typeof zoneKinds
export type Zone = { id: string; code: string; name: string; kind: ZoneKind; repairZone: string | null; position: number; archived: boolean
  /** Годные со счётчиков этой позиции сразу ждут палета на позиции palletZone. */
  palletZone?: string | null
  /** Годные сначала складывают в коробки, на палет идут коробки. */
  boxes?: boolean }
export type Batch = {
  id: string; number: number; label: string; target: number | null; good: number; defects: number; mode: CounterMode; modeVersion: number
  lastItem: string | null; lastItemDefect: boolean; lastItemSerial: string | null
}
export type Kind = 'unit' | 'defect' | 'close'
export type DefectDetails = { subject: string; detail: string }
/** Брак одной штуки: первая причина и, если дефектов несколько, остальные (до пяти). */
export type PieceDefect = DefectDetails & { more?: DefectDetails[] }
export type DefectGroup = DefectDetails & { quantity: number }
export type BatchClosure = { good: number; defects: number; defectType?: string }
export type Action = { id: string; batchId: string; kind: Kind; tappedAt: number; itemId?: string; modeVersion?: number; report?: PieceDefect; serial?: string; closure?: BatchClosure }
export type LastAddition = Pick<Member, 'name' | 'job'> & { at: string }
export type CounterTotals = { closed: number; pieces: CountTotals; sets: CountTotals }
export type ShiftCounts = CounterTotals & { shiftId: string; mine?: { good: number; defects: number }; crew?: { name: string; good: number; defects: number }[] }
export type CountState = {
  batch: Batch; unit: string[]; close: string[]; breaks: ShiftBreak[]; scanReminder: boolean; lastAddition: LastAddition | null; counterTotals: CounterTotals; shiftTotals?: ShiftCounts; nextPalletNumber?: string; pendingPalletSets?: number
}
export type HistoryItem = {
  id: string; counterId: string; number: number; label: string; target: number; counterName: string
  good: number; defects: number; modeVersion: number; closedAt: string; closerName: string; closerJob: string; closeDefectNote: string | null
}
export type CountTotals = { total: number; good: number; defects: number }
export type Summary = CountTotals & {
  sets: CountTotals; closed: number
  batchTotals: { good: number; open: number; closed: number }
  defectReports: DefectReport[]; defectMore: boolean; correctionReport?: CorrectionReport
  batches: HistoryItem[]; open: (Omit<Batch, 'lastItem' | 'lastItemDefect' | 'lastItemSerial' | 'target'> & { name: string; target: number; counterId: string })[]; more: boolean; shifts: ShiftReport
}

export const shiftKinds = ['start', 'pause', 'resume', 'end'] as const
export type ShiftKind = typeof shiftKinds[number]
export type Lunch = { from: number; to: number }
export type ShiftAction = { id: string; kind: ShiftKind; expected: string | null; tappedAt: number; zoneId?: string; lunch?: Lunch | null }
export type ShiftBreak = { id: string; startedAt: string; endedAt: string | null }
export type Shift = {
  id: string; name: string; job: string; startedAt: string; endedAt: string | null; breaks: ShiftBreak[]
  plannedEnd?: string | null; autoClosed?: boolean; zoneId?: string | null; lunchConfirmed?: boolean
}
export type ShiftSchedule = { starts: string; ends: string; lunchStarts?: string; lunchEnds?: string }
export type ShiftState = { version: string | null; last: Shift | null; schedule?: ShiftSchedule
  rollCall?: { id: string; startedBy: string; deadline: string; invited: boolean; markedAt: string | null } | null
  nudge?: Nudge | null }
export type NudgeKind = 'come' | 'shift' | 'quiet' | 'break' | 'custom'
/** Готовые просьбы мастера. Текст короткий: его читают на ходу, с телефона в кармане. */
export const nudgeTexts: Record<Exclude<NudgeKind, 'custom'>, string> = {
  come: 'Подойдите к мастеру.',
  quiet: 'На вашей позиции давно нет пиков. Всё в порядке?',
  shift: 'Начните смену в «Пике»: без смены пики не считаются.',
  break: 'Обед затянулся. Возвращайтесь на позицию.',
}
/** Ответ «всё хорошо» на каждую просьбу; второй ответ всегда «Нужна помощь». */
export const nudgeAnswers: Record<NudgeKind, string> = { come: 'Иду', shift: 'Начинаю смену', quiet: 'Всё в порядке', break: 'Возвращаюсь', custom: 'Понял' }
/** Просьба мастера сотруднику и ответ на неё. */
export type Nudge = { id: string; memberId: string; kind: NudgeKind; text: string; sentAt: string; delivery: string | null
  answer: 'ok' | 'help' | null; answeredAt: string | null; sender: string }
export type ShiftReport = { workMs: number; breakMs: number; history: (Shift & { corrections: Correction[] })[]; more: boolean }

export type CountValues = Pick<Batch, 'label' | 'target' | 'good' | 'defects'>
export type CountEdit = {
  id: string; counterId: string; number: number; closed: boolean; mode: CounterMode; modeVersion: number; values: CountValues; scanReminder?: boolean
}

export type Correction = {
  id: string; number: number; counterName: string; at: string; reason: string
  defectGroups?: DefectGroup[]
  action: 'edit' | 'mode' | 'delete' | 'add'; before: CountValues & { mode?: CounterMode; scanReminder?: boolean }; after: CountValues & { mode?: CounterMode; scanReminder?: boolean }
}

export type SharedCorrection = Correction & { editorName: string; otherParticipants: string[] }
export type CorrectionReport = { history: SharedCorrection[]; more: boolean }

export type DefectValues = { subject: string | null; detail: string | null; closed: boolean; code?: string; serial?: string | null }
export type DefectTicketEdit = {
  revision: number; editorName: string; at: string
  before: DefectValues; after: DefectValues
}
export const repairStatuses = {
  new: 'Новый', repair: 'Возврат на ремонт', inspection: 'Возврат на ремонт',
  good: 'Годное после ремонта', scrapped: 'Списано',
} as const
export type RepairStatus = keyof typeof repairStatuses
export type RepairStep = 'repair' | 'good'
const repairDecisions = [['repair', 'Возврат на ремонт'], ['good', 'Годное после ремонта']] as const
export const repairActions = {
  new: repairDecisions, repair: repairDecisions, inspection: repairDecisions, good: [], scrapped: [],
} satisfies Record<RepairStatus, ReadonlyArray<readonly [RepairStep, string]>>

export type DuplicateItem = { itemId?: string; defectCode?: string }
export type DefectReport = {
  status: RepairStatus; workflowVersion: number; assigneeId: string | null; assigneeName: string | null; reporterId: string
  closed: boolean; revision: number; canEdit: boolean; canEditSerial: boolean
  code: string; originalCode: string; removed: boolean; batchDeleted: boolean
  id: string; counterName: string; counterId?: string; zoneId?: string | null; number: number; label: string; mode: CounterMode
  subject: string | null; detail: string | null; serial: string | null; memberName: string; quantity: number; at: string
  /** Остальные причины, если у штуки несколько дефектов. */
  moreReasons: DefectDetails[]
}

export type DefectTicket = DefectReport & {
  history: DefectTicketEdit[]
  workflow: { status: RepairStatus; at: string; actorName: string; assigneeName: string; comment: string }[]
}
export type ItemHistory = {
  id: string; number: string; serial: string | null; at: string; operator: string; counter: string; counterId: string; batch: number; mode: CounterMode; removed: boolean
  canReport: boolean; canEditSerial: boolean; defects: string[]
  zoneId?: string | null; repair?: { status: RepairStatus; at: string; by: string } | null
  serialEdits: { previous: string | null; serial: string; editor: string; at: string }[]
  corrections: { at: string; author: string; reason: string; good: number; defects: number }[]
}

export type JoinForm = { user: null; canJoin?: boolean; approvalRequired?: boolean; requestStatus?: 'pending' | 'rejected' }
export type JoinRequest = { id: string; name: string; job: string; telegram_name: string; submitted_at: string; sameAs?: string | null }

export type ProfileActivity = {
  id: string; kind: Kind | ShiftKind | Correction['action']; at: string
  counterName: string | null; number: number | null; label: string | null; mode: CounterMode | null; deleted: boolean
  subject: string | null; detail: string | null; serial: string | null; reason: string | null
  before: Correction['before'] | null; after: Correction['after'] | null
}
export type ProfileView = {
  person: Pick<Member, 'id' | 'name' | 'job' | 'role' | 'active'> & { stationNumber: number | null }
  totals: Pick<Summary, 'good' | 'defects' | 'closed' | 'sets'>
  shift: Shift | null; activity: ProfileActivity[]; more: boolean
  day: ProfileDay; defects: DefectReport[]
  /** Станции постов включены: в своём профиле можно связать номер станции с Telegram. */
  stations: boolean
}
/** День человека в поясе устройства: сегодня по часам и счётчикам, последние 7 дней и средний прошлый день. */
export type ProfileDay = {
  date: string; good: number; defects: number; setsGood: number; setsDefects: number; closed: number
  hourly: number[]
  counters: { id: string; name: string; mode: CounterMode; good: number; defects: number; closed: number }[]
  week: { date: string; good: number; defects: number }[]
  /** Средний прошлый рабочий день за 14 дней: весь день и к этому же часу. null — прошлых дней нет. */
  usual: { days: number; good: number; byNow: number } | null
}

export type WorkshopTotals = { good: number; defects: number; setsGood: number; setsDefects: number; closed: number }
export type WorkshopReport = {
  totals: WorkshopTotals
  /** Счётчики конечных изделий: только они входят в totals. */
  finalNames?: string[]
  counters: (WorkshopTotals & { id: string; name: string; final?: boolean })[]
  people: (WorkshopTotals & { id: string; name: string; job: string; manual?: number; tapped?: number
    /** Что именно сделал: по счётчикам. */
    items?: { id: string; good: number; defects: number; setsGood: number; setsDefects: number }[] })[]
  /** Кто сделал каждое изделие (по счётчикам), вместе с людьми станции без Telegram. station — внесено со станции поста. */
  makers?: { counterId: string; name: string; number: number | null; station: boolean; good: number; defects: number }[]
  /** Нажатия и внесённое вручную по часам МСК (24 значения). */
  hourly?: number[]; hourlyManual?: number[]
  /** Сколько за период нажато и сколько внесено готовым подсчётом. */
  manual?: { manual: number; tapped: number } | null
  active: { id: string; name: string; job: string; role?: Role; startedAt: string; onBreakSince: string | null; zoneId: string | null
    /** Последний пик сотрудника в этой смене. */
    lastAt?: string | null }[]
  zones?: ZoneStats[]
  /** Годные конечных изделий по часам МСК (или выбранного счётчика) — для кривой темпа. */
  hourlyOutput?: number[]
  /** Рабочий день цеха, ЧЧ:ММ по Москве. */
  schedule?: { starts: string; ends: string; lunchStarts?: string; lunchEnds?: string }
  /** Сегодняшние просьбы мастера, по последней на человека. Только мастерам и администраторам. */
  nudges?: Nudge[]
  /** Путь до палета: waiting — годные, ещё не на палете (сейчас); palletized — легло на палеты за период; zones — по позициям, где собирают палет. */
  pallet?: { waiting: number; palletized: number; zones: { id: string; waiting: number; palletized: number }[] }
}
export type ZoneStats = WorkshopTotals & {
  id: string; people: number; resting: number; lastAt: string | null; repaired: number; scrapped: number; hourly: number[]
  /** На позиции работает станция поста; stationAt — последняя её запись за период. */
  station?: boolean; stationAt?: string | null
  /** Кто вносил на станциях за период, по изделиям. number — номер с обедов. */
  stationPeople?: StationPerson[] | null
}
export type StationPerson = { name: string; number: number | null; good: number; defects: number; lastAt: string
  items: { id: string; name: string; good: number; defects: number }[] }

export type SerialRegisterEntry = {
  id: string; serial: string | null; recordNumber: string | null; at: string; counter: string; operator: string
  batch: number; batchOpen: boolean; mode: CounterMode; canManage: boolean; status: RepairStatus | 'defect'
  notes?: ItemNote[]
}
export type ItemNote = { text: string; author: string; at: string }

export type Pallet = {
  id: string; number: string; counter: string; creator: string; at: string; quantity: number; canRelease: boolean
}
export type PalletSet = {
  id: string; recordNumber: string; serial: string | null; operator: string; at: string; batch?: number; mode?: CounterMode
}
export type PalletMember = {
  id: string; recordNumber: string; serial: string | null; status: 'good' | 'defect' | 'removed'
}
