'use client'

import { useMemo, useState, type ReactNode } from 'react'
import { SlidersHorizontal, X } from 'lucide-react'
import { repairStatuses, type Counter, type DefectReport, type RepairStatus, type Zone } from '../lib/types'
import { ZoneBadge } from './art'
import { Dialog } from './dialog'

/** Отчёт о браке с гибкими фильтрами: всё складывается, выбранное висит фишками, разбивка — по причинам, изделиям, людям, позициям. */
export type DefectPeriod = 'today' | 'day' | 'week' | 'month' | 'all' | 'custom'
export const defectPeriods: [DefectPeriod, string][] = [['today', 'Сегодня'], ['day', '24 часа'], ['week', 'Неделя'], ['month', 'Месяц'], ['all', 'Всё время'], ['custom', 'Даты']]

type Status = 'new' | 'repair' | 'good' | 'scrapped'
const statuses: [Status, string][] = [['new', repairStatuses.new], ['repair', repairStatuses.repair], ['good', repairStatuses.good], ['scrapped', repairStatuses.scrapped]]
const statusOf = (status: RepairStatus): Status => status === 'inspection' ? 'repair' : status
export type DefectFilters = { products: string[]; people: string[]; zones: string[]; reasons: string[]; statuses: Status[] }
export const noDefectFilters: DefectFilters = { products: [], people: [], zones: [], reasons: [], statuses: [] }
type Split = 'reason' | 'product' | 'person' | 'zone'
const splits: [Split, string][] = [['reason', 'Причины'], ['product', 'Изделия'], ['person', 'Люди'], ['zone', 'Позиции']]

const reasonOf = (item: DefectReport) => item.detail?.trim() || item.subject?.trim() || 'Причина не указана'
/** У одной штуки бывает несколько дефектов: в разбивке считается каждая причина. */
const reasonsOf = (item: DefectReport) => [reasonOf(item), ...(item.moreReasons ?? []).map(reason => reason.detail.trim() || reason.subject.trim())]
const PAGE = 30

