'use client'

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp, ChevronRight, Clipboard, Clock, MapPin, MonitorSmartphone, Pencil, Plus, ScanBarcode } from 'lucide-react'
import { DefectExplorer, noDefectFilters, type DefectFilters, type DefectPeriod } from './defect-report'
import { RatioBar, ReportBadge, type ReportKind } from './art'
import { ApiError, api, message } from '../lib/client'
import { manager, repairStatuses, counterModes, roles, type Batch, type BatchClosure, type CounterMode, type CountEdit, type CountState, type DefectDetails, type DefectReport, type PieceDefect, type DefectTicket, type DuplicateItem, type Counter, type JoinRequest, type Member, type Role, type ShiftSchedule, type ShiftState, type Summary } from '../lib/types'

import { cleanDefect, CorrectionReason, DefectGroupsFields, PieceDefectFields, useDefectGroups, usePieceDefect } from './defect-entry'
import { Dialog } from './dialog'
import { useBack } from '../lib/back'
import { ItemSearch, RepairEditor } from './operations'
import { lastSerialDigits, SerialInput } from './serial'
import { BarcodeScanner, scannedSerial } from './scanner'
import { SerialRegister } from './serial-register'
import { Pallets } from './pallets'
import { CountHistory, ShiftHistory, ShiftScheduleForm } from './shifts'
import { useZones, workZones, ZonesAdmin } from './zones'
import { StationEntries, StationsAdmin } from './stations-admin'
import { Select } from './select'

type Person = Pick<Member, 'id' | 'name' | 'job'>

function useSubmit() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(event: FormEvent | undefined, action: () => Promise<void>) {
    event?.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() } catch (problem) { setError(message(problem)) }
    finally { setBusy(false) }
  }
  return { run, busy, error }
}

export function Join({ name, approvalRequired, onJoined }: { name: string; approvalRequired?: boolean; onJoined: () => Promise<void> }) {
  const form = useSubmit()
  return <><h1>{approvalRequired ? 'Заявка в команду' : 'Вход в команду'}</h1>
    <p>{approvalRequired ? 'Укажите имя и должность. Администратор проверит их и назначит роль.' : 'Укажите, как вас увидят в статистике.'}</p>
    <form className="form" onSubmit={event => {
      const values = new FormData(event.currentTarget)
      void form.run(event, async () => {
        await api('join', 'POST', { name: values.get('name'), job: values.get('job') })
        await onJoined()
      })
    }}>
      <label>Имя<input name="name" defaultValue={name} maxLength={80} required autoComplete="name" /></label>
      <label>Должность<input name="job" maxLength={80} required autoComplete="organization-title" /></label>
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>{approvalRequired ? 'Отправить заявку' : 'Войти в команду'}</button>
    </form>
  </>
}

function useRequestId() {
  const request = useRef<{ data: string; id: string } | null>(null)
  return (payload: object) => {
    const data = JSON.stringify(payload)
    if (request.current?.data !== data) request.current = { data, id: crypto.randomUUID() }
    return request.current.id
  }
}

function DefectFields({ initial }: { initial?: DefectReport } = {}) {
  return <>
    <label>Что забраковано<input name="subject" defaultValue={initial?.subject ?? ''} maxLength={80} placeholder="Деталь, артикул или серийный номер" required={!initial || !!initial.subject} /></label>
    <label>Что не так<textarea name="detail" defaultValue={initial?.detail ?? ''} rows={2} maxLength={300} required={!initial || !!initial.detail} /></label>
  </>
}

function defectDetails(fields: FormData): DefectDetails {
  return { subject: String(fields.get('subject') ?? '').trim(), detail: String(fields.get('detail') ?? '').trim() }
}

export function DefectEditor({ counter, sets, serial, onClose, onSave }: { counter: string; sets: boolean; serial?: string; onClose: () => void; onSave: (report: PieceDefect, scannedSerial?: string) => void }) {
  const form = useSubmit()
  const defect = usePieceDefect()
  const formRef = useRef<HTMLFormElement>(null)
  const scanned = () => String(formRef.current ? new FormData(formRef.current).get('serial') ?? '' : '').trim() || undefined
  return <Dialog title="Отметить брак?" onClose={onClose}>
    <p>{sets ? 'Последний добавленный комплект перейдёт в брак.' : 'Последняя добавленная штука перейдёт в брак.'} После сохранения появится номер для маркировки.</p>
    <form className="form" ref={formRef} onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        if (!defect.report) return
        onSave(defect.report, String(fields.get('serial') ?? '').trim() || undefined)
      })
    }}>
      {/* Частый дефект пишется одним нажатием, пока причины не набирают «+» или «Ещё причина». */}
      <PieceDefectFields counter={counter} entry={defect} onQuick={defect.more.rows.length ? undefined : item => onSave(cleanDefect(item), scanned())} />
      <SerialInput initial={serial} readOnly={Boolean(serial)} />
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={onClose}>Отмена</button>
        <button className="primary" disabled={form.busy || !defect.ready}>Подтвердить</button>
      </div>
    </form>
  </Dialog>
}

export function BatchCloseEditor({ batch, onClose, onSave, onDefects }: {
  batch: Batch; onClose: () => void; onSave: (closure: BatchClosure) => void; onDefects: () => void
}) {
  const form = useSubmit()
  const total = batch.good + batch.defects
  const short = batch.target !== null && total < batch.target
  return <Dialog title={short ? 'Закрыть неполную партию?' : 'Закрыть партию с браком?'} onClose={onClose}>
    <p>Партия №{batch.number} · Всего {total} из {batch.target} · Годные {batch.good} · Брак {batch.defects}</p>
    <form className="form" onSubmit={event => {
      void form.run(event, async () => onSave({ good: batch.good, defects: batch.defects }))
    }}>
      {batch.defects > 0 && <button type="button" className="link-button" onClick={onDefects}>Карточки брака этой партии</button>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={onClose}>Отмена</button>
        <button className="primary" disabled={form.busy}>Подтвердить закрытие</button>
      </div>
    </form>
  </Dialog>
}

export function BatchFillEditor({ counter, edit, paused, onClose, onSaved }: {
  counter: string; edit: CountEdit; paused: boolean; onClose: () => void; onSaved: (state: CountState, closed: number) => void
}) {
  const form = useSubmit()
  const requestId = useRequestId()
  const [close, setClose] = useState(false)
  const [defects, setDefects] = useState('0')
  const groups = useDefectGroups(Number(defects))
  const remaining = Math.max(0, (edit.values.target ?? 0) - edit.values.good - edit.values.defects)
  return <Dialog title="Массовый ввод партий" onClose={onClose}>
    <p className="edit-hint">В текущей партии осталось {remaining} шт. до нормы. Новый брак тоже учитывается.</p>
    <form className="form" onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const amount = Number(defects)
        const payload = { batchId: edit.id, modeVersion: edit.modeVersion, close,
          count: close ? Number(fields.get('count')) : 1, defects: amount,
          defectGroups: groups.groups,
        }
        const result = await api<{ state: CountState; closed: number }>(
          `counters/${counter}/fill`, 'POST', { ...payload, id: requestId(payload) }, 25000)
        onSaved(result.state, result.closed)
      })
    }}>
      <label>Что сделать<Select value={close ? 'close' : 'fill'} onChange={event => setClose(event.target.value === 'close')}>
        <option value="fill">Заполнить текущую партию</option>
        <option value="close" disabled={paused}>Заполнить и закрыть партии</option>
      </Select></label>
      {close && <>
        <label>Количество партий<input name="count" type="number" inputMode="numeric" min={1} max={20} defaultValue={2} required /></label>
        <small>Первая в списке — текущая партия. После закрытия откроется новая.</small>
      </>}
      <label>{close ? 'Новых единиц брака на партию' : 'Новых единиц брака'}<input type="number" inputMode="numeric" min={0} max={remaining} value={defects} onChange={event => setDefects(event.target.value)} required /></label>
      <DefectGroupsFields counter={counter} entry={groups} />
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy || !groups.ready || (close && paused)}>{close ? 'Заполнить и закрыть' : 'Заполнить до нормы'}</button>
    </form>
  </Dialog>
}

