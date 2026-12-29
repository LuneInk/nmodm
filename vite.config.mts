import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import type { ElectronOptions } from 'vite-plugin-electron'
import path from 'path'

// The renderer is Vite's root, but Electron must resolve package.json from
// the project. Either watcher can finish the initial pair of builds last.
let started = false
const startDesktop: NonNullable<ElectronOptions['onstart']> = async ({ startup }) => {
  started = await startup(['.'], { cwd: import.meta.dirname })
}

export default defineConfig(async ({ mode }) => {
  const native = mode === 'tauri'
  const web = mode === 'web'
  const electron = native || web ? undefined : (await import('vite-plugin-electron')).default
  const port = native ? 1420 : 5173
  return {
    plugins: [
      react(),
      {
        name: 'development-content-security-policy',
        apply: 'serve',
        transformIndexHtml: (html) =>
          html
            .replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")
            .replace(
              "connect-src 'none'",
              "connect-src 'self' ws://localhost:" + port + (native ? ' ipc: http://ipc.localhost' : ''),
            ),
      },
      native && {
        name: 'tauri-production-csp',
        apply: 'build',
        transformIndexHtml: (html) => html.replace("connect-src 'none'", 'connect-src ipc: http://ipc.localhost'),
      },
      electron &&
        electron([
          {
            // 主进程入口
            entry: 'src/main/index.ts',
            onstart: startDesktop,
            vite: {
              root: import.meta.dirname,
              build: {
                outDir: 'dist-electron/main',
              },
            },
          },
          {
            // Preload 入口
            entry: 'src/preload/index.ts',
            onstart(options) {
              if (!started) return startDesktop(options)
              options.reload()
            },
            vite: {
              root: import.meta.dirname,
              build: {
                outDir: 'dist-electron/preload',
              },
            },
          },
        ]),
    ],
    server: { port, strictPort: true, host: 'localhost' },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src/renderer/src'),
      },
    },
    root: path.join(import.meta.dirname, 'src/renderer'),
    build: {
      outDir: path.join(import.meta.dirname, native ? 'dist-tauri' : 'dist'),
      emptyOutDir: true,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: 'react', test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 30 },
              {
                name: 'primitives',
                test: /[\\/]node_modules[\\/](?:@radix-ui|@floating-ui|react-remove-scroll|aria-hidden|react-style-singleton)[\\/]/,
                priority: 20,
              },
              { name: 'locales', test: /[\\/]i18n[\\/]locales[\\/]/, priority: 10 },
            ],
          },
        },
      },
    },
  }
})
