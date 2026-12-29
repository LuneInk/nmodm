import * as path from 'node:path'
import type { ModNative, ModPackage } from './modManager'

export type Dependency = { id: string; optional?: boolean }
export type OrderedMod = ModPackage | ModNative
const idOf = (item: OrderedMod) => ('source' in item ? item.id : path.basename(item.path)).toLowerCase()

/** Stable topological order. Profile order breaks ties between unconstrained entries. */
export function orderedMods<T extends OrderedMod>(items: T[]): T[] {
  const enabled = items.filter((item) => item.enabled)
  const byId = new Map<string, number>()
  const edges = enabled.map(() => new Set<number>())
  const incoming = enabled.map(() => 0)
  enabled.forEach((item, index) => {
    const id = idOf(item)
    if (byId.has(id)) throw Error('Duplicate enabled Mod or DLL / 已启用同名 Mod 或 DLL: ' + id)
    byId.set(id, index)
  })
  const link = (before: number | undefined, after: number | undefined) => {
    if (before === undefined || after === undefined || edges[before].has(after)) return
    edges[before].add(after)
    incoming[after]++
  }
  enabled.forEach((item, index) => {
    for (const dep of item.loadAfter || []) link(byId.get(dep.id.toLowerCase()), index)
    for (const dep of item.loadBefore || []) link(index, byId.get(dep.id.toLowerCase()))
  })
  const ready: number[] = []
  const enqueue = (index: number) => {
    let start = 0,
      end = ready.length
    while (start < end) {
      const mid = (start + end) >> 1
      if (ready[mid] > index) start = mid + 1
      else end = mid
    }
    ready.splice(start, 0, index)
  }
  for (let i = enabled.length - 1; i >= 0; i--) if (!incoming[i]) ready.push(i)
  const order: T[] = []
  while (ready.length) {
    const next = ready.pop()!
    order.push(enabled[next])
    for (const index of edges[next]) if (!--incoming[index]) enqueue(index)
  }
  if (order.length !== enabled.length)
    throw Error(
      'Circular loading rules / 循环加载依赖: ' +
        enabled
          .filter((_, i) => incoming[i])
          .map(idOf)
          .slice(0, 6)
          .join(', ')
    )
  return order
}
