# SCADA potrošnja po mašinama — uputstvo za ugradnju u platformu

Datum: 2026-12-18. Pripremljeno za sesiju „EPS potrošnja“, koja preuzima izradu ove sekcije.
Veza: [EPS_POTROSNJA_PLAN.md](EPS_POTROSNJA_PLAN.md) (računi za struju). Ovo je druga polovina iste priče: koliko troši svaka mašina.

**Status 2026-12-18: S1–S4 (bez upozorenja) izgrađeni na dev-u, nije commit-ovano.** Šta je stvarno napravljeno i po čemu se razlikuje od plana ispod: odeljak 9.

---

## 1. Šta je napravljeno i radi (ne dirati)

```
PowerStudio (SCADA PC 192.168.40.10, mreža pogona)
   └─ XML API  http://127.0.0.1/services/user   (samo lokalno)
        └─ scada-proxy.ps1   127.0.0.1:18099   (token, samo GET, whitelist)
             └─ scada-tunnel.ps1 → ssh → tunnl.gg
                  └─ https://bright-fox-7bad4d8c.tunnl.gg   ← portal povlači odavde (pull)
```

- Kod: `tools/scada-proxy/` (scada-proxy.ps1, scada-tunnel.ps1, pokreni.cmd, pokreni.ps1, status.ps1, README.md). Na SCADA računaru u `D:\ScadaProxy`, Windows korisnik **PowerStudio**.
- Pokreće se sam pri prijavi korisnika PowerStudio (prečica u Startup folderu), bez prozora. Tunel se sam ponovo povezuje (tunnl.gg ga prekida posle 24 h / 2 h neaktivnosti). Adresa je stalna.
- Provereno 2026-12-18: `/health` 200, `devices.xml` 18 uređaja, `values.xml` 337 varijabli, `records.xml` Laser-1 14.12 = 96 zapisa, 102 kWh.

**Ograničenja (odluke korisnika, ne predlagati drugačije):**
- Na SCADA računaru se ništa ne instalira i nema dodatnog uređaja u mreži pogona.
- Skripte eksterne firme u `D:\Vodena` (Smarticity agent) se ne diraju.
- Token i SSH ključ nikad u chat, log ili odgovor API-ja. Claim linkovi tunnl.gg se ne dele.

## 2. Pristup iz portala

`.env` (već postoji na dev-u, vrednosti se **ne čitaju i ne ispisuju** osim u kodu koji ih koristi):

```
SCADA_PROXY_URL=https://bright-fox-7bad4d8c.tunnl.gg
SCADA_PROXY_TOKEN=...   (43 znaka)
```

Na prod (Linux .26) korisnik dodaje iste dve promenljive. Ako nisu postavljene → servis je isključen, ekran pokazuje „SCADA veza nije podešena“.

Svaki zahtev:
```
GET {SCADA_PROXY_URL}/<endpoint>
Authorization: Bearer {SCADA_PROXY_TOKEN}
tunnl-skip-browser-warning: 1
```

Proxy propušta samo: `/health`, `/devices.xml`, `/varInfo.xml`, `/values.xml`, `/records.xml`. Sve ostalo 404. Limit 120 zahteva/min.

**Kodovi grešaka (bitno za prikaz stanja veze):**
| Odgovor | Značenje |
|---|---|
| 200 `{"ok":true}` na /health | sve radi |
| 401 | pogrešan/nedostaje token |
| 404, telo `Not Found` (10 B) | tunel nije zakačen → SCADA PC ugašen, korisnik odjavljen ili skripte ne rade |
| 502 `error code: 502` | tunel radi, proxy ne radi |
| 502 HTML stranica Cloudflare-a (~6,5 KB), a /health = 200 | proxy radi, **PowerStudio ne odgovara** (restart PowerStudio-a, viđeno 18.12 par minuta) |
| 404 `Nepoznat endpoint.` | pogrešna putanja (greška u našem kodu) |

Uvek ponoviti zahtev 2–3 puta sa pauzom (PowerStudio povremeno odbije vezu).

## 3. PowerStudio API — format

