'use client'

import { useEffect, useState } from 'react'
import { api, message } from '../lib/client'
import { ZoneIcon } from './art'
import { zoneKinds, type Zone, type ZoneKind, type ZoneStats } from '../lib/types'

let cache: Promise<Zone[]> | undefined
const listeners = new Set<(zones: Zone[]) => void>()

/** Позиции цеха: один запрос на приложение, обновляется после правки администратором. */
export function useZones() {
  const [zones, setZones] = useState<Zone[]>()
  useEffect(() => {
    let active = true
    let retry: number | undefined
    const load = () => {
      cache ??= api<Zone[]>('zones').catch(error => { cache = undefined; throw error })
      void cache.then(list => { if (active) setZones(list) })
        .catch(() => { if (active) retry = window.setTimeout(load, 5000) })
    }
    load()
    const listener = (list: Zone[]) => { if (active) setZones(list) }
    listeners.add(listener)
    return () => { active = false; clearTimeout(retry); listeners.delete(listener) }
  }, [])
  return zones
}

function reloadZones() {
  cache = api<Zone[]>('zones')
  void cache.then(list => listeners.forEach(listener => listener(list))).catch(() => {})
}

/** Позиции, где работают люди (без архивных; ремонт — отдельной строкой после своей позиции). */
export function workZones(zones: Zone[] | undefined) {
  return (zones ?? []).filter(zone => !zone.archived)
}

export function ZoneCode({ zone, small }: { zone?: Zone; small?: boolean }) {
  if (!zone) return null
  return <span className={'zone-code' + (zone.kind === 'repair' ? ' zone-repair' : '') + (small ? ' zone-small' : '')} title={zone.name}>{zone.code}</span>
}

export const zoneVerb: Record<ZoneKind, string> = {
  intake: 'принято', blanks: 'заготовлено', output: 'годных', pretest: 'на тест', test: 'годно', packing: 'упаковано', repair: 'вернули', other: 'годных',
}

