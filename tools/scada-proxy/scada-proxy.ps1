<#
.SYNOPSIS
    Read-only proxy ispred PowerStudio XML API-ja, zasticen tokenom.

.DESCRIPTION
    Slusa samo na 127.0.0.1 (lokalno). Spolja se do njega dolazi iskljucivo
    kroz tunel (scada-tunnel.ps1), nikad direktno sa mreze.

    Propusta samo GET zahteve sa ispravnim tokenom, i samo na 4 endpoint-a
    PowerStudio-a koji citaju:  devices.xml, varInfo.xml, values.xml, records.xml.
    Sve ostalo (upis, forsiranje vrednosti, druge stranice) odbija.

    Zastita PowerStudio-a: zahtevi ka njemu idu jedan po jedan, sa pauzom
    -PauzaMs izmedju, i sa ogranicenjem -MaxZahtevaUMinutu.

    Token: pri prvom pokretanju se generise i upise u token.txt pored skripte.
    Token se nikad ne upisuje u log.

    Fajl je namerno samo ASCII, jer PowerShell 5.1 fajl bez BOM-a cita kao ANSI.
    Ne trazi instalaciju ni administratorska prava.

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scada-proxy.ps1

.EXAMPLE
    Poziv (sa racunara gde je token):
    curl.exe -H "Authorization: Bearer <token>" "http://127.0.0.1:18099/devices.xml"
    curl.exe -H "Authorization: Bearer <token>" "http://127.0.0.1:18099/records.xml?begin=14122026?end=14122026?var=Laser-1.AE?period=900"
#>
[CmdletBinding()]
param(
    # Lokalni port proxy-ja. Tunel prosledjuje na ovaj port.
    [int]$Port = 18099,
    # Adresa PowerStudio XML API-ja (ista kao u izvoznoj skripti).
    [string]$Base = 'http://127.0.0.1/services/user',
    # Folder za token.txt i logs\. Podrazumevano folder skripte.
    [string]$Folder = $PSScriptRoot,
    # Najmanja pauza izmedju dva zahteva ka PowerStudio-u.
    [int]$PauzaMs = 300,
    # Koliko se najduze ceka odgovor PowerStudio-a.
    [int]$TimeoutSek = 15,
    # Najvise zahteva u minuti (svi klijenti zajedno). Preko toga: HTTP 429.
    [int]$MaxZahtevaUMinutu = 120,
    # Najveci odgovor koji se prosledjuje.
    [int]$MaxOdgovorMB = 20,
    # Koliko dana se cuvaju logovi.
    [int]$LogDana = 30
)

$ErrorActionPreference = 'Stop'
$Base = $Base.TrimEnd('/')
if (-not $Folder) { $Folder = (Get-Location).Path }
New-Item -ItemType Directory -Path $Folder -Force | Out-Null
$logDir = Join-Path $Folder 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

# Dozvoljeni endpoint-i PowerStudio-a: samo citanje.
$dozvoljeno = @('devices.xml', 'varInfo.xml', 'values.xml', 'records.xml')
# Dozvoljeni znakovi u upitu. PowerStudio koristi ?begin=..?end=..?var=..,
# pa je '?' dozvoljen. Razmak u imenu uredjaja mora biti kodiran kao %20.
$upitRegex = '^[A-Za-z0-9._~%?=&-]*$'

# ---------------------------------------------------------------- log

function Write-Log([string]$Poruka) {
    $sada = Get-Date
    $red = '{0} {1}' -f $sada.ToString('yyyy-MM-dd HH:mm:ss'), $Poruka
    Write-Host $red
    $f = Join-Path $logDir ('proxy-{0}.log' -f $sada.ToString('yyyy-MM-dd'))
    try { Add-Content -Path $f -Value $red -Encoding UTF8 } catch { }
}

function Remove-StariLogovi {
    $granica = (Get-Date).AddDays(-$LogDana)
    Get-ChildItem -Path $logDir -Filter 'proxy-*.log' -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt $granica } |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------- token

$tokenFajl = Join-Path $Folder 'token.txt'
if (-not (Test-Path $tokenFajl)) {
    $bajtovi = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bajtovi)
    $rng.Dispose()
    $noviToken = [Convert]::ToBase64String($bajtovi).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    [IO.File]::WriteAllText($tokenFajl, $noviToken)
    # Samo trenutni korisnik sme da cita token. Ako ne uspe, token i dalje radi.
    try {
        & icacls.exe $tokenFajl /inheritance:r /grant:r ('{0}:(R,W)' -f $env:USERNAME) | Out-Null
    } catch { }
    Write-Log "Napravljen novi token u $tokenFajl (vrednost se ne ispisuje)."
}
$token = ([IO.File]::ReadAllText($tokenFajl)).Trim()
if ($token.Length -lt 20) { throw "Token u $tokenFajl je prekratak (najmanje 20 znakova)." }
$tokenBajtovi = [Text.Encoding]::UTF8.GetBytes($token)