export function CounterEditor({ edit, onClose, onSaved }: {
  edit?: Counter; onClose: () => void; onSaved: (counter: Counter) => Promise<void>
}) {
  const form = useSubmit()
  const [mode, setMode] = useState<CounterMode>(edit?.mode ?? 'batch')
  const byBatch = mode === 'batch'
  const [bulk, setBulk] = useState(false)
  const zones = workZones(useZones()).filter(zone => zone.kind !== 'repair')
  const requestId = useRequestId()
  const [existing, setExisting] = useState<Counter & { people: string[] }>()
  if (existing) {
    const place = zones.find(zone => zone.id === existing.zone_id)?.name
    return <Dialog title="Такой счётчик уже есть" onClose={onClose}>
      <form className="form" onSubmit={event => void form.run(event, async () => {
        await onSaved(await api<Counter>(`counters/${existing.id}/join`, 'POST'))
      })}>
        <p className="same-counter"><b>«{existing.name}»</b>{place && <> · {place}</>}
          {existing.people.length > 0 && <><br />Сегодня считают: {existing.people.join(', ')}</>}</p>
        {form.error && <p className="form-error" role="alert">{form.error}</p>}
        <button className="primary" disabled={form.busy}>Считать вместе</button>
        <button type="button" className="secondary" onClick={() => setExisting(undefined)}>Назад</button>
      </form>
    </Dialog>
  }
  return <Dialog title={edit ? 'Настройки счётчика' : 'Новый счётчик'} onClose={onClose}>
    <form className="form" onSubmit={event => {
      const values = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const input = { name: values.get('name'), target: byBatch ? Number(values.get('target')) : null,
          scanReminder: mode === 'set' ? undefined : values.has('scanReminder'), ...(values.has('zoneId') && { zoneId: String(values.get('zoneId')) || null }),
          ...(!bulk && { finalProduct: values.has('finalProduct') }) }
        if (bulk) {
          const names = String(values.get('names')).split(/\r?\n/).map(name => name.trim()).filter(Boolean)
          if (names.length < 2 || names.length > 25) throw new ApiError(400, 'Укажите от 2 до 25 названий, каждое с новой строки.')
          const payload = { names, mode, target: input.target, scanReminder: input.scanReminder }
          const saved = await api<Counter[]>('counters/bulk', 'POST', { ...payload, id: requestId(payload) })
          await onSaved(saved[0])
        } else {
          const saved = edit
            ? await api<Counter>(`counters/${edit.id}`, 'PATCH', input)
            : await api<Counter | { existing: Counter & { people: string[] } }>('counters', 'POST', { ...input, mode })
          if ('existing' in saved) setExisting(saved.existing)
          else await onSaved(saved)
        }
      })
    }}>
      {!edit && <label className="check"><input type="checkbox" checked={bulk} onChange={event => setBulk(event.target.checked)} /> Создать несколько счётчиков</label>}
      {bulk ? <label>Названия счётчиков<textarea name="names" rows={4} maxLength={2025} placeholder="Одно название на строку" required /></label>
        : <label>Название счётчика<input name="name" maxLength={80} defaultValue={edit?.name} required /></label>}
      {!edit && <label>Режим подсчёта<Select value={mode} onChange={event => setMode(event.target.value as CounterMode)}>
        <option value="batch">По партиям</option><option value="piece">Поштучно</option><option value="set">Комплектами</option>
      </Select></label>}
      {zones.length > 0 && !bulk && <label>Позиция<Select name="zoneId" defaultValue={edit?.zone_id ?? ''}>
        <option value="">Без позиции</option>
        {zones.map(zone => <option key={zone.id} value={zone.id}>{zone.name}</option>)}
      </Select></label>}
      {byBatch && <label>{edit ? 'Норма для следующих партий' : 'Всего штук в партии'}<input name="target" type="number" inputMode="numeric" min={1} max={1_000_000} defaultValue={edit?.target ?? 100} required /></label>}
      {!bulk && <label className="check"><input type="checkbox" name="finalProduct" defaultChecked={edit?.final_product} />
        Конечное изделие — входит в общий выпуск цеха</label>}
      {mode === 'set' ? <p className="edit-hint">Серийный номер комплекта можно добавить, но он не обязателен.</p> :
        <label className="check"><input type="checkbox" name="scanReminder" defaultChecked={edit?.scan_reminder} />
          Требовать последние 7 цифр для каждого изделия</label>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>{edit ? 'Сохранить' : bulk ? 'Создать счётчики' : 'Создать счётчик'}</button>
    </form>
  </Dialog>
}

