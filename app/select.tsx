'use client'

import { Children, isValidElement, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import { Dialog } from './dialog'

type Item = { value: string; label: string; disabled?: boolean; group?: string }

/** Текст пункта: <option> может содержать строки, числа и выражения. */
function text(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return text(node.props.children)
  return ''
}

/** Разбирает <option>/<optgroup> так же, как браузер: value по умолчанию — текст пункта. */
function collect(children: ReactNode, group?: string, out: Item[] = []) {
  Children.forEach(children, child => {
    if (!isValidElement(child)) return
    const element = child as ReactElement<{ value?: string | number; disabled?: boolean; label?: string; children?: ReactNode }>
    if (element.type === 'option') {
      const label = text(element.props.children)
      out.push({ value: element.props.value === undefined ? label : String(element.props.value), label, disabled: element.props.disabled, group })
    } else if (element.type === 'optgroup') collect(element.props.children, element.props.label, out)
    else collect(element.props.children, group, out)
  })
  return out
}

/**
 * Замена системного <select>: кнопка-поле и лист с вариантами в стиле «Пика».
 * Принимает те же <option>/<optgroup>, value/defaultValue, name и onChange({ target: { value } }),
 * так что формы с FormData работают как раньше.
 */
export function Select({ value, defaultValue, name, required, disabled, onChange, children, className, title, ...rest }: {
  value?: string | number; defaultValue?: string; name?: string; required?: boolean; disabled?: boolean
  onChange?: (event: { target: { value: string } }) => void; children: ReactNode; className?: string
  /** Заголовок листа; по умолчанию — текст подписи поля. */
  title?: string; 'aria-label'?: string
}) {
  const items = collect(children)
  const [own, setOwn] = useState(defaultValue ?? items.find(item => !item.disabled)?.value ?? '')
  const current = value === undefined ? own : String(value)
  const [open, setOpen] = useState<string>()
  const trigger = useRef<HTMLButtonElement>(null)
  const chosen = items.find(item => item.value === current)
  const placeholder = chosen?.value === '' && chosen.disabled

  function show() {
    // Заголовок листа — подпись поля (текст <label> без самой кнопки) или aria-label.
    const label = trigger.current?.closest('label')
    const caption = label ? [...label.childNodes].filter(node => !node.contains(trigger.current)).map(node => node.textContent ?? '').join(' ').trim() : ''
    setOpen(title ?? (caption || rest['aria-label'] || 'Выберите'))
  }
  function pick(next: string) {
    setOpen(undefined)
    if (value === undefined) setOwn(next)
    if (next !== current) onChange?.({ target: { value: next } })
    trigger.current?.focus()
  }

  const groups: { name?: string; items: Item[] }[] = []
  for (const item of items) {
    const last = groups.at(-1)
    if (last && last.name === item.group) last.items.push(item)
    else groups.push({ name: item.group, items: [item] })
  }

  return <>
    <button type="button" ref={trigger} className={'select-trigger' + (placeholder ? ' placeholder' : '') + (className ? ' ' + className : '')}
      data-value={current} aria-haspopup="dialog" aria-label={rest['aria-label']} disabled={disabled} onClick={show}>
      <span>{chosen?.label ?? ''}</span><ChevronDown size={18} aria-hidden />
    </button>
    {name && <input className="select-value" tabIndex={-1} aria-hidden name={name} value={current} required={required} onChange={() => {}}
      onInvalid={show} />}
    {/* За пределами <label>: касание заголовка листа не должно нажимать кнопку поля. */}
    {open && createPortal(<Dialog title={open} onClose={() => setOpen(undefined)}>
      <div className="select-sheet" role="listbox" aria-label={open}>
        {groups.map((group, index) => <div key={index} className="select-group" role="group" aria-label={group.name}>
          {group.name && <h3>{group.name}</h3>}
          <div className="select-options">{group.items.filter(item => !(item.disabled && item.value === '')).map(item => {
            const selected = item.value === current
            return <button type="button" role="option" aria-selected={selected} key={item.value} data-value={item.value}
              className={'select-option' + (selected ? ' current' : '')} disabled={item.disabled} onClick={() => pick(item.value)}>
              <span>{item.label}</span>{selected && <Check size={20} strokeWidth={3} aria-hidden />}
            </button>
          })}</div>
        </div>)}
      </div>
    </Dialog>, document.body)}
  </>
}
