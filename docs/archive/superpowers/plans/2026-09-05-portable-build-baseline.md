# Nmodm Portable Build Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore a reproducible Windows x64 portable build that stores all runtime data beside the executable and opens every existing page without initialization errors.

**Architecture:** Keep the current Electron, React, and TypeScript structure during this baseline. Add one pure runtime-root helper, have the existing path facade consume it, and change only the compile contracts and packaging configuration required to produce a working portable artifact.

**Tech Stack:** Electron 25, React 18, TypeScript 5, Vite 4, electron-builder 24, Vitest 0.34, Node.js 20 or newer, Windows x64.

**Spec:** `docs/archive/superpowers/specs/2026-09-05-nmodm-electron-parity-design.md`

## Global Constraints

- Produce only a Windows x64 single-file portable build.
- Do not add or retain an NSIS installer target.
- Store `Mods`, `Backup`, `OnlineFix`, `ESR`, `ESL`, `me3p`, presets, and configuration beside the portable executable.
- Do not introduce a `data` wrapper directory.
- Do not silently fall back to AppData when the portable directory is not writable.
- Keep `contextIsolation: true` and `nodeIntegration: false`.
- Preserve the current eight React pages and existing Python-compatible folder names.
- Do not split `ipcHandlers.ts` or fix unrelated Python parity defects in this plan.
- Keep ME3 installer-management features; “portable only” applies to Nmodm distribution packaging.

---

## File Map

- `package.json`: dependency scripts and electron-builder portable target.
- `package-lock.json`: deterministic dependency graph synchronized with the manifest.
- `vitest.config.ts`: Node test configuration for runtime and packaging tests.
- `src/main/utils/runtimeRoot.ts`: pure portable-root selection and runtime-directory creation.
- `src/main/utils/runtimeRoot.test.ts`: portable-root and directory-creation tests.
- `src/main/utils/paths.ts`: existing path facade backed by the portable root.
- `src/main/index.ts`: initialize writable runtime directories before creating the window.
- `src/main/ipcHandlers.ts`: repair the ME3 installer result contract required by compilation.
- `src/renderer/src/types.d.ts`: complete renderer-facing result and preset types.
- `src/renderer/src/mockElectronAPI.ts`: keep the browser mock aligned with `ElectronAPI`.
- `src/renderer/src/pages/LanGamingPage.tsx`: remove unused state values while retaining setters.
- `src/renderer/src/pages/QuickLaunchPage.tsx`: consume the completed preset type.
- `src/renderer/src/pages/VirtualLanPage.tsx`: align configuration result and click handler types.
- `tests/packaging.test.ts`: lock the portable-only electron-builder contract.

---

### Task 1: Restore deterministic dependency installation

**Files:**
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: dependencies and dev dependencies declared by the existing `package.json`.
- Produces: a lock file accepted by `npm ci` without changing direct dependency declarations.

- [ ] **Step 1: Reproduce the lock-file failure**

Run:

```powershell
npm ci
```

Expected: FAIL with `EUSAGE` and missing lock entries for `@vitejs/plugin-react`, `autoprefixer`, and `tailwindcss`.

- [ ] **Step 2: Regenerate lock metadata from the existing manifest**

Run:

```powershell
npm install --package-lock-only --ignore-scripts --no-audit --no-fund
```

Expected: `package-lock.json` changes and `package.json` remains unchanged.

- [ ] **Step 3: Verify a clean install**

Run:

```powershell
npm ci --no-audit --no-fund
```

Expected: PASS with exit code 0.

- [ ] **Step 4: Review the dependency-only change**

Run:

```powershell
git diff -- package.json package-lock.json
git diff --check
```

Expected: only `package-lock.json` contains tracked changes and `git diff --check` prints nothing.

- [ ] **Step 5: Commit**

```powershell
git add package-lock.json
git commit -m "build: synchronize npm lockfile"
```

---

### Task 2: Restore the TypeScript build

**Files:**
- Modify: `src/main/index.ts:54`
- Modify: `src/main/ipcHandlers.ts:1303-1311`
- Modify: `src/renderer/src/types.d.ts:116-126,207`
- Modify: `src/renderer/src/mockElectronAPI.ts:1-130`
- Modify: `src/renderer/src/pages/LanGamingPage.tsx:46-49`
- Modify: `src/renderer/src/pages/VirtualLanPage.tsx:193-200,423`

