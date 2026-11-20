'use client'

import { useEffect, useRef, useState } from 'react'
import { Focus, Flashlight } from 'lucide-react'
import { Dialog } from './dialog'

type CameraCapabilities = MediaTrackCapabilities & { focusMode?: string[]; torch?: boolean | boolean[] }
type Point = { x: number; y: number }
type FocusMode = 'continuous' | 'single-shot'
type CameraConstraints = MediaTrackConstraintSet & {
  focusMode?: FocusMode; torch?: boolean; pointsOfInterest?: Point[]
}
type CameraOptions = { torch: boolean; point: boolean; focus?: FocusMode }
const noCameraControls: CameraOptions = { torch: false, point: false }

function pointInPreview(preview: HTMLVideoElement, x: number, y: number): Point | undefined {
  const bounds = preview.getBoundingClientRect()
  if (!preview.videoWidth || !preview.videoHeight) return
  // The video uses object-fit: contain. Exclude the black bars from camera coordinates.
  const scale = Math.min(bounds.width / preview.videoWidth, bounds.height / preview.videoHeight)
  const width = preview.videoWidth * scale
  const height = preview.videoHeight * scale
  const point = {
    x: (x - bounds.left - (bounds.width - width) / 2) / width,
    y: (y - bounds.top - (bounds.height - height) / 2) / height,
  }
  if (point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1) return point
}

async function applyCameraSettings(track: MediaStreamTrack, change: CameraConstraints) {
  const base = { ...track.getConstraints() } as MediaTrackConstraints & CameraConstraints
  delete base.advanced
  delete base.focusMode
  delete base.pointsOfInterest
  delete base.torch
  const matches = () => {
    const actual = track.getSettings() as MediaTrackSettings & CameraConstraints
    return (change.torch === undefined || actual.torch === undefined || actual.torch === change.torch) &&
      (change.focusMode === undefined || actual.focusMode === undefined || actual.focusMode === change.focusMode)
  }
  // Some camera drivers accept these controls only in an advanced constraint set.
  try {
    await track.applyConstraints({ ...base, ...change })
    const actual = track.getSettings() as MediaTrackSettings & CameraConstraints
    if (matches() && (!change.pointsOfInterest || actual.pointsOfInterest)) return
  } catch {
    // Retry with the advanced form.
  }
  await track.applyConstraints({ ...base, advanced: [change] })
  if (!matches()) throw new Error('Camera settings were not applied')
}