export function CountEditor({ edit, onClose, onSaved, advanced = true, mayConfigureScan = false }: {
  edit: CountEdit; onClose: () => void; onSaved: () => void; advanced?: boolean; mayConfigureScan?: boolean
}) {
  const form = useSubmit()
  const requestId = useRequestId()
  const [resetMode, setResetMode] = useState<boolean>()
  const [mode, setMode] = useState(edit.mode)
  const [scanReminder, setScanReminder] = useState(Boolean(edit.scanReminder))
  const [deleting, setDeleting] = useState(false)
  const [good, setGood] = useState(String(edit.values.good))
  const [defects, setDefects] = useState(String(edit.values.defects))
  const changing = mode !== edit.mode
  const action = deleting ? 'delete' : changing ? 'mode' : 'edit'
  const addingWithRequiredSerial = action === 'edit' && mode !== 'set' && (edit.scanReminder || scanReminder) &&
    Number(good) + Number(defects) > edit.values.good + edit.values.defects
  const groups = useDefectGroups(action === 'edit' ? Math.max(0, Number(defects) - edit.values.defects) : 0)
  const needsReason = deleting || (changing && resetMode) ||
    (action === 'edit' && Number(good) + Number(defects) < edit.values.good + edit.values.defects)
  const confirmZero = action === 'edit' && good !== '' && defects !== '' &&
    Number(good) === 0 && Number(defects) === 0 && (edit.values.good > 0 || edit.values.defects > 0)
  const title = deleting ? `Удалить партию №${edit.number}?` :
    advanced && edit.mode === 'batch' ? `Редактировать партию №${edit.number}` : 'Исправить подсчёт'
  return <Dialog title={title} onClose={onClose}>
    <p className="edit-hint">Автор и причина правки будут видны в общей истории.</p>
    <form className="form" onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const scanChanged = !deleting && edit.mode !== 'set' && mode !== 'set' && mayConfigureScan && edit.scanReminder !== undefined && edit.scanReminder !== scanReminder
        const payload = {
          scanReminder: scanChanged ? scanReminder : undefined,
          expectedScanReminder: scanChanged ? edit.scanReminder : undefined,
          action, expected: { ...edit.values, closed: edit.closed, mode: edit.mode, modeVersion: edit.modeVersion },
          mode: changing ? mode : undefined,
          reset: changing ? fields.get('reset') === 'yes' : confirmZero && fields.has('confirmZero'),
          confirmed: deleting && fields.has('confirmDelete'),
          values: deleting ? undefined : {
            good: Number(good), defects: Number(defects),
            label: advanced ? fields.get('label') ?? '' : edit.values.label,
            target: advanced ? (mode === 'batch' ? Number(fields.get('target')) : null) : edit.values.target,
          },
          reason: needsReason ? fields.get('reason') ?? fields.get('reasonChoice') : undefined,
          defectGroups: groups.groups,
        }
        await api(`batches/${edit.id}`, 'PATCH', { ...payload, requestId: requestId(payload) })
        onSaved()
      })
    }}>
      {deleting ? <>
        <p className="edit-hint">Партия и её количество исчезнут из сводки.{!edit.closed && ' Откроется новая партия с нуля.'}</p>
        <label className="check"><input type="checkbox" name="confirmDelete" required />Подтверждаю удаление партии</label>
      </> : <>
        {advanced && !edit.closed && <label>Тип подсчёта<Select value={mode} onChange={event => setMode(event.target.value as CounterMode)}>
          {Object.entries(counterModes).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </Select></label>}
        {advanced && mode === 'batch' && <>
          <label>Название партии<input name="label" defaultValue={edit.values.label} maxLength={80} /></label>
          <label>Норма партии<input name="target" type="number" inputMode="numeric" min={1} max={1_000_000} defaultValue={edit.values.target ?? 100} required /></label>
        </>}
        {changing ? <fieldset className="reset-options">
          <legend>Обнулить текущий подсчёт?</legend>
          <label className="check"><input type="radio" name="reset" value="no" checked={resetMode === false} onChange={() => setResetMode(false)} required />Сохранить числа в новом типе</label>
          <label className="check"><input type="radio" name="reset" value="yes" checked={resetMode === true} onChange={() => setResetMode(true)} required />Обнулить годные и брак</label>
          <small>Сейчас годных {edit.values.good}, брака {edit.values.defects}.</small>
        </fieldset> : <div className="quantity-fields">
          <label>Годные<input name="good" type="number" inputMode="numeric" min={0} max={2_147_483_647} value={good} onChange={event => setGood(event.target.value)} required /></label>
          <label>Брак<input name="defects" type="number" inputMode="numeric" min={0} max={2_147_483_647} value={defects} onChange={event => setDefects(event.target.value)} required /></label>
        </div>}
        {action === 'edit' && <DefectGroupsFields counter={edit.counterId} entry={groups} />}
        {confirmZero && <label className="check"><input type="checkbox" name="confirmZero" required />Подтверждаю обнуление подсчёта</label>}
      </>}
      {!deleting && !edit.closed && edit.mode !== 'set' && mode !== 'set' && edit.scanReminder !== undefined && <>
        {mayConfigureScan && <label className="check">
          <input type="checkbox" checked={scanReminder} onChange={event => setScanReminder(event.target.checked)} />
          Требовать последние 7 цифр для каждого изделия
        </label>}
        {scanReminder && <p className="edit-hint">Для добавления через «+1» нужно ввести последние 7 цифр с этикетки.</p>}
      </>}
      {needsReason && <CorrectionReason />}
      {addingWithRequiredSerial && <p className="edit-hint">Новые изделия добавляйте через «+1» с номером.</p>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className={deleting ? "destructive" : "primary"} disabled={form.busy || !groups.ready || addingWithRequiredSerial}>
        {deleting ? 'Удалить окончательно из сводки' : changing ? 'Изменить тип подсчёта' : 'Сохранить правку'}
      </button>
      {deleting ? <button type="button" className="secondary" onClick={() => setDeleting(false)}>Отмена удаления</button> :
        advanced && edit.mode === 'batch' && <button type="button" className="danger-link" onClick={() => setDeleting(true)}>Удалить партию</button>}
    </form>
  </Dialog>
}

export function AddCountEditor({ edit, onClose, onSaved }: {
  edit: CountEdit; onClose: () => void; onSaved: () => void
}) {
  const form = useSubmit()
  const requestId = useRequestId()
  const [defects, setDefects] = useState('0')
  const groups = useDefectGroups(Number(defects))
  return <Dialog title="Добавить подсчитанное" onClose={onClose}>
    <p className="edit-hint">Количество прибавится к текущему итогу и сохранится в истории вашей смены.</p>
    <form className="form" onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const amounts = { good: Number(fields.get('good')), defects: Number(fields.get('defects')) }
        const payload = {
          action: 'add', amounts, defectGroups: groups.groups,
          expected: { ...edit.values, closed: edit.closed, mode: edit.mode, modeVersion: edit.modeVersion },
        }
        await api(`batches/${edit.id}`, 'PATCH', { ...payload, requestId: requestId(payload) })
        onSaved()
      })
    }}>
      <div className="quantity-fields">
        <label>Годных добавить<input name="good" type="number" inputMode="numeric" min={0} max={2_147_483_647} defaultValue={0} required /></label>
        <label>Брака добавить<input name="defects" type="number" inputMode="numeric" min={0} max={2_147_483_647} value={defects} onChange={event => setDefects(event.target.value)} required /></label>
      </div>
      <DefectGroupsFields counter={edit.counterId} entry={groups} />
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy || !groups.ready}>Добавить к итогу</button>
    </form>
  </Dialog>
}

function DefectLookup({ updated, onEdit }: { updated?: DefectReport; onEdit: (code: string) => void }) {
  const form = useSubmit()
  const [matches, setMatches] = useState<DefectReport[]>()
  const [scanning, setScanning] = useState(false)
  const [camera, setCamera] = useState(false)
  useEffect(() => setCamera(Boolean(navigator.mediaDevices?.getUserMedia)), [])
  const shown = matches?.map(match => updated?.originalCode === match.originalCode &&
    updated.revision >= match.revision && updated.workflowVersion >= match.workflowVersion ? updated : match)
  async function find(query: string) {
    setMatches(undefined)
    // Старые наклейки «Б-Счётчик-N» тоже находятся, но основной поиск — по серийнику на изделии.
    if (/^[БB]\s*[-‐‑‒–—−]/iu.test(query)) return setMatches([await api<DefectReport>('defects/' + encodeURIComponent(query))])
    const scanned = scannedSerial(query)
    const serial = scanned && !/^[0-9]+$/.test(query) ? lastSerialDigits(scanned) : query
    setMatches(await api<DefectReport[]>('defects?' + new URLSearchParams({ serial })))
  }
  return <section className="defect-lookup">
    <form className="card form" onSubmit={event => {
      const query = String(new FormData(event.currentTarget).get('code') ?? '').trim()
      void form.run(event, () => find(query))
    }}>
      <label>Серийник или номер брака
        <span className="serial-field">
          <input name="code" placeholder="0000000" maxLength={120} autoComplete="off" required />
          {camera && <button type="button" className="serial-scan" onClick={() => setScanning(true)}>
            <ScanBarcode size={20} /> Сканировать
          </button>}
        </span>
      </label>
      <button className="secondary" disabled={form.busy}>Найти брак</button>
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
    </form>
    {scanning && <BarcodeScanner onClose={() => setScanning(false)} onManual={() => setScanning(false)} onDetected={value => {
      setScanning(false)
      void form.run(undefined, () => find(value))
    }} />}
    {shown && <div aria-label="Результат поиска">
      {shown.length ? shown.map(item => <DefectCard key={item.originalCode} item={item} onEdit={onEdit} />) : <p>Брака с этим серийником нет.</p>}
    </div>}
  </section>
}

