# SCADA proxy (PowerStudio → portal)

Mali program za SCADA računar (192.168.40.10). Portal preko njega čita potrošnju struje sa brojila, a da na SCADA računaru ne mora ništa da se instalira.

```
Portal ──HTTPS + token──▶ tunnl.gg ──ssh──▶ scada-proxy.ps1 (127.0.0.1:18099) ──▶ PowerStudio API (127.0.0.1)
```

| Fajl | Šta radi |
|---|---|
| `scada-proxy.ps1` | Proxy: proverava token i propušta samo čitanje (`devices.xml`, `varInfo.xml`, `values.xml`, `records.xml`). Sluša samo na 127.0.0.1. |
| `scada-tunnel.ps1` | Drži tunnl.gg tunel otvorenim i ponovo ga otvara kad se zatvori (besplatan tunel traje najviše 24 h). |
| `pokreni.cmd` | Pokreće oba u pozadini (poziva `pokreni.ps1`). Prečica do njega ide u Startup folder. |
| `pokreni.ps1` | Pokreće proxy i tunel bez ijednog prozora; zatvaranje terminala ih ne gasi. |
| `status.ps1` | Pokazuje da li rade i koja je adresa tunela. Sa `-Zaustavi` ih gasi. |

Šta proxy **ne** radi: ne upisuje ništa u PowerStudio, ne propušta forsiranje vrednosti ni bilo koji drugi endpoint, ne dira skriptu eksterne firme. Zahteve ka PowerStudio-u šalje jedan po jedan, sa pauzom od 300 ms, i najviše 120 u minuti.

Fajlovi koji nastanu u radu (`token.txt`, `tunnl_ed25519*`, `known_hosts`, `logs\`) ostaju samo na SCADA računaru.

## Postavljanje na SCADA računar

Sve komande se kucaju u PowerShell-u, u folderu gde su skripte.

### 1. Kopiranje fajlova

Napravi folder, npr. `D:\ScadaProxy`, i u njega kopiraj 5 fajlova: `scada-proxy.ps1`, `scada-tunnel.ps1`, `pokreni.cmd`, `pokreni.ps1`, `status.ps1`.

```powershell
cd D:\ScadaProxy
```

### 2. Proba proxy-ja (lokalno)

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scada-proxy.ps1
```

Pri prvom pokretanju napravi `token.txt`. Ostavi prozor otvoren i u **drugom** PowerShell prozoru proveri:

```powershell
cd D:\ScadaProxy; $t = (Get-Content .\token.txt -Raw).Trim(); curl.exe -s -H "Authorization: Bearer $t" http://127.0.0.1:18099/devices.xml
```

Treba da ispiše XML sa spiskom uređaja. Zatim zatvori prvi prozor (Ctrl+C).

**Token:** sadržaj `token.txt` je lozinka za pristup podacima. Ne šalji ga u chat ni mejlom. Kopiraj ga na sigurno mesto (npr. menadžer lozinki), jer će trebati u podešavanjima portala.

### 3. SSH ključ za tunnl.gg

Napravi ključ (bez lozinke, jer tunel mora sam da se diže):

```powershell
ssh-keygen -t ed25519 -N '""' -f .\tunnl_ed25519 -C scada-proxy
```

Napravi besplatan nalog na https://tunnl.gg i poveži ključ sa nalogom:

```powershell
ssh -t -i .\tunnl_ed25519 link@proxy.tunnl.gg
```

Prati šta ispiše (link za potvrdu u browseru). Ključ (`tunnl_ed25519`) nikome ne šalji.

### 4. Proba tunela

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scada-tunnel.ps1
```

Pre toga proxy mora da radi (korak 2 u drugom prozoru, ili `pokreni.cmd`). U ispisu tunela treba da se pojavi adresa tipa `https://nesto-1234abcd.tunnl.gg`. Ta adresa ostaje ista i posle ponovnog povezivanja.

Proba sa bilo kog računara koji ima internet:

```powershell
curl.exe -s -H "Authorization: Bearer <token>" -H "tunnl-skip-browser-warning: 1" https://<adresa>.tunnl.gg/health
```

Treba da vrati `{"ok":true,...}`. Bez tokena mora da vrati `401`.

### 5. Automatsko pokretanje

1. `Win+R` → `shell:startup` → Enter.
2. U folderu koji se otvori napravi prečicu (desni klik → New → Shortcut) do `D:\ScadaProxy\pokreni.cmd`.

Od tada se proxy i tunel pokreću kad se korisnik prijavi na računar. Ne traži administratorska prava.

### Provera i zaustavljanje

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\status.ps1
```

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\status.ps1 -Zaustavi
```

Logovi su u `logs\` (`proxy-*.log`, `tunnel-*.log`) i brišu se posle 30 dana. Token se nikad ne upisuje u log.

## Poziv iz portala

Svi pozivi idu sa zaglavljima `Authorization: Bearer <token>` i `tunnl-skip-browser-warning: 1`. Upit se prosleđuje PowerStudio-u neizmenjen, u njegovom formatu (`?` između parametara, razmak u imenu uređaja kao `%20`):

```
GET /devices.xml
GET /varInfo.xml?id=Laser-1
GET /values.xml?id=Laser-1
GET /records.xml?begin=14122026?end=14122026?var=Laser-1.AE?var=Laser-1.AEE?var=Laser-1.API?period=900
GET /health
```

Promenljive za potrošnju: `AE` (kWh u periodu), `AEE` (stanje brojila na kraju perioda), `API` (prosečna snaga, kW). Vreme u odgovoru je UTC u formatu `DDMMYYYYHHMMSSmmm`.

## Odgovori proxy-ja

| Kod | Značenje |
|---|---|
| 200 | U redu (telo je odgovor PowerStudio-a) |
| 400 | Nedozvoljeni znakovi u upitu |
| 401 | Nema tokena ili je pogrešan (odgovor namerno kasni 1 s) |
| 404 | Endpoint nije na listi dozvoljenih |
| 405 | Nije GET |
| 429 | Više od 120 zahteva u minuti |
| 502 | PowerStudio nije odgovorio |
