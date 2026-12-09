'use client'

import { useEffect, useRef } from 'react'
import { ArrowLeft } from 'lucide-react'
import { canGoBack, goBack } from '../lib/back'

// Свайп вправо от левого края — как «Назад» на iPhone. Начало только у самого края, чтобы не мешать
// прокрутке и горизонтальным спискам; стрелка едет за пальцем и показывает, что сейчас будет.
const edge = 28
const distance = 80

export function BackSwipe() {
  const arrow = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let start: { x: number; y: number } | undefined
    let dragging = false
    let shift = 0
    const show = (value: number) => {
      const element = arrow.current
      if (!element) return
      const progress = Math.min(value / distance, 1)
      element.style.transform = `translateX(${Math.round(progress * 64) - 56}px)`
      element.style.opacity = String(progress)
      element.classList.toggle('back-swipe-ready', progress >= 1)
    }
    const reset = () => { start = undefined; dragging = false; shift = 0; show(0) }
    const down = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (event.touches.length !== 1 || touch.clientX > edge || !canGoBack()) return reset()
      start = { x: touch.clientX, y: touch.clientY }
    }
    const move = (event: TouchEvent) => {
      if (!start) return
      const touch = event.touches[0]
      const dx = touch.clientX - start.x, dy = touch.clientY - start.y
      if (!dragging) {
        if (Math.abs(dy) > 12 && Math.abs(dy) > dx) return reset()
        if (dx < 10 || dx < Math.abs(dy)) return
        dragging = true
      }
      event.preventDefault()
      shift = dx
      show(dx)
    }
    const up = () => {
      if (dragging && shift >= distance) {
        window.Telegram?.WebApp?.HapticFeedback?.impactOccurred('light')
        goBack()
      }
      reset()
    }
    document.addEventListener('touchstart', down, { passive: true })
    document.addEventListener('touchmove', move, { passive: false })
    document.addEventListener('touchend', up)
    document.addEventListener('touchcancel', reset)
    return () => {
      document.removeEventListener('touchstart', down)
      document.removeEventListener('touchmove', move)
      document.removeEventListener('touchend', up)
      document.removeEventListener('touchcancel', reset)
    }
  }, [])
  return <div ref={arrow} className="back-swipe" aria-hidden><ArrowLeft size={22} /></div>
}
