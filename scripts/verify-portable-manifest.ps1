param(
  [string]$PortableExe = '',
  [string]$InnerExe = (Join-Path $PSScriptRoot '../release/win-unpacked/Nmodm.exe')
)
$ErrorActionPreference = 'Stop'
if (!$PortableExe) {
  $releaseVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'legacy-package-metadata.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  $PortableExe = Join-Path $PSScriptRoot "../release/Nmodm-$releaseVersion-x64-portable.exe"
}
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class NmodmManifestReader {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr LoadLibraryExW(string path, IntPtr file, uint flags);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr FindResourceW(IntPtr module, IntPtr name, IntPtr type);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
  [DllImport("kernel32.dll")]
  public static extern IntPtr LockResource(IntPtr resource);
  [DllImport("kernel32.dll")]
  public static extern uint SizeofResource(IntPtr module, IntPtr resource);
  [DllImport("kernel32.dll")]
  public static extern bool FreeLibrary(IntPtr module);
}
'@

function Get-ExecutionLevel([string]$FilePath) {
  # LOAD_LIBRARY_AS_DATAFILE: read the PE resource without executing the program.
  $resolved = (Resolve-Path -LiteralPath $FilePath).Path
  $module = [NmodmManifestReader]::LoadLibraryExW($resolved, [IntPtr]::Zero, 2)
  if ($module -eq [IntPtr]::Zero) { throw "Cannot read executable: $resolved" }
  try {
    $resource = [NmodmManifestReader]::FindResourceW($module, [IntPtr]1, [IntPtr]24)
    if ($resource -eq [IntPtr]::Zero) { throw "Manifest missing: $resolved" }
    $size = [NmodmManifestReader]::SizeofResource($module, $resource)
    $pointer = [NmodmManifestReader]::LockResource([NmodmManifestReader]::LoadResource($module, $resource))
    $bytes = New-Object byte[] $size
    [Runtime.InteropServices.Marshal]::Copy($pointer, $bytes, 0, $size)
    [xml]$manifest = [Text.Encoding]::UTF8.GetString($bytes).Trim([char]0)
    return [string]$manifest.assembly.trustInfo.security.requestedPrivileges.requestedExecutionLevel.level
  } finally {
    [void][NmodmManifestReader]::FreeLibrary($module)
  }
}

$outerLevel = Get-ExecutionLevel $PortableExe
$innerLevel = Get-ExecutionLevel $InnerExe
[pscustomobject]@{ portable = $outerLevel; electron = $innerLevel } | ConvertTo-Json -Compress
if ($outerLevel -ne 'requireAdministrator' -or $innerLevel -ne 'requireAdministrator') {
  throw 'Expected both the portable launcher and the Electron executable to declare requireAdministrator.'
}
