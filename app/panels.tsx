'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, ChevronRight, Clipboard, Factory, Pencil, Plus, UserRound } from 'lucide-react'
import { ApiError, api, message } from '../lib/client'
import { manager, repairStatuses, counterModes, roles, type Batch, type BatchClosure, type CounterMode, type CountEdit, type CountState, type DefectDetails, type DefectReport, type DefectTicket, type DuplicateItem, type Counter, type JoinRequest, type Member, type Role, type ShiftSchedule, type ShiftState, type Summary } from '../lib/types'

import { cleanDefect, CorrectionReason, defectEntered, DefectGroupsFields, DefectPicker, useDefectGroups } from './defect-entry'
import { Dialog } from './dialog'
import { ItemSearch, RepairEditor } from './operations'
import { SerialInput } from './serial'
import { SerialRegister } from './serial-register'
import { Pallets } from './pallets'
import { Workshop } from './workshop'
import { CountHistory, ShiftHistory, ShiftScheduleForm } from './shifts'
import { useZones, workZones, ZonesAdmin } from './zones'
import { StationsAdmin } from './stations-admin'
import { RatioBar } from './art'

type Person = Pick<Member, 'id' | 'name' | 'job'>

function useSubmit() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(event: FormEvent, action: () => Promise<void>) {
    event.preventDefault()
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

export function DefectEditor({ counter, sets, serial, onClose, onSave }: { counter: string; sets: boolean; serial?: string; onClose: () => void; onSave: (report: DefectDetails, scannedSerial?: string) => void }) {
  const form = useSubmit()
  const [defect, setDefect] = useState({ subject: '', detail: '' })
  const formRef = useRef<HTMLFormElement>(null)
  const scanned = () => String(formRef.current ? new FormData(formRef.current).get('serial') ?? '' : '').trim() || undefined
  return <Dialog title="Отметить брак?" onClose={onClose}>
    <p>{sets ? 'Последний добавленный комплект перейдёт в брак.' : 'Последняя добавленная штука перейдёт в брак.'} После сохранения появится номер для маркировки.</p>
    <form className="form" ref={formRef} onSubmit={event => {
      const fields = new FormData(event.currentTarget)
      void form.run(event, async () => {
        if (!defectEntered(defect)) return
        onSave(cleanDefect(defect), String(fields.get('serial') ?? '').trim() || undefined)
      })
    }}>
      <DefectPicker counter={counter} value={defect} onChange={setDefect} onQuick={item => onSave(cleanDefect(item), scanned())} />
      <SerialInput initial={serial} readOnly={Boolean(serial)} />
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={onClose}>Отмена</button>
        <button className="primary" disabled={form.busy || !defectEntered(defect)}>Подтвердить</button>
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
      <label>Что сделать<select value={close ? 'close' : 'fill'} onChange={event => setClose(event.target.value === 'close')}>
        <option value="fill">Заполнить текущую партию</option>
        <option value="close" disabled={paused}>Заполнить и закрыть партии</option>
      </select></label>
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
            : await api<Counter>('counters', 'POST', { ...input, mode })
          await onSaved(saved)
        }
      })
    }}>
      {!edit && <label className="check"><input type="checkbox" checked={bulk} onChange={event => setBulk(event.target.checked)} /> Создать несколько счётчиков</label>}
      {bulk ? <label>Названия счётчиков<textarea name="names" rows={4} maxLength={2025} placeholder="Одно название на строку" required /></label>
        : <label>Название счётчика<input name="name" maxLength={80} defaultValue={edit?.name} required /></label>}
      {!edit && <label>Режим подсчёта<select value={mode} onChange={event => setMode(event.target.value as CounterMode)}>
        <option value="batch">По партиям</option><option value="piece">Поштучно</option><option value="set">Комплектами</option>
      </select></label>}
      {zones.length > 0 && !bulk && <label>Позиция<select name="zoneId" defaultValue={edit?.zone_id ?? ''}>
        <option value="">Без позиции</option>
        {zones.map(zone => <option key={zone.id} value={zone.id}>{zone.code} · {zone.name}</option>)}
      </select></label>}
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
        {advanced && !edit.closed && <label>Тип подсчёта<select value={mode} onChange={event => setMode(event.target.value as CounterMode)}>
          {Object.entries(counterModes).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select></label>}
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
  const [match, setMatch] = useState<DefectReport>()
  const shown = match && updated?.originalCode === match.originalCode &&
    updated.revision >= match.revision && updated.workflowVersion >= match.workflowVersion ? updated : match
  return <section className="defect-lookup">
    <form className="card form" onSubmit={event => {
      const code = String(new FormData(event.currentTarget).get('code') ?? '').trim()
      void form.run(event, async () => {
        setMatch(undefined)
        setMatch(await api<DefectReport>('defects/' + encodeURIComponent(code)))
      })
    }}>
      <label>Номер брака<input name="code" placeholder="Б-Мониторы-16" maxLength={110} autoCapitalize="characters" required /></label>
      <button className="secondary" disabled={form.busy}>Найти брак</button>
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
    </form>
    {shown && <div aria-label="Результат поиска"><DefectCard item={shown} onEdit={onEdit} /></div>}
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

export function SummaryPanel({ user, counters, canAdjust, canEdit, initialCounter, initialView, initialBatch, initialDuplicate, initialSerialShift, latestShift, onChanged, onForbidden }: {
  user: Member; counters: Counter[]; canAdjust: boolean; canEdit: boolean; initialCounter?: string; initialView: 'count' | 'defects' | 'corrections' | 'items' | 'serials' | 'pallet-create'
  initialBatch?: { id: string; number: number }; initialDuplicate?: DuplicateItem; initialSerialShift?: string; latestShift?: string; onChanged: () => void; onForbidden: (text: string) => void
}) {
  const [edit, setEdit] = useState<CountEdit>()
  const [defectCode, setDefectCode] = useState(initialDuplicate?.defectCode ?? '')
  const [updatedDefect, setUpdatedDefect] = useState<DefectReport>()
  const [movingDefects, setMovingDefects] = useState(false)
  const [pendingSwap, setPendingSwap] = useState(false)
  const [swapError, setSwapError] = useState('')
  const [revision, setRevision] = useState(0)
  type SummaryView = 'count' | 'shift' | 'batch-total' | 'defects' | 'corrections' | 'items' | 'serials' | 'workshop' | 'pallets' | 'pallet-create'
  // Сводку открывают ради одного и того же вида: мастер — «Цех», оператор — свои партии. Запоминаем выбор на устройстве.
  const canSeeWorkshop = user.role === 'viewer' || manager(user.role)
  const viewKey = 'pik-summary-view:' + user.id
  const [view, setView] = useState<SummaryView>(() => {
    if (initialView !== 'count' || initialBatch || initialDuplicate) return initialView
    try {
      const saved = localStorage.getItem(viewKey) as SummaryView | null
      if (saved && ['count', 'shift', 'batch-total', 'defects', 'corrections', 'workshop'].includes(saved) && (saved !== 'workshop' || canSeeWorkshop)) return saved
    } catch {}
    // Мастеру сводка открывается сразу на «Цехе».
    return initialView === 'count' && user.role === 'master' ? 'workshop' : initialView
  })
  useEffect(() => {
    if (!canSeeWorkshop && view === 'workshop') { setView('count'); return }
    try { localStorage.setItem(viewKey, view) } catch {}
  }, [canSeeWorkshop, view, viewKey])
  // Лента вкладок шире экрана телефона: выбранную вкладку докручиваем в видимую часть.
  const switchRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const strip = switchRef.current
    const active = strip?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!strip || !active) return
    const box = strip.getBoundingClientRect(), tab = active.getBoundingClientRect()
    if (tab.left < box.left || tab.right > box.right)
      strip.scrollBy({ left: tab.left - box.left - (box.width - tab.width) / 2, behavior: 'smooth' })
  }, [view])
  const [counter, setCounter] = useState(initialCounter ?? '')
  const [actor, setActor] = useState('')
  const [repairZone, setRepairZone] = useState('')
  const repairZones = workZones(useZones()).filter(zone => zone.kind === 'repair')
  const [defectBatch, setDefectBatch] = useState(initialBatch)
  const [period, setPeriod] = useState('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [offset, setOffset] = useState(0)
  const [people, setPeople] = useState<Person[]>([])
  const [report, setReport] = useState<{ key: string; stats: Summary }>()
  const reportKey = JSON.stringify([view, counter, defectBatch, actor, period, from, to, offset, repairZone])
  const state = report?.key === reportKey ? report.stats : undefined
  const [error, setError] = useState('')
  useEffect(() => { void api<Person[]>('members').then(setPeople).catch(() => {}) }, [])
  useEffect(() => {
    if (view==='items' || view === 'serials' || view === 'workshop' || view === 'pallets' || view === 'pallet-create') return
    let active = true
    // Один запрос за раз: на медленной связи ответ может идти дольше интервала, и запросы копились бы в очередь.
    let loading = false
    const load = async () => {
      if (document.visibilityState === 'hidden' || loading) return
      loading = true
      try { await loadOnce() } finally { loading = false }
    }
    const loadOnce = async () => {
      const params = new URLSearchParams({ [view === 'shift' ? 'shiftOffset' : 'offset']: String(offset) })
      if (view !== 'shift' && counter) params.set('counter', counter)
      if (view === 'defects' || view === 'corrections') params.set('detail', view)
      if (view === 'defects' && defectBatch) params.set('defectBatch', defectBatch.id)
      if (view === 'defects' && repairZone) params.set('repairZone', repairZone)
      if (actor) params.set('actor', actor)
      if (period === 'day') params.set('from', new Date(Date.now() - 86_400_000).toISOString())
      if (period === 'today' || period === 'week') {
        const date = new Date()
        date.setHours(0, 0, 0, 0)
        if (period === 'week') date.setDate(date.getDate() - 6)
        params.set('from', date.toISOString())
      }
      if (period === 'custom') {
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
  }, [actor, counter, defectBatch, from, offset, onForbidden, period, repairZone, reportKey, revision, to, view])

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

  const defectOrderMode = manager(user.role) && Boolean(counter) && movingDefects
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
  if (view === 'pallets' || view === 'pallet-create') return <Pallets counters={counters} initialCounter={initialCounter}
    startCreating={view === 'pallet-create'} canCreate={user.role !== 'viewer'} onBack={() => setView('count')} />
  if (view === 'serials') return <SerialRegister counters={counters}
    initialCounter={initialView === 'serials' ? initialCounter : undefined}
    initialShift={initialView === 'serials' ? initialSerialShift : undefined} latestShift={latestShift}
    onChanged={() => { setReport(undefined); setRevision(value => value + 1); onChanged() }}
    onBack={() => { setView('count'); setOffset(0) }} />

  if (view === 'workshop' && canSeeWorkshop) return <Workshop counters={counters} onBack={() => setView('count')} onOpenDefects={() => { setView('defects'); setOffset(0) }} canMark={manager(user.role)} me={user.id} />

  return <section>
    <h1>Сводка</h1>
    {canSeeWorkshop && <button className="card workshop-entry" aria-label="Цех" onClick={() => setView('workshop')}>
      <span className="workshop-entry-icon"><Factory size={21} /></span>
      <span><b>Цех</b><small>Выпуск, брак, позиции и смены</small></span>
      <ChevronRight className="workshop-entry-arrow" size={18} />
    </button>}
    <div className="summary-switch" role="group" aria-label="Вид сводки" ref={switchRef}>
      <button className="secondary" aria-pressed={view === 'count'} onClick={() => { setView('count'); setOffset(0) }}>Подсчёт и партии</button>
      <button className="secondary" aria-pressed={view === 'batch-total'} onClick={() => { setView('batch-total'); setOffset(0) }}>Итоги партий</button>
      <button className="secondary" aria-pressed={view === 'defects'} onClick={() => { setView('defects'); setOffset(0) }}>Отчёт о браке</button>
      <button className="secondary" aria-pressed={view === 'corrections'} onClick={() => { setView('corrections'); setOffset(0) }}>Правки подсчёта</button>
      <button className="secondary" aria-pressed={view === 'shift'} onClick={() => { setView('shift'); setOffset(0) }}>Смены</button>
      <button className="secondary" aria-pressed={false} onClick={() => setView('serials')}>Серийники и комплекты</button>
      <button className="secondary" aria-pressed={false} onClick={() => setView('pallets')}>Палеты</button>
      <button className="secondary" aria-pressed={view === 'items'} onClick={() => setView('items')}>Поиск изделия</button>
    </div>
    {view !== 'items' && <div className="filters card">
      <label>Счётчик<select aria-label="Счётчик" value={counter} onChange={event => { setCounter(event.target.value); setDefectBatch(undefined); setOffset(0) }}>
        <option value="">Все счётчики</option>{counters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      {view === 'defects' && repairZones.length > 0 && <label>Очередь ремонта<select aria-label="Очередь ремонта" value={repairZone}
        onChange={event => { setRepairZone(event.target.value); setOffset(0) }}>
        <option value="">Весь брак</option>{repairZones.map(zone => <option key={zone.id} value={zone.id}>{zone.code} · ждут ремонта</option>)}
      </select></label>}
      <label>Сотрудник<select aria-label="Сотрудник" value={actor} onChange={event => { setActor(event.target.value); setOffset(0) }}>
        <option value="">Вся команда</option>{people.map(person => <option key={person.id} value={person.id}>{person.name} · {person.job}</option>)}
      </select></label>
      <label>Период<select value={period} onChange={event => { setPeriod(event.target.value); setOffset(0) }}>
        <option value="all">Всё время</option><option value="day">Последние 24 часа</option><option value="today">Сегодня</option><option value="week">Последние 7 дней</option><option value="custom">Выбрать даты</option>
      </select></label>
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
    {view !== 'items' && !state && !error && <p>Загружаем сводку…</p>}
    {state?.correctionReport && view === 'corrections' && <CountHistory report={state.correctionReport} offset={offset} setOffset={setOffset} />}
    {state && view === 'shift' && <ShiftHistory report={state.shifts} counter={counter} offset={offset} setOffset={setOffset} />}
    {state && view === 'batch-total' && <>
      <div className="stat card batch-total"><span>Годные по всем партиям</span><strong>{state.batchTotals.good.toLocaleString('ru-RU')}</strong></div>
      <div className="stats-grid">
        <div className="stat card"><span>Годные в закрытых партиях</span><strong>{state.batchTotals.closed.toLocaleString('ru-RU')}</strong></div>
        <div className="stat card"><span>Годные в открытых партиях</span><strong>{state.batchTotals.open.toLocaleString('ru-RU')}</strong></div>
      </div>
    </>}
    {state && view === 'defects' && <>
      <div className="section-head">
        <h2>Записи о браке</h2>
        {manager(user.role) && counter && state.defectReports.length > 1 && <button type="button"
          className="secondary" aria-pressed={movingDefects} disabled={pendingSwap}
          onClick={() => { setMovingDefects(current => !current); setSwapError('') }}>
          {movingDefects ? 'Готово' : 'Поменять номера'}
        </button>}
      </div>
      {swapError && <p role="alert" className="form-error">{swapError}</p>}
      {!state.defectReports.length && <p className="empty card">За выбранный период брака нет.</p>}
      <div className="list">{visibleDefects.map((item, index, items) => {
        const previous = items[index - 1]
        const next = items[index + 1]
        return <DefectCard key={item.originalCode} item={item} onEdit={setDefectCode}
          moving={defectOrderMode}
          onUp={canSwap(item, previous) ? () => void swapDefects(item, previous) : undefined}
          onDown={canSwap(item, next) ? () => void swapDefects(item, next) : undefined} />
      })}</div>
      {(offset > 0 || state.defectMore) && <div className="pagination">
        <button className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 30))}>Назад</button>
        <button className="secondary" disabled={!state.defectMore} onClick={() => setOffset(offset + 30)}>Ещё записи</button>
      </div>}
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
              setCounter(batch.counterId)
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

export function Team({ user, onOpenProfile }: { user: Member; onOpenProfile: (id: string) => void }) {
  const form = useSubmit()
  const [members, setMembers] = useState<Member[]>([])
  const [error, setError] = useState('')
  const [inviteKind, setInviteKind] = useState<'single' | 'mass'>('single')
  const [invite, setInvite] = useState<{ url: string; kind: typeof inviteKind }>()
  const [requests, setRequests] = useState<JoinRequest[]>([])
  const [application, setApplication] = useState<JoinRequest>()
  const [copied, setCopied] = useState(false)
  const [edit, setEdit] = useState<Member>()
  const [schedule, setSchedule] = useState<ShiftSchedule>()
  useEffect(() => {
    void api<Member[]>('members').then(setMembers).catch(problem => setError(message(problem)))
    if (manager(user.role)) void api<ShiftState>('shift').then(state => setSchedule(state.schedule)).catch(() => {})
    const loadRequests = () => {
      if (user.role === 'admin' && document.visibilityState !== 'hidden') {
        void api<JoinRequest[]>('join-requests').then(setRequests).catch(problem => setError(message(problem)))
      }
    }
    loadRequests()
    const timer = window.setInterval(loadRequests, 5000)
    return () => clearInterval(timer)
  }, [])

  const access = user.role === 'admin'
  return <section><h1>Команда</h1>
    {!access && <p className="edit-hint">Приглашения, заявки и роли меняет администратор. Мастеру доступны позиции цеха и рабочий день — ниже.</p>}
    {access && <><form className="card form team-invite" onSubmit={event => {
      const values = new FormData(event.currentTarget)
      void form.run(event, async () => {
        const result = await api<{ url: string }>('invites', 'POST',
          { kind: inviteKind, role: inviteKind === 'single' ? values.get('role') : undefined })
        setInvite({ url: result.url, kind: inviteKind })
        setCopied(false)
      })
    }}>
      <label>Тип ссылки<select value={inviteKind} onChange={event => setInviteKind(event.target.value as typeof inviteKind)}>
        <option value="single">Одноразовая</option><option value="mass">Общая · с одобрением</option>
      </select></label>
      {inviteKind === 'mass' ? <p className="edit-hint">Эту ссылку можно отправить нескольким людям. Роль назначается при одобрении заявки.</p> :
      <label>Роль по приглашению<select name="role" defaultValue="operator">
        {Object.entries(roles).filter(([key]) => key !== 'admin' || user.is_owner).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
      </select></label>}
      <button className="primary" disabled={form.busy}><Plus size={17} /> Создать ссылку</button>
      {invite && <div className="invite-result">
        <label>{invite.kind === 'mass' ? 'Общая ссылка · 7 дней' : 'Одноразовая ссылка · 7 дней'}<input readOnly value={invite.url} onFocus={event => event.target.select()} /></label>
        <button type="button" className="secondary" onClick={() => {
          void navigator.clipboard.writeText(invite.url).then(() => setCopied(true)).catch(() => setCopied(false))
        }}><Clipboard size={16} /> {copied ? 'Скопировано' : 'Копировать'}</button>
      </div>}
      {form.error && <p className="form-error" role="alert">{form.error}</p>}
    </form>
    <h2>Заявки на доступ{requests.length > 0 && ` · ${requests.length}`}</h2>
    {requests.length === 0 && <p className="empty card">Новых заявок пока нет.</p>}
    <div className="list">{requests.map(request => <button className="list-row card member" key={request.id} onClick={() => setApplication(request)}>
      <div><b>{request.name}</b><small>{request.job}</small></div>
      <span className="number-tag">Рассмотреть</span>
    </button>)}</div>
    {application && access && <ApplicationReview user={user} application={application} onClose={() => setApplication(undefined)}
      onSaved={approved => {
        setRequests(current => current.filter(item => item.id !== application.id))
        if (approved) setMembers(current => [...current.filter(item => item.id !== approved.id), approved]
          .sort((a, b) => a.name.localeCompare(b.name, 'ru')))
        setApplication(undefined)
      }} />}</>}
    <h2>Сотрудники</h2>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="list">{members.map(member => <div className="team-person" key={member.id}>
      <button className="list-row card member" disabled={!access || (!user.is_owner && member.role === 'admin' && member.id !== user.id)} onClick={() => setEdit(member)}>
        <div><b>{member.name}</b><small>{member.job}{member.id === user.id ? ' · Вы' : ''}{member.role === 'operator' && member.can_edit_counts ? ' · Расширенные права на партии' : ''}</small></div>
        <span className="number-tag">{member.active ? roles[member.role] : 'Доступ закрыт'}</span>
      </button>
      <button className="secondary team-profile-link" aria-label="Профиль сотрудника" title="Профиль" onClick={() => onOpenProfile(member.id)}><UserRound size={19} /></button>
    </div>)}</div>
    {edit && <MemberEditor user={user} member={edit} onClose={() => setEdit(undefined)} onSaved={updated => {
      setMembers(current => current.map(item => item.id === updated.id ? updated : item))
      setEdit(undefined)
    }} />}
    {manager(user.role) && <ZonesAdmin />}
    {user.role === 'admin' && <StationsAdmin owner={Boolean(user.is_owner)} />}
  {manager(user.role) && <ShiftScheduleForm schedule={schedule} onSave={async value => {
      setSchedule(await api<ShiftSchedule>('shift/schedule', 'PATCH', value))
    }} />}
  </section>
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
      <label>Роль сотрудника<select name="role" defaultValue="" required>
        <option value="" disabled>Выберите роль</option>
        {Object.entries(roles).filter(([key]) => key !== 'admin' || user.is_owner).map(([key, label]) =>
          <option key={key} value={key}>{label}</option>)}
      </select></label>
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
      <label>Роль<select name="role" value={selectedRole} onChange={event => setSelectedRole(event.target.value as Role)} disabled={self}>
        {(Object.keys(roles) as Role[]).filter(role => role !== 'admin' || user.is_owner || self).map(role => <option key={role} value={role}>{roles[role]}</option>)}
      </select></label>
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
