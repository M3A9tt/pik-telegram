'use client'

import { useEffect, useRef, useState } from 'react'
import { Camera, Focus, Flashlight, Image as ImageIcon, ScanLine, X } from 'lucide-react'
import { isTelegramAndroid } from '../lib/client'
import { Dialog } from './dialog'

type CameraCapabilities = MediaTrackCapabilities & { focusMode?: string[]; torch?: boolean | boolean[] }
type StillCapture = new (track: MediaStreamTrack) => { takePhoto(): Promise<Blob> }
type Point = { x: number; y: number }
type FocusMode = 'continuous' | 'single-shot'
type CameraConstraints = MediaTrackConstraintSet & {
  focusMode?: FocusMode; torch?: boolean; pointsOfInterest?: Point[]
}
type CameraOptions = { torch: boolean; point: boolean; continuous?: boolean; focus?: FocusMode }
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

export function SerialInput({ initial, required, readOnly = false, compact = false }: {
  initial?: string; required?: boolean; readOnly?: boolean; compact?: boolean
}) {
  const [serial, setSerial] = useState(initial ?? '')
  const [showScanner, setShowScanner] = useState(false)
  const [camera, setCamera] = useState(false)
  const [showPhoneCamera, setShowPhoneCamera] = useState(false)
  const [cameraId, setCameraId] = useState('')
  const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([])
  const [error, setError] = useState('')
  const [photo, setPhoto] = useState<Blob | null>(null)
  const [readingText, setReadingText] = useState(false)
  const [printed, setPrinted] = useState(false)
  const photoInput = useRef<HTMLInputElement>(null)
  const nativePhotoInput = useRef<HTMLInputElement>(null)
  const [options, setOptions] = useState(noCameraControls)
  const [torch, setTorch] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const [readingStill, setReadingStill] = useState(false)
  const [previewReady, setPreviewReady] = useState(false)
  const cameraSettings = useRef<CameraConstraints>({})
  const track = useRef<MediaStreamTrack | null>(null)
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    // Telegram on Android routes capture inputs to its file chooser.
    setShowPhoneCamera(!isTelegramAndroid())
  }, [])


  useEffect(() => {
    const preview = video.current
    if (!camera || !preview) return
    let stopped = false
    let stream: MediaStream | undefined
    const hide = () => { if (document.hidden) setCamera(false) }
    document.addEventListener('visibilitychange', hide)
    async function start() {
      try {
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
        setOptions({
          torch: capabilities?.torch === true || (Array.isArray(capabilities?.torch) && capabilities.torch.includes(true)),
          point: Boolean(supported?.pointsOfInterest),
          continuous, focus,
        })
        setPreviewReady(true)

      } catch {
        unavailable()
      }
    }
    function unavailable() {
      if (stopped) return
      setError(cameraId
        ? 'Не удалось открыть выбранную камеру. Включите сканер снова, чтобы вернуться к автоматическому выбору.'
        : 'Камера недоступна. Проверьте разрешение или выберите готовое фото.')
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
      setPreviewReady(false)
      preview.srcObject = null
      stream?.getTracks().forEach(track => track.stop())
    }
  }, [camera, cameraId])

  useEffect(() => {
    if (!photo) return
    const controller = new AbortController()
    const { signal } = controller
    let timeout: ReturnType<typeof setTimeout>
    async function readPhoto() {
      try {
        const { readBarcodePhoto } = await import('./barcode-reader')
        if (signal.aborted) return
        const result = await Promise.race([
          readBarcodePhoto(photo!, signal, () => { if (!signal.aborted) setReadingText(true) }),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('Photo reading timed out')), 25_000)
          }),
        ])
        if (signal.aborted) return
        if (result) {
          setSerial(result.value)
          setPrinted(result.printed)
        } else {
          setError('Номер не считался. Снимите одну этикетку крупнее или введите номер вручную.')
        }
      } catch {
        if (!signal.aborted) setError('Не удалось обработать снимок. Повторите снимок или введите номер вручную.')
      } finally {
        clearTimeout(timeout)
        if (!signal.aborted) {
          setPhoto(null)
          setReadingText(false)
        }
        controller.abort()
      }
    }
    void readPhoto()
    return () => {
      controller.abort()
      clearTimeout(timeout)
    }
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
    const change: CameraConstraints = { focusMode: options.focus }
    if (options.point) change.pointsOfInterest = [point]
    void adjust(change, 'Эта камера не смогла перефокусироваться. Попробуйте другую камеру или сделайте снимок.')
  }

  function processPhoto(image: Blob) {
    setCamera(false)
    setError('')
    setPrinted(false)
    setReadingText(false)
    setPhoto(image)
  }

  async function takePhoto() {
    const active = track.current
    const preview = video.current
    if (!active || !preview || adjusting || readingStill) return
    setReadingStill(true)
    setError('')
    try {
      // Keep the preview frame available when the WebView cannot take a full-resolution photo.
      const frame = document.createElement('canvas')
      frame.width = preview.videoWidth
      frame.height = preview.videoHeight
      frame.getContext('2d')?.drawImage(preview, 0, 0)
      const ImageCapture = (window as Window & { ImageCapture?: StillCapture }).ImageCapture
      let image: Blob | null = null
      if (typeof ImageCapture?.prototype?.takePhoto === 'function') {
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          image = await Promise.race([
            new ImageCapture(active).takePhoto(),
            new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 3500) }),
          ])
        } catch {} finally { clearTimeout(timeout) }
      }
      if (track.current !== active) return
      if (!image?.size) image = await new Promise(resolve => frame.toBlob(resolve, 'image/jpeg', 0.94))
      if (track.current !== active) return
      if (!image?.size) throw new Error('No camera frame')
      processPhoto(image)
    } catch {
      if (track.current === active) setError('Не удалось снять кадр. Повторите попытку или выберите готовое фото.')
    } finally {
      if (track.current === active) setReadingStill(false)
    }
  }

  function selectPhoto(input: HTMLInputElement) {
    const file = input.files?.[0]
    input.value = ''
    if (file) processPhoto(file)
  }

  return <>
    <label>Серийный номер<input name="serial" value={serial} onChange={event => { setPhoto(null); setReadingText(false); setPrinted(false); setSerial(event.target.value) }}
      placeholder="SN-…" maxLength={120} autoComplete="off" autoCapitalize="off" spellCheck={false}
      readOnly={readOnly} required={required} /></label>
    {!readOnly && compact && !showScanner && <button type="button" className="secondary" onClick={() => setShowScanner(true)}>
      <ScanLine size={17} /> Считать штрихкод
    </button>}
    {!readOnly && (!compact || showScanner) && <div className="serial-camera" role="group" aria-label="Сканер штрихкода">
      {showPhoneCamera && <input ref={nativePhotoInput} type="file" accept="image/*" capture="environment" hidden
        onChange={event => selectPhoto(event.currentTarget)} />}
      <input ref={photoInput} type="file" accept="image/*" hidden onChange={event => selectPhoto(event.currentTarget)} />
      {camera ? <>
        <div className="serial-view">
          <video className="serial-preview" ref={video} autoPlay muted playsInline aria-label="Камера для сканирования штрихкода" />
          {options.point && <button type="button" className="serial-focus" aria-label="Выбрать точку фокуса"
            disabled={adjusting || readingStill} onClick={event => {
              if (!video.current) return
              const point = event.detail === 0 ? { x: 0.5, y: 0.5 } : pointInPreview(video.current, event.clientX, event.clientY)
              if (point) focusAt(point)
            }} />}
          {previewReady && <span className="serial-guide" aria-hidden="true" />}
          {!previewReady && <span className="serial-loading" role="status">Открываем камеру…</span>}
          <button type="button" className="serial-close" aria-label="Выключить камеру" onClick={() => setCamera(false)}>
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        {cameraDevices.length > 1 && <select aria-label="Камера" value={cameraId}
          disabled={!previewReady || adjusting || readingStill} onChange={event => {
            setError('')
            setCameraId(event.target.value)
          }}>
          <option value="">Камера · автоматически</option>
          {cameraDevices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>
            {device.label || `Камера ${index + 1}`}
          </option>)}
        </select>}
        <div className="serial-tools">
          {(options.point || options.focus) && <button type="button" className="secondary"
            disabled={adjusting || readingStill} onClick={() => focusAt({ x: 0.5, y: 0.5 })}>
            <Focus size={16} aria-hidden="true" /> Автофокус
          </button>}
          {options.torch && <button type="button" className="secondary" aria-pressed={torch}
            disabled={adjusting || readingStill} onClick={() => void adjust({ torch: !torch }, 'Не удалось переключить фонарик.')}>
            <Flashlight size={16} aria-hidden="true" /> Фонарик
          </button>}

        </div>
        {previewReady && <>
          <small>Поместите в кадр один штрихкод и номер под ним.</small>
          <button type="button" className="primary" disabled={adjusting || readingStill} onClick={() => void takePhoto()}>
            <Camera size={18} aria-hidden="true" /> {readingStill ? 'Делаем снимок…' : 'Сфотографировать и распознать'}
          </button>
        </>}
      </> : <button type="button" className="secondary serial-open" disabled={Boolean(photo)}
        onClick={() => { setError(''); setCamera(true) }}>
        <ScanLine size={18} aria-hidden="true" /> Открыть камеру
      </button>}
      <div className="serial-photo-actions">
        {showPhoneCamera && <button type="button" className="secondary" disabled={Boolean(photo)} onClick={() => {
          track.current?.stop()
          setCamera(false)
          nativePhotoInput.current?.click()
        }}>
          <Camera size={16} aria-hidden="true" /> Штатная камера
        </button>}
        <button type="button" className="secondary" disabled={Boolean(photo)} onClick={() => photoInput.current?.click()}>
          <ImageIcon size={16} aria-hidden="true" /> Выбрать фото
        </button>
      </div>
      {photo && <small role="status">{readingText ? 'Распознаём напечатанный номер…' : 'Читаем штрихкод со снимка…'}</small>}
      {printed && <small role="status">Номер распознан с текста. Сверьте его с этикеткой перед сохранением.</small>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>}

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