function DefectCard({ item, onEdit, onUp, onDown, moving }: {
  item: DefectReport; onEdit: (code: string) => void
  onUp?: () => void; onDown?: () => void; moving?: boolean
}) {
  return <article className="list-row card defect-report">
    <div>
      <strong className="defect-number">№ {item.code}</strong>
      <b>{item.subject || 'Предмет брака не указан'}</b>
      {item.detail && <p>{item.detail}</p>}
      {item.moreReasons.map((reason, index) => <p key={index}><b>{reason.subject}</b> · {reason.detail}</p>)}
      <small>{item.serial ? `Серийный номер · ${item.serial}` : 'Серийный номер не указан'}</small>
      <span className={'defect-status' + (item.status === 'good' ? ' defect-good' : '')}>
        {repairStatuses[item.status]}
      </span>
      {item.removed && <small>{item.batchDeleted ? 'Партия удалена' : 'Снято с учёта правкой'}</small>}
      <small>{item.counterName}{item.mode === 'batch' ? ` · Партия №${item.number}${item.label ? ' · ' + item.label : ''}` : ''}</small>
      <small>{item.memberName} · {new Date(item.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</small>
      <button className="link-button defect-edit" onClick={() => onEdit(item.code)}>
        <Pencil size={16} /> {item.canEdit ? 'Редактировать' : 'Открыть карточку'}
      </button>
    </div>
    {moving && <div className="defect-move-actions" role="group" aria-label={'Обмен номеров · ' + item.code}>
      <button type="button" className="icon-button" aria-label="Обменять номер с карточкой выше" disabled={!onUp} onClick={onUp}>
        <ArrowUp size={18} aria-hidden="true" />
      </button>
      <button type="button" className="icon-button" aria-label="Обменять номер с карточкой ниже" disabled={!onDown} onClick={onDown}>
        <ArrowDown size={18} aria-hidden="true" />
      </button>
    </div>}
  </article>
}

function DefectTicketEditor({ code, user, onClose, onSaved, onRepair }: {
  code: string; user: Member; onClose: () => void; onSaved: (ticket: DefectTicket) => void; onRepair: (ticket: DefectTicket) => void
}) {
  const form = useSubmit()
  const [ticket, setTicket] = useState<DefectTicket>()
  const [error, setError] = useState('')
  const path = 'defects/' + encodeURIComponent(code)
  const listPrefix = ticket?.originalCode.replace(/\d+$/, '')
  useEffect(() => {
    let active = true
    void api<DefectTicket>(path)
      .then(result => { if (active) setTicket(result) })
      .catch(problem => { if (active) setError(message(problem)) })
    return () => { active = false }
  }, [path])
  return <Dialog title={`Брак № ${code}`} onClose={onClose}>
    {error && <p className="form-error" role="alert">{error}</p>}
    {!ticket && !error && <p>Загружаем запись…</p>}
    {ticket?.canEdit && <form className="form" onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const { subject, detail } = defectDetails(fields)
        onSaved(await api<DefectTicket>(path, 'PATCH', {
          subject: subject || null, detail: detail || null,
          code: String(fields.get('code')).trim(), revision: ticket.revision,
          serial: String(fields.get('serial') ?? '').trim() || undefined,
          expectedSerial: fields.has('serial') ? ticket.serial : undefined,
        }))
      })
    }}>
      <label>Номер брака<input name="code" defaultValue={ticket.code} maxLength={110} autoCapitalize="characters" required /></label>
      <DefectFields initial={ticket} />
      {ticket.canEditSerial && !ticket.removed
        ? <SerialInput key={ticket.serial ?? ''} initial={ticket.serial ?? undefined} />
        : <small>{ticket.serial ? `Серийный номер · ${ticket.serial}` : 'Серийный номер не указан'}</small>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy || !ticket.canEdit}>Сохранить запись</button>
    </form>}
    {!!ticket?.moreReasons.length && <section aria-label="Ещё причины">
      {ticket.moreReasons.map((reason, index) => <p key={index}>Причина {index + 2} · <b>{reason.subject}</b> · {reason.detail}</p>)}
    </section>}
    {ticket && !ticket.canEdit && <p>{ticket.serial ? `Серийный номер · ${ticket.serial}` : 'Серийный номер не указан'}</p>}
    {ticket && <RepairEditor ticket={ticket} user={user} onSaved={updated => { setTicket(updated); onRepair(updated) }} />}
    {!!ticket?.history.length && <details className="defect-history">
      <summary>История изменений</summary>
      <ol>{ticket.history.map(change => <li key={change.revision}>
        <b>{change.editorName}</b> · {new Date(change.at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}
        {listPrefix && change.before.code?.startsWith(listPrefix) && change.after.code?.startsWith(listPrefix) &&
          change.before.code !== change.after.code &&
          <div>Номер брака · {change.before.code} → {change.after.code}</div>}
        {change.before.serial !== undefined && change.before.serial !== change.after.serial &&
          <div>Серийный номер · {change.before.serial ?? 'Не указан'} → {change.after.serial ?? 'Не указан'}</div>}
        {change.before.subject !== change.after.subject && <div>Что забраковано · {change.before.subject ?? 'Не указано'} → {change.after.subject}</div>}
        {change.before.detail !== change.after.detail && <div>Описание · {change.before.detail ?? 'Не указано'} → {change.after.detail}</div>}
      </li>)}</ol>
    </details>}
  </Dialog>
}

const reportTitles: Record<string, string> = {
  count: 'Партии', 'batch-total': 'Партии', shift: 'Смены', defects: 'Брак', corrections: 'Правки подсчёта', items: 'Поиск изделия',
}
type MenuTarget = 'count' | 'shift' | 'defects' | 'corrections' | 'items' | 'serials' | 'pallets' | 'stations'
const reportGroups: { title: string; items: { view: MenuTarget; icon: ReportKind; title: string; text?: string }[] }[] = [
  { title: 'Выпуск', items: [
    { view: 'count', icon: 'batches', title: 'Партии', text: 'открытые, закрытые, итоги' },
    { view: 'shift', icon: 'shifts', title: 'Смены', text: 'кто, сколько и сколько часов' },
    { view: 'stations', icon: 'stations', title: 'Записи станций', text: 'почасовой ввод с ПК постов' },
  ] },
  { title: 'Брак', items: [{ view: 'defects', icon: 'defects', title: 'Брак', text: 'фильтры и разбивка по причинам' }] },
  { title: 'История учёта', items: [
    { view: 'serials', icon: 'serials', title: 'Серийники и комплекты' },
    { view: 'pallets', icon: 'pallets', title: 'Палеты' },
    { view: 'corrections', icon: 'edits', title: 'Правки подсчёта' },
  ] },
]

/** «Отчёты»: один список вместо ленты кнопок; поиск изделия — строкой сверху. */
function ReportsMenu({ onOpen, stations }: { onOpen: (view: MenuTarget) => void; stations: boolean }) {
  return <section className="reports">
    <h1>Отчёты</h1>
    <button type="button" className="reports-search" aria-label="Поиск изделия" onClick={() => onOpen('items')}><ReportBadge kind="search" size={28} />Изделие, серийник или номер брака</button>
    {reportGroups.map(group => <div key={group.title} className="reports-group">
      <h2>{group.title}</h2>
      <div className="card reports-list">{group.items.filter(item => stations || item.view !== 'stations').map(item => <button type="button" key={item.view} className="reports-row" aria-label={item.title} onClick={() => onOpen(item.view)}>
        <ReportBadge kind={item.icon} /><span><b>{item.title}</b>{item.text && <small>{item.text}</small>}</span><ChevronRight size={18} aria-hidden="true" />
      </button>)}</div>
    </div>)}
  </section>
}