export function DefectExplorer({ reports, more, counters, zones, period, onPeriod, from, to, onDates, filters, onFilters, renderCard, loading }: {
  reports: DefectReport[]; more: boolean; counters: Counter[]; zones: Zone[]
  period: DefectPeriod; onPeriod: (value: DefectPeriod) => void; from: string; to: string; onDates: (from: string, to: string) => void
  filters: DefectFilters; onFilters: (value: DefectFilters) => void; renderCard: (item: DefectReport) => ReactNode; loading: boolean
}) {
  const [sheet, setSheet] = useState(false)
  const [split, setSplit] = useState<Split>('reason')
  const [shown, setShown] = useState(PAGE)
  const zoneById = useMemo(() => new Map(zones.map(zone => [zone.id, zone])), [zones])
  const zoneOf = (item: DefectReport) => item.zoneId ? zoneById.get(item.zoneId) : undefined
  const inZone = (item: DefectReport, id: string) => item.zoneId === id || zoneOf(item)?.repairZone === id

  const match = (item: DefectReport, skip?: keyof DefectFilters) =>
    (skip === 'products' || !filters.products.length || filters.products.includes(item.counterId ?? '')) &&
    (skip === 'people' || !filters.people.length || filters.people.includes(item.reporterId)) &&
    (skip === 'zones' || !filters.zones.length || filters.zones.some(id => inZone(item, id))) &&
    (skip === 'reasons' || !filters.reasons.length || reasonsOf(item).some(reason => filters.reasons.includes(reason))) &&
    (skip === 'statuses' || !filters.statuses.length || filters.statuses.includes(statusOf(item.status)))
  const visible = reports.filter(item => match(item))
  const counted = visible.filter(item => !item.removed)

  // Варианты для фильтров берём из самих записей за период: в списке только то, что реально встречалось.
  const options = useMemo(() => {
    const count = <T,>(key: (item: DefectReport) => T | T[] | undefined) => {
      const map = new Map<T, number>()
      for (const item of reports) {
        if (item.removed) continue
        for (const value of ([] as (T | undefined)[]).concat(key(item))) if (value !== undefined) map.set(value, (map.get(value) ?? 0) + 1)
      }
      return [...map].sort((a, b) => b[1] - a[1])
    }
    return {
      reasons: count(reasonsOf).map(([value]) => value),
      products: count(item => item.counterId).map(([id]) => id),
      people: count(item => item.reporterId).map(([id]) => [id, reports.find(item => item.reporterId === id)!.memberName] as const),
    }
  }, [reports])
  const usedZones = zones.filter(zone => !zone.archived && (reports.some(item => inZone(item, zone.id)) || filters.zones.includes(zone.id)))

  const bars = useMemo(() => {
    const keys = (item: DefectReport) => split === 'reason' ? reasonsOf(item) : [split === 'product' ? item.counterName
      : split === 'person' ? item.memberName : zoneOf(item)?.name ?? 'Без позиции']
    const map = new Map<string, number>()
    for (const item of counted) for (const key of keys(item)) map.set(key, (map.get(key) ?? 0) + 1)
    const rows = [...map].sort((a, b) => b[1] - a[1])
    return rows.length > 6 ? [...rows.slice(0, 5), ['Остальное', rows.slice(5).reduce((sum, [, n]) => sum + n, 0)] as [string, number]] : rows
  }, [counted, split]) // eslint-disable-line react-hooks/exhaustive-deps
  const peak = Math.max(1, ...bars.map(([, n]) => n))

  const toggle = <K extends keyof DefectFilters>(key: K, value: DefectFilters[K][number]) => {
    const list = filters[key] as DefectFilters[K][number][]
    onFilters({ ...filters, [key]: list.includes(value) ? list.filter(item => item !== value) : [...list, value] })
    setShown(PAGE)
  }
  const counterName = (id: string) => counters.find(item => item.id === id)?.name ?? 'Счётчик'
  const personName = (id: string) => options.people.find(([key]) => key === id)?.[1] ?? 'Сотрудник'
  const chips: { key: string; label: ReactNode; clear?: () => void }[] = [
    { key: 'period', label: period === 'custom' ? [from, to].filter(Boolean).map(value => value.split('-').reverse().slice(0, 2).join('.')).join('–') || 'Даты' : defectPeriods.find(([key]) => key === period)![1] },
    ...filters.zones.map(id => ({ key: 'z' + id, label: <>{zoneById.get(id) && <ZoneBadge zone={zoneById.get(id)!} size={20} />}{zoneById.get(id)?.name ?? 'Позиция'}</>, clear: () => toggle('zones', id) })),
    ...filters.products.map(id => ({ key: 'p' + id, label: counterName(id), clear: () => toggle('products', id) })),
    ...filters.reasons.map(value => ({ key: 'r' + value, label: value, clear: () => toggle('reasons', value) })),
    ...filters.statuses.map(value => ({ key: 's' + value, label: statuses.find(([key]) => key === value)![1], clear: () => toggle('statuses', value) })),
    ...filters.people.map(id => ({ key: 'a' + id, label: personName(id), clear: () => toggle('people', id) })),
  ]
  const active = chips.length - 1

  return <>
    <div className="defect-chips" aria-label="Выбранные фильтры">
      {chips.map(chip => <span key={chip.key} className="filter-chip">{chip.label}
        {chip.clear && <button type="button" aria-label="Убрать фильтр" onClick={chip.clear}><X size={13} /></button>}</span>)}
      <button type="button" className="filter-chip filter-add" onClick={() => setSheet(true)}><SlidersHorizontal size={15} /> Фильтр</button>
      {active > 0 && <button type="button" className="link-button" onClick={() => { onFilters(noDefectFilters); setShown(PAGE) }}>Сбросить</button>}
    </div>

    <section className="card defect-split" aria-label="Брак по причинам">
      <div className="defect-split-head">
        <b className="defect-split-total">{counted.length.toLocaleString('ru-RU')}</b>
        <span>шт. брака{more && <small>показаны последние {reports.length}</small>}</span>
        <div className="defect-split-switch" role="group" aria-label="Разбивка">
          {splits.map(([key, label]) => <button type="button" key={key} aria-pressed={split === key} onClick={() => setSplit(key)}>{label}</button>)}
        </div>
      </div>
      {loading && !reports.length ? <p>Загружаем…</p> : !bars.length ? <p className="muted">Брака нет.</p>
        : <ul className="defect-bars">{bars.map(([label, n]) => <li key={label}>
          <span>{label}</span><b>{n}</b><i style={{ width: `${n / peak * 100}%` }} /></li>)}</ul>}
    </section>

    <h2 className="defect-list-title">Записи <small>{visible.length}</small></h2>
    {!visible.length && !loading && <p className="empty card">Под эти фильтры брака нет.</p>}
    <div className="list">{visible.slice(0, shown).map(renderCard)}</div>
    {visible.length > shown && <div className="pagination"><button className="secondary" onClick={() => setShown(shown + PAGE)}>Ещё записи</button></div>}

    {sheet && <Dialog title="Фильтры" onClose={() => setSheet(false)}>
      <div className="filter-sheet">
        <FilterGroup title="Период">{defectPeriods.map(([key, label]) =>
          <Option key={key} on={period === key} onClick={() => { onPeriod(key); setShown(PAGE) }}>{label}</Option>)}</FilterGroup>
        {period === 'custom' && <div className="filter-dates">
          <label>С даты<input type="date" value={from} onChange={event => onDates(event.target.value, to)} /></label>
          <label>По дату<input type="date" value={to} onChange={event => onDates(from, event.target.value)} /></label>
        </div>}
        {usedZones.length > 0 && <FilterGroup title="Позиция">{usedZones.map(zone =>
          <Option key={zone.id} on={filters.zones.includes(zone.id)} onClick={() => toggle('zones', zone.id)}><ZoneBadge zone={zone} size={22} />{zone.name}</Option>)}</FilterGroup>}
        {options.products.length > 0 && <FilterGroup title="Изделие">{options.products.map(id =>
          <Option key={id} on={filters.products.includes(id)} onClick={() => toggle('products', id)}>{counterName(id)}</Option>)}</FilterGroup>}
        {options.reasons.length > 0 && <FilterGroup title="Причина">{options.reasons.map(value =>
          <Option key={value} on={filters.reasons.includes(value)} onClick={() => toggle('reasons', value)}>{value}</Option>)}</FilterGroup>}
        <FilterGroup title="Статус">{statuses.map(([key, label]) =>
          <Option key={key} on={filters.statuses.includes(key)} onClick={() => toggle('statuses', key)}>{label}</Option>)}</FilterGroup>
        {options.people.length > 0 && <FilterGroup title="Кто записал">{options.people.map(([id, name]) =>
          <Option key={id} on={filters.people.includes(id)} onClick={() => toggle('people', id)}>{name}</Option>)}</FilterGroup>}
        <button type="button" className="primary filter-apply" onClick={() => setSheet(false)}>Показать {visible.length}</button>
      </div>
    </Dialog>}
  </>
}

function FilterGroup({ title, children }: { title: string; children: ReactNode }) {
  return <fieldset className="filter-group"><legend>{title}</legend><div className="filter-options">{children}</div></fieldset>
}

function Option({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" className="filter-option" aria-pressed={on} onClick={onClick}>{children}</button>
}
