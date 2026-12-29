// A test runner launched from the portable app must never inherit its real data root.
// Suites may set their own disposable directory after this setup runs.
delete process.env.PORTABLE_EXECUTABLE_DIR

// OS drive metadata is isolated; path validation and filesystem probes stay real.
import { vi } from 'vitest'
// Ordinary fixtures must not discover or execute an installation on the test host.
vi.mock('../src/main/utils/windowsMe3Registry', () => ({ registeredMe3Directories: vi.fn(async () => []) }))
vi.mock('../src/main/utils/windowsLocalDrives', async () => {
  const path = await import('path'), os = await import('os')
  return { localDriveRoots: vi.fn(async () => new Set([path.parse(process.cwd()).root.toLowerCase(), path.parse(os.tmpdir()).root.toLowerCase()])) }
})
