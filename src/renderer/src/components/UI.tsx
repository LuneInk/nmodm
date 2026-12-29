import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import * as Dialog from '@radix-ui/react-dialog'
import * as Drop from '@radix-ui/react-dropdown-menu'
import * as Picker from '@radix-ui/react-select'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Inbox,
  Info,
  LoaderCircle,
  MoreHorizontal,
  X,
  type LucideIcon,
} from 'lucide-react'
import i18n from '../i18n'

export type Tone = 'normal' | 'info' | 'warn' | 'success' | 'danger'
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'subtle' | 'ghost' | 'danger'
  small?: boolean
  icon?: LucideIcon
  loading?: boolean
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'subtle', small, className = '', icon: Icon, children, loading, disabled, ...props },
  ref,
) {
  return (
    <button
      type="button"
      {...props}
      ref={ref}
      disabled={disabled || loading}
      className={['ui-button', variant, small ? 'small' : '', children ? '' : 'icon-only', className].join(' ')}
    >
      {loading ? <LoaderCircle size={16} className="spin" /> : Icon && <Icon size={small ? 15 : 16} />}
      {children}
    </button>
  )
})
export const IconButton = forwardRef<HTMLButtonElement, ButtonProps & { label: string }>(function IconButton(
  { label, ...props },
  ref,
) {
  return <Button ref={ref} variant="ghost" aria-label={label} title={label} {...props} />
})
export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation()
        onChange(!checked)
      }}
      className="ui-toggle"
    >
      <span />
    </button>
  )
}
export function Badge({ tone = 'normal', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={'ui-badge ' + tone} title={title}>
      {children}
    </span>
  )
}
export function Heading({ title, children, details }: { title: ReactNode; children?: ReactNode; details?: ReactNode }) {
  return (
    <header className="ui-heading">
      <h1>{title}</h1>
      {details}
      <div className="ui-actions ml-auto">{children}</div>
    </header>
  )
}
export function Notice({ tone = 'info', children, action }: { tone?: Tone; children: ReactNode; action?: ReactNode }) {
  const Icon = tone === 'danger' ? CircleAlert : tone === 'warn' ? AlertTriangle : tone === 'info' ? Info : CheckCircle2
  return (
    <div role={tone === 'danger' ? 'alert' : 'status'} className={'ui-notice ' + tone}>
      <Icon size={16} />
      <span>{children}</span>
      {action}
    </div>
  )
}
export function EmptyState({
  icon: Icon = Inbox,
  title,
  detail,
  children,
}: {
  icon?: LucideIcon
  title: ReactNode
  detail?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="ui-empty">
      <span>
        <Icon size={24} />
      </span>
      <strong>{title}</strong>
      {detail && <p>{detail}</p>}
      {children}
    </div>
  )
}
export function Busy() {
  const { t } = useTranslation('desk')
  return (
    <div className="ui-loading" role="status">
      <LoaderCircle size={17} className="spin" />
      {t('loading')}
    </div>
  )
}
interface Option<V extends string> {
  value: V
  label: string
  icon?: LucideIcon
  prefix?: ReactNode
  disabled?: boolean
}
export function Segments<V extends string>({
  tabs = false,
  items,
  value,
  onChange,
  label,
  disabled,
}: {
  items: Option<V>[]
  value: V
  onChange: (v: V) => void
  label: string
  tabs?: boolean
  disabled?: boolean
}) {
  return (
    <div
      className={tabs ? 'ui-segments ui-tabs' : 'ui-segments'}
      role="group"
      aria-label={label}
      onKeyDown={(event) => {
        if (
          !tabs ||
          !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey
        )
          return
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
        const i = buttons.indexOf(event.target as HTMLButtonElement)
        if (i < 0) return
        event.preventDefault()
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? buttons.length - 1
              : (i + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length
        buttons[next].focus()
      }}
    >
      {items.map(({ value: id, label: text, icon: Icon, disabled: off }) => (
        <button
          type="button"
          key={id}
          aria-pressed={id === value}
          disabled={disabled || off}
          onClick={() => onChange(id)}
        >
          {Icon && <Icon size={15} />}
          {text}
        </button>
      ))}
    </div>
  )
}

export interface SelectDisclosure {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
}

export function Select<V extends string>({
  items,
  value,
  onChange,
  disclosure,
  label,
  disabled,
  className = '',
  trigger,
  align = 'start',
  placeholder,
}: {
  items: Option<V>[]
  value: V
  onChange: (v: V) => void
  disclosure?: SelectDisclosure
  label: string
  disabled?: boolean
  className?: string
  trigger?: ReactNode
  align?: 'start' | 'end'
  placeholder?: string
}) {
  const current = items.find((item) => item.value === value)
  return (
    <Picker.Root
      open={disclosure?.open}
      onOpenChange={disclosure?.onOpenChange}
      value={current ? 'v' + value : ''}
      onValueChange={(v) => onChange(v.slice(1) as V)}
      disabled={disabled}
    >
      <Picker.Trigger className={'ui-select ' + className} aria-label={label} title={current?.label || label}>
        {trigger || (
          <>
            {current?.prefix}
            <span className="truncate flex-1">{current?.label || placeholder || label}</span>
            <ChevronDown size={15} />
          </>
        )}
      </Picker.Trigger>
      <Picker.Portal>
        <Picker.Content
          onCloseAutoFocus={disclosure?.onCloseAutoFocus}
          className="ui-popup ui-choices"
          position="popper"
          sideOffset={6}
          align={align}
          collisionPadding={10}
        >
          <Picker.Viewport>
            {items.map(({ value: v, label: text, disabled: off, icon: Icon, prefix }) => (
              <Picker.Item
                className="ui-option"
                key={v}
                value={'v' + v}
                textValue={text}
                disabled={disabled || off}
                title={text}
              >
                {prefix}
                {Icon && <Icon size={16} />}
                <Picker.ItemText>{text}</Picker.ItemText>
                <Picker.ItemIndicator className="ml-auto text-blue">
                  <Check size={16} />
                </Picker.ItemIndicator>
              </Picker.Item>
            ))}
          </Picker.Viewport>
        </Picker.Content>
      </Picker.Portal>
    </Picker.Root>
  )
}
export type Action = {
  label: string
  run: () => unknown
  icon?: LucideIcon
  danger?: boolean
  disabled?: boolean
  divider?: boolean
  group?: string
}
function MenuEntries({ items }: { items: Action[] }) {
  return (
    <>
      {items.flatMap(({ label: text, run, icon: Icon, danger, disabled: off, divider, group }, index) => [
        ...(divider ? [<Drop.Separator key={'s' + index} className="ui-divider" />] : []),
        ...(group
          ? [
              <Drop.Label key={'g' + index} className="tools-label">
                {group}
              </Drop.Label>,
            ]
          : []),
        <Drop.Item
          key={index}
          className={'ui-option ' + (danger ? 'danger' : '')}
          disabled={off}
          onSelect={() => {
            void run()
          }}
        >
          {Icon && <Icon size={16} />}
          {text}
        </Drop.Item>,
      ])}
    </>
  )
}

export type ContextOrigin = { x: number; y: number; returnTo: HTMLElement }
export function RowMenu({ at, items, close }: { at: ContextOrigin; items: Action[]; close: () => void }) {
  return (
    <Drop.Root
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <Drop.Trigger asChild>
        <span aria-hidden tabIndex={-1} style={{ position: 'fixed', top: at.y, left: at.x, pointerEvents: 'none' }} />
      </Drop.Trigger>
      <Drop.Portal>
        <Drop.Content
          className="ui-popup item-menu"
          align="start"
          collisionPadding={8}
          loop
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (at.returnTo.isConnected && !document.querySelector('[role="dialog"],[role="alertdialog"]'))
              at.returnTo.focus({ preventScroll: true })
          }}
        >
          <MenuEntries items={items} />
        </Drop.Content>
      </Drop.Portal>
    </Drop.Root>
  )
}

