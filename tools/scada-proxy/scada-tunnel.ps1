<#
.SYNOPSIS
    Drzi tunnl.gg tunel ka lokalnom proxy-ju (scada-proxy.ps1) i dize ga ponovo kad padne.

.DESCRIPTION
    Koristi samo ssh.exe koji je deo Windows-a. Ne trazi instalaciju.

    Tunel: javna adresa *.tunnl.gg  ->  127.0.0.1:<Port> (proxy)
    Uz SSH kljuc registrovan na tunnl.gg nalog (korisnik 'stable'), adresa je
    uvek ista. Besplatni tunel se zatvara posle 24 h (ili 2 h bez saobracaja);
    ova skripta ga tada odmah ponovo otvara, sa istom adresom.

    Pre prvog pokretanja: napraviti kljuc i registrovati ga (vidi README.md).

    Fajl je namerno samo ASCII, jer PowerShell 5.1 fajl bez BOM-a cita kao ANSI.

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scada-tunnel.ps1
#>
[CmdletBinding()]
param(
    # Lokalni port proxy-ja.
    [int]$Port = 18099,
    # tunnl.gg server.
    [string]$Server = 'proxy.tunnl.gg',
    # 'stable' = stalna adresa vezana za kljuc.
    [string]$Korisnik = 'stable',
    # Folder za kljuc, known_hosts i logs\. Podrazumevano folder skripte.
    [string]$Folder = $PSScriptRoot,
    # Koliko dana se cuvaju logovi.
    [int]$LogDana = 30
)

$ErrorActionPreference = 'Stop'
if (-not $Folder) { $Folder = (Get-Location).Path }
$logDir = Join-Path $Folder 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Write-Log([string]$Poruka) {
    $sada = Get-Date
    $red = '{0} {1}' -f $sada.ToString('yyyy-MM-dd HH:mm:ss'), $Poruka
    Write-Host $red
    $f = Join-Path $logDir ('tunnel-{0}.log' -f $sada.ToString('yyyy-MM-dd'))
    try { Add-Content -Path $f -Value $red -Encoding UTF8 } catch { }
}

$ssh = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh.exe'
if (-not (Test-Path $ssh)) { $ssh = 'ssh.exe' }
$kljuc = Join-Path $Folder 'tunnl_ed25519'
$knownHosts = Join-Path $Folder 'known_hosts'
if (-not (Test-Path $kljuc)) {
    Write-Log "Nema SSH kljuca $kljuc. Napravi ga i registruj po uputstvu u README.md."
    exit 1
}

$pauzaSek = 10
Write-Log "Tunel: $Korisnik@$Server -> 127.0.0.1:$Port"
while ($true) {
    Get-ChildItem -Path $logDir -Filter 'tunnel-*.log' -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$LogDana) } |
        Remove-Item -Force -ErrorAction SilentlyContinue

    $pocetak = Get-Date
    Write-Log 'Otvaram tunel...'
    # -tt: tunnl.gg trazi terminal i kad skripta radi bez prozora.
    # ServerAlive*: prekinuta veza se otkrije za oko 90 s, pa se tunel ponovo otvara.
    # ExitOnForwardFailure: ako tunel ne moze da se otvori, ssh izlazi umesto da visi.
    $argumenti = @(
        '-tt',
        '-i', $kljuc,
        '-o', 'IdentitiesOnly=yes',
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', ('UserKnownHostsFile="{0}"' -f $knownHosts),
        '-o', 'ServerAliveInterval=30',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'ExitOnForwardFailure=yes',
        '-R', ('80:127.0.0.1:{0}' -f $Port),
        ('{0}@{1}' -f $Korisnik, $Server)
    )
    # PowerShell 5.1: uz 'Stop' bi svaka ssh poruka na stderr (npr. upozorenje
    # o known_hosts) prekinula ssh. Zato za vreme ssh-a vazi 'Continue'.
    $staraPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        # Izlaz ssh-a (ukljucujuci javnu adresu tunela) ide u log, bez ANSI boja.
        & $ssh @argumenti 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { $t = $_.Exception.Message } else { $t = [string]$_ }
            # Terminal (-tt) salje i CR; red se deli na delove. QR kod (puno ne-ASCII znakova) se preskace.
            foreach ($deo in ($t -split "[`r`n]+")) {
                $l = ($deo -replace "\x1B\[[0-9;?]*[A-Za-z]", '').Trim()
                if (-not $l) { continue }
                if (([regex]::Matches($l, '[^\x20-\x7E]')).Count -gt 5) { continue }
                Write-Log ('ssh: ' + $l)
            }
        }
        $kod = $LASTEXITCODE
    } catch {
        $kod = -1
        Write-Log ('GRESKA pokretanja ssh: {0}' -f $_.Exception.Message)
    } finally {
        $ErrorActionPreference = $staraPref
    }
    $trajanje = (Get-Date) - $pocetak
    Write-Log ('Tunel zatvoren (kod {0}, trajao {1:hh\:mm\:ss}).' -f $kod, $trajanje)

    # Ako je tunel radio duze od 10 minuta, ponovo odmah (npr. posle 24 h limita).
    # Ako pada odmah, pauza raste do 5 minuta, da se ne udara server.
    if ($trajanje.TotalMinutes -ge 10) { $pauzaSek = 10 } else { $pauzaSek = [Math]::Min($pauzaSek * 2, 300) }
    Write-Log "Ponovo za $pauzaSek s."
    Start-Sleep -Seconds $pauzaSek
}