export type ReportView = 'menu' | 'count' | 'defects' | 'corrections' | 'items' | 'serials' | 'pallet-create' | 'pallet-grey'
export function SummaryPanel({ user, counters, canAdjust, canEdit, initialCounter, initialView, initialBatch, initialDuplicate, initialSerialShift, initialDefectPeople, latestShift, onChanged, onForbidden }: {
  user: Member; counters: Counter[]; canAdjust: boolean; canEdit: boolean; initialCounter?: string; initialView: ReportView; initialDefectPeople?: string[]
  initialBatch?: { id: string; number: number }; initialDuplicate?: DuplicateItem; initialSerialShift?: string; latestShift?: string; onChanged: () => void; onForbidden: (text: string) => void
}) {
  const [edit, setEdit] = useState<CountEdit>()
  const [defectCode, setDefectCode] = useState(initialDuplicate?.defectCode ?? '')
  const [updatedDefect, setUpdatedDefect] = useState<DefectReport>()
  const [movingDefects, setMovingDefects] = useState(false)
  const [pendingSwap, setPendingSwap] = useState(false)
  const [swapError, setSwapError] = useState('')
  const [revision, setRevision] = useState(0)
  type SummaryView = 'menu' | 'count' | 'shift' | 'batch-total' | 'defects' | 'corrections' | 'items' | 'serials' | 'pallets' | 'pallet-create' | 'pallet-grey' | 'stations'
  const [view, setViewState] = useState<SummaryView>(initialView)
  const setView = (next: SummaryView) => { setViewState(next); window.scrollTo({ top: 0 }) }
  useBack(view !== 'menu' && (() => { setView('menu'); setOffset(0); setMovingDefects(false) }))
  const [defectFilters, setDefectFilters] = useState<DefectFilters>({ ...noDefectFilters, people: initialDefectPeople ?? [],
    products: initialCounter ? [initialCounter] : [] })
  const [defectPeriod, setDefectPeriod] = useState<DefectPeriod>(initialDefectPeople?.length ? 'today' : 'week')
  const zones = useZones()
  const [counter, setCounter] = useState(initialCounter ?? '')
  const [actor, setActor] = useState('')
  const [defectBatch, setDefectBatch] = useState(initialBatch)
  const [period, setPeriod] = useState('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [offset, setOffset] = useState(0)
  const [people, setPeople] = useState<Person[]>([])
  const [report, setReport] = useState<{ key: string; stats: Summary }>()
  const reportKey = JSON.stringify([view, counter, defectBatch, actor, view === 'defects' ? defectPeriod : period, from, to, offset])
  const state = report?.key === reportKey ? report.stats : undefined
  const [error, setError] = useState('')
  useEffect(() => { void api<Person[]>('members').then(setPeople).catch(() => {}) }, [])
  useEffect(() => {
    if (view === 'menu' || view==='items' || view === 'serials' || view === 'pallets' || view === 'pallet-create' || view === 'pallet-grey' || view === 'stations') return
    let active = true
    // Один запрос за раз: на медленной связи ответ может идти дольше интервала, и запросы копились бы в очередь.
    let loading = false
    const load = async () => {
      if (document.visibilityState === 'hidden' || loading) return
      loading = true
      try { await loadOnce() } finally { loading = false }
    }
    const loadOnce = async () => {
      const defects = view === 'defects'
      const span = defects ? defectPeriod : period
      // Брак фильтруется на экране: сервер отдаёт все записи за период, без счётчика и сотрудника.
      const params = new URLSearchParams({ [view === 'shift' ? 'shiftOffset' : 'offset']: String(defects ? 0 : offset) })
      if (view !== 'shift' && counter && !defects) params.set('counter', counter)
      if (defects || view === 'corrections') params.set('detail', view)
      if (defects) params.set('allDefects', '1')
      if (defects && defectBatch) params.set('defectBatch', defectBatch.id)
      if (actor && !defects) params.set('actor', actor)
      if (span === 'day') params.set('from', new Date(Date.now() - 86_400_000).toISOString())
      if (span === 'today' || span === 'week' || span === 'month') {
        const date = new Date()
        date.setHours(0, 0, 0, 0)
        if (span === 'week') date.setDate(date.getDate() - 6)
        if (span === 'month') date.setDate(date.getDate() - 29)
        params.set('from', date.toISOString())
      }
      if (span === 'custom') {
        if (from && to && from > to) {
          setReport(undefined)
          setError('Начало периода должно быть раньше окончания.')
          return
        }
        if (from) params.set('from', new Date(from + 'T00:00:00').toISOString())
        if (to) {
          const end = new Date(to + 'T00:00:00')
          end.setDate(end.getDate() + 1)
          params.set('to', end.toISOString())
        }
      }
      try {
        const result = await api<Summary>(`summary?${params}`)
        if (active) { setReport({ key: reportKey, stats: result }); setError('') }
      } catch (problem) {
        if (!active) return
        if (problem instanceof ApiError && [401, 403].includes(problem.status)) onForbidden(message(problem))
        else setError(message(problem))
      }
    }
    void load()
    // Сводка обновляется раз в 5 секунд: чаще цифры всё равно не успевают поменяться заметно, а запрос тяжёлый.
    const timer = window.setInterval(load, 5000)
    return () => { active = false; clearInterval(timer) }
  }, [actor, counter, defectBatch, defectPeriod, from, offset, onForbidden, period, reportKey, revision, to, view])

  async function swapDefects(first: DefectReport, second: DefectReport) {
    const expected = ({ code, originalCode, revision }: DefectReport) => ({ code, originalCode, revision })
    setPendingSwap(true)
    setSwapError('')
    try {
      const changes = await api<DefectReport[]>('defects/swap', 'POST', { first: expected(first), second: expected(second) })
      setReport(current => current?.key === reportKey ? { ...current, stats: { ...current.stats,
        defectReports: current.stats.defectReports.map(item => changes.find(change => change.originalCode === item.originalCode) ?? item),
      } } : current)
      setRevision(current => current + 1)
    } catch (problem) {
      setSwapError(message(problem))
    } finally {
      setPendingSwap(false)
    }
  }

  function canSwap(first: DefectReport, second?: DefectReport) {
    return !pendingSwap && !first.removed && second && !second.removed && first.counterName === second.counterName
  }

  const defectOrderMode = manager(user.role) && defectFilters.products.length === 1 && movingDefects
  const defects = state?.defectReports ?? []
  const visibleDefects = defectOrderMode ? [...defects].sort((a, b) => {
    const number = (code: string) => BigInt(code.slice(code.lastIndexOf('-') + 1))
    const left = number(a.code)
    const right = number(b.code)
    return left > right ? -1 : left < right ? 1 : 0
  }) : defects
  const selected = counters.find(item => item.id === counter)
  const showPieces = selected?.mode !== 'set' || Boolean(state?.total)
  const showSets = selected?.mode === 'set' || Boolean(state?.sets.total)
  const showBatches = !selected || selected.mode === 'batch' || Boolean(state?.closed || state?.open.length)
  const setShare = state?.sets.total
    ? (state.sets.defects / state.sets.total * 100).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) : '0'
  const share = state?.total ? (state.defects / state.total * 100).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) : '0'
  // Из «Цеха» палет собирают из серой зоны: счётчик выбирается по тому, где больше ждут.
  if (view === 'pallets' || view === 'pallet-create' || view === 'pallet-grey') return <Pallets counters={counters}
    initialCounter={view === 'pallet-grey' ? undefined : initialCounter} startCreating={view !== 'pallets'} canCreate={user.role !== 'viewer'} onBack={() => setView('menu')} />
  if (view === 'serials') return <SerialRegister counters={counters}
    initialCounter={initialView === 'serials' ? initialCounter : undefined}
    initialShift={initialView === 'serials' ? initialSerialShift : undefined} latestShift={latestShift}
    onChanged={() => { setReport(undefined); setRevision(value => value + 1); onChanged() }}
    onBack={() => { setView('menu'); setOffset(0) }} />

  const back = <button type="button" className="link-button report-back" aria-label="Назад к отчётам" onClick={() => { setView('menu'); setOffset(0); setMovingDefects(false) }}>
    <ArrowLeft size={17} /> Отчёты</button>
  if (view === 'stations') return <StationEntries onBack={() => setView('menu')} />
  if (view === 'menu') return <ReportsMenu stations={manager(user.role)} onOpen={next => { setOffset(0); setView(next) }} />

  return <section>
    {back}
    <h1 className="report-title">{reportTitles[view]}</h1>
    {(view === 'count' || view === 'batch-total') && <div className="report-switch" role="group" aria-label="Вид отчёта о партиях">
      <button type="button" aria-pressed={view === 'count'} onClick={() => { setView('count'); setOffset(0) }}>Партии</button>
      <button type="button" aria-pressed={view === 'batch-total'} onClick={() => { setView('batch-total'); setOffset(0) }}>Итоги</button>
    </div>}
    {view !== 'items' && view !== 'defects' && <div className="filters card">
      <label>Счётчик<Select aria-label="Счётчик" value={counter} onChange={event => { setCounter(event.target.value); setDefectBatch(undefined); setOffset(0) }}>
        <option value="">Все счётчики</option>{counters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Select></label>
      <label>Сотрудник<Select aria-label="Сотрудник" value={actor} onChange={event => { setActor(event.target.value); setOffset(0) }}>
        <option value="">Вся команда</option>{people.map(person => <option key={person.id} value={person.id}>{person.name} · {person.job}</option>)}
      </Select></label>
      <label>Период<Select value={period} onChange={event => { setPeriod(event.target.value); setOffset(0) }}>
        <option value="all">Всё время</option><option value="day">Последние 24 часа</option><option value="today">Сегодня</option><option value="week">Последние 7 дней</option><option value="custom">Выбрать даты</option>
      </Select></label>
      {period === 'custom' && <><label>С даты<input type="date" value={from} onChange={event => { setFrom(event.target.value); setOffset(0) }} /></label>
        <label>По дату<input type="date" value={to} onChange={event => { setTo(event.target.value); setOffset(0) }} /></label></>}
    </div>}
    {view==='items' && <ItemSearch initialItem={initialDuplicate?.itemId} onDefect={setDefectCode} />}
    {view === 'defects' && defectBatch && <div className="group-quantity">
      <b>Брак партии №{defectBatch.number}</b>
      <button type="button" className="link-button" onClick={() => { setDefectBatch(undefined); setOffset(0) }}>Показать весь брак</button>
    </div>}
    {view === 'defects' && !defectOrderMode && <DefectLookup updated={updatedDefect} onEdit={setDefectCode} />}
    {view !== 'items' && error && <p role="alert" className="form-error">{error}</p>}
    {view !== 'items' && view !== 'defects' && !state && !error && <p>Загружаем…</p>}
    {state?.correctionReport && view === 'corrections' && <CountHistory report={state.correctionReport} offset={offset} setOffset={setOffset} />}
    {state && view === 'shift' && <ShiftHistory report={state.shifts} counter={counter} offset={offset} setOffset={setOffset} />}
    {state && view === 'batch-total' && <>
      <div className="stat card batch-total"><span>Годные по всем партиям</span><strong>{state.batchTotals.good.toLocaleString('ru-RU')}</strong></div>
      <div className="stats-grid">
        <div className="stat card"><span>Годные в закрытых партиях</span><strong>{state.batchTotals.closed.toLocaleString('ru-RU')}</strong></div>
        <div className="stat card"><span>Годные в открытых партиях</span><strong>{state.batchTotals.open.toLocaleString('ru-RU')}</strong></div>
      </div>
    </>}
    {view === 'defects' && <>
      {manager(user.role) && defectFilters.products.length === 1 && defects.length > 1 && <div className="section-head">
        <span />
        <button type="button" className="secondary" aria-pressed={movingDefects} disabled={pendingSwap}
          onClick={() => { setMovingDefects(current => !current); setSwapError('') }}>
          {movingDefects ? 'Готово' : 'Поменять номера'}
        </button>
      </div>}
      {swapError && <p role="alert" className="form-error">{swapError}</p>}
      <DefectExplorer reports={visibleDefects} more={Boolean(state?.defectMore)} counters={counters} zones={zones ?? []} loading={!state}
        period={defectPeriod} onPeriod={value => setDefectPeriod(value)} from={from} to={to} onDates={(start, end) => { setFrom(start); setTo(end) }}
        filters={defectFilters} onFilters={setDefectFilters}
        renderCard={item => {
          const index = visibleDefects.indexOf(item)
          const previous = visibleDefects[index - 1]
          const next = visibleDefects[index + 1]
          return <DefectCard key={item.originalCode} item={item} onEdit={setDefectCode} moving={defectOrderMode}
            onUp={canSwap(item, previous) ? () => void swapDefects(item, previous) : undefined}
            onDown={canSwap(item, next) ? () => void swapDefects(item, next) : undefined} />
        }} />
    </>}
    {state && view === 'count' && <>
      {showPieces && <RatioBar good={state.good} defects={state.defects} />}
      {showPieces && <div className="stats-grid">
        {[
          { title: 'Всего штук', value: state.total },
          { title: 'Годные', value: state.good },
          { title: 'Брак', value: state.defects, foot: `${share}% от всех штук` },
          ...(showBatches ? [{ title: 'Закрыто партий', value: state.closed }] : []),
        ].map(stat => <div className={'stat card' + (stat.foot ? ' stat-defect' : '')} key={stat.title}><span>{stat.title}</span><strong>{stat.value.toLocaleString('ru-RU')}</strong>{stat.foot && <small>{stat.foot}</small>}</div>)}
      </div>}
      {showSets && <RatioBar good={state.sets.good} defects={state.sets.defects} unit="компл." />}
      {showSets && <div className="stats-grid">
        {[
          { title: 'Всего комплектов', value: state.sets.total },
          { title: 'Годные комплекты', value: state.sets.good },
          { title: 'Брак комплектов', value: state.sets.defects, foot: `${setShare}% от всех комплектов` },
        ].map(stat => <div className="stat card" key={stat.title}><span>{stat.title}</span><strong>{stat.value.toLocaleString('ru-RU')}</strong>{stat.foot && <small>{stat.foot}</small>}</div>)}
      </div>}
      {showBatches && <>
      <h2>Открытые партии</h2>
      {!state.open.length && <p className="empty card">Открытых партий пока нет.</p>}
      <div className="list">{state.open.map(batch => <article className="list-row card" key={batch.id}>
        <div><b>{batch.name} · №{batch.number}</b><small>{batch.label && batch.label + ' · '}Годные {batch.good} · Брак {batch.defects}</small></div>
        <div className="history-total"><span className="number-tag">{batch.good + batch.defects} / {batch.target}</span>
          {canAdjust && <CountEditButton number={batch.number} onClick={() => setEdit({ id: batch.id, counterId: batch.counterId, number: batch.number, closed: false, mode: batch.mode, modeVersion: batch.modeVersion,
            values: { label: batch.label, target: batch.target, good: batch.good, defects: batch.defects } })} />}</div>
      </article>)}</div>
      <h2>История партий</h2>
      {!state.batches.length && <p className="empty card">Закрытых партий за этот период нет.</p>}
      <div className="list">{state.batches.map(batch => <article className="list-row card" key={batch.id}>
        <div><b>{batch.counterName} · №{batch.number}{batch.label && ' · ' + batch.label}</b>
          <small>{batch.closerName} · {batch.closerJob}</small><small>{new Date(batch.closedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</small>
          {(batch.good + batch.defects < batch.target || batch.defects > 0) && <div className="batch-warnings">
            {batch.good + batch.defects < batch.target && <span>Неполная партия</span>}
            {batch.defects > 0 && <button type="button" onClick={() => {
              setDefectFilters({ ...noDefectFilters, products: [batch.counterId] })
              setDefectPeriod('all')
              setDefectBatch({ id: batch.id, number: batch.number })
              setView('defects')
              setOffset(0)
            }}>Есть брак</button>}
          </div>}
          {batch.closeDefectNote && <small className="batch-defect-note">Брак при закрытии · {batch.closeDefectNote}</small>}
        </div>
        <div className="history-total"><span className="number-tag">{batch.good + batch.defects} / {batch.target}</span><small>Годные {batch.good} · Брак {batch.defects}</small>
          {canAdjust && <CountEditButton number={batch.number} onClick={() => setEdit({ id: batch.id, counterId: batch.counterId, number: batch.number, closed: true, mode: 'batch', modeVersion: batch.modeVersion,
            values: { label: batch.label, target: batch.target, good: batch.good, defects: batch.defects } })} />}</div>
      </article>)}</div>
      {(offset > 0 || state.more) && <div className="pagination">
        <button className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 30))}>Назад</button>
        <button className="secondary" disabled={!state.more} onClick={() => setOffset(offset + 30)}><ArrowDown size={16} /> Ещё партии</button>
      </div>}
      </>}
    </>}
    {defectCode && <DefectTicketEditor key={defectCode} code={defectCode} user={user} onClose={() => setDefectCode('')} onRepair={ticket => {
      setUpdatedDefect(ticket)
      setRevision(current => current + 1)
    }} onSaved={ticket => {
      setUpdatedDefect(ticket)
      setDefectCode('')
      setRevision(current => current + 1)
    }} />}
    {edit && <CountEditor edit={edit} advanced={canEdit} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); setRevision(current => current + 1); onChanged() }} />}
  </section>
}

