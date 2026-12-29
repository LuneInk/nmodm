import { getUserDataPath } from './paths'
import { LaunchLogManager } from './launchLogs'
const managers = new Map<string, LaunchLogManager>()
export function launchLogs(): LaunchLogManager {
  const root = getUserDataPath()
  let manager = managers.get(root)
  if (!manager) { manager = new LaunchLogManager(root); managers.set(root, manager) }
  return manager
}
