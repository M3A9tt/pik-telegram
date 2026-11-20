'use client'

import { useState } from 'react'
import { Dialog } from './dialog'

export function lastSerialDigits(serial?: string) {
  return serial?.match(/(?:[0-9]{7}|[0-9]{4})$/)?.[0] ?? ''
}

export function SerialInput({ initial, required, readOnly = false, search = false }: {
  initial?: string; required?: boolean; readOnly?: boolean; search?: boolean
}) {
  const initialDigits = lastSerialDigits(initial)
  const [digits, setDigits] = useState(initialDigits)
  // Saving an unrelated change must preserve a previously recorded serial.
  const legacyDigits = initialDigits.length === 4 && digits === initialDigits
  const pattern = search ? "[0-9]{4}([0-9]{3})?" : legacyDigits ? "[0-9]{4}" : "[0-9]{7}"
  const serial = digits === initialDigits ? initial ?? '' : digits

  return <>
    <label>{search ? 'Последние 7 или 4 цифры серийного номера' : 'Последние 7 цифр серийного номера'}
      <input inputMode="numeric" pattern={pattern} maxLength={7} autoComplete="off" placeholder="0000000"
        value={digits} onChange={event => setDigits(event.target.value.replace(/[^0-9]/g, '').slice(0, 7))}
        readOnly={readOnly} required={required} />
    </label>
    {!search && legacyDigits && <small>Указаны 4 цифры из старой записи.</small>}
    <input type="hidden" name="serial" value={serial} />
  </>
}

export function SerialCountEditor({ sets, onClose, onSave }: { sets: boolean; onClose: () => void; onSave: (serial: string) => void }) {
  return <Dialog title="Добавить с 7 цифрами" onClose={onClose}>
    <form className="form" onSubmit={event => {
      event.preventDefault()
      const serial = String(new FormData(event.currentTarget).get('serial') ?? '')
      if (serial) onSave(serial)
    }}>
      <SerialInput required />
      <button className="primary">{sets ? 'Добавить комплект' : 'Добавить штуку'}</button>
    </form>
  </Dialog>
}
