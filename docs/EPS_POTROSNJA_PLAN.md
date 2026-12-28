# EPS potrošnja: plan sekcije

Stanje: **odluke unete 2026-12-15** (poglavlje 10). Napravljeni su simulirani računi za 2026. godinu. **Faza E0 (proba AI čitanja) završena je 2026-12-15**, rezultati su u poglavlju 11. **Faza E1 (baza) završena je istog dana**: januar, februar i mart su upisani kao već obrađeni. **Faza E2 (simulirani API, prijem i obrada) završena je 2026-12-15**, zajedno sa stranicom „Računi za struju“. **Faza E4 (stranica „Analiza potrošnje“) završena je 2026-12-16**, pre ostatka E3. Simulirani API je uklonjen 2026-12-18. Preostaje E3 (merna mesta, ručna ispravka i potvrda, Excel izvoz). **Od 2026-12-18 izvor računa je DMS** (poglavlje 7a): portal sam preuzima iz Moj-DMS Arhive račun za sledeći mesec koji fali.

Polazna osnova: `C:\EPS\SPECIFIKACIJA_ZA_NODE.md` i program `C:\EPS\eps.py` (samo se čitaju, ne menjaju se).

## 1. Cilj

1. Računi za struju stižu sami (kasnije preko pravog API-ja, za sada preko simuliranog).
2. AI čita PDF i vraća podatke u zadatom obliku.
3. Kod proverava te podatke računski. U bazu kao ispravno ulazi samo ono što prođe provere.
4. Platforma čuva sve podatke sa računa i originalni PDF, kao osnovu za analize i proračune.

## 2. Šta je pokazao pregled postojećeg rešenja

**Računi (april i maj 2026).** Zbirni račun ima 9 strana: naslovnu i po jednu za svako od 8 mernih mesta. Oba PDF-a imaju tekst (nisu skenovi).

**Program kolege čuva 12 kolona po mernom mestu, a račun sadrži znatno više.** Ne čuvaju se: odnos više i niže tarife, stanja brojila, odobrena i ostvarena snaga, reaktivna i prekomerna reaktivna energija, jedinične cene, kurs, rokovi plaćanja. Upravo to treba za analize:

| Primer sa računa | April 2026 | Maj 2026 |
|---|---|---|
| Prekomerna reaktivna energija, sva merna mesta (bez akcize i PDV-a) | 104.295,29 RSD | 121.927,90 RSD |
| od toga brojilo 60006426 (Kraljevo) | 97.604,34 RSD | 112.038,74 RSD |
| Brojilo 50032499 („Ljubić - srušena hala“): potrošnja 0 kWh, ukupan račun | 29.256,93 RSD | 29.256,93 RSD |
| Brojilo 60004058 (Kraljevo): ostvarena / odobrena snaga | 128,28 / 518 kW | 92,16 / 518 kW |

**Stara Excel tabela** (podaci od januara 2020). Odlučeno je da se ne uvozi; nalazi ostaju zapisani ako se to nekad promeni:

- Nedostaju januar, februar i mart 2026, kao i sve posle maja 2026.
- Oktobar i decembar 2020. imaju samo jedan zbirni red („sva brojila“).
- Za april, maj i jun 2024. postoje po dva reda za isto brojilo. Verovatno je kod jednog upisan pogrešan broj brojila (redovi sa 0 kWh liče na srušenu halu); treba proveriti sa računa.
- Još nekoliko redova je nepotpuno ili se ne slaže zbir (februar 2022, jun 2022, mart 2020).
- U glavnom fajlu su posle upisa iz programa nestale sačuvane vrednosti formula (mesto u 533 reda, vrednost energije u 382). U kopiji `REZERVNE_KOPIJE/20261203_210646_781547.xlsx` vrednosti su prisutne.

**Brojilo nije dobar ključ.** Brojila se menjaju (u tabeli ih je više od 25 za isti broj objekata), a isti broj se pojavljuje i sa vodećom nulom i bez nje. Stalan je **broj mesta merenja** (npr. `4016967179`), pa je on ključ, a brojilo je podatak sa istorijom.

## 3. Tok obrade

```
izvor (simulirani API / kasnije DMS API / ručno otpremanje)
   → prijem: PDF na disk, otisak fajla (SHA-256), provera da li je već primljen
   → AI čitanje: ceo PDF → JSON po šemi
   → provere u kodu (poglavlje 5)
        sve prošlo      → PROKNJIŽEN
        nešto palo      → ponovno čitanje (Sonnet), sa spiskom grešaka
        i dalje pada    → ZA PROVERU (čovek vidi PDF i podatke uporedo, ispravlja i potvrđuje)
```

