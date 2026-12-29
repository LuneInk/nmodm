import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Image as ImageIcon, ImagePlus, RefreshCw, RotateCcw } from 'lucide-react'
import type { GameCover } from '../../../shared/gameApi'
import type { BuiltinGameId, GameId } from '../../../shared/games'
import { invoke } from '../hooks/useManager'
import GameLandscape from './GameLandscape'
import { Button, Modal } from './UI'

// Keep the last banner while navigating between pages of the same game. Never
// render a previous game's image if an older read finishes out of order.
let last: { id: GameId; cover: GameCover } | undefined

// The rail and game manager share a bounded cache. A picture change must
// invalidate mounted rows as well as rows opened later.
const thumbnails = new Map<GameId, { image: string; expires: number }>()
export function invalidateThumbnail(id?: GameId) {
  if (id) thumbnails.delete(id)
  else {
    thumbnails.clear()
    last = undefined
  }
  window.dispatchEvent(new CustomEvent('nmodm-cover-change', { detail: id }))
}
function cachedThumbnail(id: GameId) {
  const row = thumbnails.get(id)
  return row && row.expires > Date.now() ? row.image : undefined
}

export function CoverEditor({
  id,
  base,
  name,
  busy,
  change,
}: {
  id: GameId
  base: BuiltinGameId
  name: string
  busy: boolean
  change: (action: 'choose' | 'reset') => Promise<boolean | undefined>
}) {
  const { t } = useTranslation('desk')
  const [open, show] = useState(false)
  const [request, reload] = useState({ action: 'read' })
  const initial = useRef(last?.id === id ? last.cover : null).current
  const [cover, setCover] = useState<GameCover | null>(initial)
  const art = useRef<HTMLDivElement>(null)
  const [aspect, setAspect] = useState(3.1)
  useLayoutEffect(() => {
    const frame = art.current
    if (!open || !frame) return
    const measure = () => setAspect(frame.clientWidth / Math.max(1, frame.clientHeight))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [open])
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let alive = true
    setLoading(true)
    void invoke<GameCover | null>(id, 'game:cover', request.action)
      .catch(() => null)
      .then((result) => {
        if (!alive) return
        if (request.action === 'retry') invalidateThumbnail(id)
        last = result ? { id, cover: result } : undefined
        setCover(result)
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [id, request])
  const update = async (action: 'choose' | 'reset') => {
    if (await change(action)) {
      last = undefined
      invalidateThumbnail(id)
      show(false)
      reload({ action: 'read' })
    }
  }
  const source = cover?.source ?? (loading ? 'loading' : 'offline')
  return (
    <>
      <div ref={art} className="cover-preview cover-visual" data-game={base} data-source={source} aria-hidden>
        {cover ? (
          <img
            data-warm={cover.image === initial?.image || undefined}
            data-loaded={cover.image === initial?.image || undefined}
            src={cover.image}
            alt=""
            decoding="async"
            draggable={false}
            onLoad={(e) => {
              e.currentTarget.dataset.loaded = 'true'
            }}
            onError={() => {
              last = undefined
              setCover(null)
            }}
          />
        ) : loading ? (
          <ImageIcon size={28} />
        ) : (
          <GameLandscape game={base} />
        )}
      </div>
      <div className="ui-option-line">
        <span className="truncate" title={name}>
          {name}
        </span>
        <Button
          className="cover-trigger"
          icon={ImageIcon}
          aria-label={t('cover.title')}
          title={t('cover.title')}
          disabled={busy}
          small
          onClick={() => show(true)}
        >
          {t('cover.title')}
        </Button>
      </div>
      <Modal
        open={open}
        onClose={() => show(false)}
        locked={busy}
        title={t('cover.title') + ' · ' + name}
        className="cover-dialog"
        footer={
          <>
            {cover?.source === 'custom' && (
              <Button icon={RotateCcw} disabled={busy} onClick={() => void update('reset')}>
                {t('cover.restore')}
              </Button>
            )}
            {cover?.source !== 'custom' && (
              <Button icon={RefreshCw} loading={loading} disabled={busy} onClick={() => reload({ action: 'retry' })}>
                {t('cover.refresh')}
              </Button>
            )}
            <Button variant="primary" icon={ImagePlus} disabled={busy} onClick={() => void update('choose')}>
              {t('cover.choose')}
            </Button>
          </>
        }
      >
        <div className="cover-preview" style={{ aspectRatio: aspect }} data-game={base}>
          {cover ? (
            <div className="cover-visual" data-source={source}>
              <img src={cover.image} data-warm data-loaded alt="" draggable={false} />
            </div>
          ) : loading ? (
            <ImageIcon size={28} />
          ) : (
            <GameLandscape game={base} />
          )}
        </div>
        <p role="status">{t('cover.' + source)}</p>
        <p className="ui-muted">{t('cover.hint')}</p>
      </Modal>
    </>
  )
}

// Only request images for visible rows, including in long custom registries.
export function CoverThumbnail({ id, active }: { id: GameId; active: GameId }) {
  const ref = useRef<HTMLSpanElement>(null)
  const warm = useRef(cachedThumbnail(id)).current
  const [src, show] = useState(warm)
  const [revision, next] = useState(0)
  useEffect(() => {
    function invalidate(event: Event) {
      const target = (event as CustomEvent).detail
      if (!target || target === id) {
        show(undefined)
        next((n) => n + 1)
      }
    }
    window.addEventListener('nmodm-cover-change', invalidate)
    return () => window.removeEventListener('nmodm-cover-change', invalidate)
  }, [id])
  useEffect(() => {
    let alive = true
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting) || !alive) return
      observer.disconnect()
      const cached = cachedThumbnail(id)
      if (cached) {
        show(cached)
        return
      }
      show(undefined)
      void invoke<GameCover | null>(active, 'game:cover', 'thumbnail', id)
        .then((result) => {
          if (!alive || !result) return
          if (result.image.startsWith('data:image/')) {
            if (thumbnails.size >= 32) thumbnails.delete(thumbnails.keys().next().value!)
            thumbnails.set(id, { image: result.image, expires: Date.now() + 60_000 })
          }
          show(result.image)
        })
        .catch(() => {
          /* keep the game's vector mark */
        })
    })
    if (ref.current) observer.observe(ref.current)
    return () => {
      alive = false
      observer.disconnect()
    }
  }, [id, active, revision])
  return (
    <span className="cover-thumbnail" ref={ref}>
      {src && (
        <img
          src={src}
          data-loaded={warm === src || undefined}
          alt=""
          draggable={false}
          onLoad={(e) => {
            e.currentTarget.dataset.loaded = 'true'
          }}
          onError={() => {
            thumbnails.delete(id)
            show(undefined)
          }}
        />
      )}
    </span>
  )
}
