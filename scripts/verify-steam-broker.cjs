// Harmless Windows integration check: launch a disposable token-reporting fixture
// through the production Explorer broker. Never terminate or launch Steam itself.
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { spawn } = require('node:child_process')

const fixtureSource = String.raw`
using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
public class TokenFixture {
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int size, out int needed);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
  public static void Main() {
    using (var identity = WindowsIdentity.GetCurrent()) {
      int needed;
      IntPtr elevation = Marshal.AllocHGlobal(4);
      if (!GetTokenInformation(identity.Token, 20, elevation, 4, out needed)) throw new Exception("TokenElevation failed");
      int elevated = Marshal.ReadInt32(elevation); Marshal.FreeHGlobal(elevation);
      GetTokenInformation(identity.Token, 25, IntPtr.Zero, 0, out needed);
      IntPtr integrity = Marshal.AllocHGlobal(needed);
      if (!GetTokenInformation(identity.Token, 25, integrity, needed, out needed)) throw new Exception("TokenIntegrityLevel failed");
      IntPtr sid = Marshal.ReadIntPtr(integrity);
      byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
      int rid = Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1))); Marshal.FreeHGlobal(integrity);
      File.WriteAllText(Assembly.GetExecutingAssembly().Location + ".json", "{\"elevated\":" + elevated + ",\"integrity\":" + rid + ",\"sid\":\"" + identity.User.Value + "\"}");
    }
  }
}`

async function main() {
  if (process.platform !== 'win32') throw Error('Windows desktop required')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nmodm-broker-check-'))
  try {
    const executable = path.join(root, 'TokenFixture.exe')
    let script = await fs.readFile(path.join(__dirname, '../src/main/utils/steamDesktopBroker.ps1'), 'utf8')
    const target = '    $broker.Launch()'
    if (script.split(target).length !== 2) throw Error('Broker test insertion point changed; no process launched')
    // The executable override exists only in this disposable test harness.
    script = script.replace(target, '    [SteamDesktopBroker].GetProperty("Executable").SetValue($broker, $env:NMODM_BROKER_TEST_EXE, $null)\n' + target)
    script = `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n${fixtureSource}\n'@ -OutputAssembly $env:NMODM_BROKER_TEST_EXE -OutputType WindowsApplication\n` + script
    const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    let desktopSid
    await new Promise((resolve, reject) => {
      const child = spawn(path.join(system, 'WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
        cwd: system, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NMODM_BROKER_TEST_EXE: executable },
      })
      let buffer = '', stderr = '', submitted = false
      const timer = setTimeout(() => { child.kill(); reject(Error('Broker integration check timed out')) }, 15000)
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.stdin.on('error', () => {})
      child.stderr.on('data', chunk => { stderr += chunk })
      child.stdout.on('data', chunk => {
        buffer += chunk
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1)
          if (!line) continue
          try {
            const message = JSON.parse(line)
            if (message.status === 'ready') { desktopSid = message.sid; child.stdin.end('launch\n') }
            else if (message.status === 'submitted') submitted = true
            else throw Error(message.message || 'Unexpected broker response')
          } catch (error) { child.kill(); clearTimeout(timer); reject(error) }
        }
      })
      child.once('close', code => { clearTimeout(timer); code === 0 && submitted ? resolve() : reject(Error(stderr || 'Broker submission failed')) })
      child.stdin.write('prepare\n')
    })
    let result
    for (let attempt = 0; attempt < 30; attempt++) {
      try { result = JSON.parse(await fs.readFile(executable + '.json', 'utf8')); break }
      catch (error) { if (error.code !== 'ENOENT') throw error; await new Promise(resolve => setTimeout(resolve, 100)) }
    }
    if (!result || result.sid !== desktopSid || result.elevated !== 0 || result.integrity < 0x2000 || result.integrity >= 0x3000) throw Error('Fixture did not run as the unelevated desktop user')
    console.log(JSON.stringify({ passed: true, desktopUserMatched: true, elevated: false, integrity: result.integrity, steamStarted: false, steamTerminated: false }))
  } finally {
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('nmodm-broker-check-')) throw Error('Unsafe cleanup path')
    await fs.rm(root, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
