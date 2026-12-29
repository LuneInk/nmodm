import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { useDesktopLayout } from '../hooks/useDesktopLayout'
import { useTranslation } from 'react-i18next'
import { IconButton } from './UI'

const compactWidth = 930

// Measure the list area itself. A sidebar and a full-width top bar can share
// a window size while leaving very different amounts of space for the editor.
export function useModPane(initialDocked = true) {
  const [surface, setSurface] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(() => globalThis.innerWidth || 1320)
  const [docked, setDocked] = useState(initialDocked)
  const [drawer, setDrawer] = useState(false)
  const narrow = width <= compactWidth
  useDesktopLayout(() => {
    if (!surface) return
    const sync = () => setWidth(surface.clientWidth)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(surface)
    return () => observer.disconnect()
  }, [surface])
  // Enter compact mode with the list visible. A resize must not open a modal.
  useDesktopLayout(() => setDrawer(false), [narrow])
  return { narrow, width, setSurface, open: narrow ? drawer : docked, setOpen: narrow ? setDrawer : setDocked }
}

export function ModPane({ children, narrow, close }: { children: ReactNode; narrow: boolean; close: () => void }) {
  const { t } = useTranslation('desk')
  const restore = useRef<HTMLElement | null>(null)
  if (!narrow)
    return (
      <section aria-label={t('mod.details')} className="ui-panel ui-fill inventory-inspector">
        {children}
      </section>
    )
  return (
    <Dialog.Root
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="ui-shade mod-drawer-shade" />
        <Dialog.Content
          className="ui-panel ui-fill inventory-inspector mod-drawer"
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            restore.current = document.activeElement as HTMLElement | null
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const origin = restore.current
            const back =
              origin?.isConnected && origin !== document.body
                ? origin
                : document.querySelector<HTMLElement>('.mod-pane-trigger')
            back?.focus({ preventScroll: true })
          }}
        >
          <Dialog.Title className="sr-only">{t('mod.details')}</Dialog.Title>
          <IconButton className="mod-drawer-close" icon={X} label={t('close')} onClick={close} />
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
