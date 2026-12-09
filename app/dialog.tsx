'use client'

import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useBack } from '../lib/back'

export function Dialog({ title, onClose, children, locked }: { title: string; onClose: () => void; children: ReactNode; locked?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  function close() {
    if (locked) return
    if (dialog.current?.open) dialog.current.close()
    onClose()
  }
  // Окно поверх экрана: «Назад» сначала закрывает его (если оно сейчас не заблокировано).
  useBack(close, 3)

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()

    const viewport = window.visualViewport
    const fitViewport = () => {
      if (!viewport) return
      element.style.setProperty('--dialog-viewport', `${viewport.height}px`)
      const obscured = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
      element.style.setProperty('--dialog-keyboard-inset', `${obscured}px`)
    }
    fitViewport()
    viewport?.addEventListener('resize', fitViewport)
    viewport?.addEventListener('scroll', fitViewport)
    return () => {
      if (element.open) element.close()
      viewport?.removeEventListener('resize', fitViewport)
      viewport?.removeEventListener('scroll', fitViewport)
    }
  }, [])

  return <dialog ref={dialog} aria-label={title} className="dialog" onCancel={event => {
    event.preventDefault()
    close()
  }} onClick={event => { if (event.target === event.currentTarget) close() }}>
    <div className="dialog-content"><div className="section-head"><h2>{title}</h2>{!locked &&
      <button type="button" className="icon-button" aria-label="Закрыть" onClick={close}><X size={20} /></button>}
    </div>{children}</div>
  </dialog>
}
