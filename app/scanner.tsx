'use client'

import { useEffect, useRef, useState } from 'react'
import { Flashlight, Keyboard, X, ZoomIn } from 'lucide-react'

type Reader = typeof import('zxing-wasm/reader')
let readerPromise: Promise<Reader> | undefined

// The decoder is ~1 MB of WebAssembly: load it only when someone opens the camera,
// and serve it from our own origin so the Telegram WebView never depends on a CDN.
export function loadBarcodeReader() {
  readerPromise ??= import('zxing-wasm/reader').then(async reader => {
    await reader.prepareZXingModule({
      overrides: { locateFile: (path: string, prefix: string) => path.endsWith('.wasm') ? '/zxing/' + path : prefix + path },
      fireImmediately: true,
    })
    return reader
  })
  readerPromise.catch(() => { readerPromise = undefined })
  return readerPromise
}

const ANGLES = [0, 12, -12, 24, -24]
const FORMATS = ['Code128', 'Code39', 'Code93', 'EAN-13', 'EAN-8'] as const
// A label like «SN-4726L00014041»: anything printable that ends with the seven digits the app identifies items by.
export function scannedSerial(text: string) {
  const value = text.trim().replace(/[\u0000-\u001f\u007f]/g, '')
  if (value.length < 7 || value.length > 60) return undefined
  return /[0-9]{7}$/.test(value) ? value.toUpperCase() : undefined
}

type Status = 'starting' | 'scanning' | 'denied' | 'unavailable' | 'failed'
type Track = MediaStreamTrack
type Caps = { torch?: boolean; zoom?: { min: number; max: number }; focusMode?: string[] }