function CountEditButton({ number, onClick }: { number: number; onClick: () => void }) {
  return <button className="secondary history-edit" aria-label={`Редактировать партию №${number}`} onClick={onClick}><Pencil size={15} /> Правка</button>
}

type TeamView = 'people' | 'settings' | 'zones' | 'schedule' | 'stations'
// Последний открытый раздел: после профиля сотрудника «Назад» возвращает туда же.
let lastTeamView: TeamView = 'people'

export function Team({ user, onOpenProfile, onRequests }: {
  user: Member; onOpenProfile: (id: string) => void; onRequests?: (count: number) => void
}) {
  const [members, setMembers] = useState<Member[]>([])
  const [error, setError] = useState('')
  const [inviting, setInviting] = useState(false)
  const [requests, setRequests] = useState<JoinRequest[]>([])
  const [application, setApplication] = useState<JoinRequest>()
  const [schedule, setSchedule] = useState<ShiftSchedule>()
  const [query, setQuery] = useState('')
  const [view, setViewState] = useState<TeamView>(lastTeamView)
  const setView = (next: TeamView) => { lastTeamView = next; setViewState(next); window.scrollTo({ top: 0 }) }
  const access = user.role === 'admin'
  useBack(view !== 'people' && view !== 'settings' && (() => setView('settings')))
  useEffect(() => {
    void api<Member[]>('members').then(setMembers).catch(problem => setError(message(problem)))
    void api<ShiftState>('shift').then(state => setSchedule(state.schedule)).catch(() => {})
    const loadRequests = () => {
      if (access && document.visibilityState !== 'hidden') {
        void api<JoinRequest[]>('join-requests').then(list => { setRequests(list); onRequests?.(list.length) })
          .catch(problem => setError(message(problem)))
      }
    }
    loadRequests()
    const timer = window.setInterval(loadRequests, 5000)
    return () => clearInterval(timer)
  }, [])

  const active = members.filter(member => member.active)
  const closed = members.filter(member => !member.active)
  const needle = query.trim().toLowerCase()
  const found = (list: Member[]) => needle ? list.filter(member => (member.name + ' ' + member.job).toLowerCase().includes(needle)) : list
  const settingsView = view !== 'people'
  const back = <button className="link-button team-back" onClick={() => setView('settings')}><ArrowLeft size={17} /> Настройки цеха</button>

  return <section className="team">
    <h1>Команда</h1>
    <div className="team-switch" role="tablist" aria-label="Раздел команды">
      <button role="tab" aria-selected={!settingsView} onClick={() => setView('people')}>
        Люди{access && requests.length > 0 && <span className="team-switch-badge" aria-label={`заявок: ${requests.length}`}>{requests.length}</span>}
      </button>
      <button role="tab" aria-selected={settingsView} onClick={() => setView('settings')}>Настройки цеха</button>
    </div>

    {view === 'people' && <>
      {access && requests.length > 0 && <section className="team-requests" aria-label="Заявки на доступ">
        <h2>Ждут одобрения · {requests.length}</h2>
        <div className="list">{requests.map(request => <button className="list-row card member team-request" key={request.id} onClick={() => setApplication(request)}>
          <span className="team-avatar" aria-hidden>{request.name.trim()[0]?.toUpperCase()}</span>
          <div><b>{request.name}</b><small>{request.job}{request.telegram_name && request.telegram_name !== request.name && ` · Telegram: ${request.telegram_name}`}</small></div>
          <span className="number-tag team-review">Рассмотреть</span>
        </button>)}</div>
      </section>}

      <div className="section-head team-head">
        <h2>Сотрудники · {active.length}</h2>
        {access && <button className="primary team-invite-button" onClick={() => setInviting(true)}><Plus size={17} /> Пригласить</button>}
      </div>
      {members.length > 6 && <input className="team-search" type="search" aria-label="Найти сотрудника" placeholder="Найти по имени или должности"
        value={query} onChange={event => setQuery(event.target.value)} />}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="list team-list">{found(active).map(member => <PersonRow key={member.id} member={member} self={member.id === user.id} onOpen={() => onOpenProfile(member.id)} />)}</div>
      {needle && !found(active).length && <p className="empty card">Никого не нашли.</p>}
      {closed.length > 0 && <details className="team-closed">
        <summary>Доступ закрыт · {closed.length}</summary>
        <div className="list team-list">{found(closed).map(member => <PersonRow key={member.id} member={member} self={false} onOpen={() => onOpenProfile(member.id)} />)}</div>
      </details>}
    </>}

    {view === 'settings' && <div className="list team-settings">
      <SettingsEntry icon={<MapPin size={21} />} title="Позиции цеха" text="Участки, куда уходит брак и где собирают палет" onClick={() => setView('zones')} />
      <SettingsEntry icon={<Clock size={21} />} title="Рабочий день"
        text={schedule ? `${schedule.starts}–${schedule.ends}${schedule.lunchStarts ? ` · обед ${schedule.lunchStarts}–${schedule.lunchEnds}` : ''}` : 'Начало, конец и обед'}
        onClick={() => setView('schedule')} />
      {access && <SettingsEntry icon={<MonitorSmartphone size={21} />} title="Станции постов" text="ПК на посту и номера с обедов" onClick={() => setView('stations')} />}
    </div>}
    {view === 'zones' && <>{back}<ZonesAdmin /></>}
    {view === 'schedule' && <>{back}<ShiftScheduleForm schedule={schedule} onSave={async value => {
      setSchedule(await api<ShiftSchedule>('shift/schedule', 'PATCH', value))
    }} /></>}
    {view === 'stations' && access && <>{back}<StationsAdmin owner={Boolean(user.is_owner)} /></>}

    {inviting && <InviteDialog onClose={() => setInviting(false)} />}
    {application && access && <ApplicationReview user={user} application={application} onClose={() => setApplication(undefined)}
      onSaved={approved => {
        setRequests(current => { const next = current.filter(item => item.id !== application.id); onRequests?.(next.length); return next })
        if (approved) setMembers(current => [...current.filter(item => item.id !== approved.id), approved]
          .sort((a, b) => a.name.localeCompare(b.name, 'ru')))
        setApplication(undefined)
      }} />}
  </section>
}

