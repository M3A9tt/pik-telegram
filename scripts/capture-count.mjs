// Run against an isolated local server configured with the Playwright test identity.
import { chromium, request } from '@playwright/test'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'

const [port, revision] = process.argv.slice(2)
if (!/^\d+$/.test(port) || !['before', 'after'].includes(revision)) throw Error('Expected local port and before/after')
const baseURL = 'http://127.0.0.1:' + port
const context = await request.newContext({ baseURL })
const token = '123456:pik-local-integration-test'
const data = new URLSearchParams({ auth_date: String(Math.floor(Date.now()/1000)), user: JSON.stringify({id:900100,first_name:'Оператор'}) })
data.sort()
const key = createHmac('sha256','WebAppData').update(token).digest()
data.set('hash', createHmac('sha256',key).update([...data].map(([k,v])=>k+'='+v).join('\n')).digest('hex'))
async function post(path, body) {
  const r = await context.post('/api/'+path,{ data:body })
  if (!r.ok()) throw Error(path+' '+r.status())
  return r.json()
}
await post('auth', {initData:data.toString()})
const name = 'Сборка мониторов'
const boot = await (await context.get('/api/bootstrap')).json()
let counter = boot.counters.find(c=>c.name===name)
if (!counter) {
  counter = await post('counters',{name,target:24,mode:'batch'})
  await post('shift/actions',{id:randomUUID(),kind:'start',expected:null,tappedAt:Date.now()})
  const {batch} = await (await context.get('/api/counters/'+counter.id)).json()
  for(let i=0;i<12;i++) await post('counters/'+counter.id+'/actions',{id:randomUUID(),kind:'unit',batchId:batch.id,tappedAt:Date.now()})
}
const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_PATH})
try {
  const folder = 'docs/counting-review'
  await mkdir(folder,{recursive:true})
  for(const [width,height] of [[320,568],[390,844],[768,1024]]) {
    const page = await browser.newPage({viewport:{width,height},locale:'ru-RU',timezoneId:'UTC',storageState:await context.storageState()})
    await page.route('https://telegram.org/**',r=>r.abort())
    await page.addInitScript(initData => { window.Telegram = { WebApp: { initData, ready() {}, expand() {} } } }, data.toString())
    await page.goto(baseURL)
    await page.locator('.counter-select select').selectOption(counter.id)
    await page.locator('.score strong').filter({hasText:/^12$/}).waitFor()
    await page.getByRole('button',{name:'Начать перерыв'}).waitFor()
    await page.evaluate(()=>document.fonts.ready)
    if(revision==='after') {
      const visible = await page.evaluate(()=>['.counter-select','.score','.count-details','.tap'].every(selector=>{
        const b=document.querySelector(selector).getBoundingClientRect()
        return b.top>=0 && b.bottom<=innerHeight && b.right<=innerWidth && b.left>=0 &&
          document.querySelector(selector).contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))
      }))
      if(!visible) {
        const positions = await page.locator('.count-heading,.shift-panel,.counter-select,.score,.count-details,.tap,.dock').evaluateAll(els=>els.map(el=>[el.className,el.getBoundingClientRect().top,el.getBoundingClientRect().bottom]))
        throw Error('Counting controls obscured at '+width+' '+JSON.stringify(positions))
      }
    }
    await page.screenshot({path:folder+'/'+revision+'-'+width+'.png',animations:'disabled'})
    if (revision === 'after' && width === 390) {
      for (const [action, field, file] of [
        ['Прибавить количество', 'Годных добавить', 'add'],
        ['Исправить итог', 'Годные', 'correct'],
      ]) {
        await page.getByRole('button', { name: action, exact: true }).click()
        const dialog = page.getByRole('dialog')
        await dialog.getByLabel(field, { exact: true }).fill('3')
        await page.screenshot({ path: folder + '/' + file + '-390.png', animations: 'disabled' })
        await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
      }
    }
    await page.close()
  }
} finally { await browser.close(); await context.dispose() }
