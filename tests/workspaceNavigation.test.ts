import { describe, expect, it } from 'vitest'
import { GAME_DEFINITIONS, type GameId } from '../src/shared/games'
import {
  gameAliases,
  matchDestinations,
  navigationMode,
  navigationPosition,
  shortGameName,
  tabLimit,
  type SearchTarget,
} from '../src/renderer/src/utils/workspaceNavigation'
import { modLocation } from '../src/renderer/src/utils/modLocation'

const registry: SearchTarget[] = [
  { id: 'mods', name: 'Mod 管理', terms: 'conflicts 排序 资源包', aliases: ['Mod Manager'] },
  { id: 'vault', name: 'Mod 版本库', aliases: ['Mod versions'] },
  { id: 'tools', name: '工具箱', aliases: ['Tools'] },
  { id: 'custom-extra', name: 'Extra Realm', shortcut: shortGameName('custom-extra', 'Extra Realm') },
  {
    id: 'nightreign',
    name: '艾尔登法环 黑夜君临',
    shortcut: 'NR',
    aliases: gameAliases('nightreign', 'Elden Ring Nightreign', '艾尔登法环 黑夜君临'),
  },
  {
    id: 'elden-ring',
    name: '艾尔登法环',
    shortcut: 'ER',
    aliases: gameAliases('elden-ring', 'Elden Ring', '艾尔登法环'),
  },
]

describe('Workspace navigation', () => {
  const results = (query: string) => matchDestinations(registry, query).map((v) => v.id)
  it('restores the chosen navigation and treats missing or invalid preferences as top', () => {
    expect([null, '', 'other', 'top', 'left'].map(navigationPosition)).toEqual(['top', 'top', 'top', 'top', 'left'])
  })
  it('keeps the sidebar preference through compact windows without displacing the page', () => {
    const widths = [1487, 1080, 1079, 832, 1080]
    expect(widths.map((w) => navigationMode('left', w))).toEqual(['left', 'left', 'drawer', 'drawer', 'left'])
    expect(widths.every((w) => navigationMode('top', w) === 'top')).toBe(true)
  })
  it('keeps the tab count stable at each threshold', () => {
    expect([390, 539, 540, 739, 740, 832, 939, 940, 1199, 1200, 1600].map(tabLimit)).toEqual([
      0, 0, 1, 1, 2, 2, 2, 3, 3, 4, 4,
    ])
  })
  it('recognizes all five short names and limits custom initials to three Unicode code points', () => {
    expect(GAME_DEFINITIONS.map((game) => shortGameName(game.id, game.name))).toEqual(['ER', 'NR', 'SK', 'DS3', 'AC6'])
    const custom: GameId = 'custom-abc'
    expect(shortGameName(custom, '  风景独立版 ')).toBe('风景独')
    expect(shortGameName(custom, 'a  测试    demo edition')).toBe('A测D')
    expect(shortGameName(custom, '𠮷野家版')).toBe('𠮷野家')
    expect(shortGameName(custom, 'ßabc')).toBe('SSA')
    expect(gameAliases(custom, 'Test', 'Test')).toEqual(['Test'])
  })
  it.each(['ER', 'ＥＲ', 'Ｅ Ｒ', '法环', '老头环', '艾尔登法环', 'Elden Ring', 'ELDEN-RING', 'elden_ring'])(
    'prioritizes the base game when searching for %s',
    (word) => expect(results(word)).toEqual(['elden-ring']),
  )
  it('matches complete names in both locales and finds partial words in either order', () => {
    expect(results('mod manager')).toEqual(['mods'])
    expect(results('排序 MOD')).toEqual(['mods'])
    expect(results('versions mod')).toEqual(['vault'])
    expect(results('黑夜君临')).toEqual(['nightreign'])
    expect(results('艾尔登')).toEqual(['nightreign', 'elden-ring'])
    expect(results('不存在')).toEqual([])
    expect(matchDestinations(registry, '   ')).toBe(registry)
    const english = registry.map((e) => ({ ...e, name: e.aliases?.[0] ?? e.name, aliases: [e.name] }))
    expect(matchDestinations(english, '艾尔登法环').map((e) => e.id)).toEqual(['elden-ring'])
  })
  it('searches only the visible entries and does not reorder its input', () => {
    const visible = registry.filter((entry) => entry.id !== 'nightreign')
    const before = structuredClone(visible)
    expect(matchDestinations(visible, 'NR')).toEqual([])
    expect(visible).toEqual(before)
  })
  it('still finds a custom workspace by name, or its initials when the base game is hidden', () => {
    expect(results('Extra Realm')).toEqual(['custom-extra'])
    const visible = registry.filter((entry) => entry.id !== 'elden-ring')
    expect(matchDestinations(visible, 'ER').map((entry) => entry.id)).toEqual(['custom-extra'])
    const namedER = { id: 'custom-member', name: 'ER', shortcut: 'ER' }
    expect(matchDestinations([namedER, ...registry], 'ER').map((entry) => entry.id)).toEqual(['elden-ring'])
  })
})

describe('Inspector paths', () => {
  it('joins an internal source using the game directory separator', () => {
    expect(modLocation('D:\\Games\\Mods\\', 'armor/red', false)).toBe('D:\\Games\\Mods\\armor\\red')
    expect(modLocation('/path/mods/', 'a\\b.dll', false)).toBe('/path/mods/a/b.dll')
    expect(modLocation('\\\\host\\share\\Mods', 'a/file', false)).toBe('\\\\host\\share\\Mods\\a\\file')
  })
  it('never rewrites rooted or external locations', () => {
    for (const p of ['E:/separate/file.dll', 'F:\\files\\other', '\\\\box\\share\\A', '/var/mods']) {
      expect(modLocation('D:\\Mods', p, false)).toBe(p)
    }
    expect(modLocation('D:\\Mods', 'relative/file', true)).toBe('relative/file')
    expect(modLocation('', 'source', false)).toBe('source')
  })
})
