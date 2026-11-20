import { createWorker, OEM, PSM } from 'tesseract.js'

export async function readPrintedSerial(image: HTMLImageElement, signal: AbortSignal) {
  const asset = new URL('/ocr/v7/', window.location.origin)
  const worker = await createWorker('eng', OEM.LSTM_ONLY, {
    workerPath: new URL('worker.min.js', asset).href,
    corePath: new URL('tesseract-core-lstm.wasm.js', asset).href,
    langPath: asset.href,
    workerBlobURL: false,
    errorHandler: () => {},
  })
  let abort: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
  })
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', abort!, { once: true })
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 1920 / Math.max(image.naturalWidth, image.naturalHeight))
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas is unavailable')
    context.fillStyle = 'white'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const recognition = async () => {
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT })
      return worker.recognize(canvas, { rotateAuto: true })
    }
    const { data } = await Promise.race([aborted, recognition()])
    const candidates = new Set(
      [...data.text.toUpperCase().matchAll(/\bS[ \t]*N[ \t]*[-‐‑–—][ \t]*([A-Z0-9]{6,32})\b/gu)]
        .map(match => match[1]).filter(value => /\d/u.test(value)),
    )
    if (candidates.size === 1) return 'SN-' + candidates.values().next().value
  } finally {
    signal.removeEventListener('abort', abort!)
    await worker.terminate()
  }
}