Stanja: `primljen`, `čita se`, `proknjižen`, `za proveru`, `odbijen`, `duplikat`, `zamenjen`. Upis jednog računa je jedna transakcija: sve ili ništa. U analize ulaze samo proknjiženi računi.

## 4. AI čitanje

Koristi postojeće AI jezgro (`callService` u `src/services/ai/`), po uzoru na agenta „Provera dokumenata“.

- Novi servisni agent `eps_citac`. Pravila, model i trud se menjaju u AI administraciji, bez izmene koda.
- AI dobija **ceo PDF**, a ne stranu po stranu, da čitanje ne zavisi od rasporeda strana.
- AI samo **prepisuje** ono što piše. Ne računa i ne dopunjava: polje koje ne vidi vraća kao prazno, uz napomenu.
- Stavke vraća kao opštu listu (grupa, naziv sa računa, jedinica, količina, cena, iznos). Nova stavka na računu zato ne traži izmenu baze: upisuje se i označava kao nepoznata.
- Model: Sonnet 5.6 (od 23.12.2026; ranije 5.5), i za prvo i za ponovno čitanje (izbor nivoa posle merenja u fazi E0, poglavlje 11). Januar, septembar i novembar pročitani sa 5.6: sve provere prošle, bez razlike u brojevima. Cena po čitanju preko API-ja je oko 0,2 $.
- Od 23.12.2026. se i na dev-u čita preko **Anthropic API-ja** (Sonnet 5.6, oko 0,20 $ i 50 s po računu); ranije je na dev-u čitao Claude CLI. Nova baza (produkcija) od početka dobija API. Provajder se menja izborom modela kod agenta `eps_citac`, a ponovno čitanje ostaje kod istog provajdera.
- Šema odgovora se šalje u uputstvu, a oblik proverava kod: API je odbio ovoliku šemu kao strukturirani odgovor.
- Za slanje PDF-a provajderu mora da postoji AI sekcija „EPS potrošnja“ sa uključenim `allow_documents`. Na računu su podaci firme i adrese objekata.

Regex iz `eps.py` se ne prenosi u platformu. Njegov rezultat (`ocekivani_rezultat.json`) služi kao merilo tačnosti.

## 5. Provere u kodu

AI može da pogreši uverljivo, pa o ispravnosti odlučuje računica. Sve kontrole iz specifikacije ostaju, sa istim tolerancijama, a dodaju se nove.

| Provera | Poreklo |
|---|---|
| Broj obračuna = broj sa naslovne strane; merna mesta i brojila se ne ponavljaju | specifikacija |
| Iznos VT + NT = isporučena energija (0,02) | specifikacija |
| Osnovica + PDV + taksa = ukupno za merno mesto (0,02) | specifikacija |
| Zbir svih mernih mesta = ukupno za uplatu (0,10) | specifikacija |
| **Svaki pročitani broj postoji u tekstu PDF-a** (ne zavisi od rasporeda; hvata izmišljen ili pogrešno prepisan broj) | novo |
| Količina × cena = iznos, za svaku stavku | novo |
| (Novo stanje − prethodno stanje) × konstanta = kWh | novo |
| Prethodno stanje = novo stanje sa prošlog računa | novo |
| Akciza i PDV odgovaraju stopama sa računa | novo |
| Tabela mernih mesta na naslovnoj strani = pojedinačne strane | novo |
| Merno mesto i brojilo su poznati (novo mesto ili zamenjeno brojilo traži potvrdu) | novo |

Nove provere su dve vrste: **greška** (račun ne može da se proknjiži sam) i **upozorenje** (knjiži se, ali se vidi). Preskočeno prethodno stanje, na primer kad nedostaje prošli račun, je upozorenje.

Prilikom pravljenja simuliranih računa pokazala su se tri pravila sa pravih računa, koja provere moraju da poštuju:

- Reaktivna energija je zaokružen zbir VT i NT, pa može da se razlikuje za 1 od zbira prikazanih količina (april, brojilo 60007209: 2.590 + 1.039, a obračunato 3.628).
- Zbirna akciza i PDV su zbir po mernim mestima, a ne stopa od zbirne osnovice. Razlika može biti nekoliko para.
- Datum izdavanja na naslovnoj strani i na obračunima ne mora biti isti (maj: 17.06. i 16.06.).

