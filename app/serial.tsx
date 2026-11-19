'use client'

import { useEffect, useRef, useState } from 'react'
import type { IScannerControls } from '@zxing/browser'
import { Dialog } from './dialog'

export function SerialInput({ initial, required }: { initial?: string; required?: boolean }) {
  const [serial, setSerial] = useState(initial ?? '')
  const [camera, setCamera] = useState(false)
  const [error, setError] = useState('')
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const preview = video.current
    if (!camera || !preview) return
    let stopped = false
    let stream: MediaStream | undefined
    let controls: IScannerControls | undefined
    async function start() {
      try {
        const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
          import('@zxing/browser'), import('@zxing/library'),
        ])
        if (stopped) return
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
        if (stopped) {
          stream.getTracks().forEach(track => track.stop())
          return
        }
        const hints = new Map([
          [DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODE_128, BarcodeFormat.CODE_39, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8]],
        ])
        controls = await new BrowserMultiFormatReader(hints).decodeFromStream(stream, preview!, (result, _error, scan) => {
          const value = result?.getText().trim()
          if (stopped || !value || value.length > 120 || /[\u0000-\u001f\u007f]/u.test(value)) return
          scan.stop()
          setSerial(value)
          setCamera(false)
        })
        if (stopped) controls.stop()
      } catch {
        if (stopped) return
        setError('Камера недоступна. Проверьте разрешение или введите номер вручную.')
        setCamera(false)
      }
    }
    void start()
    return () => {
      stopped = true
      controls?.stop()
      stream?.getTracks().forEach(track => track.stop())
    }
  }, [camera])

  return <>
    <label>Серийный номер<input name="serial" value={serial} onChange={event => setSerial(event.target.value)}
      placeholder="SN-…" maxLength={120} autoComplete="off" autoCapitalize="off" spellCheck={false}
      readOnly={Boolean(initial)} required={required} /></label>
    {!initial && <button type="button" className="secondary" onClick={() => { setError(''); setCamera(current => !current) }}>
      {camera ? 'Выключить камеру' : 'Сканировать камерой'}
    </button>}
    {camera && <video className="serial-preview" ref={video} autoPlay muted playsInline aria-label="Камера для сканирования штрихкода" />}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>
}

export function SerialCountEditor({ sets, onClose, onSave }: { sets: boolean; onClose: () => void; onSave: (serial: string) => void }) {
  return <Dialog title="Добавить по штрихкоду" onClose={onClose}>
    <form className="form" onSubmit={event => {
      event.preventDefault()
      const serial = String(new FormData(event.currentTarget).get('serial') ?? '').trim()
      if (serial) onSave(serial)
    }}>
      <SerialInput required />
      <button className="primary">{sets ? 'Добавить комплект' : 'Добавить штуку'}</button>
    </form>
  </Dialog>
}
