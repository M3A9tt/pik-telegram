'use client'

import { useEffect, useRef, useState } from 'react'
import type { IScannerControls } from '@zxing/browser'
import { Flashlight } from 'lucide-react'
import { Dialog } from './dialog'

type CameraCapabilities = MediaTrackCapabilities & { focusMode?: string[]; torch?: boolean | boolean[] }
type CameraConstraints = MediaTrackConstraintSet & {
  focusMode?: string; torch?: boolean; pointsOfInterest?: { x: number; y: number }[]
}

export function SerialInput({ initial, required }: { initial?: string; required?: boolean }) {
  const [serial, setSerial] = useState(initial ?? '')
  const [camera, setCamera] = useState(false)
  const [error, setError] = useState('')
  const [options, setOptions] = useState({ torch: false, point: false })
  const [torch, setTorch] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const track = useRef<MediaStreamTrack | null>(null)
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const preview = video.current
    if (!camera || !preview) return
    let stopped = false
    let stream: MediaStream | undefined
    let controls: IScannerControls | undefined
    const hide = () => { if (document.hidden) setCamera(false) }
    document.addEventListener('visibilitychange', hide)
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
        const activeTrack = stream.getVideoTracks()[0]
        track.current = activeTrack
        let capabilities: CameraCapabilities | undefined
        let supported: { pointsOfInterest?: boolean } | undefined
        try {
          capabilities = activeTrack.getCapabilities?.() as CameraCapabilities | undefined
          supported = navigator.mediaDevices.getSupportedConstraints?.() as typeof supported
        } catch {}
        setOptions({
          torch: capabilities?.torch === true || (Array.isArray(capabilities?.torch) && capabilities.torch.includes(true)),
          point: Boolean(supported?.pointsOfInterest && capabilities?.focusMode?.includes('continuous')),
        })
        if (capabilities?.focusMode?.includes('continuous')) {
          const focus: CameraConstraints = { focusMode: 'continuous' }
          await activeTrack.applyConstraints(focus).catch(() => {})
        }
        if (stopped) return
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
      document.removeEventListener('visibilitychange', hide)
      track.current = null
      setOptions({ torch: false, point: false })
      setTorch(false)
      setAdjusting(false)
      controls?.stop()
      stream?.getTracks().forEach(track => track.stop())
    }
  }, [camera])

  async function adjust(change: CameraConstraints, failure: string) {
    const active = track.current
    if (!active || adjusting) return
    setAdjusting(true)
    setError('')
    try {
      const current = active.getConstraints()
      const applied = () => {
        const settings = active.getSettings() as MediaTrackSettings & { torch?: boolean }
        return settings.torch === undefined || settings.torch === change.torch
      }
      try {
        await active.applyConstraints({ ...current, ...change })
        if (change.torch !== undefined && !applied()) throw new Error('Torch setting was not applied')
      } catch (error) {
        if (change.torch === undefined || track.current !== active) throw error
        await active.applyConstraints({ ...current, advanced: [...(current.advanced ?? []), change] })
        if (!applied()) throw error
      }
      if (track.current === active && change.torch !== undefined) setTorch(change.torch)
    } catch {
      if (track.current === active) setError(failure)
    } finally {
      if (track.current === active) setAdjusting(false)
    }
  }

  return <>
    <label>Серийный номер<input name="serial" value={serial} onChange={event => setSerial(event.target.value)}
      placeholder="SN-…" maxLength={120} autoComplete="off" autoCapitalize="off" spellCheck={false}
      readOnly={Boolean(initial)} required={required} /></label>
    {!initial && <button type="button" className="secondary" onClick={() => { setError(''); setCamera(current => !current) }}>
      {camera ? 'Выключить камеру' : 'Сканировать камерой'}
    </button>}
    {camera && <>
      <div className="serial-view">
        <video className="serial-preview" ref={video} autoPlay muted playsInline aria-label="Камера для сканирования штрихкода" />
        {options.point && <button type="button" className="serial-focus" aria-label="Сфокусировать камеру" onClick={event => {
          const bounds = event.currentTarget.getBoundingClientRect()
          const point = event.detail === 0 ? { x: 0.5, y: 0.5 } : {
            x: (event.clientX - bounds.left) / bounds.width,
            y: (event.clientY - bounds.top) / bounds.height,
          }
          void adjust({ pointsOfInterest: [point] }, 'Камера не смогла перефокусироваться.')
        }} />}
        <span className="serial-guide" aria-hidden="true" />
      </div>
      <small>Поместите весь штрихкод в кадр.</small>
      {options.torch && <button type="button" className="secondary" aria-pressed={torch} disabled={adjusting}
        onClick={() => void adjust({ torch: !torch }, 'Не удалось переключить фонарик.')}>
        <Flashlight size={17} /> Фонарик
      </button>}
    </>}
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