function PersonRow({ member, self, onOpen }: { member: Member; self: boolean; onOpen: () => void }) {
  return <button className="list-row card member team-row" onClick={onOpen}>
    <span className="team-avatar" aria-hidden>{member.name.trim()[0]?.toUpperCase()}</span>
    <div>
      <b>{member.name}{self && <span className="team-self"> · Вы</span>}</b>
      <small>{member.job}{member.role === 'operator' && member.can_edit_counts ? ' · Расширенные права на партии' : ''}</small>
    </div>
    <span className="team-meta">
      <span className={'team-role role-' + (member.active ? member.role : 'off')}>{member.active ? roles[member.role] : 'Закрыт'}</span>
      {member.station_number != null && <span className="team-number">№ {member.station_number}</span>}
    </span>
    <ChevronRight className="team-arrow" size={18} aria-hidden />
  </button>
}

function SettingsEntry({ icon, title, text, onClick }: { icon: ReactNode; title: string; text: string; onClick: () => void }) {
  return <button className="card workshop-entry team-entry" onClick={onClick}>
    <span className="workshop-entry-icon">{icon}</span>
    <span><b>{title}</b><small>{text}</small></span>
    <ChevronRight className="workshop-entry-arrow" size={18} />
  </button>
}

/** Одна общая ссылка: роль админ выбирает при одобрении заявки, поэтому пересланная ссылка прав не даёт. */
function InviteDialog({ onClose }: { onClose: () => void }) {
  const form = useSubmit()
  const [url, setUrl] = useState('')
  const [copied, setCopied] = useState(false)
  return <Dialog title="Пригласить в команду" onClose={onClose}>
    <form className="form" onSubmit={event => void form.run(event, async () => {
      setUrl((await api<{ url: string }>('invites', 'POST', { kind: 'mass' })).url)
      setCopied(false)
    })}>
      <p className="edit-hint">Человек оставит заявку, роль выберете при одобрении.</p>
      {url && <div className="invite-result">
        <label>Ссылка · 7 дней<input readOnly value={url} onFocus={event => event.target.select()} /></label>
        <button type="button" className="primary" onClick={() => {
          void navigator.clipboard.writeText(url).then(() => setCopied(true)).catch(() => setCopied(false))
        }}><Clipboard size={16} /> {copied ? 'Скопировано' : 'Копировать'}</button>
      </div>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className={url ? 'secondary' : 'primary'} disabled={form.busy}><Plus size={17} /> {url ? 'Новая ссылка' : 'Создать ссылку'}</button>
    </form>
  </Dialog>
}

/** Кнопка «Изменить» в чужом профиле: открывает ту же форму, что раньше открывалась из списка. */
export function EditMemberButton({ user, id, onSaved }: { user: Member; id: string; onSaved: () => void }) {
  const [member, setMember] = useState<Member>()
  const [error, setError] = useState('')
  return <>
    <button className="secondary profile-edit" onClick={() => {
      setError('')
      void api<Member[]>('members').then(list => {
        const found = list.find(item => item.id === id)
        if (found) setMember(found); else setError('Сотрудник не найден.')
      }).catch(problem => setError(message(problem)))
    }}><Pencil size={16} /> Изменить</button>
    {error && <p className="form-error" role="alert">{error}</p>}
    {member && <MemberEditor user={user} member={member} onClose={() => setMember(undefined)} onSaved={() => { setMember(undefined); onSaved() }} />}
  </>
}

function ApplicationReview({ user, application, onClose, onSaved }: {
  user: Member; application: JoinRequest; onClose: () => void; onSaved: (approved: Member | null) => void
}) {
  const form = useSubmit()
  return <Dialog title="Рассмотреть заявку" onClose={onClose}>
    {application.telegram_name && <p>Имя в Telegram · {application.telegram_name}</p>}
    {application.sameAs && <p className="form-error" role="note">Уже есть сотрудник: {application.sameAs}. Если это тот же человек с другого Telegram — отклоните заявку, чтобы не появился второй аккаунт.</p>}
    <form className="form" onSubmit={event => {
      const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
      const values = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const data = button?.value === 'reject' ? { decision: 'reject' } :
          { decision: 'approve', name: values.get('name'), job: values.get('job'), role: values.get('role') }
        const result = await api<{ member: Member | null }>(`join-requests/${application.id}`, 'PATCH', data)
        onSaved(result.member)
      })
    }}>
      <label>Имя в команде<input name="name" defaultValue={application.name} required maxLength={80} /></label>
      <label>Должность<input name="job" defaultValue={application.job} required maxLength={80} /></label>
      <label>Роль сотрудника<Select name="role" defaultValue="" required>
        <option value="" disabled>Выберите роль</option>
        {Object.entries(roles).filter(([key]) => key !== 'admin' || user.is_owner).map(([key, label]) =>
          <option key={key} value={key}>{label}</option>)}
      </Select></label>
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>Одобрить заявку</button>
      <button className="secondary" value="reject" formNoValidate disabled={form.busy}>Отклонить</button>
    </form>
  </Dialog>
}

