import { useRef, useState } from 'react'
import { Clipboard, Download, FileJson, FileUp, Fingerprint, GitCompareArrows } from 'lucide-react'
import type { ComparisonResult, DiagnosticManifest, DiagnosticReport } from '../../../../shared/diagnostics'
import { Badge, Button, Notice } from '../UI'
import type { OperationProps } from './DiagnosticsPanel'
import { maxManifest, shareText, type Translate } from './helpers'

export function Comparison({ result, t }: { result: ComparisonResult; t: Translate }) {
  const complete = result.same && result.versionKnown && result.optionsKnown
  const reason = {
    game: t('游戏不同', 'Different game'),
    gameVersion: t('游戏版本不同或信息不全', 'Game versions differ or one is unknown'),
    engine: t('加载引擎不同', 'Different engines'),
    engineVersion: t('引擎版本不同或信息不全', 'Engine versions differ or one is unknown'),
    flags: t('启动或整合包设置不同', 'Different launch or pack settings'),
    missingPeer: t('对方缺少', 'Missing on peer'),
    missingLocal: t('本机缺少', 'Missing locally'),
    content: t('文件内容不同', 'Different contents'),
    settings: t('加载参数不同', 'Different load settings'),
    order: t('加载顺序不同', 'Different order'),
  }
  return (
    <div className="diag-stack" aria-live="polite">
      <Notice tone={complete ? 'success' : 'warn'}>
        {complete
          ? t('已核对的项目一致。', 'All compared items match.')
          : result.total === 0
            ? t('已核对的项目一致，仍有信息待确认。', 'Compared items match. Some details still need confirmation.')
            : t(
                '发现 ' + result.total + ' 处差异。请核对加载列表和引擎设置后重新生成。',
                result.total +
                  (result.total === 1 ? ' difference.' : ' differences.') +
                  ' Check the load lists and engine settings, then regenerate.',
              )}
      </Notice>
      {!result.versionKnown && (
        <p>
          {t(
            '部分版本信息未知，请另行确认双方的游戏和引擎版本。',
            'Some version information is unavailable. Check both game and engine versions separately.',
          )}
        </p>
      )}
      {!result.optionsKnown && (
        <p>
          {t(
            '旧版联机清单缺少完整的引擎设置。请双方重新生成联机清单 v2，无需转换 .me3 方案。',
            'The older manifest lacks complete engine settings. Both players should regenerate multiplayer manifests in v2 format. No .me3 profile conversion is needed.',
          )}
        </p>
      )}
      {!!result.differences.length && (
        <div className="diag-diffs">
          {result.differences.map((d, i) => (
            <div key={i}>
              <Badge tone="warn">{reason[d.code]}</Badge>
              <span>
                {d.kind === 'native' ? 'DLL · ' : d.kind === 'zip' ? 'ZIP · ' : ''}
                {d.label}
              </span>
              <small>
                {d.localRank ? t('本机 #', 'Here #') + d.localRank : ''}
                {d.localRank && d.peerRank ? ' · ' : ''}
                {d.peerRank ? t('对方 #', 'Peer #') + d.peerRank : ''}
              </small>
            </div>
          ))}
          {result.differences.length < result.total && (
            <p>{t('仅显示前 128 处差异。', 'Showing the first 128 differences.')}</p>
          )}
        </div>
      )}
    </div>
  )
}