export function ZonesAdmin() {
  const zones = useZones()
  const [error, setError] = useState('')
  const [saved, setSaved] = useState<string>()
  if (!zones) return null
  const repairs = zones.filter(zone => zone.kind === 'repair')
  const save = async (form: HTMLFormElement, zone?: Zone) => {
    const values = new FormData(form)
    setError(''); setSaved(undefined)
    try {
      const repair = String(values.get('repairZone') ?? '')
      const result = await api<Zone>(zone ? 'zones/' + zone.id : 'zones', zone ? 'PATCH' : 'POST', {
        code: String(values.get('code')), name: String(values.get('name')), kind: String(values.get('kind')),
        repairZone: repair || null, position: Number(values.get('position') || 0), archived: values.has('archived'),
      })
      setSaved(result.id)
      if (!zone) form.reset()
      reloadZones()
    } catch (problem) { setError(message(problem)) }
  }
  const fields = (zone?: Zone) => <>
    <div className="zone-fields">
      <label>Код<input name="code" maxLength={6} required defaultValue={zone?.code} /></label>
      <label>Название<input name="name" maxLength={60} required defaultValue={zone?.name} /></label>
    </div>
    <label>Что считается здесь<select name="kind" defaultValue={zone?.kind ?? 'other'}>
      {Object.entries(zoneKinds).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
    </select></label>
    <div className="zone-fields">
      <label>Брак уходит в<select name="repairZone" defaultValue={zone?.repairZone ?? ''}>
        <option value="">Общий список брака</option>
        {repairs.filter(item => item.id !== zone?.id).map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
      </select></label>
      <label>Порядок<input name="position" type="number" min={0} max={10000} defaultValue={zone?.position ?? (zones.at(-1)?.position ?? 0) + 10} /></label>
    </div>
  </>
  return <section className="zones-admin">
    <h2>Позиции цеха</h2>
    <p>В итог цеха «Готово» идут позиции с типом «Выпуск» и «Тест». «Сборка — уходит на тест» в итог не входит, чтобы панели не считались дважды.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="list">{zones.map(zone => <details className="card zone-row" key={zone.id}>
      <summary><ZoneIcon kind={zone.kind} size={20} /><ZoneCode zone={zone} /><span><b>{zone.name}</b><small>{zoneKinds[zone.kind]}{zone.archived ? ' · скрыта' : ''}</small></span></summary>
      <form className="form" onSubmit={event => { event.preventDefault(); void save(event.currentTarget, zone) }}>
        {fields(zone)}
        <label className="check"><input type="checkbox" name="archived" defaultChecked={zone.archived} /> Скрыть позицию</label>
        <button className="primary">{saved === zone.id ? 'Позиция сохранена' : 'Сохранить позицию'}</button>
      </form>
    </details>)}</div>
    <details className="card zone-row">
      <summary><span className="zone-code zone-new">+</span><span><b>Добавить позицию</b></span></summary>
      <form className="form" onSubmit={event => { event.preventDefault(); void save(event.currentTarget) }}>
        {fields()}
        <button className="primary">Добавить позицию</button>
      </form>
    </details>
  </section>
}

function Tile({ zone, stats, repair, repairStats, final }: { zone: Zone; stats?: ZoneStats; repair?: Zone; repairStats?: ZoneStats; final?: boolean }) {
  const now = Date.now()
  const quiet = stats && stats.people > stats.resting && stats.lastAt ? now - Date.parse(stats.lastAt) : stats?.people ? Infinity : 0
  const silent = stats && stats.people > stats.resting && quiet > 20 * 60_000
  const minutes = Number.isFinite(quiet) ? Math.round(quiet / 60_000) : undefined
  const value = stats ? stats.good + stats.setsGood : 0
  return <article className={'zone-tile' + (silent ? ' zone-silent' : '') + (!stats?.people ? ' zone-empty' : '')} aria-label={zone.name}>
    <div className="zone-tile-head"><ZoneIcon kind={zone.kind} /><ZoneCode zone={zone} /><b>{zone.name}</b>{final && <span className="zone-final">выпуск</span>}</div>
    <div className="zone-tile-body">
      <span className="zone-people" aria-label={`На смене: ${stats?.people ?? 0}`}>
        {stats?.people ? Array.from({ length: Math.min(stats.people, 12) }, (_, index) =>
          <i key={index} className={index < stats.resting ? 'resting' : ''} />) : <small>никого</small>}
      </span>
      {silent ? <b>{minutes === undefined ? 'пиков нет' : `тишина ${minutes} мин`}</b>
        : <span><b>{value.toLocaleString('ru-RU')}</b> {zoneVerb[zone.kind]}</span>}
    </div>
    {stats && stats.defects + stats.setsDefects > 0 && <div className="zone-tile-defects">брак {stats.defects + stats.setsDefects}
      {repair ? ` → ${repair.code}` : ''}{(stats.repaired || stats.scrapped) ? ` · вернули ${stats.repaired}${stats.scrapped ? ` · списано ${stats.scrapped}` : ''}` : ''}</div>}
    {repair && repairStats && repairStats.people > 0 && <div className="zone-tile-repair"><ZoneCode zone={repair} small /> в ремонте {repairStats.people} чел.</div>}
  </article>
}

/** Карта цеха по маршруту: приёмка → заготовки → выпуск/сборка → тест → упаковка. */
export function ZoneMap({ stats, counters, totals }: { stats: ZoneStats[]; counters: { id: string; zone_id?: string | null }[]; totals: { id: string; name: string; good: number; setsGood: number }[] }) {
  const zones = workZones(useZones())
  if (!zones.length) return null
  const byId = new Map(stats.map(item => [item.id, item]))
  const total = (kinds: ZoneKind[]) => zones.filter(zone => kinds.includes(zone.kind))
    .reduce((sum, zone) => sum + (byId.get(zone.id)?.good ?? 0) + (byId.get(zone.id)?.setsGood ?? 0), 0)
  const finals = zones.filter(zone => zone.kind === 'output' || zone.kind === 'test')
  const ready = total(['output', 'test'])
  const packed = total(['packing'])
  const tile = (zone: Zone) => {
    const repair = zones.find(item => item.id === zone.repairZone)
    return <Tile key={zone.id} zone={zone} stats={byId.get(zone.id)} repair={repair} repairStats={repair && byId.get(repair.id)}
      final={zone.kind === 'output' || zone.kind === 'test'} />
  }
  const stage = (kinds: ZoneKind[]) => zones.filter(zone => kinds.includes(zone.kind))
  const conveyors = stage(['output', 'pretest'])
  const routed = new Set(['intake', 'blanks', 'output', 'pretest', 'test', 'packing', 'repair'])
  return <section className="zone-map" aria-label="Цех по позициям">
    <div className="zone-ready card">
      <div><span>Готово</span><b>{ready.toLocaleString('ru-RU')}</b>
        <small>{finals.map(zone => `${zone.code} ${((byId.get(zone.id)?.good ?? 0) + (byId.get(zone.id)?.setsGood ?? 0)).toLocaleString('ru-RU')}`).join(' + ')}</small></div>
      <div><span>Упаковано</span><b>{packed.toLocaleString('ru-RU')}</b>
        <small>{!packed ? 'упаковку пока не считали' : ready > packed ? `ждут упаковки ${(ready - packed).toLocaleString('ru-RU')}` : 'всё упаковано'}</small></div>
    </div>
    <div className="zone-flow">
      {stage(['blanks']).map(tile)}
      {conveyors.length > 0 && <div className="zone-branches">{conveyors.map(zone => <div className="zone-branch" key={zone.id}>
        {tile(zone)}
        {zone.kind === 'pretest' && stage(['test']).map(tile)}
      </div>)}</div>}
      {!conveyors.some(zone => zone.kind === 'pretest') && stage(['test']).map(tile)}
      {stage(['packing']).map(tile)}
      {zones.filter(zone => !routed.has(zone.kind)).map(tile)}
    </div>
    {stage(['intake']).map(zone => {
      // Шлюз работает от поставок, а не по часам: показываем, что именно принято.
      const own = new Set(counters.filter(counter => counter.zone_id === zone.id).map(counter => counter.id))
      const items = totals.filter(item => own.has(item.id) && item.good + item.setsGood > 0)
      return <article className="card zone-intake" key={zone.id} aria-label={zone.name}>
        <div className="zone-tile-head"><ZoneIcon kind="intake" /><ZoneCode zone={zone} /><b>{zone.name} · приёмка</b>
          <small>{byId.get(zone.id)?.people ? `на месте ${byId.get(zone.id)!.people}` : 'никого'}</small></div>
        {items.length ? <ul>{items.map(item => <li key={item.id}><span>{item.name}</span><b>{(item.good + item.setsGood).toLocaleString('ru-RU')}</b></li>)}</ul>
          : <p>{own.size ? 'За период ничего не принято.' : 'Нет счётчиков приёмки: создайте счётчик на позиции «Шлюз» для каждого вида поставки.'}</p>}
      </article>
    })}
  </section>
}
