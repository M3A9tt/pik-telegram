import { copyFile, mkdir } from 'node:fs/promises'

const assets = new URL('../public/ocr/v7/', import.meta.url)
await mkdir(assets, { recursive: true })
const files = {
  'worker.min.js': 'tesseract.js/dist/worker.min.js',
  'tesseract-core-lstm.wasm.js': 'tesseract.js-core/tesseract-core-lstm.wasm.js',
  'tesseract-js-license.txt': 'tesseract.js/LICENSE.md',
  'tesseract-core-license.txt': 'tesseract.js-core/LICENSE',
  'eng.traineddata.gz': '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
}
await Promise.all(Object.entries(files).map(([name, source]) => copyFile(
  new URL('../node_modules/' + source, import.meta.url), new URL(name, assets),
)))
