import { useEffect, useRef, type ReactNode } from 'react'
import { Notice, useUI } from './UI'
export default function StatusMessage({
  message,
  tone = 'neutral',
  action,
}: {
  message?: string
  tone?: 'neutral' | 'success' | 'warning' | 'error'
  action?: ReactNode
}) {
  const ui = useUI()
  const last = useRef('')
  const variant =
    tone === 'neutral' ? 'info' : tone === 'error' ? 'danger' : tone === 'warning' ? 'warn' : 'success'
  useEffect(() => {
    if (message && message !== last.current && !action) ui.toast(message, variant)
    last.current = message || ''
  }, [message, variant, action])
  if (!message || !action) return null
  return (
    <Notice tone={variant} action={action}>
      {message}
    </Notice>
  )
}
