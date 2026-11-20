'use client'

import { useEffect, useRef, useState } from 'react'
import { Camera, Focus, Flashlight } from 'lucide-react'
import { Dialog } from './dialog'

type FocusRange = { min: number; max: number; step?: number }
type CameraCapabilities = MediaTrackCapabilities & { focusMode?: string[]; focusDistance?: FocusRange; torch?: boolean | boolean[] }
type StillCapture = new (track: MediaStreamTrack) => { takePhoto(): Promise<Blob> }
type Point = { x: number; y: number }
type FocusMode = 'continuous' | 'single-shot'
type ManualFocus = { range: FocusRange; distance: number }
type CameraConstraints = MediaTrackConstraintSet & {
  focusMode?: FocusMode | 'manual'; focusDistance?: number; torch?: boolean; pointsOfInterest?: Point[]
}
type CameraOptions = { torch: boolean; point: boolean; continuous?: boolean; focus?: FocusMode; still?: StillCapture }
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
  delete base.focusDistance
  delete base.pointsOfInterest
  delete base.torch
  const matches = () => {
    const actual = track.getSettings() as MediaTrackSettings & CameraConstraints
    return (change.torch === undefined || actual.torch === undefined || actual.torch === change.torch) &&
      (change.focusMode === undefined || actual.focusMode === undefined || actual.focusMode === change.focusMode) &&
      (change.focusDistance === undefined || (actual.focusDistance !== undefined &&
        Math.abs(actual.focusDistance - change.focusDistance) < 0.001))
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
  const [cameraId, setCameraId] = useState('')
  const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([])
  const [error, setError] = useState('')
  const [photo, setPhoto] = useState<File | null>(null)
  const photoInput = useRef<HTMLInputElement>(null)
  const nativePhotoInput = useRef<HTMLInputElement>(null)
  const [options, setOptions] = useState(noCameraControls)
  const [torch, setTorch] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const [readingStill, setReadingStill] = useState(false)
  const [manualFocus, setManualFocus] = useState<ManualFocus>()
  const [previewReady, setPreviewReady] = useState(false)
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
          video: {
            ...(cameraId ? { deviceId: { exact: cameraId } } : { facingMode: { ideal: 'environment' } }),
            width: { ideal: 1920 }, height: { ideal: 1080 },
          },
          audio: false,
        })
        if (stopped) {
          stream.getTracks().forEach(track => track.stop())
          return
        }
        const activeTrack = stream.getVideoTracks()[0]
        track.current = activeTrack
        void navigator.mediaDevices.enumerateDevices?.().then(devices => {
          if (!stopped) setCameraDevices(devices.filter(device => device.kind === 'videoinput' && device.deviceId))
        }).catch(() => {})
        let capabilities: CameraCapabilities | undefined
        let supported: { pointsOfInterest?: boolean } | undefined
        try {
          capabilities = activeTrack.getCapabilities?.() as CameraCapabilities | undefined
          supported = navigator.mediaDevices.getSupportedConstraints?.() as typeof supported
        } catch {}
        preview!.srcObject = stream
        await preview!.play()
        if (stopped) return
        const focusModes = capabilities?.focusMode ?? []
        const continuous = focusModes.includes('continuous')
        const focus = focusModes.includes('single-shot') ? 'single-shot' : continuous ? 'continuous' : undefined
        if (continuous) {
          try {
            await applyCameraSettings(activeTrack, { focusMode: 'continuous' })
            if (!stopped) cameraSettings.current = { focusMode: 'continuous' }
          } catch {}
        }
        if (stopped) return
        const range = capabilities?.focusDistance
        if (focusModes.includes('manual') && range && Number.isFinite(range.min) && Number.isFinite(range.max) && range.max > range.min) {
          const { focusDistance } = activeTrack.getSettings() as MediaTrackSettings & CameraConstraints
          setManualFocus({ range, distance: focusDistance !== undefined && focusDistance >= range.min && focusDistance <= range.max
            ? focusDistance : range.min })
        }
        const still = (window as Window & { ImageCapture?: StillCapture }).ImageCapture
        setOptions({
          still: typeof still?.prototype?.takePhoto === 'function' ? still : undefined,
          torch: capabilities?.torch === true || (Array.isArray(capabilities?.torch) && capabilities.torch.includes(true)),
          point: Boolean(supported?.pointsOfInterest),
          continuous, focus,
        })
        setPreviewReady(true)
        const read = createBarcodeReader()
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
      setError(cameraId
        ? 'Не удалось открыть выбранную камеру. Включите сканер снова, чтобы вернуться к автоматическому выбору.'
        : 'Камера недоступна. Проверьте разрешение или снимите штрихкод штатной камерой.')
      setCamera(false)
      setCameraId('')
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
      setReadingStill(false)
      setManualFocus(undefined)
      setPreviewReady(false)
      clearTimeout(scanTimer)
      preview.srcObject = null
      stream?.getTracks().forEach(track => track.stop())
    }
  }, [camera, cameraId])

  useEffect(() => {
    if (!photo) return
    let cancelled = false
    async function readPhoto() {
      try {
        const { readBarcodePhoto } = await import('./barcode-reader')
        if (cancelled) return
        const value = await readBarcodePhoto(photo!)
        if (cancelled) return
        if (value) setSerial(value)
        else setError('Штрихкод на фото не считался. Выберите более резкий снимок или введите номер вручную.')
      } catch {
        if (!cancelled) setError('Не удалось открыть фото. Выберите другой снимок.')
      } finally {
        if (!cancelled) setPhoto(null)
      }
    }
    void readPhoto()
    return () => { cancelled = true }
  }, [photo])

  async function adjust(change: CameraConstraints, failure: string) {
    const active = track.current
    if (!active || adjusting || readingStill) return
    setAdjusting(true)
    setError('')
    try {
      const requested = { ...cameraSettings.current, ...change }
      if (change.focusMode === 'single-shot' && cameraSettings.current.focusMode === 'single-shot' && options.continuous) {
        await applyCameraSettings(active, { ...cameraSettings.current, focusMode: 'continuous' })
        if (track.current !== active) return
        cameraSettings.current = { ...cameraSettings.current, focusMode: 'continuous' }
      }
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
    const change: CameraConstraints = { focusMode: options.focus, focusDistance: undefined }
    if (options.point) change.pointsOfInterest = [point]
    void adjust(change, 'Эта камера не смогла перефокусироваться. Попробуйте другую камеру или сделайте снимок.')
  }

  async function readStill() {
    const active = track.current
    if (!active || !options.still || adjusting || readingStill) return
    setReadingStill(true)
    setError('')
    try {
      const image = await new options.still(active).takePhoto()
      if (track.current !== active) return
      const { readBarcodePhoto } = await import('./barcode-reader')
      const value = await readBarcodePhoto(image)
      if (track.current !== active) return
      if (value) {
        setSerial(value)
        setCamera(false)
      } else {
        setError('На кадре штрихкод не считался. Попробуйте «Сделать снимок».')
      }
    } catch {
      if (track.current === active) setError('Камера не смогла снять кадр. Попробуйте «Сделать снимок».')
    } finally {
      if (track.current === active) setReadingStill(false)
    }
  }

  function selectPhoto(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    setCamera(false)
    setError('')
    setPhoto(file)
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
      <input ref={nativePhotoInput} type="file" accept="image/*" capture="environment" hidden
        onChange={event => selectPhoto(event.currentTarget)} />
      <input ref={photoInput} type="file" accept="image/*" hidden onChange={event => selectPhoto(event.currentTarget)} />
      <button type="button" className="secondary" disabled={Boolean(photo)} onClick={() => {
        track.current?.stop()
        setCamera(false)
        nativePhotoInput.current?.click()
      }}>
        <Camera size={17} /> Сделать снимок
      </button>
      <button type="button" className="secondary" disabled={Boolean(photo)} onClick={() => photoInput.current?.click()}>
        {photo ? 'Читаем фото…' : 'Считать с фото'}
      </button>
    </>}
    {camera && <>
      <div className="serial-view">
        <video className="serial-preview" ref={video} autoPlay muted playsInline aria-label="Камера для сканирования штрихкода" />
        {options.point && <button type="button" className="serial-focus" aria-label="Выбрать точку фокуса" disabled={adjusting || readingStill} onClick={event => {
          if (!video.current) return
          const point = event.detail === 0 ? { x: 0.5, y: 0.5 } : pointInPreview(video.current, event.clientX, event.clientY)
          if (point) focusAt(point)
        }} />}
        <span className="serial-guide" aria-hidden="true" />
      </div>
      {cameraDevices.length > 1 && <label>Камера<select value={cameraId} onChange={event => {
        setError('')
        setCameraId(event.target.value)
      }}>
        <option value="">Автоматически</option>
        {cameraDevices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>
          {device.label || `Камера ${index + 1}`}
        </option>)}
      </select></label>}
      <small>Расположите одну полоску штрихкода вдоль зелёной линии. Оба края полоски должны быть видны.</small>
      {(options.point || options.focus) && <button type="button" className="secondary" disabled={adjusting || readingStill}
        onClick={() => focusAt({ x: 0.5, y: 0.5 })}>
        <Focus size={17} /> Сфокусировать камеру
      </button>}
      {manualFocus && <div className="form">
        <label>Ручной фокус<input type="range" min={manualFocus.range.min} max={manualFocus.range.max}
          step={manualFocus.range.step || 'any'} value={manualFocus.distance} disabled={adjusting || readingStill}
          onChange={event => setManualFocus({ ...manualFocus, distance: event.currentTarget.valueAsNumber })} /></label>
        <button type="button" className="secondary" disabled={adjusting || readingStill} onClick={() => {
          void adjust({ focusMode: 'manual', focusDistance: manualFocus.distance, pointsOfInterest: undefined },
            'Камера не применила ручной фокус. Попробуйте «Сделать снимок».')
        }}>Применить фокус</button>
      </div>}
      {options.still && <button type="button" className="secondary" disabled={adjusting || readingStill}
        onClick={() => void readStill()}>{readingStill ? 'Читаем кадр…' : 'Считать кадр'}</button>}
      {previewReady && !options.point && !options.focus && !manualFocus &&
        <small>У этой камеры в Telegram нет управления фокусом. Для близкого штрихкода используйте «Сделать снимок».</small>}
      {options.torch && <button type="button" className="secondary" aria-pressed={torch} disabled={adjusting || readingStill}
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
