<#
.SYNOPSIS
    Prikazuje da li proxy i tunel rade, i po zelji ih zaustavlja.

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\status.ps1
.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\status.ps1 -Zaustavi
#>
[CmdletBinding()]
param(
    # Zaustavlja proxy, tunel i njihov ssh proces.
    [switch]$Zaustavi
)

$procesi = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='ssh.exe'" |
    Where-Object { $_.CommandLine -match 'scada-proxy\.ps1|scada-tunnel\.ps1|tunnl\.gg' })

if ($procesi.Count -eq 0) {
    Write-Host 'Proxy i tunel ne rade.'
} else {
    $procesi | Select-Object ProcessId, Name, @{ n = 'Sta'; e = {
            if ($_.CommandLine -match 'scada-proxy') { 'proxy' } elseif ($_.CommandLine -match 'scada-tunnel') { 'tunel (petlja)' } else { 'tunel (ssh)' } } },
        @{ n = 'Pokrenut'; e = { $_.CreationDate } } | Format-Table -AutoSize
}

$port = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 18099 -State Listen -ErrorAction SilentlyContinue
if ($port) { Write-Host 'Port 18099: proxy slusa.' } else { Write-Host 'Port 18099: niko ne slusa.' }

$log = Get-ChildItem -Path (Join-Path $PSScriptRoot 'logs') -Filter 'tunnel-*.log' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
if ($log) {
    $adresa = Select-String -Path $log.FullName -Pattern 'https://[A-Za-z0-9.-]+\.tunnl\.gg' -AllMatches |
        ForEach-Object { $_.Matches.Value } | Select-Object -Last 1
    if ($adresa) { Write-Host "Poslednja adresa tunela: $adresa" }
}

if ($Zaustavi -and $procesi.Count -gt 0) {
    # Prvo petlje, da ne bi ponovo podigle ssh.
    $procesi | Sort-Object { if ($_.Name -eq 'ssh.exe') { 1 } else { 0 } } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Write-Host 'Zaustavljeno.'
}
