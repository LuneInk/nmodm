import { ensureDir } from 'fs-extra'
import * as path from 'node:path'

export interface RuntimeRootContext {
  isPackaged: boolean
  appPath: string
  executablePath: string
  portableExecutableDir?: string
}

export interface ElectronUserDataPathApp {
  isPackaged: boolean
  setPath(name: string, value: string): void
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

export function configureElectronUserDataPath(
  app: ElectronUserDataPathApp,
  runtimeRoot: string,
): void {
  if (app.isPackaged) {
    app.setPath('userData', path.resolve(runtimeRoot))
  }
}

export async function ensureRuntimeDirectories(root: string): Promise<void> {
  await Promise.all(
    RUNTIME_DIRECTORY_NAMES.map((name) => ensureDir(path.join(root, name))),
  )
}