export function Menu({
  items,
  children,
  label,
  disabled,
  icon = MoreHorizontal,
  align = 'end',
  className = '',
}: {
  items: Action[]
  children?: ReactNode
  label?: string
  disabled?: boolean
  icon?: LucideIcon
  align?: 'start' | 'end'
  className?: string
}) {
  const { t } = useTranslation('desk')
  return (
    <Drop.Root modal={false}>
      <Drop.Trigger asChild>
        <Button
          variant={children ? 'subtle' : 'ghost'}
          disabled={disabled}
          icon={icon}
          aria-label={label || t('more')}
          title={label || t('more')}
          className={className}
        >
          {children}
        </Button>
      </Drop.Trigger>
      <Drop.Portal>
        <Drop.Content className="ui-popup" align={align} sideOffset={5} collisionPadding={10}>
          <MenuEntries items={items} />
        </Drop.Content>
      </Drop.Portal>
    </Drop.Root>
  )
}

interface ModalProps {
  title: ReactNode
  open: boolean
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  description?: string
  wide?: boolean
  locked?: boolean
  className?: string
  layer?: 'task' | 'confirm'
  returnFocus?: () => HTMLElement | null
}
export function Modal({
  title,
  open,
  onClose,
  children,
  footer,
  description,
  wide,
  locked,
  layer,
  returnFocus,
  className = '',
}: ModalProps) {
  const { t } = useTranslation('desk')
  const previous = useRef<HTMLElement | null>(null)
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(shown) => {
        if (!shown && !locked) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="ui-shade" data-layer={layer} />
        <Dialog.Content
          data-layer={layer}
          className={'ui-modal ' + (wide ? 'wide ' : '') + className}
          onOpenAutoFocus={() => {
            previous.current = document.activeElement as HTMLElement
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            const active = document.activeElement
            if (active instanceof HTMLElement && active.closest('main') && active.matches('input,textarea')) return
            const target = returnFocus?.() || previous.current
            if (target?.isConnected) target.focus({ preventScroll: true })
          }}
          onPointerDownOutside={(event) => {
            if (locked) event.preventDefault()
          }}
          onEscapeKeyDown={(event) => {
            if (locked) event.preventDefault()
          }}
          aria-describedby={undefined}
        >
          <div className="ui-modal-head">
            <Dialog.Title>{title}</Dialog.Title>
            <IconButton label={t('close')} icon={X} disabled={locked} onClick={onClose} />
          </div>
          <div className="ui-modal-scroll">
            {description && <p className="ui-description">{description}</p>}
            {children}
          </div>
          {footer && <div className="ui-modal-actions">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export function readableError(e: unknown) {
  const raw = (e instanceof Error ? e.message : String(e || '')).replace(/^Error: /, '')
  const parts = raw.split(' / ')
  if (parts.length === 2 && /[\u3400-\u9fff]/.test(raw))
    return parts.find((p) => /[\u3400-\u9fff]/.test(p) === !i18n.language.startsWith('en')) || raw
  return raw || i18n.t('desk:failed')
}
export type Question = {
  title: string
  detail?: string
  confirm?: string
  danger?: boolean
  initial?: string
  field?: string
  limit?: number
  allowEmpty?: boolean
}
type Answer = (value: string | null) => void
interface UIContextValue {
  toast: (message: string, tone?: Tone) => void
  ask: (options: Question) => Promise<boolean>
  prompt: (options: Question) => Promise<string | null>
  fail: (e: unknown) => void
}
const UIContext = createContext<UIContextValue>({
  toast: () => {},
  ask: async () => false,
  prompt: async () => null,
  fail: () => {},
})
export const useUI = () => useContext(UIContext)
type Notification = { id: number; message: string; tone: Tone }
function Toast({ item, dismiss }: { item: Notification; dismiss: (id: number) => void }) {
  const { t } = useTranslation('desk')
  const [reading, setReading] = useState(false)
  const { tone, message, id } = item
  const callback = useRef(dismiss)
  callback.current = dismiss
  useEffect(() => {
    if (reading) return
    const timer = window.setTimeout(
      () => callback.current(id),
      tone === 'danger' ? 10000 : tone === 'success' ? 3300 : 5200,
    )
    return () => window.clearTimeout(timer)
  }, [id, tone, reading])
  const Icon = tone === 'danger' ? CircleAlert : tone === 'warn' ? AlertTriangle : tone === 'info' ? Info : CheckCircle2
  return (
    <div
      className={'ui-toast ' + tone}
      role={tone === 'danger' ? 'alert' : 'status'}
      onMouseEnter={() => setReading(true)}
      onMouseLeave={() => setReading(false)}
      onFocus={() => setReading(true)}
      onBlur={() => setReading(false)}
    >
      <Icon size={16} />
      <span tabIndex={message.length > 120 ? 0 : undefined}>{message}</span>
      <IconButton label={t('dismiss')} icon={X} small onClick={() => dismiss(id)} />
    </div>
  )
}
let sequence = 0
export function UIProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation('desk')
  const [notes, setNotes] = useState<Notification[]>([])
  const [requests, setRequests] = useState<Array<{ id: number; options: Question; answer: Answer }>>([])
  const request = requests[0],
    q = request?.options
  const toast = (message: string, tone: Tone = 'success') => {
    if (!message) return
    const id = ++sequence
    setNotes((current) => {
      const next = { id, message, tone }
      const error = current.find((item) => item.tone === 'danger')
      // A new action can still fail while the last error is visible. In that
      // case show both, without stacking progress or success notifications.
      if (error && tone === 'warn') return [error, next]
      if (error && tone !== 'danger') return current
      return [next]
    })
  }
  const dismiss = (id: number) => setNotes((rows) => rows.filter((row) => row.id !== id))
  const prompt = (options: Question) =>
    new Promise<string | null>((answer) => setRequests((rows) => [...rows, { id: ++sequence, options, answer }]))
  const finish = (value: string | null) => {
    request?.answer(value)
    setRequests((rows) => rows.slice(1))
  }
  const input = useRef<HTMLInputElement>(null)
  const formId = useId()
  useEffect(() => {
    if (!q?.field) return
    const timer = window.requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.select()
    })
    return () => cancelAnimationFrame(timer)
  }, [q])
  return (
    <UIContext.Provider
      value={{
        toast,
        prompt,
        ask: async (options) => (await prompt(options)) !== null,
        fail: (e) => toast(readableError(e), 'danger'),
      }}
    >
      {children}
      <div className="ui-toasts" aria-live="polite">
        {notes.map((item) => (
          <Toast key={item.id} item={item} dismiss={dismiss} />
        ))}
      </div>
      <Modal
        layer="confirm"
        title={q?.title}
        open={!!q}
        onClose={() => finish(null)}
        footer={
          <>
            <Button onClick={() => finish(null)}>{t('cancel')}</Button>
            <Button form={formId} type="submit" variant={q?.danger ? 'danger' : 'primary'}>
              {q?.confirm || t('submit')}
            </Button>
          </>
        }
      >
        <form
          key={request?.id}
          id={formId}
          className="ui-stack"
          onSubmit={(e) => {
            e.preventDefault()
            const value = input.current?.value || ''
            if (q?.field && !q.allowEmpty && !value.trim()) {
              input.current?.focus()
              return
            }
            finish(value)
          }}
        >
          {q?.detail && <p className="ui-description">{q.detail}</p>}
          {q?.field && (
            <label className="ui-field">
              {q.field}
              <input
                ref={input}
                defaultValue={q.initial || ''}
                required={!q.allowEmpty}
                maxLength={q.limit || 80}
                className="ui-input"
              />
            </label>
          )}
        </form>
      </Modal>
    </UIContext.Provider>
  )
}
