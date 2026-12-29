import { ArrowUpRight, Box, CheckCircle2, CircleAlert, Cpu, FileClock, ShieldCheck } from 'lucide-react'
import type { DiagnosticReport, DiagnosticsPanelProps } from '../../../../shared/diagnostics'
import { Badge, Button, Notice } from '../UI'
import type { Translate } from './helpers'

export function Preflight({
  report: r,
  t,
  onFix,
}: {
  report: DiagnosticReport
  t: Translate
  onFix: DiagnosticsPanelProps['onFix']
}) {
  const { issues, regulations, save, graph } = r
  const incomplete = issues.some((issue) => issue.code === 'regulation-unreadable')
  const active = graph.nodes.filter((n) => n.rank !== null)
  const assets = active.filter((n) => n.kind === 'package').length
  const state = r.ok ? (r.warnings > 0 ? 'warn' : 'success') : 'danger'
  const Status = r.ok ? (r.warnings ? CircleAlert : CheckCircle2) : CircleAlert
  // Keep every diagnostic in severity order and show each repair shortcut just once.
  const firstForTarget = new Map<string, number>()
  issues.forEach(({ target }, index) => {
    if (!firstForTarget.has(target)) firstForTarget.set(target, index)
  })
  const fix = {
    mods: t('管理 Mod', 'Manage mods'),
    profiles: t('查看方案', 'Profiles'),
    backup: t('存档备份', 'Backups'),
    engines: t('检查引擎', 'Engines'),
    settings: t('打开设置', 'Settings'),
    launch: t('游戏选项', 'Game options'),
    none: '',
  }
  return (
    <div className="diag-stack">
      <div className={'diag-summary ' + state} role="status">
        <Status size={24} />
        <div>
          <h2>
            {!r.ok
              ? t('启动前需要修复', 'Fix before launching')
              : r.warnings
                ? t('请先确认风险', 'Review warnings')
                : t('预检通过', 'Preflight passed')}
          </h2>
          <p>
            {r.externalPack
              ? t('只读检查已关联的整合包，未启动游戏。', 'Checked the linked pack without launching the game.')
              : t('只读检查已保存方案，未启动游戏。', 'Checked the saved profile without launching the game.')}
          </p>
        </div>
        <div className="ui-actions">
          {!!r.errors && (
            <Badge tone="danger">
              {t('错误', 'Errors')} {r.errors}
            </Badge>
          )}
          {!!r.warnings && (
            <Badge tone="warn">
              {t('提醒', 'Warnings')} {r.warnings}
            </Badge>
          )}
        </div>
      </div>
      <div className="diag-metrics">
        <span>
          <Cpu size={16} />
          {r.engine === 'yafsml' ? 'YAFSML' : 'ME3'}
        </span>
        {save && (
          <span>
            <Box size={16} />
            {t('资源', 'Packages')} {assets} · DLL {active.length - assets}
          </span>
        )}
        {save && (
          <span>
            <ShieldCheck size={16} />
            {save.mode === 'plugin'
              ? t('插件管理存档', 'Plugin saves')
              : save.mode === 'custom'
                ? t('自定义存档名', 'Custom save name')
                : t('默认存档', 'Default save')}
          </span>
        )}
      </div>
      {issues.map((issue, i) => (
        <Notice
          key={issue.code + i}
          tone={issue.severity === 'error' ? 'danger' : issue.severity === 'warning' ? 'warn' : 'info'}
          action={
            onFix &&
            issue.target !== 'none' &&
            firstForTarget.get(issue.target) === i && (
              <Button small data-fix={issue.target} icon={ArrowUpRight} onClick={() => onFix(issue.target)}>
                {fix[issue.target]}
              </Button>
            )
          }
        >
          {t(issue.zh, issue.en)}
        </Notice>
      ))}
      {r.errors + r.warnings > issues.length && (
        <p>{t('仅展示部分结果。修复后请重新检查。', 'Showing a subset of results. Run again after fixing issues.')}</p>
      )}
      {save && (
        <section className="diag-section">
          <h2>
            <FileClock size={17} />
            {t('玩法与存档', 'Gameplay and saves')}
          </h2>
          <p>
            {save.sameSlotLaunch
              ? t('此存档设置最近一次启动记录为 ', 'Last recorded launch with these save settings on ') +
                new Date(save.sameSlotLaunch * 1000).toLocaleString(t('zh-CN', 'en-US'))
              : t('此存档设置还没有启动记录。', 'No launch recorded with these save settings.')}
          </p>
          <p>
            {t(
              '记录表示引擎进程已启动，无法确认游戏是否进入菜单或写入了存档。二分试运行不更新此记录。',
              'A launch record confirms the engine process started. It cannot confirm that the game opened or saved. Bisection trials do not update it.',
            )}
          </p>
          <p>
            {save.exists === null
              ? t(
                  '未核实实际存档文件，仅对比存档设置和玩法摘要。',
                  'Save file not verified. Only settings and gameplay hashes were compared.',
                )
              : save.exists
                ? t('已找到存档文件，未读取内容。', 'Save file found. Its contents were not read.')
                : t('指定位置暂未找到存档文件。', 'Save file not found at the configured location.')}
          </p>
          {!incomplete && regulations.length === 0 && (
            <p>{t('未发现自定义 regulation.bin。', 'No custom regulation.bin detected.')}</p>
          )}
          {(regulations.length > 0 || save.previousRegulation) && (
            <details className="diag-details">
              <summary>
                {t('查看玩法文件与摘要', 'Gameplay files and SHA-256')}
                {regulations.length > 0 && ' · ' + regulations.length}
              </summary>
              {regulations.map((reg, i) => (
                <div className="diag-digest" key={i}>
                  <span>
                    {reg.owner}
                    {i === regulations.length - 1 && r.ok && <Badge tone="info">{t('生效', 'Effective')}</Badge>}
                  </span>
                  <code>{reg.sha256}</code>
                </div>
              ))}
              {save.previousRegulation && (
                <div className="diag-digest">
                  <span>{t('上次记录的玩法摘要', 'Previous recorded gameplay hash')}</span>
                  <code>{save.previousRegulation}</code>
                </div>
              )}
            </details>
          )}
        </section>
      )}
    </div>
  )
}
