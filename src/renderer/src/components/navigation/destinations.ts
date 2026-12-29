import {
  ArchiveRestore,
  Boxes,
  Download,
  LayoutGrid,
  LayoutDashboard,
  LibraryBig,
  ListMusic,
  Network,
  Save,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  UsersRound,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { nativeDesktop } from '../../platform'
import type { GameId } from '../../../../shared/games'
import type { SearchTarget } from '../../utils/workspaceNavigation'

export interface Destination extends SearchTarget {
  icon: LucideIcon
  jumpOnly?: boolean
  count?: number
  game?: GameId
}
export type DestinationGroup = { title: string; items: Destination[] }
export function useDestinations(legacy: boolean, downloads: number): DestinationGroup[] {
  const { t, i18n } = useTranslation('desk')
  const other = i18n.getFixedT(i18n.language.startsWith('en') ? 'zh_CN' : 'en_US', 'desk')
  const item = (id: string, key: string, icon: LucideIcon, more = ''): Destination => ({
    id,
    icon,
    name: t(key),
    aliases: [other(key)],
    terms: more,
  })
  return [
    {
      title: t('sidebar:group_play'),
      items: [
        item(
          'mods',
          'mods',
          Boxes,
          'mods manager install 安装 安装与下载 冲突 conflicts 排序 order launch home 启动台 启动 dashboard',
        ),
        item('profiles', 'plans', LibraryBig, 'profile 配置方案 方案与预设 Profiles & presets'),
        ...(nativeDesktop
          ? []
          : [{ ...item('library', 'library', Download, 'downloads 下载 备份 资源与备份'), count: downloads }]),
      ],
    },
    ...(legacy
      ? [
          {
            title: t('sidebar:group_game_tools'),
            items: [
              ...(!nativeDesktop ? [item('config', 'sidebar:nav_config', SlidersHorizontal, '游戏配置 参数')] : []),
              ...(!nativeDesktop ? [item('lan', 'sidebar:nav_lan', UsersRound)] : []),
              item('vlan', 'sidebar:nav_vlan', Network, 'lan multiplayer easytier 联机'),
              item(
                'misc',
                nativeDesktop ? 'saveAndRecords' : 'sidebar:nav_misc',
                Save,
                'backup saves restore records controller seamless 存档 备份 恢复 战绩 无缝 手柄',
              ),
            ],
          },
        ]
      : []),
    {
      title: t('sidebar:group_shared'),
      items: [
        item('games', 'games', LayoutGrid, 'games 游戏'),
        item('settings', 'settings', Settings, 'settings 偏好 设置'),
      ],
    },
    {
      title: t('nav.shortcuts'),
      items: [
        item(
          'game-setup',
          'mod.gameSetup',
          SlidersHorizontal,
          legacy && nativeDesktop
            ? '位置 文件夹 路径 绑定整合包 launch options 游戏启动 参数 黑夜君临设置 游戏配置 夜临设置 倍率 scaling nrsc me3.toml'
            : '位置 路径 pack launch options 游戏启动 参数 me3.toml',
        ),
        item('quicklaunch', 'presets', ListMusic, 'presets 预设 单次启动'),
        ...(nativeDesktop
          ? [
              item(
                'vault',
                'nav.history',
                ArchiveRestore,
                'Mod 版本库 Mod versions rollback 回退 版本 备份 资源与备份 Resources',
              ),
            ]
          : []),
        { ...item('downloads', 'lib.downloads', Download, 'downloads 下载监控 收件箱'), count: downloads },
        { ...item('nexus', 'library', Boxes), name: 'Nexus Mods', aliases: ['Nexus'] },
        item('community', 'lib.community', LibraryBig, 'community 社区方案'),
        item('me3', 'nav.components', Wrench, 'tools toolbox 工具箱 me3 yafsml easytier 管理引擎'),
        item('updates', 'nav.updates', Download, '版本与更新 检查更新 updates'),
        ...(nativeDesktop
          ? [item('diagnostics', 'preflight', ShieldCheck, 'diagnostics 预检 依赖 dependency 排障 bisect 旧加载器')]
          : []),
        item('help', 'guide.tab', LayoutDashboard, 'help faq 帮助 关于'),
      ].map((entry) => ({ ...entry, jumpOnly: true })),
    },
  ]
}