Skeniran PDF nema tekst, pa provera „broj postoji u tekstu“ ne može da se uradi. Takav račun uvek ide čoveku na potvrdu.

## 6. Baza (postojeća `data/unipromet.db`)

| Tabela | Sadržaj |
|---|---|
| `eps_documents` | Primljen fajl: izvor, oznaka kod izvora, otisak, putanja, stanje obrade, ishod provera, JSON koji je AI vratio, model, cena |
| `eps_invoices` | Zaglavlje: broj računa, oznaka `simuliran`, obračunski mesec i period, datumi izdavanja, prometa i dospeća, ugovor, poziv na broj, sve stavke zbirne rekapitulacije |
| `eps_sites` | Merna mesta: broj, naziv kod nas (početno iz `lokacije.json`), grupa (npr. Čačak, Kraljevo), adresa, aktivno |
| `eps_meters` | Brojila: broj (tekst, zbog vodećih nula i slova), merno mesto, važi od i do |
| `eps_bills` | Obračun po mernom mestu i mesecu: kategorija, odobrena i ostvarena snaga, kWh VT i NT, reaktivna i prekomerna energija, rekapitulacija 1–10 |
| `eps_bill_items` | Sve stavke obračuna sa količinom, cenom i iznosom |
| `eps_readings` | Stanja brojila: prethodno, novo, konstanta, posebno za kWh i kVArh |

- Jedinstveno: broj računa, kao i (merno mesto, godina, mesec) među proknjiženim obračunima.
- Iznosi se čuvaju u parama (ceo broj), da zbirovi budu tačni. Jedinične cene imaju više decimala i čuvaju se kao decimalni broj.
- Isti račun po drugi put: preskače se. Isti mesec sa drugačijim iznosima: ide na proveru. Ako je to ispravljen račun, stari dobija stanje `zamenjen` i ne briše se.
- PDF-ovi: `data/files/eps/<godina>/`. Dodaju se u dnevni backup (`deploy/backup-db.js`).
- Simulirani računi su u bazi bili označeni i obrisani su 2026-12-16.

## 7. Simulirani API (uklonjen 2026-12-18)

Služio je za probu dok DMS nije bio povezan: na poziv je davao poslednji „izdat“ račun iz `data/eps-sim/` i imao dugme „Simuliraj sledeći mesec“. Od 2026-12-18 izvor je DMS (poglavlje 7a), a simulator je uklonjen iz koda, ruta (`/api/eps-sim`) i ekrana. Podaci i skripta su sačuvani u `data/backups/eps_simulator_uklonjen_2026-12-18/`. Računi koji su ranije primljeni iz simulatora i dalje imaju izvor „Simulator (proba)“.

## 7a. DMS kao izvor računa (2026-12-18)

Moj-DMS (`https://dms2.moj-eracun.rs`) nema API za račune, a napravljen je kao Blazor Server aplikacija (ekran ide kroz jednu stalnu vezu), pa nema zahteva koji bi se ponovili. Zato portal vodi pregledač bez prozora (`playwright-core`), kao korisnik. Kod: `src/services/eps/epsDmsSource.ts`.

1. Prijava nalogom iz `.env`: `DMS_USER`, `DMS_PASS` (vrednosti se ne ispisuju).
2. Arhiva: brišu se filteri po kolonama, a u pretragu se **uvek** upisuje PIB EPS-a (`DMS_EPS_PIB`, podrazumevano 103920327), jer nalog koriste i drugi ljudi. Polje za pretragu je ono neposredno iznad vidljivog dela tabele (panel „Filteri“ desno ima svoja polja i ne dira se). Pre upisa se čeka da se Arhiva učita (najduže 45 s), a upis se proverava i ponavlja do 4 puta ako ga stranica obriše. Čekanja su opisana u 7c. Snimak poslednje greške: `data/dms-proba/greska.png`.
3. Traži se **sledeći mesec koji fali platformi** (posle poslednjeg proknjiženog). Račun za mesec M nastaje posle kraja meseca M, pa se probaju redovi „Ulazni račun“ sa PIB-om partnera EPS-a, kreirani od 1. u mesecu M+1, od starijeg ka novijem (najviše 5).
4. Red se bira jednim klikom, „Preuzmi PDF“, potvrda „Broj izabranih stavki: 1 … DA“ (ako nije tačno 1, otkazuje se). Stiže ZIP u kome je još jedan ZIP sa više PDF-ova (račun, nalozi, mejlovi); uzima se onaj sa `_racun` u imenu (stariji paketi `…_racun.pdf`, noviji `…_racun-1.pdf`). ZIP se odmah po čitanju trajno briše sa servera; raspakivanje ide u memoriji.
5. Mesec i broj se proveravaju sa naslovne strane; ako to nije traženi mesec, proba se sledeći red. Ako je sledeći već kasniji mesec, javlja se da računa još nema.
6. PDF ide u postojeći prijem (izvor `dms`): čitanje, provere, knjiženje; isti PDF se ne prima dva puta.