- Parametri se razdvajaju sa **`?`**, ne `&`: `records.xml?begin=14122026?end=14122026?var=Laser-1.AE?var=Laser-1.API?period=900`
- Razmak u imenu uređaja = `%20` (`Pogon1-Profilirka%201`).
- **Vreme je UTC**, format `DDMMYYYYHHMMSSmmm`. U bazu UTC ISO, lokalni dan (Europe/Belgrade) računati pri agregaciji.
- `devices.xml` → spisak uređaja. `varInfo.xml?id=Dev` → opis varijabli (339 po brojilu, 155 se loguju).
- `values.xml?var=Dev.Var?var=Dev2.Var...` → trenutne vrednosti samo traženih varijabli (svi uređaji u jednom pozivu, ~4 KB). Osvežava se na 2 s.
- `records.xml?begin=?end=?var=...?period=900` → istorija, **samo 15 min** (period 60/300 vraća isto). Jedan poziv može obuhvatiti sve uređaje; ceo dan, 18 uređaja × 4 varijable ≈ 212 KB.

**Uređaji (18):** Laser-1, Laser-2, Laser-Penta, Laser-Presa1, Laser-Presa2, Pogon1-Pakerica, Pogon1-Profilirka 1, Pogon1-Profilirka 2, Pogon1-Profilirka 3, Pogon1-Sliter, Pogon2-LTP, Pogon2-Abkant 3m, Pogon2-Pojas, Pogon5-Farbara, Pogon5-Gasparini, Pogon5-LKP, Pogon5-Trovalni, Pogon8-Bugarska. Spisak čitati iz `devices.xml`, ne zakucavati.

## 4. Varijable koje koristimo

| Var | Značenje | Napomena |
|---|---|---|
| AE | aktivna energija kWh | u **records** = kWh u periodu; u **values** = ukupno stanje brojila |
| AEB / AEE | stanje brojila na početku / kraju perioda | lanac AEB(n) = AEE(n-1); u values AEE=0 |
| API | aktivna snaga kW (prosek perioda) | |
| MDI | max demand 15 min kW | poređenje sa odobrenom snagom (EPS) |
| IE / CE | induktivna / kapacitivna reaktivna kVArh | poređenje sa reaktivnom na računu |
| VAE | prividna energija | |
| PFI / COSI | faktor snage / cos φ | upozorenje na nizak |
| VI1-3, AI1-3, HZI, DAI/DVI | napon, struja, frekvencija, THD | samo za prikaz uživo, po želji |
| STATUS | 1 = online, 18 = nema komunikacije | |
| VDTTM | vreme poslednjeg čitanja brojila (UTC) | ako je staro → vrednosti su zastarele (viđeno na Profilirci 1) |

**Nikad ne koristiti ni izlagati:** `Conf_*` (odnos strujnih trafoa, npr. 150/5) i `DO1/DO2` — upisive su (`hasForced`). Proxy ionako propušta samo GET, ali ih ne treba ni čitati u bazu. `APMX/VMX…` = max od reseta (beskorisno po periodu), `ARM*` = harmonici (ne loguju se).

## 5. Važni nalazi o podacima

1. **Zapisi postoje samo dok mašina radi.** Brojilo verovatno ostaje bez napajanja kad je mašina ugašena; vikendom nema zapisa. „Nepotpun dan“ nije gubitak podataka.
2. Zato potrošnju računati iz **AEE − AEB** (ili zbir AE) i proveravati lanac AEB(n) = AEE(n−1). Prekid lanca = upozorenje „moguća rupa u podacima“ (proveren neprekinut 08–14.12 na Pakerici, Presi1, Farbari).
3. Bugarska je online (STATUS 1), ali nema istorije od 27.10. Gasparini i LKP takođe imaju prekide — pitano kolege.
4. Istorija u PowerStudio-u ide unazad bar do jula 2026.
5. Smarticity agent (`D:\Vodena\agent.ps1`) čita na svakih 15 min sve varijable. **Naš portal čita van njihovog termina: u :07, :22, :37, :52.** Mali broj zahteva (sve mašine u 1–2 poziva).

## 6. Šta treba izgraditi