**Interfaces:**
- Consumes: `LanModeStatus.isLanMode`, `ElectronAPI`, `LaunchPreset`, and the ME3 manager result unions.
- Produces: a TypeScript-clean application with the same runtime behavior and an unambiguous ME3 install result.

- [ ] **Step 1: Capture the current compiler failures**

Run:

```powershell
npm run build
```

Expected: FAIL with errors for `isInLanMode`, `installerPath`, duplicate `success`, missing mock methods, unused LAN state values, unknown preset icon, EasyTier config error, and the refresh click handler.

- [ ] **Step 2: Align the LAN mode field**

In `src/main/index.ts`, use the field declared by `LanModeStatus`:

```ts
if (lanStatus.isLanMode) {
```

- [ ] **Step 3: Narrow and preserve the ME3 installer result**

Replace the successful branch in `me3:download-installer` with:

```ts
if (result.success && 'installerPath' in result && result.installerPath) {
  const installResult = await me3Manager.installMe3Installer(result.installerPath)
  return {
    ...result,
    success: installResult.success,
    autoInstalled: installResult.success,
    error: installResult.success ? undefined : installResult.error,
  }
}
```

This keeps the downloaded installer path, prevents the download result from overwriting installation failure, and lets TypeScript narrow the union.

- [ ] **Step 4: Complete renderer contracts**

Extend `LaunchPreset` in `src/renderer/src/types.d.ts`:

```ts
export interface LaunchPreset {
  id: string
  name: string
  filename?: string
  description?: string
  icon?: string
  params: string[]
  mods?: string[]
  natives?: string[]
  available?: boolean
  missingDeps?: string[]
  [key: string]: unknown
}
```

Allow configuration-load warnings:

```ts
loadEasyTierConfig: () => Promise<{
  config: Partial<EasyTierConfig>
  error?: string
}>
```

- [ ] **Step 5: Complete the browser mock**

Add these entries to `mockApi` in `src/renderer/src/mockElectronAPI.ts`:

```ts
getNetworkStatus: async () => ({
  success: true,
  log: [],
  status: {
    optimized: false,
    ipBroadcast: false,
    metricOptimized: false,
    tcpAckFreq: '',
    tcpNoDelay: '',
    networkThrottling: '',
    systemResponsiveness: '',
    autoTuning: '',
    congestionProvider: '',
    ecn: '',
    rss: '',
    interfaces: [],
  },
}),
getAppVersion: async () => '1.0.0',
```

Place `getNetworkStatus` next to the network methods and `getAppVersion` with application metadata methods.

- [ ] **Step 6: Remove unused state values without removing their setters**

In `LanGamingPage.tsx`, destructure only the setters:

```tsx
const [, setStatus] = useState('')
const [, setDllInjected] = useState(false)
```

- [ ] **Step 7: Pass a click-safe callback to refresh**

In `VirtualLanPage.tsx`:

```tsx
<button onClick={() => refreshStatus(false)} className="btn-secondary px-4 py-2 text-xs">
```

- [ ] **Step 8: Verify compilation**

Run:

```powershell
npm run build
git diff --check
```

Expected: both commands pass with exit code 0.

- [ ] **Step 9: Commit**

```powershell
git add src/main/index.ts src/main/ipcHandlers.ts src/renderer/src/types.d.ts src/renderer/src/mockElectronAPI.ts src/renderer/src/pages/LanGamingPage.tsx src/renderer/src/pages/VirtualLanPage.tsx
git commit -m "fix: restore TypeScript build"
```

---

### Task 3: Use the executable directory as the portable runtime root

**Files:**
- Create: `vitest.config.ts`
- Create: `src/main/utils/runtimeRoot.ts`
- Create: `src/main/utils/runtimeRoot.test.ts`
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `src/main/utils/paths.ts`
- Modify: `src/main/index.ts`

**Interfaces:**
- Produces: `resolveRuntimeRoot(context: RuntimeRootContext): string`.
- Produces: `ensureRuntimeDirectories(root: string): Promise<void>`.
- Consumes: `PORTABLE_EXECUTABLE_DIR`, `app.getPath('exe')`, and `app.getAppPath()`.
- Preserves: existing `getUserDataPath(): string` and all existing directory helper signatures.

- [ ] **Step 1: Add the test runner**

Run:

```powershell
npm install --save-dev --save-exact vitest@0.34.6 --no-audit --no-fund
```

