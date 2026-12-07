'use client'

import { useState } from 'react'
import { Check, ChevronDown, Search } from 'lucide-react'
import type { Counter, Zone } from '../lib/types'
import { Dialog } from './dialog'
import { ZoneCode } from './zones'

/** Что считает счётчик — одной строкой под названием. */
function kind(counter: Counter) {
  if (counter.mode === 'set') return 'комплекты'
  if (counter.target !== null) return `партии по ${counter.target}`
  return 'штуки'
}

type Group = { key: string; zone?: Zone; title: string; items: Counter[] }

/**
 * Выбор счётчика вместо системного списка: кнопка с названием и позицией,
 * по нажатию — лист с группами по позициям. Своя позиция первой.
 */
export function CounterPicker({ counters, selected, zones, myZone, onSelect }: {
  counters: Counter[]; selected: Counter; zones?: Zone[]; myZone?: Zone; onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const byId = new Map((zones ?? []).map(zone => [zone.id, zone]))
  const zoneOf = (counter: Counter) => counter.zone_id ? byId.get(counter.zone_id) : undefined
  const needle = query.trim().toLocaleLowerCase('ru-RU')
  const shown = needle ? counters.filter(item => item.name.toLocaleLowerCase('ru-RU').includes(needle)) : counters

  const groups: Group[] = []
  const add = (key: string, title: string, items: Counter[], zone?: Zone) => { if (items.length) groups.push({ key, zone, title, items }) }
  if (myZone) add('mine', 'Ваша позиция', shown.filter(item => item.zone_id === myZone.id), myZone)
  for (const zone of zones ?? []) if (zone.id !== myZone?.id) add(zone.id, zone.name, shown.filter(item => item.zone_id === zone.id), zone)
  add('none', 'Без позиции', shown.filter(item => !zoneOf(item)))

  const close = () => { setOpen(false); setQuery('') }
  return <>
    <button type="button" className="counter-trigger" data-counter-id={selected.id} aria-haspopup="dialog"
      aria-label={`${selected.name}, сменить счётчик`} onClick={() => setOpen(true)}>
      <ZoneCode zone={zoneOf(selected)} />
      <span className="counter-trigger-text"><b>{selected.name}</b><small>{kind(selected)}</small></span>
      <ChevronDown size={20} aria-hidden />
    </button>
    {open && <Dialog title="Счётчик" onClose={close}>
      {counters.length > 7 && <label className="counter-search"><Search size={18} aria-hidden />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Найти по названию" aria-label="Найти счётчик" /></label>}
      <div className="counter-groups">
        {groups.map(group => <section key={group.key} className={'counter-group' + (group.key === 'mine' ? ' mine' : '')} aria-label={group.title}>
          <h3>{group.zone && <ZoneCode zone={group.zone} small />}<span>{group.title}</span>{group.key === 'mine' && group.zone && <small>{group.zone.name}</small>}</h3>
          <div className="counter-options">{group.items.map(item => {
            const current = item.id === selected.id
            return <button type="button" key={item.id} data-counter-id={item.id} className={'counter-option' + (current ? ' current' : '')} aria-pressed={current}
              onClick={() => { close(); if (!current) onSelect(item.id) }}>
              <span><b>{item.name}</b><small>{kind(item)}</small></span>
              {current && <Check size={20} strokeWidth={3} aria-hidden />}
            </button>
          })}</div>
        </section>)}
        {!groups.length && <p className="counter-nothing">Ничего не нашлось</p>}
      </div>
    </Dialog>}
  </>
}
