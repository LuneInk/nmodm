import { useDeferredValue, useMemo, useState } from 'react'
import { ArrowRight, Box, ChevronLeft, ChevronRight, Cog, GitFork, Search } from 'lucide-react'
import type { DependencyNode, DiagnosticGraph } from '../../../../shared/diagnostics'
import { Badge, Button, EmptyState, IconButton, Segments } from '../UI'
import { adjacent, type Translate } from './helpers'

const pageSize = 50
type Neighbors = ReturnType<typeof adjacent>['before']
type KindFilter = DependencyNode['kind'] | 'all'
function NodeTitle({ node, t }: { node: DependencyNode; t: Translate }) {
  const Icon = node.kind === 'package' ? Box : Cog
  const status = {
    missing: t('未找到', 'Missing'),
    invalid: t('无效', 'Invalid'),
    cycle: t('循环', 'Cycle'),
    ok: '',
  }[node.status]
  return (
    <>
      <Icon size={15} />
      <span>{node.title}</span>
      {node.rank !== null && <small>#{node.rank}</small>}
      {status && <Badge tone={node.status === 'missing' ? 'warn' : 'danger'}>{status}</Badge>}
    </>
  )
}

function NeighborsList({
  entries,
  before,
  select,
  t,
}: {
  entries: Neighbors
  before: boolean
  select: (node: DependencyNode) => void
  t: Translate
}) {
  const [limit, setLimit] = useState(8)
  return (
    <div className="diag-peers">
      <h3>
        {before ? t('先加载', 'Earlier') : t('后加载', 'Later')} · {entries.length}
      </h3>
      {entries.slice(0, limit).map(({ node, optional }) => (
        <button
          type="button"
          key={node.key}
          className={'diag-node' + (optional ? ' optional' : '')}
          onClick={() => select(node)}
        >
          <NodeTitle node={node} t={t} />
          {optional && <small>{t('可选', 'Optional')}</small>}
        </button>
      ))}
      {entries.length === 0 && <p>{t('无约束', 'No rule')}</p>}
      {limit < entries.length && (
        <Button small onClick={() => setLimit((n) => n + 16)}>
          {t('显示更多', 'Show more')}
        </Button>
      )}
    </div>
  )
}

export function DependencyGraph({
  graph,
  t,
  opaque,
  externalPack,
  initialKind,
}: {
  graph: DiagnosticGraph
  t: Translate
  opaque: boolean
  externalPack?: boolean
  initialKind?: DependencyNode['kind']
}) {
  const [kind, setKind] = useState<KindFilter>(initialKind ?? 'all')
  const [query, setQuery] = useState('')
  const deferred = useDeferredValue(query)
  const [selected, setSelected] = useState(initialKind ? -1 : (graph.edges[0]?.from ?? 0))
  const [page, setPage] = useState(() => Math.floor(Math.max(0, selected) / pageSize))
  const list = useMemo(() => {
    const needle = deferred.trim().toLowerCase()
    return graph.nodes.filter(
      (n) => (kind === 'all' || n.kind === kind) && (!needle || n.title.toLowerCase().includes(needle)),
    )
  }, [graph.nodes, deferred, kind])
  const pages = Math.max(1, Math.ceil(list.length / pageSize))
  const current = Math.min(page, pages - 1)
  const visible = list.slice(current * pageSize, current * pageSize + pageSize)
  const highlighted = visible.find((n) => n.key === selected) ?? visible[0]
  const links = useMemo(() => adjacent(graph, highlighted?.key ?? -1), [graph, highlighted?.key])
  if (!graph.nodes.length)
    return (
      <EmptyState
        icon={GitFork}
        title={
          opaque
            ? t('外部整合包未提供加载清单', 'No resolved load list for this pack')
            : t('没有已启用的项目', 'No enabled items')
        }
        detail={
          externalPack || opaque
            ? t(
                '在 Mod 工作区底部检查整合包和引擎设置。',
                'Check the linked pack and engine settings at the bottom of the Mods workspace.',
              )
            : t('在 Mod 管理中启用并保存后重新检查。', 'Enable and save mods, then run checks again.')
        }
      />
    )
  const select = (n: DependencyNode) => {
    // Related nodes can belong to the other type. Restore the original graph order before paging.
    setKind('all')
    setQuery('')
    setSelected(n.key)
    setPage(Math.floor(n.key / pageSize))
  }
  return (
    <section className="diag-section">
      <h2>
        <GitFork size={17} />
        {t('加载关系', 'Load rules')} · {graph.edges.length}
      </h2>
      <p>
        {t(
          '选择节点追踪直接关联。箭头从先加载指向后加载，资源同名时后加载者覆盖。资源与 DLL 单独编号。',
          'Select an item to explore its direct links. Arrows point from earlier to later. Later assets override earlier ones. Packages and DLLs have separate ranks.',
        )}
      </p>
      <Segments<KindFilter>
        label={t('加载项类型', 'Item type')}
        value={kind}
        items={[
          { value: 'all', label: t('全部', 'All') },
          { value: 'package', label: t('资源包', 'Packages') },
          { value: 'native', label: 'DLL' },
        ]}
        onChange={(next) => {
          setKind(next)
          setPage(0)
          setSelected(-1)
        }}
      />
      <div className="diag-graph">
        <div className="diag-filter">
          <label>
            <Search size={15} />
            <input
              className="ui-input"
              value={query}
              placeholder={t('搜索已启用项', 'Find enabled items')}
              aria-label={t('搜索已启用项', 'Find enabled items')}
              onChange={(e) => {
                setQuery(e.target.value)
                setPage(0)
              }}
            />
          </label>
          <div className="diag-vertices">
            {visible.map((n) => (
              <button
                key={n.key}
                type="button"
                className="diag-node"
                data-kind={n.kind}
                aria-pressed={highlighted?.key === n.key}
                onClick={() => setSelected(n.key)}
              >
                <NodeTitle node={n} t={t} />
              </button>
            ))}
            {!list.length && <p>{t('无匹配项', 'No matches')}</p>}
          </div>
          {pages > 1 && (
            <div className="ui-actions">
              <IconButton
                small
                icon={ChevronLeft}
                label={t('上一页', 'Previous page')}
                disabled={!current}
                onClick={() => {
                  setPage(current - 1)
                  setSelected(list[(current - 1) * pageSize].key)
                }}
              />
              {current + 1} / {pages}
              <IconButton
                small
                icon={ChevronRight}
                label={t('下一页', 'Next page')}
                disabled={current + 1 >= pages}
                onClick={() => {
                  setPage(current + 1)
                  setSelected(list[(current + 1) * pageSize].key)
                }}
              />
            </div>
          )}
        </div>
        {highlighted && (
          <div className="diag-flow" key={highlighted.key}>
            <NeighborsList before entries={links.before} select={select} t={t} />
            <ArrowRight aria-hidden size={18} className={links.before.length ? '' : 'diag-muted'} />
            <div className="diag-current">
              <h3>{t('当前节点', 'Selected')}</h3>
              <div className="diag-node" aria-current="true">
                <NodeTitle node={highlighted} t={t} />
              </div>
            </div>
            <ArrowRight aria-hidden size={18} className={links.after.length ? '' : 'diag-muted'} />
            <NeighborsList before={false} entries={links.after} select={select} t={t} />
          </div>
        )}
      </div>
    </section>
  )
}