Add the script to `package.json`:

```json
"test": "vitest run"
```

Create `vitest.config.ts`:

```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
  },
})
```

- [ ] **Step 2: Write failing runtime-root tests**

Create `src/main/utils/runtimeRoot.test.ts`:

```ts
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RUNTIME_DIRECTORY_NAMES,
  ensureRuntimeDirectories,
  resolveRuntimeRoot,
} from './runtimeRoot'

const createdRoots: string[] = []

afterEach(async () => {
  await Promise.all(createdRoots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true }),
  ))
})

describe('resolveRuntimeRoot', () => {
  it('uses the project path during development', () => {
    expect(resolveRuntimeRoot({
      isPackaged: false,
      appPath: 'D:\\src\\nmodm',
      executablePath: 'D:\\tools\\electron.exe',
    })).toBe(path.resolve('D:\\src\\nmodm'))
  })

  it('uses the electron-builder portable directory when packaged', () => {
    expect(resolveRuntimeRoot({
      isPackaged: true,
      appPath: 'C:\\Temp\\app.asar',
      executablePath: 'C:\\Temp\\portable\\electron.exe',
      portableExecutableDir: 'E:\\Games\\Nmodm',
    })).toBe(path.resolve('E:\\Games\\Nmodm'))
  })

  it('falls back to the executable directory for packaged directory builds', () => {
    expect(resolveRuntimeRoot({
      isPackaged: true,
      appPath: 'C:\\Temp\\app.asar',
      executablePath: 'F:\\Nmodm\\Nmodm.exe',
      portableExecutableDir: '   ',
    })).toBe(path.resolve('F:\\Nmodm'))
  })
})

describe('ensureRuntimeDirectories', () => {
  it('creates every Python-compatible portable directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nmodm-runtime-'))
    createdRoots.push(root)

    await ensureRuntimeDirectories(root)

    for (const name of RUNTIME_DIRECTORY_NAMES) {
      expect((await stat(path.join(root, name))).isDirectory()).toBe(true)
    }
  })
})
```

- [ ] **Step 3: Run the tests to verify they fail**

Run:

```powershell
npm test -- src/main/utils/runtimeRoot.test.ts
```

Expected: FAIL because `runtimeRoot.ts` does not exist.

- [ ] **Step 4: Implement the pure runtime-root module**

Create `src/main/utils/runtimeRoot.ts`:

```ts
import { ensureDir } from 'fs-extra'
import * as path from 'node:path'

export interface RuntimeRootContext {
  isPackaged: boolean
  appPath: string
  executablePath: string
  portableExecutableDir?: string
}

export const RUNTIME_DIRECTORY_NAMES = [
  'Mods',
  'Backup',
  'OnlineFix',
  'ESR',
  'ESL',
  'me3p',
] as const

export function resolveRuntimeRoot(context: RuntimeRootContext): string {
  if (!context.isPackaged) return path.resolve(context.appPath)

  const portableDir = context.portableExecutableDir?.trim()
  return path.resolve(portableDir || path.dirname(context.executablePath))
}

export async function ensureRuntimeDirectories(root: string): Promise<void> {
  await Promise.all(
    RUNTIME_DIRECTORY_NAMES.map((name) => ensureDir(path.join(root, name))),
  )
}
```

- [ ] **Step 5: Route existing path helpers through the portable root**

In `src/main/utils/paths.ts`, import `resolveRuntimeRoot` and replace `getUserDataPath`:

```ts
import { resolveRuntimeRoot } from './runtimeRoot'

export function getUserDataPath(): string {
  return resolveRuntimeRoot({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    executablePath: app.getPath('exe'),
    portableExecutableDir: process.env.PORTABLE_EXECUTABLE_DIR,
  })
}
```

Update the file comments to describe the portable executable directory instead of AppData. Keep `getResourcesPath` unchanged because packaged read-only resources still belong under `process.resourcesPath`.

- [ ] **Step 6: Create runtime directories before the first window**

Import `ensureRuntimeDirectories` and `getUserDataPath` in `src/main/index.ts`, then make the ready callback async:

```ts
app.whenReady().then(async () => {
  try {
    await ensureRuntimeDirectories(getUserDataPath())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox(
      'Nmodm 无法启动',
      `无法写入便携程序目录。请将 Nmodm 移到可写目录后重试。\n\n${message}`,
    )
    app.quit()
    return
  }

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})
```

