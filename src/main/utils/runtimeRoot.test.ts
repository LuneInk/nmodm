import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RUNTIME_DIRECTORY_NAMES,
  configureElectronUserDataPath,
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

describe('configureElectronUserDataPath', () => {
  it('routes a packaged Electron profile directly to the portable runtime root', () => {
    const configuredPaths = new Map<string, string>()

    configureElectronUserDataPath({
      isPackaged: true,
      setPath: (name, value) => configuredPaths.set(name, value),
    }, 'E:\\Games\\Nmodm')

    expect(configuredPaths.get('userData')).toBe(path.resolve('E:\\Games\\Nmodm'))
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
