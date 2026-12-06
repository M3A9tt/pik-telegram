'use client'

import { useState, type ReactNode } from 'react'
import { AlarmClock, CircleAlert, Layers3, MapPin, ScanLine, Search, Undo2, UsersRound, UtensilsCrossed } from 'lucide-react'
import type { Role } from '../lib/types'
import { Dialog } from './dialog'
import { PikMark, ZoneIcon } from './art'

/** Обучение. Версия в ключе: поменяли шаги — все увидят обучение заново. */
const version = 'v1'
export const tourKey = (user: string) => `pik-tour:${version}:${user}`

export function tourSeen(user: string) {
  try { return Boolean(localStorage.getItem(tourKey(user))) } catch { return true }
}

type Step = { icon: ReactNode; title: string; text: ReactNode }

const operator: Step[] = [
  { icon: <PikMark size={40} />, title: 'Это «Пик»', text: 'Здесь считают каждую сделанную штуку. Несколько коротких шагов — и можно работать. Обучение можно пройти заново в профиле.' },
  { icon: <MapPin size={40} />, title: 'Начните смену', text: <>Утром выберите позицию — где вы сегодня (по умолчанию вчерашняя) — и нажмите <b>«Начать смену»</b>. Опоздали отметиться — нажмите <b>«с 09:00»</b>. Без смены штуки не считаются.</> },
  { icon: <Layers3 size={40} />, title: 'Выберите счётчик', text: <>Название сверху — это счётчик. Счётчики вашей позиции идут первыми. <b>Не создавайте новый</b>, если такой уже есть: считайте в нём.</> },
  { icon: <ScanLine size={40} />, title: '«+1» после каждой штуки', text: <>Нажали — штука учтена. Если нужен серийник, откроется камера: наведите на штрихкод. Ошиблись — 5 секунд видна кнопка <b>«Отменить»</b>.</> },
  { icon: <CircleAlert size={40} />, title: 'Брак', text: <>Кнопка <b>«Брак»</b> переводит в брак последнюю вашу штуку. Частые причины — крупными кнопками, нажали — записано. Появится номер брака для маркировки.</> },
  { icon: <UtensilsCrossed size={40} />, title: 'Обед и конец дня', text: <>Обед один: <b>«Обед»</b> и <b>«С обеда»</b>. Не отметили до 13:05 — обед начнётся сам. При <b>«Завершить смену»</b> укажите, когда был обед. В 18:00 смена закроется сама — если ещё работаете, нажмите <b>«Ещё час»</b>.</> },
]

const master: Step[] = [
  { icon: <PikMark size={40} />, title: 'Это «Пик»', text: 'Здесь видно, что происходит в цехе прямо сейчас. Четыре коротких шага. Пройти заново можно в профиле.' },
  { icon: <ZoneIcon kind="output" size={40} />, title: 'Цех по позициям', text: <>«Сводка → Цех»: сверху темп дня и сигналы, ниже табло позиций от заготовок до упаковки. <b>Готово</b> — это Большой конвейер плюс Тест. Лампа позиции загорается, если там тихо или много брака. Позвать человека можно прямо из строки.</> },
  { icon: <AlarmClock size={40} />, title: 'Что требует внимания', text: <>Позиция подсвечивается <b>«тишина N мин»</b>, если люди на смене, а пиков нет больше 20 минут. Шлюз — отдельной карточкой: что именно принято.</> },
  { icon: <Search size={40} />, title: 'Путь изделия и ремонт', text: <>«Поиск изделия» по серийнику показывает путь: собрана → проверена → упакована, и что с браком. В «Отчёте о браке» — <b>очередь ремонта</b> по позиции.</> },
]

// Администратор: всё про подсчёт (как у сборщика) и всё про цех (как у мастера), затем настройки.
const admin: Step[] = [
  ...operator,
  ...master.slice(1),
  { icon: <UsersRound size={40} />, title: 'Команда и настройки', text: <>В «Команде»: люди и их роли, <b>позиции цеха</b> (что считается и куда уходит брак), <b>рабочий день</b> и время обеда. Счётчику позицию ставят в его настройках.</> },
  { icon: <Undo2 size={40} />, title: 'Правки', text: <>Ошибку старше 5 секунд исправляют через <b>правку подсчёта</b> — она попадает в историю с причиной.</> },
]

/** required — первый раз после обновления: пропустить нельзя, нужно дойти до конца. Из профиля — можно закрыть. */
export function Tour({ role, user, required, onClose }: { role: Role; user: string; required: boolean; onClose: () => void }) {
  const steps = role === 'viewer' ? master : role === 'admin' || role === 'master' ? admin : operator
  const [index, setIndex] = useState(0)
  const step = steps[index]
  const last = index === steps.length - 1
  const close = () => {
    try { localStorage.setItem(tourKey(user), new Date().toISOString()) } catch {}
    onClose()
  }
  return <Dialog title={step.title} onClose={required ? () => {} : close} locked={required}>
    <div className="tour">
      <div className="tour-art" aria-hidden="true">{step.icon}</div>
      <p>{step.text}</p>
      <div className="tour-dots" aria-label={`Шаг ${index + 1} из ${steps.length}`}>
        {steps.map((_, dot) => <span key={dot} className={dot === index ? 'current' : dot < index ? 'done' : ''} />)}
      </div>
      <div className="dialog-actions">
        {index > 0 ? <button className="secondary" onClick={() => setIndex(index - 1)}>Назад</button>
          : !required && <button className="secondary" onClick={close}>Закрыть</button>}
        <button className="primary" autoFocus onClick={() => last ? close() : setIndex(index + 1)}>{last ? 'Понятно, начинаем' : 'Дальше'}</button>
      </div>
    </div>
  </Dialog>
}