### S1 — Servis za povlačenje (`src/services/scada/…`)
- Klijent sa token zaglavljem, retry 3× (pauza 2 s, 5 s), timeout 30 s, XML parsiranje.
- **Uživo, svaki 1 min:** jedan `values.xml` poziv sa API, STATUS, VDTTM, PFI (i po želji AI1–3, VI1–3) za sve uređaje. U memoriju za ekran + uzorak u bazu (čuvati 30 dana).
- **Istorija, na 15 min u :07/:22/:37/:52:** `records.xml` za sve uređaje, od „poslednje proverene tačke − 1 h“ do sada, varijable: AE, AEB, AEE, API, MDI, IE, CE, VAE, PFI. Upsert po (uređaj, vreme).
- **Noćna provera u 02:30:** ponovo pročitati poslednja 3 dana, proveriti lanac, osvežiti `devices.xml` (novi uređaji).
- **Jednokratni uvoz** od 1.7.2026 (po danima, sa pauzom; ~2.700 poziva ako po uređaju, manje ako sve u jednom pozivu po danu).
- Uklopiti u postojeći `unifiedSchedulerManager.ts`. Stanje veze (poslednji uspeh, poslednja greška po tipu iz tabele u odeljku 2) čuvati za ekran.

### S2 — Baza (`src/db/scadaDb.ts` ili u `epsDb.ts`)
- `scada_devices` (name iz PowerStudio-a, prikazni naziv, pogon, `eps_meter_id` → veza na `eps_meters`, aktivan, napomena, „nepotvrđeno“ zastavica).
- `scada_records` (device, ts_utc, ae, aeb, aee, api, mdi, ie, ce, vae, pfi) — PK (device, ts_utc).
- `scada_live` (device, ts_utc, api, status, vdttm, pfi) — brisati starije od 30 dana.
- `scada_sync_state` (device, poslednje provereno, poslednja greška).
- Dnevni/mesečni zbir po lokalnom danu može kao view ili tabela koja se puni posle uvoza.

### S3 — Raspored mašina po EPS brojilima (podešavanje, ne kod)
Iz mejla kolega 16.12.2026 (prilog `brojila.pdf` kod korisnika). Unosi se kao početno stanje, menja se na ekranu:

| EPS mesto | Broj brojila | Mašine (PowerStudio uređaji) |
|---|---|---|
| Trafostanica pogon 1 | 60005333 | Laser-1, Laser-2, Laser-Penta, Pogon1-Profilirka 1, Pogon1-Pakerica, Pogon1-Profilirka 2, Pogon1-Profilirka 3, Pogon1-Sliter, Pogon2-Abkant 3m, Pogon2-LTP, Pogon2-Pojas, Laser-Presa1 ⚠, Laser-Presa2 ⚠ |
| Trafostanica pogon 5 | 60007209 | Pogon5-Farbara, Pogon5-Gasparini, Pogon5-Trovalni, Pogon8-Bugarska, Pogon5-LKP ⚠ |

⚠ = nepotvrđeno (Laser-Presa1/2 = verovatno „Abkant 1 i 2 u P3“; LKP = verovatno „Kutijasti“). Pakerica i Profilirka 1 su dva uređaja iste linije — prikazati i zbirno.
Na brojilima postoje i potrošači koji nisu u PowerStudio-u (Abkant 4m, odstojnik, osvetljenje, kompresori…) → razlika „račun − zbir mašina“ = „ostalo / nepokriveno“, ne greška.

Korisnik je poslao kolegama pitanja (LKP, Laser-Presa, Profilirka 1, Abkant 4m/odstojnik, prekidi istorije, napajanje brojila, odnosi trafoa, NAV šifre radnih centara po brojilu). Kad stignu odgovori, samo se dopuni podešavanje.

### S4 — Ekrani (po postojećem dizajnu platforme, u sekciji EPS potrošnja)
1. **Uživo:** kartice mašina sa trenutnom snagom kW, status (radi / ne radi / brojilo ne javlja / zastarelo po VDTTM), cos φ. Gore: stanje veze sa SCADA-om (poruke iz odeljka 2, razumljivo).
2. **Potrošnja po mašinama:** izbor perioda, tabela i grafik kWh po mašini po danu/mesecu, grupisano po EPS brojilu, upozorenja na prekid lanca.
3. **Poređenje sa računom (veza sa postojećom Analizom potrošnje):** za mesec i EPS mesto — kWh sa računa vs zbir mašina (+ „ostalo“), max MDI vs odobrena snaga, IE vs reaktivna energija sa računa.
4. **Upozorenja (kasnije, mejl preko postojećeg mehanizma):** brojilo ne javlja > X h u radno vreme, potrošnja noću/vikendom iznad praga, prekid lanca, nizak cos φ, SCADA veza ne radi > 1 h.

