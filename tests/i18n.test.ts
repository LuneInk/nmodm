import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import i18n from '../src/renderer/src/i18n'
import WelcomePage from '../src/renderer/src/pages/WelcomePage'
import ConfigPage from '../src/renderer/src/pages/ConfigPage'
import Me3Page from '../src/renderer/src/pages/Me3Page'
import ModsPage from '../src/renderer/src/pages/ModsPage'
import MiscPage from '../src/renderer/src/pages/MiscPage'
import LanGamingPage from '../src/renderer/src/pages/LanGamingPage'
import VirtualLanPage from '../src/renderer/src/pages/VirtualLanPage'
import QuickLaunchPage from '../src/renderer/src/pages/QuickLaunchPage'
import ProfilesPage from '../src/renderer/src/pages/ProfilesPage'

describe('English interface', () => {
  const pages = {
    welcome: React.createElement(WelcomePage, { onCleanup: () => {}, statusMessage: '', onNavigate: () => {} }),
    config: React.createElement(ConfigPage, { gamePath: null, onSavePath: async () => true }),
    tools: React.createElement(Me3Page), mods: React.createElement(ModsPage), misc: React.createElement(MiscPage),
    lan: React.createElement(LanGamingPage), network: React.createElement(VirtualLanPage),
    launch: React.createElement(QuickLaunchPage),
    profiles: React.createElement(ProfilesPage, { gameId: 'elden-ring', onNavigate: () => {}, onBusyChange: () => {} }),
  }
  for (const [name, page] of Object.entries(pages)) {
    it(`${name} renders English controls without Chinese fallback`, async () => {
      await i18n.changeLanguage('en_US')
      const html = renderToStaticMarkup(page)
      expect(html.match(/[^<>]*[\u3400-\u9fff][^<>]*/g)).toBeNull()
    })
  }
  it('waits for a real Mods root before looking up localized display aliases', () => {
    const getItem = vi.fn((_key: string) => null)
    vi.stubGlobal('localStorage', { getItem })
    try {
      renderToStaticMarkup(pages.mods)
      expect(getItem).not.toHaveBeenCalledWith(expect.stringMatching(/^nmodm\.aliases\./))
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('fills save confirmation details in both languages', async () => {
    for (const language of ['en_US', 'zh_CN']) {
      await i18n.changeLanguage(language)
      const message = i18n.t('misc_page:convert_confirm', { file: 'character.sl2', steam_id: '76561198000000000' })
      expect(message).toContain('character.sl2')
      expect(message).toContain('76561198000000000')
      expect(message).not.toMatch(/\{[^}]+\}/)
      expect(i18n.t('misc_page:restore_confirm', { name: 'backup.cdbak' })).toContain('backup.cdbak')
    }
  })
  it('does not show literal error placeholders in English error prefixes', async () => {
    await i18n.changeLanguage('en_US')
    for (const key of ['restore_failed', 'delete_failed', 'convert_failed', 'download_failed', 'query_failed', 'switch_language_failed', 'open_solution_failed']) {
      expect(`${i18n.t(`misc_page:${key}`)}: fixture error`).not.toMatch(/\{[^}]+\}/)
    }
  })
  it('switches back to Chinese', async () => {
    await i18n.changeLanguage('zh_CN')
    expect(renderToStaticMarkup(pages.welcome)).toContain('一键清理')
  })
})
