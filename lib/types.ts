export const roles = { admin: 'Администратор', operator: 'Оператор', viewer: 'Наблюдатель' } as const
export type Role = keyof typeof roles
export type Member = { id: string; name: string; job: string; role: Role; active: boolean }
export type Counter = { id: string; name: string; target: number }
export type Batch = {
  id: string; number: number; label: string; target: number; good: number; defects: number
  lastItem: string | null; lastItemDefect: boolean
}
export type Kind = 'unit' | 'defect' | 'close'
export type Action = { id: string; batchId: string; kind: Kind; tappedAt: number; itemId?: string }
export type CountState = { batch: Batch; unit: string[]; close: string[] }
export type HistoryItem = {
  id: string; number: number; label: string; target: number; counterName: string
  good: number; defects: number; closedAt: string; closerName: string; closerJob: string
}
export type Summary = {
  total: number; good: number; defects: number; closed: number
  batches: HistoryItem[]; open: (Omit<Batch, 'lastItem' | 'lastItemDefect'> & { name: string })[]; more: boolean
}
