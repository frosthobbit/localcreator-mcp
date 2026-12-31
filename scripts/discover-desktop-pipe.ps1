$ErrorActionPreference = 'Stop'
# Standard Windows named-pipe/process metadata only; no application messages.
Add-Type @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LocalCreatorPipeOwner {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint serverProcessId);
}
'@
$package = @(Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' })
$trustedExecutables = @($package | ForEach-Object { [IO.Path]::GetFullPath((Join-Path $_.InstallLocation 'app\ChatGPT.exe')) })
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$candidates = @(Get-ChildItem -LiteralPath '\\.\pipe\' | Where-Object { $_.Name -match '^codex-app-tools-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' })
if ($candidates.Count -gt 16) { throw 'Too many Desktop pipe candidates' }
$verified = @()
foreach ($candidate in $candidates) {
    $pipe = $null
    try {
        $pipe = New-Object IO.Pipes.NamedPipeClientStream('.', $candidate.Name, [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous)
        $pipe.Connect(300)
        [uint32]$ownerProcessId = 0
        if (-not [LocalCreatorPipeOwner]::GetNamedPipeServerProcessId($pipe.SafePipeHandle, [ref]$ownerProcessId)) { continue }
        $ownerProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerProcessId"
        if (-not $ownerProcess -or $ownerProcess.ExecutablePath -notin $trustedExecutables) { continue }
        $owner = Invoke-CimMethod -InputObject $ownerProcess -MethodName GetOwnerSid
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $userSid) { continue }
        $verified += [pscustomobject]@{ pipePath = '\\.\pipe\' + $candidate.Name; processId = $ownerProcessId }
    } catch { # A disappearing or inaccessible candidate is not an authorization.
    } finally { if ($pipe) { $pipe.Dispose() } }
}
ConvertTo-Json -InputObject @($verified) -Compress
