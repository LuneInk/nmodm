import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { VaultCatalog, VaultPreview } from '../src/shared/vault'
import VaultPanel from '../src/renderer/src/components/vault/VaultPanel'
import { draft, families, installRequest, matches, reviewDecision } from '../src/renderer/src/components/vault/view'
import i18n from '../src/renderer/src/i18n'

const preview: VaultPreview = {
  source: 'C:/fictional/download.zip',
  name: 'Hero',
  revision: 'r1',
  version: '1.0',
  variant: 'Blue',
  variants: ['Blue', 'Red'],
  kind: 'mixed',
  files: 3,
  bytes: 4096,
  dlls: ['Hero/Bright.dll'],
  configs: [],
  references: [],
  replaces: true,
  merge: false,
  remembered: false,
}

describe('Version manager', () => {
  const previous = i18n.language
  afterEach(async () => {
    await i18n.changeLanguage(previous)
  })
  it('does not approve a guessed choice or send changed destinations without another preview', () => {
    const first = draft(preview)
    expect(installRequest(first)).toBeNull()
    expect(installRequest(draft(preview, first))).toBeNull()
    const edited = { ...first, version: '2', remember: true }
    const second = draft({ ...preview, variant: 'Red', revision: 'r2' }, edited, 'Red')
    expect(installRequest(second)).toEqual({
      action: 'install',
      source: preview.source,
      name: preview.name,
      revision: 'r2',
      version: '2',
      variant: 'Red',
      merge: false,
      remember: true,
    })
    expect(installRequest({ ...second, name: 'Other' })).toBeNull()
    expect(installRequest({ ...second, name: ' ' })).toBeNull()
    expect(installRequest(draft({ ...preview, remembered: true, profile: 'pack.me3' }))).toBeNull()
  })
  it('replays verified install rules but never transfers them to unrelated targets', () => {
    const saved = draft({ ...preview, merge: true, remembered: true })
    expect(installRequest(saved)).toMatchObject({ merge: true, remember: true, variant: 'Blue' })
    const next = draft({ ...preview, name: 'Hero 2', drift: true }, saved)
    expect(next.remember || next.merge || next.chosen).toBe(false)
  })
  it('only passes consent for the reviewed DLLs, never source paths or credentials on refresh', () => {
    const first = draft({
      ...preview, chosen: true, replaces: false, enableRevision: 'active-1', dllApproval: 'review-1',
    })
    const optIn = { ...first, enable: true, remember: true }
    const install = reviewDecision(first, false)
    expect(install).not.toBeNull()
    expect(install).not.toHaveProperty('enableRevision')
    expect(install).not.toHaveProperty('source')
    expect(reviewDecision(optIn, false)).toBeNull()
    expect(reviewDecision(optIn, true)).toMatchObject({ enableRevision: 'active-1', dllApproval: 'review-1' })
    expect(reviewDecision(optIn, true, { variant: 'Red' })).toEqual({
      revision: 'r1', name: 'Hero', version: '1.0', merge: false, remember: true, variant: 'Red',
    })
    const next = draft({ ...first.preview, revision: 'r2', dllApproval: 'review-2' }, optIn)
    expect(next.enable).toBeUndefined()
    expect(reviewDecision({ ...next, enable: true }, false)).toBeNull()
    expect(reviewDecision({ ...next, enable: true }, true)?.dllApproval).toBe('review-2')
    expect(reviewDecision({ ...first, name: 'Temple' }, true)).toBeNull()
  })
  it('keeps an ambiguous bundle installable but rejects stale automatic activation', () => {
    const edit = draft({
      ...preview,
      chosen: true,
      replaces: false,
      enableRevision: 'active-1',
      enableProfile: 'Test',
      dllApproval: 'old',
      conflictingRegulations: ['Easy/regulation.bin', 'Hard/regulation.bin'],
    })
    expect(reviewDecision(edit, false)).toMatchObject({ name: 'Hero', revision: 'r1' })
    expect(reviewDecision({ ...edit, enable: true }, true)).toBeNull()
  })
  it('protects replacements and referenced DLLs even without the activation checkbox', () => {
    for (const changes of [{ replaces: true }, { replaces: false, references: ['Hero'] }]) {
      const edit = draft({ ...preview, ...changes, chosen: true, dllApproval: 'token' })
      expect(reviewDecision(edit, false)).toBeNull()
      expect(reviewDecision(edit, true)?.dllApproval).toBe('token')
    }
  })
  it('keeps old backups and saved rules findable even when the active version was moved away', () => {
    const entry = { name: 'Hero', date: 1, kind: 'mixed', version: '2.0' }
    const data: VaultCatalog = {
      recovered: [],
      revision: 'r',
      installed: [entry],
      backups: [
        { ...entry, name: 'hero', version: '1.0', origin: '青蓝.zip', id: 'a', multipleRegulations: true },
        { ...entry, name: 'Other', variant: 'UI', id: 'b' },
      ],
      rules: [{ name: 'Lighting', variant: '', merge: false }],
    }
    const groups = families(data, true)
    expect(groups.map((row) => row.name)).toEqual(['Hero', 'Lighting', 'Other'])
    expect(groups[0].backups[0].id).toBe('a')
    expect(groups[0].backups[0].multipleRegulations).toBe(true)
    expect(matches(groups[0], ' 青蓝 ')).toBe(true)
    expect(matches(groups[2], ' ui ')).toBe(true)
    expect(matches(groups[1], 'unknown')).toBe(false)
  })
  it('renders both languages without invoking native operations during initial rendering', async () => {
    for (const lang of ['en_US', 'zh_CN']) {
      await i18n.changeLanguage(lang)
      const html = renderToStaticMarkup(
        React.createElement(VaultPanel, {
          request: async () => {
            throw Error('No native bridge during SSR')
          },
        }),
      )
      expect(html).not.toContain('<h1>')
      expect(html).toContain(lang === 'en_US' ? 'aria-label="Versions &amp; backups"' : 'aria-label="版本与备份"')
      expect(html).toContain(lang === 'en_US' ? 'Import file' : '导入文件')
      if (lang === 'en_US') expect(html).not.toMatch(/[\u3400-\u9fff]/)
    }
  })
})