### S5 — Kasnije
- Energija po radnom nalogu (RN) iz NAV-a = cilj projekta (kanal U25020): spajanje vremena rada RN na mašini sa 15-min zapisima. Čeka NAV šifre radnih centara od kolega.
- Pristup (dozvole) za sekciju po postojećem sistemu uloga (`permissionCatalog.ts`, `routeAccess.ts`).

## 7. Testiranje na dev-u

- Probne skripte (čitaju token iz `.env` bez ispisa): `%TEMP%\claude\s\087635643057\scratchpad\scada\probe-tunnel.js` (može biti obrisano; lako se napiše ponovo po odeljku 2–3).
- Kontrolni podatak: Laser-1, 14.12.2026 → 96 zapisa, zbir AE = 102 kWh, AEE 33426 → 33528, max API 11,19 kW.
- Ako API ne odgovara: na SCADA računaru `powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\ScadaProxy\status.ps1` (to radi korisnik) i log `D:\ScadaProxy\logs\proxy-*.log`.

## 9. Izgrađeno 2026-12-18 (dev)

**Odluke korisnika (18.12.):** trenutne vrednosti se vuku samo dok je neko na ekranu „Mašine uživo“ i ne čuvaju se (nema tabele `scada_live` ni 30 dana uživo istorije). Podatke vuče samo jedan server: sada dev, a kad se pusti na produkciju, na dev-u se stavi `SCADA_SYNC_ENABLED=false`.

**Kod**
| Fajl | Šta radi |
|---|---|
| `src/services/scada/scadaClient.ts` | poziv proxy-ja (token, `tunnl-skip-browser-warning`, 30 s, ponavljanje posle 2 s i 5 s), vrste grešaka sa porukama iz odeljka 2, `scadaDevices/Values/Records`, vreme `DDMMYYYYHHMMSS` (UTC) |
| `src/db/scadaDb.ts` | `scada_devices` (raspored, 18 početnih), `scada_records` (PK uređaj+ts, lokalni dan i četvrt 0–95), `scada_state` (stanje veze, istorije, uvoza) |
| `src/services/scada/scadaSync.ts` | sopstveni tajmer (zajednički raspored je na dev-u isključen): :07/:22/:37/:52 od poslednjeg zapisa − 1 h, 02:30 poslednja 3 dana + spisak uređaja, jednokratni uvoz od 1.7. u delovima od 3 dana (nastavlja gde je stao), zaključavanje, uživo keš 50 s |
| `src/services/scada/scadaAnalysis.ts` | potrošnja za period (mašine, brojila, dani, sati, nalazi), mašine prema računima, uživo |
| `src/routes/scada.routes.ts` | `/api/scada/status, usage, compare, live, devices`, `PUT /devices/:name`, `POST /sync` (istorija / uredjaji / uvoz) |
| `public/js/epsMachines.js`, `eps.css` (deo „mašine“) | tri ekrana i prozor „Raspored mašina“ |

Pokreće se iz `server.ts` samo ako postoje `SCADA_PROXY_URL` i `SCADA_PROXY_TOKEN`, a `SCADA_SYNC_ENABLED` nije `false`.

**Dozvole** (sekcija EPS POTROŠNJA): `eps.masine` „Potrošnja mašina“ (akcija `podesavanje`: raspored mašina i ručno povlačenje), `eps.masine_racuni` „Mašine i računi“, `eps.masine_uzivo` „Mašine uživo“. Super admin uvek.