Ekran „Računi za struju“: dugme **„Preuzmi sledeći račun“** pokreće preuzimanje u pozadini (10–60 s; proxy ispred servera ne čeka toliko), traka izvora pokazuje koji mesec se traži, korake preuzimanja sa vremenom (loader se okreće dok traje preuzimanje i čitanje) i ishod poslednjeg preuzimanja. Tehnički detalji (sadržaj ZIP-a i sl.) idu samo u log servera i u probu.

2026-12-18: na dev-u su obrisani svi računi osim januara (januar je označen kao račun iz DMS-a), da se ostali preuzmu iz DMS-a jedan po jedan; kopija baze i PDF-ova pre brisanja je u `data/backups/eps_pre_brisanja_2026-12-18/`.

Izvor radi čim na serveru postoje `DMS_USER` i `DMS_PASS`; bez njih dugme javlja da izvor nije podešen.

Pregledač: na Windows-u Edge koji je već instaliran; na Linux-u chromium (`npx playwright-core install chromium` i sistemske biblioteke: `npx playwright-core install-deps chromium` kao root) ili postojeći chromium preko `DMS_BROWSER_PATH`. Proba bez knjiženja: `npx tsx --env-file=.env scripts/dms/proba-prijave.ts [GGGG-MM] [--vidljivo]` (PDF u `data/dms-proba/`).

Provereno 2026-12-18: jun 2026 (KM103011420634) preuzet za 20 s; PDF je bajt po bajt isti kao pravi junski račun. Na produkciji još nije pušteno.

### 7b. Automatski servis (2026-12-18)

Sistem → Automatski servisi → „EPS: preuzimanje računa za struju iz DMS-a“ (`eps_dms_fetch`, termini 06:00 i 12:00, svaki dan).
- Ciklus počinje 14. u mesecu (do 2026-12-22 bio je 28.; `DMS_CYCLE_DAY`). Ako u ciklusu još nije preuzet račun iz DMS-a, servis pokreće isti alat kao dugme „Preuzmi sledeći račun“ (sledeći mesec koji fali).
- Ako računa nema, ponavlja u 12:00 i svakog narednog dana u 06:00 i 12:00.
- Čim je u ciklusu preuzet račun (automatski ili dugmetom), servis miruje do sledećeg 14.; jedan ciklus = jedan račun.
- Automatska provera bez računa je tiha (2026-12-22): ne menja poslednji status servisa i ne piše u sistemski log. Javljaju se samo nov račun i greška (npr. neuspela prijava na DMS).
- Mail (`epsNotify.ts`): kad servis preuzme nov račun i čitanje se završi, šalje se na primaoce upisane u servisu (broj, kWh, iznos, dospeće, ili da je potrebna provera). Bez primalaca se ne šalje; ne šalje se ni za dugme „Preuzmi sledeći račun“.
- Ručno pokretanje iz liste servisa ide uvek. Kod: `runScheduledDmsFetch` u `src/services/eps/epsIntake.ts`.
- Radi samo gde je uključen raspored (`SCHEDULER_ENABLED`), tj. na produkciji; na dev-u samo ručno.

### 7c. Brže preuzimanje (2026-12-28)

