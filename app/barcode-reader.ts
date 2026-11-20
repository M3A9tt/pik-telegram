import { BrowserMultiFormatReader } from '@zxing/browser'
import { BarcodeFormat, ChecksumException, DecodeHintType, FormatException, NotFoundException } from '@zxing/library'

// Alternate angles for short bars that a horizontal scan line would cross only in part.
export const barcodeAngles = [0, -8, 8, -16, 16, 90, 82, 98] as const

export function createBarcodeReader() {
  const reader = new BrowserMultiFormatReader(new Map<DecodeHintType, unknown>([
    [DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.CODE_128, BarcodeFormat.CODE_39, BarcodeFormat.CODE_93,
      BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.ITF, BarcodeFormat.CODABAR,
      BarcodeFormat.UPC_A, BarcodeFormat.UPC_E,
    ]],
    [DecodeHintType.TRY_HARDER, true],
  ]))
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Canvas is unavailable')

  return (source: HTMLVideoElement | HTMLImageElement, degrees: number) => {
    const width = 'videoWidth' in source ? source.videoWidth : source.naturalWidth
    const height = 'videoHeight' in source ? source.videoHeight : source.naturalHeight
    if (!width || !height) return
    const angle = degrees * Math.PI / 180
    const sin = Math.abs(Math.sin(angle))
    const cos = Math.abs(Math.cos(angle))
    const scale = Math.min(1, 1920 / Math.max(width, height))
    const rotatedWidth = Math.ceil(scale * (width * cos + height * sin))
    const rotatedHeight = Math.ceil(scale * (width * sin + height * cos))
    if (canvas.width !== rotatedWidth) canvas.width = rotatedWidth
    if (canvas.height !== rotatedHeight) canvas.height = rotatedHeight
    context.resetTransform()
    context.fillStyle = 'white'
    context.fillRect(0, 0, rotatedWidth, rotatedHeight)
    context.translate(rotatedWidth / 2, rotatedHeight / 2)
    context.rotate(angle)
    context.scale(scale, scale)
    context.drawImage(source, -width / 2, -height / 2)

    try {
      const value = reader.decodeFromCanvas(canvas).getText().trim()
      if (value && value.length <= 120 && !/[\u0000-\u001f\u007f]/u.test(value)) return value
    } catch (error) {
      if (!(error instanceof NotFoundException || error instanceof ChecksumException || error instanceof FormatException)) throw error
    }
  }
}

export async function readBarcodePhoto(photo: Blob, signal: AbortSignal, readingText: () => void) {
  const url = URL.createObjectURL(photo)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    signal.throwIfAborted()
    const read = createBarcodeReader()
    for (const angle of barcodeAngles) {
      const value = read(image, angle)
      if (value) return { value, printed: false }
    }
    readingText()
    const { readPrintedSerial } = await import('./serial-ocr')
    const value = await readPrintedSerial(image, signal)
    if (value) return { value, printed: true }
  } finally {
    URL.revokeObjectURL(url)
  }
}