**Ekrani**
1. **Potrošnja mašina:** period (7/30 dana, ovaj/prošli mesec, sve, od–do) i brojilo; kartice (ukupno, prosek na dan, najveći potrošač, noću i vikendom, najveća istovremena snaga); nalazi (najveći potrošač, noć/vikend ≥ 25 %, cos φ < 0,90, brojilo bez zapisa > 3 dana, rupe u lancu, opterećenje brojila, nepotvrđen raspored); stubići po danu/mesecu (po mašini: 5 najvećih + ostale, ili po brojilu); udeo mašina; najveća istovremena snaga po danu prema odobrenoj; mapa po satima (prosečan kW, radni dani / vikend) i po danima; tabela mašina (kWh, udeo, sati rada, snaga u radu, najveća snaga, cos φ, noć/vikend, poslednji zapis, rupe) sa sortiranjem.
2. **Mašine i računi:** za mesec računa i brojilo: kWh računa prema zbiru mašina i „ostalim potrošačima“, cena kWh (energija VT/NT + viša/niža tarifa + OIE + efikasnost, × (1 + akciza), bez PDV-a; ~15,7 RSD) i procena troška po mašini, kroz mesece, snaga (odobrena, sa računa, najveća istovremena mašina), reaktivna. Upozorenje kad SCADA ne pokriva ceo obračunski period (jul: 10/31 dana).
3. **Mašine uživo:** stanje veze, kartice po brojilu: kW sada, stanje (radi / miruje / brojilo ne javlja = STATUS ≠ 1 / stari podatak = VDTTM > 10 min), cos φ, linija snage danas po četvrt sata, kWh danas, zbir kW prema odobrenoj snazi. Osvežava se na 60 s samo dok je strana otvorena i vidljiva.

„Radi“ = snaga iznad 15 % najveće snage te mašine (najmanje 0,3 kW). Noć = 22–06 h.

**Provereno 18.12.:** uvoz 118.436 zapisa za 142 s (23.7.–18.12.); Laser-1 14.12. = 96 zapisa, 102 kWh, AEB 33426 → AEE 33528, max 11,19 kW, tačno kao kontrola. Ekrani pregledani na probnoj strani sa pravim podacima (jul–okt računi proknjiženi samo na kopiji baze). Pravi server (https://localhost:3000) pregledač u ovoj sesiji ne otvara zbog sertifikata, pa ekrani u samoj platformi i dozvole nisu kliknuti.

**Nalazi u podacima**
- Brojila Farbare i Bugarske povremeno vrate negativnu snagu kao neoznačen 32-bitni broj (≈ 4.294.967): takve vrednosti se ne upisuju (406 starih MDI vrednosti obrisano).
- Bugarska trenutno pokazuje negativnu snagu (oko −3 kW): moguće obrnut strujni transformator; pitati kolege.
- Mašine na brojilu 60005333 čine 25–30 % kWh sa računa, a na 60007209 40–80 %; ostalo su potrošači van SCADA-e.
- Reaktivna energija mašina je veća od one na računu: na trafostanicama verovatno radi kompenzacija.
- Gasparini i LKP nemaju zapise od početka novembra, Pojas od 12.12.

**Tačnost, provera 22.12.2026.**
- Prvi zapis posle prekida nosi AE za ceo prekid (npr. LKP 2.11: 2.385 kWh za 17 dana). `lateEnergy()` ih prepoznaje: AE veći od 1,3 × najveće snage mašine / 4 + 2 kWh, posle prekida dužeg od 1 h. U zbir ulaze samo ako je ceo prekid u periodu; na grafikone po danu i satu nikad.
- Bugarska: stanje brojila je 4.8. palo sa 13.591 na 10.285, a 11.8. se vratilo (14.315); pad od 3.306 kWh se oduzima. Snaga (API) i energija (AE) tog brojila se ne slažu, pa ekran to označava.
- API i MDI preko 1.000 kW su greška brojila i ne koriste se.
- cos φ = AE / √(AE² + (IE + CE)²). PFI brojila je niži jer uključuje i harmonike, pa se na „Mašine uživo“ zove „faktor snage“.
- Mašina bez zapisa nije nužno isključena: LKP, Bugarska i druge su trošile dok zapisa nije bilo.

**Ostaje (S5):** mejl upozorenja, energija po radnom nalogu iz NAV-a, odgovori kolega za ⚠ mašine.

## 8. Pravila rada
- Git i izdavanje verzija isključivo preko „GitHub release agent“ sesije (dati joj tekst za predaju). Ne raditi git sam.
- Ne čitati/ispisivati vrednosti iz `.env`.
- Novi ekrani koriste postojeći dizajn i komponente platforme.
- Ne dirati `tools/scada-proxy/` bez potrebe; ako se menja, korisnik ručno kopira na SCADA računar.
