import { useState } from 'react'
import { ArrowLeft, Check, Play, RotateCcw, Split, X } from 'lucide-react'
import type { DiagnosticReport, DiagnosticsPanelProps, TrialProgress, TrialRound } from '../../../../shared/diagnostics'
import { Badge, Button, Notice, useUI } from '../UI'
import type { OperationProps } from './DiagnosticsPanel'
import { parseProgress, type Translate } from './helpers'

function loadProgress(key: string) {
  try {
    return parseProgress(localStorage.getItem(key))
  } catch {
    return null
  }
}

export function TrialGroups({ round, t }: { round: TrialRound; t: Translate }) {
  const [limit, setLimit] = useState(24)
  const visible = round.stage === 'test' ? round.selected : round.candidates
  return (
    <div className="diag-groups">
      {visible.slice(0, limit).map((group, i) => (
        <div key={group}>
          <small>
            {round.stage === 'interaction' && (i < Math.ceil(visible.length / 2) ? 'A · ' : 'B · ')}
            {t('第 ' + (group + 1) + ' 组', 'Group ' + (group + 1))}
          </small>
          <div>
            {round.groups[group].map((key) => (
              <span key={key}>
                {round.nodes[key].kind === 'native' && <Badge>DLL</Badge>}
                {round.nodes[key].title}
              </span>
            ))}
          </div>
        </div>
      ))}
      {limit < visible.length && (
        <Button small onClick={() => setLimit((n) => n + 24)}>
          {t('显示更多', 'Show more')}
        </Button>
      )}
    </div>
  )
}