export function BarcodeScanner({ onDetected, onClose, onManual }: {
  onDetected: (serial: string) => void; onClose: () => void; onManual?: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const track = useRef<Track>(null)
  const done = useRef(false)
  const [status, setStatus] = useState<Status>('starting')
  const [torch, setTorch] = useState<boolean>()
  const [zoom, setZoom] = useState<{ value: number; max: number }>()
  const [seen, setSeen] = useState('')
  const detected = useRef(onDetected)
  detected.current = onDetected

  useEffect(() => {
    dialog.current?.showModal()
    let stream: MediaStream | undefined
    let timer = 0
    let stopped = false
    let candidate = '', hits = 0, lastHit = 0, tick = 0
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) { setStatus('unavailable'); return }
      try {
        const [reader, media] = await Promise.all([loadBarcodeReader(), navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        })])
        stream = media
        if (stopped) { media.getTracks().forEach(item => item.stop()); return }
        const current = media.getVideoTracks()[0] as Track
        track.current = current
        const capabilities = current.getCapabilities?.() as Caps | undefined
        const advanced: Record<string, unknown>[] = []
        if (capabilities?.focusMode?.includes('continuous')) advanced.push({ focusMode: 'continuous' })
        // Small dense labels decode far better when the phone does not have to come closer than it can focus.
        if (capabilities?.zoom && capabilities.zoom.max >= 1.6) {
          const value = Math.min(2, capabilities.zoom.max)
          advanced.push({ zoom: value })
          setZoom({ value, max: capabilities.zoom.max })
        }
        if (advanced.length) await current.applyConstraints({ advanced } as MediaTrackConstraints).catch(() => {})
        if (capabilities?.torch) setTorch(false)
        const element = video.current!
        element.srcObject = media
        await element.play().catch(() => {})
        setStatus('scanning')
        const loop = async () => {
          if (stopped || done.current) return
          timer = window.setTimeout(loop, 110)
          if (document.visibilityState === 'hidden' || !context || element.readyState < 2) return
          const width = element.videoWidth, height = element.videoHeight
          const box = frame.current?.getBoundingClientRect(), view = element.getBoundingClientRect()
          if (!width || !height || !box) return
          // Map the on-screen guide onto the camera frame (the video is drawn with object-fit: cover).
          const scale = Math.max(view.width / width, view.height / height)
          const offsetX = (view.width - width * scale) / 2, offsetY = (view.height - height * scale) / 2
          const full = ++tick % 6 === 0
          let x = full ? 0 : (box.left - view.left - offsetX) / scale, y = full ? 0 : (box.top - view.top - offsetY) / scale
          let w = full ? width : box.width / scale, h = full ? height : box.height / scale
          x = Math.max(0, x); y = Math.max(0, y); w = Math.min(width - x, w); h = Math.min(height - y, h)
          const shrink = full ? Math.min(1, 1280 / w) : 1
          // A label held at a slant breaks a 1D scanline: each frame also tries the guide area turned by a few degrees.
          const angle = full ? 0 : ANGLES[tick % ANGLES.length] * Math.PI / 180
          const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle))
          const outW = Math.round((w * cos + h * sin) * shrink), outH = Math.round((w * sin + h * cos) * shrink)
          canvas.width = outW; canvas.height = outH
          context.fillStyle = '#808080'; context.fillRect(0, 0, outW, outH)
          context.setTransform(1, 0, 0, 1, outW / 2, outH / 2); context.rotate(angle)
          context.drawImage(element, x, y, w, h, -w * shrink / 2, -h * shrink / 2, w * shrink, h * shrink)
          context.setTransform(1, 0, 0, 1, 0, 0)
          const results = await reader.readBarcodes(context.getImageData(0, 0, canvas.width, canvas.height), {
            formats: [...FORMATS], tryHarder: true, tryRotate: true, tryInvert: false, maxNumberOfSymbols: 2,
          }).catch(() => [])
          const text = results.map(result => scannedSerial(result.text)).find(Boolean)
          if (!text || stopped || done.current) return
          const now = Date.now()
          // Two identical reads in a row: one misread bar never becomes a saved serial.
          hits = text === candidate && now - lastHit < 1500 ? hits + 1 : 1
          candidate = text; lastHit = now
          setSeen(text)
          if (hits >= 2) {
            done.current = true
            navigator.vibrate?.(60)
            window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred?.('success')
            media.getTracks().forEach(item => item.stop())
            detected.current(text)
          }
        }
        void loop()
      } catch (error) {
        const name = (error as { name?: string })?.name
        setStatus(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotFoundError' ? 'unavailable' : 'failed')
      }
    }
    void start()
    return () => {
      stopped = true
      clearTimeout(timer)
      stream?.getTracks().forEach(item => item.stop())
    }
  }, [])

  async function toggleTorch() {
    if (torch === undefined || !track.current) return
    await track.current.applyConstraints({ advanced: [{ torch: !torch }] } as unknown as MediaTrackConstraints).catch(() => {})
    setTorch(!torch)
  }
  async function toggleZoom() {
    if (!zoom || !track.current) return
    const value = zoom.value > 1 ? 1 : Math.min(2, zoom.max)
    await track.current.applyConstraints({ advanced: [{ zoom: value }] } as unknown as MediaTrackConstraints).catch(() => {})
    setZoom({ ...zoom, value })
  }

  const problem = status === 'denied' ? 'Нет доступа к камере. Разрешите камеру для Telegram в настройках телефона или введите цифры вручную.'
    : status === 'unavailable' ? 'Камера недоступна в этом окне. Введите цифры вручную или откройте «Пик» в браузере.'
      : status === 'failed' ? 'Не удалось запустить камеру. Закройте и попробуйте ещё раз.' : ''
  return <dialog ref={dialog} className="scanner" aria-label="Сканирование штрихкода" onCancel={event => { event.preventDefault(); onClose() }}>
    <video ref={video} className="scanner-video" muted playsInline aria-hidden />
    <div className="scanner-top">
      <span>Наведите на штрихкод SN</span>
      <button className="scanner-round" aria-label="Закрыть камеру" onClick={onClose}><X size={22} /></button>
    </div>
    <div ref={frame} className={'scanner-frame' + (seen ? ' locked' : '')} aria-hidden><i /></div>
    <div className="scanner-bottom" role="status" aria-live="polite">
      {problem ? <p>{problem}</p> : <p>{seen ? <>Читаю <b>{seen}</b>…</> : status === 'starting' ? 'Включаем камеру…' : 'Штрихкод целиком в рамке, полоски поперёк. 15–25 см от наклейки.'}</p>}
      <div className="scanner-actions">
        {torch !== undefined && <button className="scanner-round" aria-pressed={torch} aria-label="Фонарик" onClick={() => void toggleTorch()}><Flashlight size={20} /></button>}
        {zoom && <button className="scanner-round" aria-pressed={zoom.value > 1} aria-label={zoom.value > 1 ? 'Приближение ×2, нажмите для ×1' : 'Приближение ×1, нажмите для ×2'} onClick={() => void toggleZoom()}><ZoomIn size={20} /><small>×{zoom.value > 1 ? 2 : 1}</small></button>}
        {onManual && <button className="scanner-manual" onClick={onManual}><Keyboard size={18} /> Ввести цифры</button>}
      </div>
    </div>
  </dialog>
}
