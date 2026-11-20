'use client'

import { useState } from 'react'
import { Dialog } from './dialog'

export function lastSerialDigits(serial?: string) {
  return serial?.match(/[0-9]{4}$/)?.[0] ?? ''
}

export function SerialInput({ initial, required, readOnly = false }: {
  initial?: string; required?: boolean; readOnly?: boolean
}) {
  const initialDigits = lastSerialDigits(initial)
  const [digits, setDigits] = useState(initialDigits)
  // Saving an unrelated change must preserve a previously recorded full serial.
  const serial = digits === initialDigits ? initial ?? '' : digits

  return <>
    <label>Последние 4 цифры серийного номера
      <input inputMode="numeric" pattern="[0-9]{4}" maxLength={4} autoComplete="off" placeholder="0000"
        value={digits} onChange={event => setDigits(event.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
        readOnly={readOnly} required={required} />
    </label>
    <input type="hidden" name="serial" value={serial} />
  </>
}

export function SerialCountEditor({ sets, onClose, onSave }: { sets: boolean; onClose: () => void; onSave: (serial: string) => void }) {
  return <Dialog title="Добавить с 4 цифрами" onClose={onClose}>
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
