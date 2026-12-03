'use client'

import { useEffect, useState } from 'react'
import { ScanBarcode } from 'lucide-react'
import { Dialog } from './dialog'
import { BarcodeScanner, loadBarcodeReader, scannedSerial } from './scanner'

export function lastSerialDigits(serial?: string) {
  return serial?.match(/(?:[0-9]{7}|[0-9]{4})$/)?.[0] ?? ''
}

const autoScanKey = 'pik-scan-auto'
function cameraPossible() {
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)
}

export function SerialInput({ initial, required, readOnly = false, search = false, autoScan = false, onScanned }: {
  initial?: string; required?: boolean; readOnly?: boolean; search?: boolean
  autoScan?: boolean; onScanned?: (serial: string) => void
}) {
  const initialDigits = lastSerialDigits(initial)
  const [digits, setDigits] = useState(initialDigits)
  // A scanned label keeps its full text (SN-4726L00014041); the server matches it by its last seven digits.
  const [scanned, setScanned] = useState<string>()
  const [scanning, setScanning] = useState(false)
  const [camera, setCamera] = useState(false)
  useEffect(() => {
    const possible = cameraPossible()
    setCamera(possible)
    if (!possible || readOnly) return
    void loadBarcodeReader().catch(() => {})
    let remembered = false
    try { remembered = localStorage.getItem(autoScanKey) === '1' } catch {}
    if (autoScan && remembered) setScanning(true)
  }, [autoScan, readOnly])
  // Saving an unrelated change must preserve a previously recorded serial.
  const legacyDigits = initialDigits.length === 4 && digits === initialDigits
  const pattern = search ? "[0-9]{4}([0-9]{3})?" : legacyDigits ? "[0-9]{4}" : "[0-9]{7}"
  const serial = scanned && lastSerialDigits(scanned) === digits ? scanned : digits === initialDigits ? initial ?? '' : digits

  return <>
    <label>{search ? 'Последние 7 или 4 цифры серийного номера' : 'Последние 7 цифр серийного номера'}
      <span className="serial-field">
        <input inputMode="numeric" pattern={pattern} autoComplete="off" placeholder="0000000"
          value={digits} readOnly={readOnly} required={required}
          onChange={event => {
            // A pasted or typed full label («SN-4726L00014041») is reduced to the digits the field expects.
            const full = scannedSerial(event.target.value)
            if (full && !/^[0-9]+$/.test(event.target.value)) { setScanned(full); setDigits(lastSerialDigits(full)); return }
            setDigits(event.target.value.replace(/[^0-9]/g, '').slice(0, 7))
          }} />
        {camera && !readOnly && <button type="button" className="serial-scan" onClick={() => setScanning(true)}>
          <ScanBarcode size={20} /> Сканировать
        </button>}
      </span>
    </label>
    {scanned && lastSerialDigits(scanned) === digits && <small className="serial-scanned">Считано: {scanned}</small>}
    {!search && legacyDigits && <small>Указаны 4 цифры из старой записи.</small>}
    <input type="hidden" name="serial" value={serial} />
    {scanning && <BarcodeScanner onClose={() => setScanning(false)} onManual={() => setScanning(false)} onDetected={value => {
      setScanning(false)
      setScanned(value)
      setDigits(lastSerialDigits(value))
      try { localStorage.setItem(autoScanKey, '1') } catch {}
      onScanned?.(value)
    }} />}
  </>
}

export function SerialCountEditor({ sets, onClose, onSave }: { sets: boolean; onClose: () => void; onSave: (serial: string) => void }) {
  return <Dialog title="Добавить с 7 цифрами" onClose={onClose}>
    <form className="form" onSubmit={event => {
      event.preventDefault()
      const serial = String(new FormData(event.currentTarget).get('serial') ?? '')
      if (serial) onSave(serial)
    }}>
      {/* After the first successful scan the camera opens by itself: aim, and the item is added. */}
      <SerialInput required autoScan onScanned={onSave} />
      <button className="primary">{sets ? 'Добавить комплект' : 'Добавить штуку'}</button>
    </form>
  </Dialog>
}
