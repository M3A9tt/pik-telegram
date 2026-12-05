'use client'

import { useState } from 'react'
import { api, message } from '../lib/client'
import type { ItemNote } from '../lib/types'
import { Dialog } from './dialog'

/** Замечание к годному изделию: не брак, счётчики не меняются. */
export function NoteDialog({ item, before, onClose, onSaved }: {
  item: string; before?: () => Promise<void>; onClose: () => void; onSaved: (notes: ItemNote[]) => void
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <Dialog title="Замечание к изделию" onClose={() => { if (!busy) onClose() }}>
    <form className="form" onSubmit={event => {
      event.preventDefault()
      if (!text.trim() || busy) return
      setBusy(true); setError('')
      void (async () => {
        try {
          await before?.()
          onSaved(await api<ItemNote[]>(`items/${item}/notes`, 'POST', { text: text.trim() }))
        } catch (problem) { setError(message(problem)) } finally { setBusy(false) }
      })()
    }}>
      <p className="edit-hint">Изделие остаётся годным, счётчики не меняются. Например: «пиксель с частично работающими цветами — допустимо».</p>
      <label>Замечание<textarea maxLength={300} rows={3} autoFocus value={text} onChange={event => setText(event.target.value)} /></label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy || !text.trim()}>{busy ? 'Сохраняем…' : 'Сохранить замечание'}</button>
    </form>
  </Dialog>
}
