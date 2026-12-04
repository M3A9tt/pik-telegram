'use client'

import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export function Dialog({ title, onClose, children, locked }: { title: string; onClose: () => void; children: ReactNode; locked?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    const viewport = window.visualViewport
    if (!viewport) return
    const fitViewport = () => {
      element.style.setProperty('--dialog-viewport', `${viewport.height}px`)
      const obscured = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
      element.style.setProperty('--dialog-keyboard-inset', `${obscured}px`)
    }
    fitViewport()
    viewport.addEventListener('resize', fitViewport)
    viewport.addEventListener('scroll', fitViewport)
    return () => {
      viewport.removeEventListener('resize', fitViewport)
      viewport.removeEventListener('scroll', fitViewport)
    }
  }, [])
  return <dialog ref={dialog} aria-label={title} className="dialog" onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="dialog-content"><div className="section-head"><h2>{title}</h2>{!locked && <button className="icon-button" aria-label="Закрыть" onClick={onClose}><X size={20} /></button>}</div>{children}</div>
  </dialog>
}