export function Manifests({ report, t, busy, run, invoke, onCheck }: OperationProps & { report: DiagnosticReport }) {
  const [local, setLocal] = useState<{ data: DiagnosticManifest; text: string }>()
  const [peer, setPeer] = useState('')
  const [copied, setCopied] = useState(false)
  const [showText, setShowText] = useState(false)
  const [result, setResult] = useState<ComparisonResult>()
  const [scanning, setScanning] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  if (!report.canCompare)
    return (
      <Notice
        tone="warn"
        action={
          onCheck && (
            <Button small disabled={busy} onClick={onCheck}>
              {t('查看预检', 'View preflight')}
            </Button>
          )
        }
      >
        {report.externalPack && !report.save
          ? t('此整合包自管加载列表，无法生成可靠清单。', 'No verified load list is available for this pack.')
          : t('请先修复启动预检中的错误，再生成联机清单。', 'Resolve the preflight errors before comparing manifests.')}
      </Notice>
    )
  const generate = () =>
    run(async () => {
      setLocal(undefined)
      setResult(undefined)
      setCopied(false)
      setScanning(true)
      try {
        const data = (await invoke('manifest')) as DiagnosticManifest
        setLocal({ data, text: shareText(data) })
      } finally {
        setScanning(false)
      }
    })
  const copy = () =>
    run(async () => {
      if (!local) return
      setCopied(false)
      try {
        await navigator.clipboard.writeText(local.text)
        setCopied(true)
      } catch {
        setShowText(true)
        throw Error(t('请选中下方清单并按 Ctrl+C 复制。', 'Select the manifest below and press Ctrl+C.'))
      }
    })
  const download = () =>
    run(async () => {
      if (!local) return
      const url = URL.createObjectURL(new Blob([local.text], { type: 'application/json' }))
      const a = document.createElement('a')
      a.href = url
      a.download = 'nmodm-' + local.data.game + '-' + local.data.checksum.slice(0, 10) + '.json'
      try {
        document.body.appendChild(a)
        a.click()
      } finally {
        a.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
    })
  const tooLarge = t('联机清单上限为 2 MiB。', 'Manifest size limit is 2 MiB.')
  const replacePeer = (raw: string) => {
    setPeer(raw)
    setResult(undefined)
  }
  const loadFile = (selected: File) =>
    run(async () => {
      replacePeer('')
      if (selected.size > maxManifest) throw Error(tooLarge)
      replacePeer(await selected.text())
    })
  const compare = () =>
    run(async () => {
      setResult(undefined)
      if (new Blob([peer]).size > maxManifest) throw Error(tooLarge)
      setScanning(true)
      try {
        const check = (await invoke('compare', peer)) as ComparisonResult
        if (local && check.localChecksum !== local.data.checksum) {
          setLocal(undefined)
          setCopied(false)
        }
        setResult(check)
      } finally {
        setScanning(false)
      }
    })
  return (
    <div className="diag-stack">
      <section className="diag-section">
        <div className="diag-row">
          <h2>
            <Fingerprint size={17} />
            {t('本机清单', 'Your manifest')}
          </h2>
          <Button small variant="primary" icon={FileJson} disabled={busy} onClick={() => void generate()}>
            {local ? t('重新生成', 'Generate again') : t('生成清单', 'Generate')}
          </Button>
        </div>
        <p>
          {t(
            '核对已启用目录、ZIP 与子目录、DLL 内容、加载顺序和引擎选项，包括内存补丁和整合包设置。只分享摘要与数量，不含路径、文件名、存档和账号。',
            'Checks enabled folders, ZIPs and selected roots, DLLs, load order and engine options including memory patches and pack settings. Shares hashes and counts without paths, filenames, saves or accounts.',
          )}
        </p>
        {local && (
          <>
            <div className="diag-digest">
              <span>
                {t('联机清单', 'Multiplayer manifest')} {local.data.schema === 'nmodm-session-v2' ? 'v2' : 'v1'} ·{' '}
                {local.data.entries.length} {t('个加载项', 'items')}
              </span>
              <code>{local.data.checksum}</code>
            </div>
            <div className="ui-actions">
              <Button small disabled={busy} icon={Clipboard} onClick={() => void copy()}>
                {copied ? t('已复制', 'Copied') : t('复制清单', 'Copy manifest')}
              </Button>
              <Button small disabled={busy} icon={Download} onClick={() => void download()}>
                {t('导出 JSON', 'Export JSON')}
              </Button>
              <Button small variant="ghost" aria-expanded={showText} onClick={() => setShowText((v) => !v)}>
                {showText ? t('收起文本', 'Hide text') : t('查看文本', 'View text')}
              </Button>
            </div>
            {showText && (
              <textarea
                className="ui-input"
                aria-label={t('本机清单文本', 'Your manifest text')}
                readOnly
                spellCheck={false}
                value={local.text}
                onFocus={(e) => e.currentTarget.select()}
                rows={3}
              />
            )}
          </>
        )}
      </section>
      {scanning && (
        <Notice>
          {t(
            '正在读取文件并计算 SHA-256，大型整合包需要更长时间。',
            'Reading files and calculating SHA-256. Large packs may take longer.',
          )}
        </Notice>
      )}
      <section className="diag-section">
        <div className="diag-row">
          <h2>
            <GitCompareArrows size={17} />
            {t('核对对方清单', 'Compare a peer manifest')}
          </h2>
          <input
            type="file"
            accept=".json,application/json"
            hidden
            ref={file}
            onChange={(e) => {
              const selected = e.target.files?.[0]
              e.target.value = ''
              if (selected) void loadFile(selected)
            }}
          />
          <div className="ui-actions">
            <Button small disabled={busy} icon={FileUp} onClick={() => file.current?.click()}>
              {t('选择 JSON', 'Choose JSON')}
            </Button>
            <Button small variant="primary" disabled={busy || !peer.trim()} onClick={() => void compare()}>
              {t('开始核对', 'Compare')}
            </Button>
          </div>
        </div>
        <textarea
          className="ui-input"
          rows={3}
          spellCheck={false}
          disabled={busy}
          maxLength={maxManifest + 1}
          value={peer}
          aria-label={t('对方清单', 'Peer manifest')}
          onChange={(e) => replacePeer(e.currentTarget.value)}
          placeholder={t(
            '粘贴对方导出的 JSON，或从文件读取（最大 2 MiB）',
            'Paste their JSON or choose a file (up to 2 MiB)',
          )}
        />
        {result && <Comparison result={result} t={t} />}
        <p>
          {t(
            '每次核对都会重新读取本机文件。摘要一致不保证联机成功，也不能验证来源是否可信。',
            'Comparison reads your files again. Matching hashes do not guarantee connectivity or trusted sources.',
          )}
        </p>
      </section>
    </div>
  )
}
