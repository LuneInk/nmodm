import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import './ui.css'
import './desktop.css'
import './manager.css'
import './styles/shell.css'
import './styles/launch.css'
import './styles/workspaces.css'
import './styles/mods.css'
import './styles/workspace.css'
import './styles/jump.css'
import { UIProvider } from './components/UI'

async function render() {
  if (import.meta.env.MODE === 'tauri') {
    const { attachNativeDesktop } = await import('./native')
    await attachNativeDesktop()
  } else if (!window.electronAPI && /^https?:$/.test(window.location.protocol)) {
    const { installMockElectronAPI } = await import('./mockElectronAPI')
    installMockElectronAPI()
  }
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <UIProvider>
        <App />
      </UIProvider>
    </React.StrictMode>,
  )
}
void render().catch((error) => {
  const root = document.getElementById('root')
  if (root) {
    root.className = 'p-8 select-text'
    root.textContent = '无法连接桌面服务，请重启 Nmodm。 / Cannot connect to the desktop service. ' + String(error)
  }
  console.error(error)
})