# Poredjenje u konstantnom vremenu, da se token ne moze pogadjati po brzini odgovora.
function Test-Token([string]$Primljen) {
    if (-not $Primljen) { return $false }
    $b = [Text.Encoding]::UTF8.GetBytes($Primljen)
    $razlika = $b.Length -bxor $tokenBajtovi.Length
    for ($i = 0; $i -lt $tokenBajtovi.Length; $i++) {
        $x = 0
        if ($i -lt $b.Length) { $x = $b[$i] }
        $razlika = $razlika -bor ($x -bxor $tokenBajtovi[$i])
    }
    return ($razlika -eq 0)
}

# ---------------------------------------------------------------- HTTP pomocne funkcije

function Send-Odgovor($Stream, [int]$Kod, [string]$Razlog, [string]$Tip, [byte[]]$Telo) {
    if ($null -eq $Telo) { $Telo = New-Object byte[] 0 }
    $zaglavlje = "HTTP/1.1 $Kod $Razlog`r`n" +
        "Content-Type: $Tip`r`n" +
        "Content-Length: $($Telo.Length)`r`n" +
        "Cache-Control: no-store`r`n" +
        "X-Content-Type-Options: nosniff`r`n" +
        "Connection: close`r`n`r`n"
    $h = [Text.Encoding]::ASCII.GetBytes($zaglavlje)
    $Stream.Write($h, 0, $h.Length)
    if ($Telo.Length -gt 0) { $Stream.Write($Telo, 0, $Telo.Length) }
    $Stream.Flush()
}

function Send-Tekst($Stream, [int]$Kod, [string]$Razlog, [string]$Tekst) {
    Send-Odgovor $Stream $Kod $Razlog 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes($Tekst + "`n"))
}

# Cita zaglavlje zahteva (GET nema telo). Vraca $null ako zahtev nije stigao ceo.
function Read-Zahtev($Stream) {
    $buf = New-Object byte[] 16384
    $n = 0
    while ($n -lt $buf.Length) {
        $r = $Stream.Read($buf, $n, $buf.Length - $n)
        if ($r -le 0) { break }
        $n += $r
        $s = [Text.Encoding]::ASCII.GetString($buf, 0, $n)
        $kraj = $s.IndexOf("`r`n`r`n")
        if ($kraj -ge 0) {
            $linije = $s.Substring(0, $kraj) -split "`r`n"
            $prva = $linije[0] -split ' '
            if ($prva.Count -lt 3) { return $null }
            $zag = @{}
            for ($i = 1; $i -lt $linije.Count; $i++) {
                $d = $linije[$i].IndexOf(':')
                if ($d -gt 0) { $zag[$linije[$i].Substring(0, $d).Trim().ToLowerInvariant()] = $linije[$i].Substring($d + 1).Trim() }
            }
            return @{ Metod = $prva[0]; Cilj = $prva[1]; Zaglavlja = $zag }
        }
    }
    return $null
}

# ---------------------------------------------------------------- poziv PowerStudio-a

$script:poslednjiUpstream = [DateTime]::MinValue

function Invoke-PowerStudio([string]$Url) {
    # Pauza izmedju dva zahteva ka PowerStudio-u.
    $proteklo = ((Get-Date) - $script:poslednjiUpstream).TotalMilliseconds
    if ($proteklo -lt $PauzaMs) { Start-Sleep -Milliseconds ([int]($PauzaMs - $proteklo)) }
    try {
        $req = [System.Net.HttpWebRequest]::Create($Url)
        $req.Method = 'GET'
        $req.Proxy = $null
        $req.Timeout = $TimeoutSek * 1000
        $req.ReadWriteTimeout = $TimeoutSek * 1000
        $resp = $null
        try {
            $resp = $req.GetResponse()
        } catch {
            $we = $_.Exception
            while ($we -and -not ($we -is [System.Net.WebException])) { $we = $we.InnerException }
            if ($we -and $we.Response) { $resp = $we.Response } else { throw }
        }
        try {
            $max = $MaxOdgovorMB * 1MB
            $ulaz = $resp.GetResponseStream()
            $ms = New-Object System.IO.MemoryStream
            $buf = New-Object byte[] 65536
            while (($r = $ulaz.Read($buf, 0, $buf.Length)) -gt 0) {
                $ms.Write($buf, 0, $r)
                if ($ms.Length -gt $max) { throw "odgovor PowerStudio-a je veci od $MaxOdgovorMB MB" }
            }
            $tip = $resp.ContentType
            if (-not $tip) { $tip = 'application/xml' }
            return @{ Kod = [int]$resp.StatusCode; Tip = $tip; Telo = $ms.ToArray() }
        } finally {
            $resp.Close()
        }
    } finally {
        $script:poslednjiUpstream = Get-Date
    }
}