- Bez fiksnih pauza. Prijava: čeka se da se smiri stalna veza stranice (Blazor), pa se proverava da su polja ostala popunjena. Spisak: gotov je kad nema oznake učitavanja (`.dms-spinner`, red „Loading...“) i 0,5 s se ništa ne menja; posle pretrage svi redovi moraju da imaju PIB EPS-a, a bez tog dokaza važi staro pravilo (3 s bez promene). Red: čeka se da ga DMS oboji (`table-active`).
- DMS pamti poslednju pretragu naloga. Ako je PIB već u polju, svi redovi su od EPS-a i nema filtera po kolonama, pretraga se ne šalje ponovo.
- Preuzima se jedan račun po kliku (odluka korisnika 2026-12-28; preuzimanje svih meseci odjednom je probano i izbačeno).
- Trajanje po delovima piše u logu servera (`[EPS] DMS trajanje: …`).
- Provera sa namernim greškama, bez pravog DMS-a: `npx tsx scripts/dms/proba-stranica.ts` (slučajeva: 21).
- Pretraživač Obscura (v0.3.0) nije uveden: nema pravi WebSocket ni preuzimanje fajlova (prijave 1038 i 1541 na GitHub-u), a pokretanje Chrome-a je ionako oko 0,35 s na produkciji.

## 8. Ekrani i dozvole

Nova sekcija **EPS POTROŠNJA** u bočnom meniju, u postojećem dizajnu platforme. Pristup se daje kroz role, po stranici i akciji; Super admin ga ima uvek.

| Stranica | Sadržaj | Dozvola |
|---|---|---|
| Pregled | Potrošnja i trošak po mesecima i mernim mestima, poređenje sa istim mesecom prošle godine | `eps.pregled` |
| Računi | Spisak sa stanjem; detalj: PDF levo, podaci i provere desno; preuzimanje novih, otpremanje, potvrda, ispravka | `eps.racuni`, akcije `ucitavanje`, `potvrda`, `izvoz` |
| Merna mesta | Nazivi, grupe, brojila i njihova istorija | `eps.merna_mesta` |
| Analize | Faza E4 | `eps.analize` |

Svaka ručna ispravka beleži ko je, kada i šta promenio. Excel izvoz ima kolone kao stara tabela, da kolege mogu da nastave sa radom na koji su navikle.

## 9. Faze

| Faza | Šta se radi | Gotovo je kad |
|---|---|---|
| **E0 Proba čitanja** | Agent, šema i provere; oba prava i nekoliko simuliranih računa kroz Haiku i Sonnet, po više puta | Svi brojevi se slažu sa `data/eps-sim/ocekivano/`; poznati su model, cena i trajanje |
| **E1 Baza** | Tabele, merna mesta, upis proverenog računa; januar, februar i mart upisani kao obrađeni (bez AI-a) | Urađeno 2026-12-15. Na privremenoj bazi upisano svih 12 meseci, 0 neslaganja sa `ocekivano/` |
| **E2 Prijem i obrada** (urađeno 2026-12-15) | Simulirani API, obrada, otpremanje, zakazani servis | Korisnik ručno dodaje april i svaki sledeći račun, jedan po jedan; isti račun dva puta ne pravi duplikat; namerno izmenjen iznos obara proveru |
| **E3 Ekrani** | Pregled, Računi, Merna mesta, dozvole, Excel izvoz | Provereno u pregledaču |
| **E4 Analize** (urađeno 2026-12-16, bez projekcije troška) | Prekomerna reaktivna energija, odobrena prema ostvarenoj snazi, VT/NT, cena po kWh, odstupanja, projekcija troška | Dogovara se posle E3, na pravim podacima |
| **E5 DMS API** | DMS kao izvor umesto simulatora | Kad bude poznat API; pre toga se brišu simulirani računi |

Kasnije, po želji: pitanja o potrošnji kroz Uni AI, mejl kad stigne račun ili kad čeka proveru, podsetnik za rok plaćanja.

**Zavisnost za produkciju:** AI jezgro je za sada samo na dev-u i nije pušteno. EPS sekcija može na produkciju tek zajedno sa njim ili posle njega.

## 10. Odluke (2026-12-15)

| # | Pitanje | Odluka |
|---|---|---|
| 1 | Da li se račun koji prođe sve provere knjiži sam? | Da |
| 2 | Uvoz istorije iz Excela od 2020? | Ne |
| 3 | Računi koji nedostaju | Samo tekuća godina; prvo simulirani, a od 2026-12-16 pravi |
| 4 | Pristup | Kroz role; Super admin uvek |
| 5 | Pravi izvor računa | Kasnije DMS API (za sada samo plan); do tada simulirani API koji vraća samo poslednji račun |