export function Troubleshoot({
  report,
  t,
  busy,
  run,
  invoke,
  gameId,
  profileId,
  onTrial,
  onCheck,
}: OperationProps & Pick<DiagnosticsPanelProps, 'gameId' | 'profileId' | 'onTrial'> & { report: DiagnosticReport }) {
  const key = 'nmodm.trial.v1.' + gameId + '.' + profileId
  const [saved, setSaved] = useState<TrialProgress | null>(() => loadProgress(key))
  const [round, setRound] = useState<TrialRound>()
  const [persistent, setPersistent] = useState(true)
  const [submitted, setSubmitted] = useState(false)
  const ui = useUI()

  if (!report.canBisect)
    return (
      <Notice
        action={
          onCheck && (
            <Button small disabled={busy} onClick={onCheck}>
              {t('查看预检', 'View preflight')}
            </Button>
          )
        }
      >
        {report.externalPack
          ? t(
              '外部整合包无法拆分。请选择管理器方案进行排障。',
              'External packs cannot be split. Select a managed profile.',
            )
          : report.ok
            ? t('请先启用需要排查的有效项目并保存方案。', 'Enable available items and save your profile first.')
            : t('请先修复启动预检中的错误。', 'Resolve the preflight errors first.')}
      </Notice>
    )
  const persist = (state: TrialProgress | null) => {
    setSaved(state)
    try {
      if (state) localStorage.setItem(key, JSON.stringify(state))
      else localStorage.removeItem(key)
      setPersistent(true)
    } catch {
      setPersistent(false)
    }
  }
  const advance = (previous?: TrialProgress) =>
    run(async () => {
      const next = (await invoke('bisect', previous)) as TrialRound
      if (!next || !Array.isArray(next.groups) || !Array.isArray(next.answers))
        throw Error(t('排障结果无效。', 'Invalid trial result.'))
      setRound(next)
      setSubmitted(false)
      persist({ answers: next.answers, fingerprint: next.fingerprint })
    })
  const stop = () => {
    setRound(undefined)
    setSubmitted(false)
    persist(null)
  }
  const launch = () =>
    run(async () => {
      if (!round?.selection || !onTrial) return
      if (
        !(await ui.ask({
          title: t('试运行所选分组？', 'Launch this subset?'),
          detail: t(
            '将使用临时方案启动游戏，原方案保持不变。试运行可能与常规方案共用存档并写入进度。请先备份，每轮结束后完全退出游戏。试运行不更新启动记录。',
            'This launches the game with a temporary profile and keeps your original profile. The trial may write to the same save. Back up first and quit fully between trials. Trials do not update launch history.',
          ),
          confirm: t('启动试运行', 'Launch trial'),
        }))
      )
        return
      setSubmitted(false)
      await onTrial(round.selection)
      setSubmitted(true)
    })
  const trial = round?.stage === 'test'
  return (
    <div className="diag-stack">
      <section className="diag-section">
        <h2>
          <Split size={17} />
          {t('二分排障', 'Isolate a fault')}
        </h2>
        <p>
          {t(
            '适用于可稳定复现的问题。必需依赖和资源目录内的 DLL 会一起测试，每轮只加载指定分组。记录结果后自动缩小范围，原方案保持不变。',
            'Use for reproducible issues. Required dependencies and DLLs inside packages stay together. Test the shown groups and record each result to narrow the list without changing your profile.',
          )}
        </p>
        {!persistent && (
          <Notice tone="warn">
            {t('无法保存进度，关闭页面后需重新排查。', 'Progress cannot be saved. Closing this page will lose it.')}
          </Notice>
        )}
        {!round && (
          <div className="ui-actions">
            {saved && (
              <Button variant="primary" disabled={busy} onClick={() => void advance(saved)}>
                {t('继续上次排障', 'Resume')} · {saved.answers.length}
              </Button>
            )}
            <Button
              variant={saved ? 'subtle' : 'primary'}
              disabled={busy}
              icon={saved ? RotateCcw : Split}
              onClick={() => void advance()}
            >
              {saved ? t('重新分组', 'Start over') : t('生成测试分组', 'Create test groups')}
            </Button>
            {saved && (
              <Button variant="ghost" disabled={busy} onClick={stop}>
                {t('清除进度', 'Clear progress')}
              </Button>
            )}
          </div>
        )}
      </section>
      {round && (
        <section className="diag-section">
          <div className="diag-row">
            <h2>
              {trial
                ? t('第 ' + (round.answers.length + 1) + ' 轮', 'Round ' + (round.answers.length + 1))
                : t('排查结果', 'Findings')}
            </h2>
            <div className="ui-actions">
              {!!round.answers.length && (
                <Button
                  small
                  icon={ArrowLeft}
                  disabled={busy}
                  onClick={() => void advance({ fingerprint: round.fingerprint, answers: round.answers.slice(0, -1) })}
                >
                  {t('撤销上一步', 'Undo')}
                </Button>
              )}
              <Button small disabled={busy} onClick={stop}>
                {t('结束排障', 'End session')}
              </Button>
            </div>
          </div>
          {trial && (
            <p>
              {t(
                '剩余 ' + round.candidates.length + ' 组，本轮仅启用下列 ' + round.selected.length + ' 组。',
                round.candidates.length + ' groups remain. Enable only these ' + round.selected.length + ' groups.',
              )}
            </p>
          )}
          {trial && round.complement && (
            <Notice>
              {t(
                '上组未复现。现在测试另一半，避免把组合冲突误判成单个 Mod 故障。',
                'No fault in the first half. Test the other half to rule out an interaction.',
              )}
            </Notice>
          )}
          {round.stage === 'suspect' && (
            <Notice tone="warn">
              {t(
                '问题已缩小到下列一组。建议逐项检查版本和加载设置，修复后再用完整方案复测。',
                'One group remains suspect. Check versions and load settings, then retest the complete profile.',
              )}
            </Notice>
          )}
          {round.stage === 'interaction' && (
            <Notice tone="warn">
              {t(
                '两半单独运行均正常，可能是跨组冲突或偶发问题。请重点比较 A、B 两组的覆盖和依赖。',
                'Both halves worked alone. Check interactions between A and B, or retest for an intermittent fault.',
              )}
            </Notice>
          )}
          {round.stage === 'notReproduced' && (
            <Notice>
              {t('未复现故障。请核对复现条件后再试。', 'Fault not reproduced. Check the test conditions and retry.')}
            </Notice>
          )}
          <TrialGroups key={round.answers.join('.')} round={round} t={t} />
          {trial && (
            <>
              {submitted && (
                <Notice>
                  {t(
                    '试运行已提交。请确认游戏内表现，退出游戏后再记录。',
                    'Launch requested. Check the game, quit and record the outcome.',
                  )}
                </Notice>
              )}
              {!onTrial && (
                <Notice tone="warn">
                  {t(
                    '当前环境只能查看分组。请在方案副本中手动验证，保留原方案。',
                    'Groups only in this environment. Test manually with a copy of the profile.',
                  )}
                </Notice>
              )}
              <div className="ui-actions">
                {onTrial && (
                  <Button icon={Play} variant="primary" disabled={busy} onClick={() => void launch()}>
                    {t('试运行本组', 'Launch subset')}
                  </Button>
                )}
                <Button
                  icon={X}
                  disabled={busy}
                  onClick={() => void advance({ fingerprint: round.fingerprint, answers: [...round.answers, 'fault'] })}
                >
                  {t('仍有故障', 'Fault reproduced')}
                </Button>
                <Button
                  icon={Check}
                  disabled={busy}
                  onClick={() => void advance({ fingerprint: round.fingerprint, answers: [...round.answers, 'clear'] })}
                >
                  {t('运行正常', 'No fault')}
                </Button>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  )
}
