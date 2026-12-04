import type { ZoneKind } from '../lib/types'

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
