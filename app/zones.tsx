'use client'

import { useEffect, useState } from 'react'
import { api, message } from '../lib/client'
import { ZoneBadge } from './art'
import { zoneKinds, type Zone, type ZoneKind } from '../lib/types'
import { Select } from './select'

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
  return <ZoneBadge zone={zone} size={small ? 22 : 28} />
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
        repairZone: repair || null, palletZone: String(values.get('palletZone') ?? '') || null, boxes: values.has('boxes'), position: Number(values.get('position') || 0), archived: values.has('archived'),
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
    <label>Что считается здесь<Select name="kind" defaultValue={zone?.kind ?? 'other'}>
      {Object.entries(zoneKinds).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
    </Select></label>
    <div className="zone-fields">
      <label>Брак уходит в<Select name="repairZone" defaultValue={zone?.repairZone ?? ''}>
        <option value="">Общий список брака</option>
        {repairs.filter(item => item.id !== zone?.id).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Select></label>
      <label>Порядок<input name="position" type="number" min={0} max={10000} defaultValue={zone?.position ?? (zones.at(-1)?.position ?? 0) + 10} /></label>
    </div>
    <label>Годные идут на палет в<Select name="palletZone" defaultValue={zone?.palletZone ?? ''}>
      <option value="">Не на палет</option>
      {zones.filter(item => item.id !== zone?.id && !item.archived && item.kind !== 'repair').map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </Select></label>
    <label className="check"><input type="checkbox" name="boxes" defaultChecked={zone?.boxes ?? false} /> Сначала в коробки, потом коробки на палет</label>
  </>
  return <section className="zones-admin">
    <h2>Позиции цеха</h2>
    <p>В «Готово» идут «Выпуск» и «Тест».</p>
    <p>«Годные идут на палет в…»: куда сразу уходят годные с позиции. С коробками — «Коробка готова», потом «Палет готов».</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="list">{zones.map(zone => <details className="card zone-row" key={zone.id}>
      <summary><ZoneCode zone={zone} /><span><b>{zone.name}</b><small>{zoneKinds[zone.kind]}{zone.palletZone ? ' · палет: ' + (zones.find(item => item.id === zone.palletZone)?.name ?? '…') + (zone.boxes ? ', через коробки' : '') : ''}{zone.archived ? ' · скрыта' : ''}</small></span></summary>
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
