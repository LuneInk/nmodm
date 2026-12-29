import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '../src/renderer/src/i18n'
import { nativeParams, nativeOptions, parseNightLords } from '../src/renderer/src/components/NightSettings'
import NightLaunchOptions from '../src/renderer/src/components/NightLaunchOptions'
import GamePresetsPage from '../src/renderer/src/pages/GamePresetsPage'
import MiscPage from '../src/renderer/src/pages/MiscPage'
import VirtualLanPage from '../src/renderer/src/pages/VirtualLanPage'

afterEach(() => vi.unstubAllGlobals())

describe('native desktop settings', () => {
  it('preserves Nighter duplicates, validates each ID and enforces the host list limit', () => {
    expect(parseNightLords(' 3，1, 1,6,0 ')).toEqual([3, 1, 1, 6, 0])
    expect(parseNightLords(' ')).toEqual([])
    expect(parseNightLords('0,'.repeat(4095) + '0')).toHaveLength(4096)
    for (const bad of ['-1', '7', '00', '1,,2', '1，', '0x1', '1.0', '0 2', '0,'.repeat(4096) + '0']) {
      expect(parseNightLords(bad)).toBeNull()
    }
  })

  it('orders flags deterministically, removes duplicates and drops unsupported values', () => {
    expect(nativeParams(['--diagnostics', '--unsupported', '--show-logos', '-d', '--no-boot-boost'])).toEqual([
      '--no-boot-boost',
      '--show-logos',
      '-d',
    ])
    expect(nativeOptions.map(([flag]) => flag)).toEqual(['--no-boot-boost', '--show-logos', '-d'])
    expect(nativeParams(['bad value', '', ' ', '-D'])).toEqual([])
  })

  for (const language of ['zh_CN', 'en_US']) {
    it('renders only supported native actions in ' + language, async () => {
      await i18n.changeLanguage(language)
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
      const options = renderToStaticMarkup(createElement(NightLaunchOptions, {}))
      const presets = renderToStaticMarkup(
        createElement(GamePresetsPage, {
          gameId: 'nightreign',
          onNavigate: () => {},
          onBusyChange: () => {},
        }),
      )
      const saves = renderToStaticMarkup(createElement(MiscPage))
      const rooms = renderToStaticMarkup(createElement(VirtualLanPage))
      for (const [flag] of nativeOptions) expect(options).toContain(flag)
      expect(options).toContain(i18n.t('desk:nav.flagsHint'))
      expect(i18n.t('desk:pre.nativeOverrideHint')).toContain('TOML')
      expect(options).not.toContain('nightreign.exe')
      expect(options.match(/role="switch"/g)).toHaveLength(3)
      expect(options).not.toContain('DLL')
      expect(presets).toContain('Nighter')
      expect(presets).toContain(i18n.t('quick_launch_page:params_btn'))
      expect(saves).toContain(i18n.t('misc_page:page_title').replaceAll('&', '&amp;'))
      expect(saves).not.toContain(i18n.t('desk:saves.convert'))
      for (const label of ['archives', 'records', 'seamless']) {
        expect(saves).toContain(i18n.t('desk:saves.' + label))
      }
      for (const key of ['title', 'check', 'apply', 'restore']) {
        const label = i18n.t('virtual_lan_page:system.' + key).replaceAll('&', '&amp;')
        expect(rooms).toContain(label)
        if (key === 'apply' || key === 'restore') {
          const button = rooms.slice(rooms.lastIndexOf('<button', rooms.indexOf(label)), rooms.indexOf(label))
          expect(button).toContain('disabled=""')
        }
      }
      expect(rooms).not.toContain(i18n.t('virtual_lan_page:optimization_tools'))
      expect(rooms).not.toContain(i18n.t('virtual_lan_page:restore_network'))
      if (language === 'en_US') {
        for (const html of [options, presets, saves, rooms]) {
          expect(html).not.toMatch(/[\u3400-\u9fff]/)
        }
      }
    })
  }
})