**Analiza potrošnje** (`src/services/eps/epsAnalysis.ts`, `GET /api/eps/analysis`, `public/js/epsAnalysis.js`, dozvola `eps.analize`) računa sve iz proknjiženih računa, bez AI-ja:

- Filteri: period, merno mesto, samo pravi računi. Simulirani meseci nose zvezdicu.
- Nalazi: prekomerna reaktivna energija, mesto bez potrošnje, zakupljena a neiskorišćena snaga, snaga blizu granice, velike promene potrošnje, najskuplji kWh.
- Grafikoni: struktura računa (udeo stavki u %), potrošnja i trošak po mesecima, razlog promene računa (po uzroku i po mestu), prekomerna reaktivna, mapa mernih mesta, iskorišćenost snage, računica „šta ako“, uporedna tabela.
- Uštede su bez PDV-a, a sa akcizom. Meseci se porede po danu, jer računi pokrivaju različit broj dana.
- Nema projekcije troška do kraja godine: uvodi se kad budu učitani svi pravi računi.

Zakazano automatsko preuzimanje nije napravljeno: računi se za sada dodaju ručno. Novo merno mesto i zamenjeno brojilo za sada ostaju „za proveru“, jer ručna potvrda dolazi u E3.

Saglasnost da se računi pošalju AI provajderu (Anthropic) data je za probu E0.

## 11. Rezultat faze E0 (2026-12-15)

Poslednji krug, sa konačnim pravilima. Poređenje je polje po polje sa tačnim podacima (693 polja po računu).

| | Haiku 5.5 | Sonnet 5.5 |
|---|---|---|
| Čitanja | 24 (svih 12 računa × 2) | 6 (april, maj i septembar × 2) |
| Prošla sve provere | 18 | 6 |
| Pogrešni podaci koje provere nisu uhvatile | 0 | 0 |
| Prosečna cena | 0,014 $ | 0,19 $ |
| Prosečno trajanje | 66 s | 62 s |

- Haiku je grešio tako što izostavi ceo obračun, zameni zarez i tačku, zameni šifru mesta ili vrati neispravan JSON.
- Ponovno čitanje modelom Sonnet, sa spiskom grešaka, probano je na dva računa na kojima je Haiku pao: oba su prošla.
- **Izbor: Sonnet.** Računa je jedan mesečno, pa je razlika u ceni oko 2 $ godišnje.
- U ranijem krugu je Haiku umesto broja brojila prepisao šifru mesta, a provere to nisu uhvatile. Zato su uvedena posebna polja za tri broja i poređenje sa poznatim brojilima. **Baza zato mora da ima merna mesta i brojila pre prvog računa**, inače se ta greška ne vidi.
- U ranijem krugu je i Sonnet pao dva puta, zbog nejasnog naziva polja za broj mesta merenja. Posle preimenovanja nije.
- Provere bez AI-a: kad se pokvari jedna cifra, uhvaćeno je 555 od 557 slučajeva (april i septembar). Ne vide se pogrešan datum obračuna koji postoji na istoj strani i konstanta uz stanja bez potrošnje; nijedno ne menja iznos.
- Ograničenja: samo dva računa su prava, a ostali imaju isti raspored. Sonnet je meren na malom broju čitanja. Adrese i nazivi ponekad odstupe u pismu ili kvačicama; to je samo upozorenje, a u E1 se uzimaju iz šifarnika mernih mesta.
- **Claude CLI** (Sonnet, PDF kroz JSON ulaz, bez alata): 5 čitanja (februar, april, jun, septembar, novembar), sva prošla provere, oko 65 s po računu, 0 $. U četiri upoređena čitanja nije bilo pogrešnih polja; april je provučen samo kroz provere.
- Proba preko API-ja je koštala oko 4,3 $ u AI budžetu dev-a.
- Skripta kojom je mereno (`proba-citanja.ts`) sklonjena je sa simuliranim računima (poglavlje 7).


**Stanovi se ne vode (22.12.2026, odluka korisnika).** Merna mesta 4016967160 i 4016967209 (`SKIPPED_SITES` u epsChecks.ts) su obrisana iz baze i preskaču se pri čitanju. Ukupni iznosi u `eps_invoices` su zbir mesta koja se vode, ne iznos za uplatu sa PDF-a. Provera zbira koristi redove stanova iz tabele na naslovnoj strani, koji se posle provere brišu (`withoutSkipped`). Brojke u ranijim poglavljima koje obuhvataju 8 mesta više ne važe.
