<#
.SYNOPSIS
    Pokrece proxy i tunel u pozadini, bez ijednog prozora.

.DESCRIPTION
    Procesi se pokrecu sa CreateNoWindow: dobijaju skrivenu konzolu koja nije
    prozor ni kartica u Windows Terminal-u, pa ih zatvaranje terminala ne gasi.
    Ako proxy ili tunel vec rade, ne pokrece ih ponovo.
    Zaustavljanje: status.ps1 -Zaustavi
#>
$ErrorActionPreference = 'Stop'

function Start-Skriveno([string]$skripta) {
    $vec = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
        Where-Object { $_.CommandLine -match [regex]::Escape($skripta) })
    if ($vec.Count -gt 0) {
        Write-Host "$skripta vec radi (PID $($vec[0].ProcessId))."
        return
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot $skripta) + '"'
    $psi.WorkingDirectory = $PSScriptRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    Write-Host "$skripta pokrenut (PID $($p.Id))."
}

Start-Skriveno 'scada-proxy.ps1'
Start-Sleep -Seconds 3
Start-Skriveno 'scada-tunnel.ps1'