- [ ] **Step 7: Verify tests and build**

Run:

```powershell
npm test
npm run build
git diff --check
```

Expected: all commands pass.

- [ ] **Step 8: Commit**

```powershell
git add package.json package-lock.json vitest.config.ts src/main/utils/runtimeRoot.ts src/main/utils/runtimeRoot.test.ts src/main/utils/paths.ts src/main/index.ts
git commit -m "feat: use portable runtime directory"
```

---

### Task 4: Produce and verify the portable-only artifact

**Files:**
- Create: `tests/packaging.test.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: the built renderer, main process, preload bundles, and `resources`.
- Produces: `release/Nmodm-<version>-x64-portable.exe`.

- [ ] **Step 1: Write the failing packaging contract test**

Create `tests/packaging.test.ts`:

```ts
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const packageJson = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
)

describe('Windows distribution', () => {
  it('builds only an x64 portable artifact', () => {
    expect(packageJson.build.win.target).toEqual([
      { target: 'portable', arch: ['x64'] },
    ])
    expect(packageJson.build.nsis).toBeUndefined()
    expect(packageJson.build.win.artifactName)
      .toBe('Nmodm-${version}-x64-portable.${ext}')
    expect(packageJson.scripts.dist)
      .toBe('npm run build && electron-builder --win portable --x64')
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run:

```powershell
npm test -- tests/packaging.test.ts
```

Expected: FAIL because the current target is `nsis`.

- [ ] **Step 3: Configure portable-only packaging**

Change the relevant `package.json` fields to:

```json
{
  "scripts": {
    "pack": "npm run build && electron-builder --dir --win --x64",
    "dist": "npm run build && electron-builder --win portable --x64"
  },
  "build": {
    "appId": "com.nmodm.app",
    "productName": "Nmodm",
    "directories": {
      "output": "release"
    },
    "win": {
      "icon": "resources/zwnr.ico",
      "target": [
        {
          "target": "portable",
          "arch": ["x64"]
        }
      ],
      "artifactName": "Nmodm-${version}-x64-portable.${ext}",
      "requestedExecutionLevel": "requireAdministrator"
    },
    "files": [
      "dist/**/*",
      "dist-electron/**/*",
      "resources/**/*"
    ]
  }
}
```

Remove the entire `nsis` section.

- [ ] **Step 4: Verify the packaging contract and clean build**

Run:

```powershell
npm test
npm run build
npm ci --no-audit --no-fund
npm test
npm run build
```

Expected: all commands pass before and after the clean install.

- [ ] **Step 5: Build the portable executable**

Run:

```powershell
npm run dist
Get-Item release/Nmodm-1.0.0-x64-portable.exe |
  Select-Object FullName, Length, LastWriteTime
```

Expected: electron-builder exits successfully and the artifact exists with nonzero length.

- [ ] **Step 6: Smoke-test portable storage and the eight pages**

Copy the artifact into a clean directory outside the repository and launch it:

```powershell
$smokeRoot = 'D:\\Codex\\2026-09-05\\kan\\work\\nmodm-portable-smoke'
New-Item -ItemType Directory -Force -Path $smokeRoot | Out-Null
Copy-Item -LiteralPath 'release/Nmodm-1.0.0-x64-portable.exe' -Destination $smokeRoot
Start-Process -FilePath (Join-Path $smokeRoot 'Nmodm-1.0.0-x64-portable.exe')
```

In the launched application, open Welcome, Quick Launch, Config, Tools, MOD Manager, LAN Gaming, EasyTier, and Misc. Expected: every page renders and no initialization error is shown.

After closing the application, run:

```powershell
$expected = 'Mods','Backup','OnlineFix','ESR','ESL','me3p'
$expected | ForEach-Object {
  if (-not (Test-Path -LiteralPath (Join-Path $smokeRoot $_))) {
    throw "Missing portable directory: $_"
  }
}
```

Expected: all directories exist beside the executable and no Nmodm runtime directory was created under Electron's AppData location.

- [ ] **Step 7: Commit**

```powershell
git add package.json tests/packaging.test.ts
git commit -m "build: generate portable Windows release"
```

- [ ] **Step 8: Final baseline verification**

Run:

```powershell
git status --short
npm ci --no-audit --no-fund
npm test
npm run build
npm run dist
```

Expected: the working tree is clean before dependency installation, and every command exits with code 0. Confirm the final portable artifact again after the clean build.
