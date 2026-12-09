import type { Zone, ZoneKind } from '../lib/types'

/** Знак «Пик»: штрихкод, последний штрих которого превращается в галочку — «пикнул, учтено». */
export function PikMark({ size = 22 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="pik-mark">
    <path d="M4 5v14M7 5v14M10.5 5v9M13 5v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    <path d="M12.5 15.5l3 3 5.5-7.5" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

const paths: Record<ZoneKind, React.ReactNode> = {
  // Шлюз: ворота и стрелка внутрь
  intake: <><path d="M3 21V8l9-5 9 5v13" /><path d="M7 21v-8h10v8" /><path d="M12 10v6m-2.5-2.5L12 16l2.5-2.5" /></>,
  // Заготовки: стопка листов
  blanks: <><path d="M4 8l8-4 8 4-8 4-8-4z" /><path d="M4 12l8 4 8-4" /><path d="M4 16l8 4 8-4" /></>,
  // Выпуск: лента конвейера, панель и галочка
  output: <><rect x="6" y="3" width="10" height="7" rx="1.5" /><path d="M9 6.5l1.5 1.5L13 5.2" /><path d="M2 14h20" /><circle cx="5" cy="18" r="2" /><circle cx="12" cy="18" r="2" /><circle cx="19" cy="18" r="2" /></>,
  // Сборка на тест: лента и панель со стрелкой дальше
  pretest: <><rect x="4" y="3" width="10" height="7" rx="1.5" /><path d="M17 6.5h4m-1.5-1.5L21 6.5 19.5 8" /><path d="M2 14h20" /><circle cx="5" cy="18" r="2" /><circle cx="12" cy="18" r="2" /><circle cx="19" cy="18" r="2" /></>,
  // Тест: монитор и пульс проверки
  test: <><rect x="2.5" y="3.5" width="19" height="13" rx="2" /><path d="M6 10h3l1.5-3 3 6 1.5-3h3" /><path d="M8 20.5h8M12 16.5v4" /></>,
  // Упаковка: коробка с лентой
  packing: <><path d="M3 7.5l9-4.5 9 4.5v9L12 21l-9-4.5v-9z" /><path d="M3 7.5l9 4.5 9-4.5M12 12v9" /><path d="M7.5 5.2l9 4.6" /></>,
  // Ремонт: гаечный ключ
  repair: <path d="M14.7 6.3a4 4 0 0 0 5 5L21 13l-2.5 2.5-1.3-1.3a4 4 0 0 1-5-5L3.5 18 6 20.5l8.7-8.7" />,
  other: <><circle cx="7" cy="7" r="2" /><circle cx="17" cy="7" r="2" /><circle cx="7" cy="17" r="2" /><circle cx="17" cy="17" r="2" /></>,
}

/** Значок позиции цеха по тому, что на ней считают. Линии 2px, как у остальных иконок. */
export function ZoneIcon({ kind, size = 18 }: { kind: ZoneKind; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="zone-icon">{paths[kind]}</svg>
}

/** Утро: смена ещё не начата — солнце встаёт над лентой конвейера. */
export function ShiftArt() {
  return <svg viewBox="0 0 120 64" width="120" height="64" fill="none" aria-hidden="true" className="shift-art">
    <path d="M38 40a22 22 0 0 1 44 0" fill="var(--accent)" stroke="var(--ink)" strokeWidth="2.5" />
    <path d="M60 6v6M33 15l4 4M87 15l-4 4M24 32h6M90 32h6" stroke="var(--ink)" strokeWidth="2.5" strokeLinecap="round" />
    <rect x="8" y="40" width="104" height="10" rx="5" fill="var(--surface)" stroke="var(--ink)" strokeWidth="2.5" />
    <path d="M22 45h0M40 45h0M58 45h0M76 45h0M94 45h0" stroke="var(--ink)" strokeWidth="4" strokeLinecap="round" />
    <path d="M14 58h92" stroke="var(--line-soft)" strokeWidth="2.5" strokeLinecap="round" />
  </svg>
}

/** Полоса годные / брак: годные — сплошные, брак — штриховкой. Подписи с процентами под ней. */
export function RatioBar({ good, defects, unit = 'шт' }: { good: number; defects: number; unit?: string }) {
  const total = good + defects
  if (!total) return null
  const share = Math.round(defects / total * 1000) / 10
  return <div className="ratio" role="img" aria-label={`Годные ${good} из ${total} ${unit}, брак ${defects} — ${share.toLocaleString('ru-RU')} %`}>
    <div className="ratio-bar"><span className="ratio-good" style={{ width: `${100 - share}%` }} />{defects > 0 && <span className="ratio-defect" style={{ width: `${share}%` }} />}</div>
    <div className="ratio-legend" aria-hidden="true"><span>годные {(100 - share).toLocaleString('ru-RU')} %</span>{defects > 0 && <span className="ratio-legend-defect">брак {share.toLocaleString('ru-RU')} %</span>}</div>
  </div>
}

/** Значок позиции цеха: чёрная плитка, жёлтые линии. Вместо кодов «ШЛ», «БК»: картинка, понятная без подписи.
 *  Конвейер — лента с буквой-«грузом»: у большого крупная «Б», у малого маленькая «м». Ремонт — ключ и та же буква. */
type Glyph = 'wind' | 'blanks' | 'big' | 'small' | 'test' | 'box' | 'repair-big' | 'repair-small' | 'letter'
function glyphOf(zone: Pick<Zone, 'kind' | 'name' | 'code'>): { glyph: Glyph; letter: string } {
  const name = zone.name.toLowerCase()
  const size = /больш/.test(name) || /^б/i.test(zone.code) ? 'big' : /мал/.test(name) || /^м/i.test(zone.code) ? 'small' : undefined
  const letter = (zone.name.trim()[0] ?? zone.code[0] ?? '?').toUpperCase()
  switch (zone.kind) {
    case 'intake': return { glyph: 'wind', letter }
    case 'blanks': return { glyph: 'blanks', letter: 'З' }
    case 'test': return { glyph: 'test', letter }
    case 'packing': return { glyph: 'box', letter }
    case 'repair': return { glyph: size === 'small' ? 'repair-small' : size === 'big' ? 'repair-big' : 'letter', letter }
    case 'output': case 'pretest': return { glyph: size ?? 'letter', letter }
    default: return { glyph: 'letter', letter }
  }
}
const Y = 'var(--accent, #ffd23f)'
const wrench = 'M23.5 8.5a6 6 0 0 0-7.6 7.6L8 24l3 3 7.9-7.9a6 6 0 0 0 7.6-7.6l-3.4 3.4-3-3z'
const belt = <><rect x="5" y="27" width="30" height="7" rx="3.5" fill="none" stroke={Y} strokeWidth="2" />
  <circle cx="11" cy="30.5" r="1.4" fill={Y} /><circle cx="20" cy="30.5" r="1.4" fill={Y} /><circle cx="29" cy="30.5" r="1.4" fill={Y} /></>
const text = (value: string, size: number, x: number, y: number) =>
  <text x={x} y={y} textAnchor="middle" fontFamily="'Golos Text', system-ui, sans-serif" fontWeight={800} fontSize={size} fill={Y}>{value}</text>
const lines = (d: string, width = 2.2) => <path d={d} fill="none" stroke={Y} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />

export function ZoneBadge({ zone, size = 28, className }: { zone: Pick<Zone, 'kind' | 'name' | 'code'>; size?: number; className?: string }) {
  const { glyph, letter } = glyphOf(zone)
  const body = {
    wind: <g transform="translate(5 5) scale(1.25)">{lines('M12.8 19.6A2 2 0 1 0 14 16H2M17.5 8a2.5 2.5 0 1 1 2 4H2M9.8 4.4A2 2 0 1 1 11 8H2')}</g>,
    blanks: <><rect x="7" y="7" width="26" height="26" rx="3" fill="none" stroke={Y} strokeWidth="2" strokeDasharray="4 3" />{text('З', 22, 20, 28)}</>,
    big: <>{belt}{text('Б', 22, 20, 24)}</>,
    small: <>{belt}{text('м', 13, 20, 24)}</>,
    test: <>{lines('M9.5 8h21A2.5 2.5 0 0 1 33 10.5v13a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 7 23.5v-13A2.5 2.5 0 0 1 9.5 8z')}{lines('M14 17l4 4 8-8', 2.6)}{lines('M16 32h8M20 26v6')}</>,
    box: <>{lines('M9 18h22v14H9z')}{lines('M9 18l-3-6h12l2 6M31 18l3-6H22l-2 6')}{lines('M17 18v6h6v-6')}</>,
    'repair-big': <>{lines(wrench)}{text('Б', 15, 30, 34)}</>,
    'repair-small': <>{lines(wrench)}{text('м', 11, 30, 33)}</>,
    letter: zone.kind === 'repair' ? <>{lines(wrench)}{text(letter, 13, 30, 34)}</> : text(letter, 20, 20, 27),
  }[glyph]
  return <svg className={'zone-badge' + (className ? ' ' + className : '')} width={size} height={size} viewBox="0 0 40 40" aria-hidden="true">
    <title>{zone.name}</title><rect x="1" y="1" width="38" height="38" rx="9" fill="#121212" />{body}</svg>
}

/** Станция поста: компьютер на посту, в стиле значков позиций. Ставится у внесённого со станции, а не нажатого на телефоне. */
export function StationMark({ size = 18 }: { size?: number }) {
  return <svg className="zone-badge station-mark" width={size} height={size} viewBox="0 0 40 40" role="img" aria-label="со станции">
    <rect x="1" y="1" width="38" height="38" rx="9" fill="#121212" />
    {lines('M10 8h20a2.5 2.5 0 0 1 2.5 2.5v11A2.5 2.5 0 0 1 30 24H10a2.5 2.5 0 0 1-2.5-2.5v-11A2.5 2.5 0 0 1 10 8z', 2.6)}
    {lines('M16.5 24v3.5M23.5 24v3.5', 2.6)}
    {lines('M7 28h26a1.5 1.5 0 0 1 1.5 1.5v2A1.5 1.5 0 0 1 33 33H7a1.5 1.5 0 0 1-1.5-1.5v-2A1.5 1.5 0 0 1 7 28z', 2.4)}
    {lines('M13 16h4M20 16h7', 2.6)}
  </svg>
}

export type ReportKind = 'batches' | 'shifts' | 'defects' | 'serials' | 'pallets' | 'edits' | 'stations' | 'search'
const reportPaths: Record<ReportKind, string> = {
  batches: 'M20 8 8 14l12 6 12-6zM8 20l12 6 12-6M8 26l12 6 12-6',
  shifts: 'M32 20a12 12 0 1 1-24 0 12 12 0 0 1 24 0zM20 13v7l5 3',
  defects: 'M20 7 33 31H7zM20 16v7M20 27v.5',
  serials: 'M9 11v18M13 11v18M18 11v18M21 11v18M26 11v18M31 11v18',
  pallets: 'M11 9h18v15H11zM20 9v6M6 27h28M8 27v5M20 27v5M32 27v5M6 32h28',
  edits: 'M26 8l6 6-15 15H11v-6zM23 11l6 6M9 33h22',
  stations: 'M8 10h24v15H8zM20 25v6M14 31h12',
  search: 'M27 18a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM24.5 24.5 32 32',
}
/** Значок отчёта — в том же стиле, что значки позиций. */
export function ReportBadge({ kind, size = 36 }: { kind: ReportKind; size?: number }) {
  return <svg className="zone-badge" width={size} height={size} viewBox="0 0 40 40" aria-hidden="true">
    <rect x="1" y="1" width="38" height="38" rx="9" fill="#121212" />{lines(reportPaths[kind], kind === 'serials' ? 2 : 2.2)}</svg>
}

/** Брак — одной плашкой со штриховкой, как плитка «Брак» сверху. */
export function DefectChip({ count, share }: { count: number; share?: number }) {
  return <span className="defect-chip" aria-label={`брак ${count}${share ? `, ${share.toLocaleString('ru-RU')} %` : ''}`}>
    <b>{count}</b> брак{share ? <i>{share.toLocaleString('ru-RU')} %</i> : null}</span>
}