function MemberEditor({ user, member, onClose, onSaved }: { user: Member; member: Member; onClose: () => void; onSaved: (member: Member) => void }) {
  const form = useSubmit()
  const self = user.id === member.id
  const [selectedRole, setSelectedRole] = useState(member.role)
  const hadPermission = member.role === 'operator' && member.can_edit_counts
  const [temporaryPermission, setTemporaryPermission] = useState(hadPermission)
  return <Dialog title="Профиль сотрудника" onClose={onClose}>
    <form className="form" onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const updated = await api<Member>(`members/${member.id}`, 'PATCH', {
          name: fields.get('name'), job: fields.get('job'),
          role: selectedRole, active: self || fields.has('active'), canEditCounts: selectedRole === 'operator' && (temporaryPermission !== hadPermission || fields.has('renewCountEdit'))
            ? temporaryPermission : undefined,
        })
        onSaved(updated)
      })
    }}>
      <label>Имя<input name="name" defaultValue={member.name} required maxLength={80} /></label>
      <label>Должность<input name="job" defaultValue={member.job} required maxLength={80} /></label>
      <label>Роль<Select name="role" value={selectedRole} onChange={event => setSelectedRole(event.target.value as Role)} disabled={self}>
        {(Object.keys(roles) as Role[]).filter(role => role !== 'admin' || user.is_owner || self).map(role => <option key={role} value={role}>{roles[role]}</option>)}
      </Select></label>
      <label className="check"><input type="checkbox" name="active" defaultChecked={member.active} disabled={self} /> Доступ к команде</label>
      {selectedRole === 'operator' && <>
        <label className="check"><input type="checkbox" checked={temporaryPermission} onChange={event => setTemporaryPermission(event.target.checked)} /> Расширенные права на партии</label>
        <small>Название, норма, смена типа и удаление партии.</small>
        {temporaryPermission && hadPermission && member.count_edit_until ? <>
          <small>Доступ до {new Date(member.count_edit_until).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</small>
          <label className="check"><input type="checkbox" name="renewCountEdit" /> Продлить на 24 часа</label>
        </> : <small>Разрешение действует 24 часа с момента выдачи.</small>}
      </>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <button className="primary" disabled={form.busy}>Сохранить</button>
    </form>
  </Dialog>
}