export function SerialInput({ initial, required }: { initial?: string; required?: boolean }) {
  const [serial, setSerial] = useState(initial ?? '')
  const [camera, setCamera] = useState(false)
  const [error, setError] = useState('')
  const [photo, setPhoto] = useState<File | null>(null)
  const photoInput = useRef<HTMLInputElement>(null)
  const [options, setOptions] = useState(noCameraControls)
  const [torch, setTorch] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const cameraSettings = useRef<CameraConstraints>({})
  const track = useRef<MediaStreamTrack | null>(null)
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const preview = video.current
    if (!camera || !preview) return
    let stopped = false
    let stream: MediaStream | undefined
    let scanTimer: ReturnType<typeof setTimeout> | undefined
    const hide = () => { if (document.hidden) setCamera(false) }
    document.addEventListener('visibilitychange', hide)
    async function start() {
      try {
        const { barcodeAngles, createBarcodeReader } = await import('./barcode-reader')
        if (stopped) return
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        })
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
        const focusModes = capabilities?.focusMode ?? []
        const focus = focusModes.includes('single-shot') ? 'single-shot' : focusModes.includes('continuous') ? 'continuous' : undefined
        if (focusModes.includes('continuous')) {
          try {
            await applyCameraSettings(activeTrack, { focusMode: 'continuous' })
            if (!stopped) cameraSettings.current = { focusMode: 'continuous' }
          } catch {}
        }
        if (stopped) return
        setOptions({
          torch: capabilities?.torch === true || (Array.isArray(capabilities?.torch) && capabilities.torch.includes(true)),
          point: Boolean(supported?.pointsOfInterest),
          focus,
        })
        const read = createBarcodeReader()
        preview!.srcObject = stream
        await preview!.play()
        let angleIndex = 0
        function scan() {
          if (stopped) return
          try {
            if (preview!.readyState >= 2) {
              const value = read(preview!, barcodeAngles[angleIndex])
              if (value) {
                setSerial(value)
                setCamera(false)
                return
              }
              angleIndex = (angleIndex + 1) % barcodeAngles.length
            }
            scanTimer = setTimeout(scan, 180)
          } catch {
            unavailable()
          }
        }
        scan()
      } catch {
        unavailable()
      }
    }
    function unavailable() {
      if (stopped) return
      setError('Камера недоступна. Проверьте разрешение, выберите фото или введите номер вручную.')
      setCamera(false)
    }
    void start()
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', hide)
      track.current = null
      cameraSettings.current = {}
      setOptions(noCameraControls)
      setTorch(false)
      setAdjusting(false)
      clearTimeout(scanTimer)
      preview.srcObject = null
      stream?.getTracks().forEach(track => track.stop())
    }
  }, [camera])

  useEffect(() => {
    if (!photo) return
    let cancelled = false
    const url = URL.createObjectURL(photo)
    async function readPhoto() {
      try {
        const { barcodeAngles, createBarcodeReader } = await import('./barcode-reader')
        if (cancelled) return
        const image = new Image()
        image.src = url
        await image.decode()
        if (cancelled) return
        const read = createBarcodeReader()
        for (const angle of barcodeAngles) {
          const value = read(image, angle)
          if (value) {
            setSerial(value)
            return
          }
        }
        setError('Штрихкод на фото не считался. Выберите более резкий снимок или введите номер вручную.')
      } catch {
        if (!cancelled) setError('Не удалось открыть фото. Выберите другой снимок.')
      } finally {
        if (!cancelled) setPhoto(null)
      }
    }
    void readPhoto()
    return () => {
      cancelled = true
      URL.revokeObjectURL(url)
    }
  }, [photo])

  async function adjust(change: CameraConstraints, failure: string) {
    const active = track.current
    if (!active || adjusting) return
    setAdjusting(true)
    setError('')
    try {
      const requested = { ...cameraSettings.current, ...change }
      await applyCameraSettings(active, requested)
      if (track.current === active) {
        cameraSettings.current = requested
        if (change.torch !== undefined) setTorch(change.torch)
      }
    } catch {
      if (track.current === active) setError(failure)
    } finally {
      if (track.current === active) setAdjusting(false)
    }
  }

  function focusAt(point: Point) {
    const change: CameraConstraints = { focusMode: options.focus }
    if (options.point) change.pointsOfInterest = [point]
    void adjust(change, 'Камера не смогла перефокусироваться.')
  }

  return <>
    <label>Серийный номер<input name="serial" value={serial} onChange={event => { setPhoto(null); setSerial(event.target.value) }}
      placeholder="SN-…" maxLength={120} autoComplete="off" autoCapitalize="off" spellCheck={false}
      readOnly={Boolean(initial)} required={required} /></label>
    {!initial && <>
      <button type="button" className="secondary" disabled={Boolean(photo)}
        onClick={() => { setError(''); setCamera(current => !current) }}>
        {camera ? 'Выключить камеру' : 'Сканировать камерой'}
      </button>
      <input ref={photoInput} type="file" accept="image/*" hidden onChange={event => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (!file) return
        setCamera(false)
        setError('')
        setPhoto(file)
      }} />
      <button type="button" className="secondary" disabled={Boolean(photo)} onClick={() => photoInput.current?.click()}>
        {photo ? 'Читаем фото…' : 'Считать с фото'}
      </button>
    </>}
    {camera && <>
      <div className="serial-view">
        <video className="serial-preview" ref={video} autoPlay muted playsInline aria-label="Камера для сканирования штрихкода" />
        {options.point && <button type="button" className="serial-focus" aria-label="Выбрать точку фокуса" disabled={adjusting} onClick={event => {
          if (!video.current) return
          const point = event.detail === 0 ? { x: 0.5, y: 0.5 } : pointInPreview(video.current, event.clientX, event.clientY)
          if (point) focusAt(point)
        }} />}
        <span className="serial-guide" aria-hidden="true" />
      </div>
      <small>Расположите одну полоску штрихкода вдоль зелёной линии. Оба края полоски должны быть видны.</small>
      {(options.point || options.focus) && <button type="button" className="secondary" disabled={adjusting}
        onClick={() => focusAt({ x: 0.5, y: 0.5 })}>
        <Focus size={17} /> Сфокусировать камеру
      </button>}
      {!options.point && !options.focus && <small>Если полосы размыты, отодвиньте телефон немного дальше или выберите резкое фото.</small>}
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
