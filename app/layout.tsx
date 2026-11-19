import type { Metadata, Viewport } from 'next'
import './style.css'

export const metadata: Metadata = { title: 'Пик', description: 'Учёт штук, партий и брака в Telegram' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#10182A', viewportFit: 'cover' }

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="ru"><body>
    {children}
  </body></html>
}
