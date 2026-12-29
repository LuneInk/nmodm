import GamePresetsPage from './GamePresetsPage'
import type { PageProps } from '../hooks/useManager'

const ignore = () => {}
export default function QuickLaunchPage({
  presetId,
  onBusyChange = ignore,
  onNavigate = ignore,
}: Partial<PageProps> = {}) {
  return <GamePresetsPage presetId={presetId} gameId="nightreign" onBusyChange={onBusyChange} onNavigate={onNavigate} />
}