# ---------------------------------------------------------------- obrada jednog zahteva

$script:prihvaceni = New-Object System.Collections.Generic.Queue[datetime]

function Invoke-Zahtev($Klijent) {
    $sat = [Diagnostics.Stopwatch]::StartNew()
    $stream = $Klijent.GetStream()
    $stream.ReadTimeout = 5000
    $stream.WriteTimeout = 30000
    $opis = '-'
    $kod = 0
    try {
        $z = Read-Zahtev $stream
        if ($null -eq $z) { $kod = 400; Send-Tekst $stream 400 'Bad Request' 'Neispravan zahtev.'; return }

        $cilj = $z.Cilj
        $putanja = $cilj; $upit = ''
        $q = $cilj.IndexOf('?')
        if ($q -ge 0) { $putanja = $cilj.Substring(0, $q); $upit = $cilj.Substring($q + 1) }
        $opis = '{0} {1}' -f $z.Metod, $putanja

        if ($z.Metod -ne 'GET') { $kod = 405; Send-Tekst $stream 405 'Method Not Allowed' 'Dozvoljen je samo GET.'; return }

        # Token: Authorization: Bearer <token>
        $auth = $z.Zaglavlja['authorization']
        $primljen = $null
        if ($auth -and $auth.StartsWith('Bearer ')) { $primljen = $auth.Substring(7).Trim() }
        if (-not (Test-Token $primljen)) {
            $kod = 401
            # Usporava pogadjanje tokena.
            Start-Sleep -Milliseconds 1000
            Send-Tekst $stream 401 'Unauthorized' 'Neispravan ili nedostaje token.'
            return
        }

        # Ogranicenje broja zahteva u minuti.
        $sada = Get-Date
        while ($script:prihvaceni.Count -gt 0 -and ($sada - $script:prihvaceni.Peek()).TotalSeconds -ge 60) { [void]$script:prihvaceni.Dequeue() }
        if ($script:prihvaceni.Count -ge $MaxZahtevaUMinutu) { $kod = 429; Send-Tekst $stream 429 'Too Many Requests' 'Previse zahteva, pokusaj kasnije.'; return }
        $script:prihvaceni.Enqueue($sada)

        $ime = $putanja.TrimStart('/')
        if ($ime -eq 'health') {
            $kod = 200
            $json = '{"ok":true,"vreme":"' + (Get-Date).ToUniversalTime().ToString('s') + 'Z"}'
            Send-Odgovor $stream 200 'OK' 'application/json' ([Text.Encoding]::UTF8.GetBytes($json))
            return
        }
        if ($dozvoljeno -notcontains $ime) { $kod = 404; Send-Tekst $stream 404 'Not Found' 'Nepoznat endpoint.'; return }
        if ($upit.Length -gt 4000 -or $upit -notmatch $upitRegex) { $kod = 400; Send-Tekst $stream 400 'Bad Request' 'Nedozvoljeni znakovi u upitu.'; return }

        $url = '{0}/{1}' -f $Base, $ime
        if ($upit) { $url = $url + '?' + $upit }
        try {
            $o = Invoke-PowerStudio $url
        } catch {
            $kod = 502
            Write-Log ('GRESKA PowerStudio: {0}' -f $_.Exception.Message)
            Send-Tekst $stream 502 'Bad Gateway' 'PowerStudio nije odgovorio.'
            return
        }
        $kod = $o.Kod
        $razlog = 'OK'
        if ($kod -ne 200) { $razlog = 'Upstream' }
        Send-Odgovor $stream $kod $razlog $o.Tip $o.Telo
    } finally {
        Write-Log ('{0} -> {1} ({2} ms)' -f $opis, $kod, $sat.ElapsedMilliseconds)
    }
}

# ---------------------------------------------------------------- glavna petlja

Remove-StariLogovi
$listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback), $Port
try {
    $listener.Start()
} catch {
    Write-Log "Port $Port je zauzet ili nedostupan, proxy se ne pokrece: $($_.Exception.Message)"
    exit 1
}
Write-Log "Proxy radi na http://127.0.0.1:$Port -> $Base (samo citanje, token obavezan)."
$danLoga = (Get-Date).Date
try {
    while ($true) {
        # Pending() umesto blokirajuceg cekanja, da Ctrl+C radi odmah.
        if (-not $listener.Pending()) {
            Start-Sleep -Milliseconds 100
            if ((Get-Date).Date -ne $danLoga) { $danLoga = (Get-Date).Date; Remove-StariLogovi }
            continue
        }
        $klijent = $listener.AcceptTcpClient()
        try {
            Invoke-Zahtev $klijent
        } catch {
            Write-Log ('GRESKA obrade: {0}' -f $_.Exception.Message)
        } finally {
            $klijent.Close()
        }
    }
} finally {
    $listener.Stop()
    Write-Log 'Proxy zaustavljen.'
}
