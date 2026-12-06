import type { Metadata } from 'next'

// Страница по секретной ссылке: не индексируется и не передаёт адрес дальше по ссылкам.
export const metadata: Metadata = {
  title: 'Пик: почасовая выработка',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default function BoardLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return children
}
