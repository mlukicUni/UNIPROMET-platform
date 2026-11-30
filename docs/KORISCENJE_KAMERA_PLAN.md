# Plan: VIDEO NADZOR → Korišćenje kamera

Datum: 2026-11-30 · Status: **izrađeno na dev-u (faze 1–4), nije puštano na produkciju**

Nova podsekcija u VIDEO NADZORU za detaljan pregled korišćenja kamera: **ko je gledao koju kameru, kada, koliko dugo i na koji način** (pojedinačno ili kroz monitoring tab).

---

## 1. Šta se beleži

Svako otvaranje video toka jedne kamere je jedna **sesija gledanja**:

| Polje | Primer |
|---|---|
| Korisnik (ime, mejl) | Ana Otašević |
| Kamera (ID, naziv, IP, lokacija, snimač u tom trenutku) | Hala - Pogon8 · 192.168.124.150 |
| **Način gledanja** | pojedinačno / monitoring tab / lista kamera / snimci |
| Izvor (detalj) | prozor kamere iz liste, uvećanje dvoklikom u tabu, Excel veza, zaseban prozor monitoringa, naziv taba |
| Kvalitet | glavni tok (HD) / pomoćni tok |
| Početak, kraj, trajanje | 30.11. 09:12:04 – 09:31:50 (19 min 46 s) |
| Za snimke: koji period snimka je gledan | snimak od 29.11. 22:00 |
| Adresa računara (IP klijenta) | 192.168.120.45 |

### Načini gledanja (kako se razlikuju)

| Način | Odakle | Računa se kao |
|---|---|---|
| **Pojedinačno** | prozor kamere iz Liste kamera; dvoklik (uvećanje) u monitoring tabu; stranica kamere iz Excel veze | pojedinačno gledanje |
| **Monitoring tab** | ćelije taba na platformi i u zasebnom prozoru monitoringa (uključujući rotaciju tabova) | gledanje kroz tab |
| **Lista kamera** | sličice uživo u Listi kamera (male slike koje se same puštaju) | pregled liste (posebno, da ne kvari statistiku) |
| **Snimci** | pregled snimaka i preuzimanje klipa | gledanje snimaka |

Dvoklik u tabu se beleži kao **pojedinačno**, a za to vreme se ta kamera ne računa dva puta (ćelija taba prelazi na glavni tok, pa se sesija taba zatvara i otvara pojedinačna).

---

## 2. Kako se meri (tačno i bez oslanjanja na pregledač)

Sav video sa svih mesta već prolazi kroz **jedno mesto na serveru** – posrednik za video tokove (`/api/video-gateway/ws` u `src/server.ts`), koji već zna ko je korisnik i koju kameru otvara (tu se proverava i pravo na kameru).

- **Početak sesije** = trenutak kad server pusti video tok.
- **Kraj sesije** = trenutak kad se tok zatvori (zatvoren prozor, promenjen tab, odjava, pad mreže, zatvoren pregledač).
- Pregledač u adresi toka šalje samo oznaku načina gledanja (npr. `&v=tab`, `&v=single`, `&v=list`); ko je i koja kamera, utvrđuje server sam, pa se to ne može lažirati.

Ovo pokriva i slučaj kad korisnik samo zatvori pregledač: veza se prekida i sesija se zatvara.

**Provera na početku izrade:** da li veza za tok ostaje otvorena celo vreme gledanja i kod WebRTC prikaza (video tada ide drugim putem, a veza služi za dogovor). Ako se pokaže da se zatvara ranije, pregledač će na svakih 60 s javljati „još gledam“ za otvorene kamere, a kraj se računa po poslednjoj javi.

### Pravila da podaci budu smisleni
- **Prekidi do 30 s se spajaju** (kratko ponovno povezivanje, promena kvaliteta) u jednu sesiju.
- **Sesije kraće od 3 s** se čuvaju, ali se u pregledima podrazumevano ne prikazuju (brzo listanje, rotacija). Prag je podesiv.
- Ako se server ponovo pokrene, otvorene sesije se zatvaraju po poslednjoj zabeleženoj aktivnosti (beleži se na svakih 60 s).
- **Pokriven prozor:** računa se kao aktivna sesija (odluka 2026-11-30).
- **WebRTC:** pregledač zatvara vezu sa serverom čim video krene direktno ka go2rtc-u, pa se trajanje meri javljanjima pregledača (svakih 30 s), a ne trajanjem veze; server zatvara sesiju ako javljanja prestanu (90 s).
- **Skriveni prozor:** plejer već gasi tok 5 s posle prelaska na drugi tab ili umanjenja prozora i vraća ga po povratku, pa se to vreme ne računa. Meri se vreme dok je video otvoren i vidljiv u pregledaču; ne zna se da li je prozor pokriven drugim prozorom ili da li osoba gleda u ekran.

---

## 3. Baza

Nova tabela `camera_view_sessions` (SQLite, isti fajl baze):

```
id, user_id, user_email, user_name, camera_id, camera_ip, camera_name, location, recorder,
mode (single | tab | list | playback), source (modal | maximize | link | monitor-window | tab:<naziv> | ...),
quality (main | sub), playback_from, client_ip,
started_at, last_seen_at, ended_at, duration_sec
```

- Indeksi po vremenu, korisniku i kameri.
- **Dnevni zbir** (`camera_view_daily`: dan × korisnik × kamera × način → broj sesija, ukupno trajanje) za brze preglede dužih perioda.
- **Čuvanje:** pojedinačne sesije 90 dana (podesivo), dnevni zbir trajno. Brisanje starih ide uz noćne servise.
- Procena veličine: 30 korisnika × 10 kamera u tabu, uz nekoliko otvaranja dnevno, daje nekoliko hiljada redova dnevno (< 1 MB dnevno). To je bez problema.
- Tabele se **ne sinhronizuju** između dev-a i produkcije (svaki server beleži svoje).

---

## 4. Ko vidi podatke

Ovo su podaci o radu zaposlenih, pa je pristup ograničen:

- Nova stavka u katalogu dozvola: **VIDEO NADZOR → Korišćenje kamera** (posebno pravo, ne nasleđuje se sa nivoa cele sekcije, kao „Dozvole za pristup kamerama“).
  - **Pregled** = vidi preglede i izvoz.
- Super admin vidi uvek.
- Svako otvaranje ovih pregleda i izvoz u Excel upisuje se u Evidenciju (ko je gledao čije podatke).

**Preporuka:** zaposlene obavestiti da platforma beleži gledanje kamera (zakon o zaštiti podataka o ličnosti). To je organizaciona odluka, ne tehnička.

---

## 5. Izgled podsekcije „Korišćenje kamera“

Novi tab u VIDEO NADZORU, u istom dizajnu kao „Dozvole za pristup“ (pilule, tabele, filteri, pretraga sa pilulama kao u Outlook-u, izvoz u Excel).

**Zajednički filteri:** period (danas / juče / 7 dana / 30 dana / od-do), način gledanja (pojedinačno / tab / lista / snimci), lokacija, snimač, minimalno trajanje.

0. **Uživo (traka na vrhu podsekcije, vidljiva u svim pregledima):** broj korisnika i kamera koje se **trenutno** gledaju (npr. „7 korisnika · 23 kamere“), osvežava se sama na 10 s. **Klik** otvara spisak ko šta gleda: korisnik, kamera, način (pojedinačno / tab / snimci / lista), izvor (npr. „Tab: Hala 5“), od kada gleda i koliko traje. Spisak ima pretragu i grupisanje po korisniku ili po kameri. Sesija se računa kao aktivna dok stižu javljanja pregledača (do 90 s kašnjenja), a prozor pokriven drugim prozorom i dalje se računa kao aktivna sesija.
1. **Pregled (kontrolna tabla)**
   - Kartice: ukupno vreme gledanja, broj korisnika, broj kamera, udeo pojedinačno / tab / snimci.
   - Najgledanije kamere, najaktivniji korisnici.
   - Raspodela po satima i danima (kada se kamere najviše gledaju).
   - **Trenutno gleda:** ko upravo gleda koje kamere (uživo, iz otvorenih sesija).
2. **Po korisniku:** za svakog korisnika ukupno vreme (pojedinačno / tab / snimci). Detalj: koje kamere, koliko dugo, i vremenska linija sesija za izabrani dan.
3. **Po kameri:** za svaku kameru ko je gleda, koliko i kako. Posebno se ističu kamere koje niko ne gleda u periodu.
4. **Dnevnik sesija:** svaka sesija u svom redu (korisnik, kamera, način, izvor, početak, kraj, trajanje), sa pretragom i filterima.

**Izvoz u Excel:** isti stil kao izvoz dozvola. Prvi list je pregled, a svaki izabrani korisnik ili kamera dobija svoj list (do 80). Svaka sesija je u svom redu, uz vezu „Otvori kameru“.

---

## 6. Faze izrade

| Faza | Sadržaj | Procena |
|---|---|---|
| **1. Beleženje** | tabela, beleženje u posredniku za video (početak/kraj/spajanje/oporavak posle restarta), oznaka načina gledanja na svih 6 mesta gde se otvara video (Lista kamera, prozor kamere, snimci, monitoring tab, uvećanje, zaseban prozor monitoringa, stranica kamere iz Excel veze); provera WebRTC ponašanja; proba na dev-u | 1 dan |
| **2. Prava i API** | stavka u katalogu, pravila pristupa, API za zbirove/sesije/„trenutno gleda“, dnevni zbir i čišćenje starih zapisa | 0,5 dana |
| **3. Podsekcija** | tab „Korišćenje kamera“ sa 4 pregleda, filteri, pretraga | 1–1,5 dan |
| **4. Izvoz u Excel** | listovi po pregledu, po korisniku/kameri, veze | 0,5 dana |
| **5. Provera i puštanje** | proba sa više korisnika i načina gledanja na dev-u, CHANGELOG, predaja GitHub release agentu | 0,5 dana |

Beleženje (faza 1) može da se pusti na produkciju i ranije, pre ostalih faza, da se podaci skupljaju dok se pravi prikaz.

---

## 7. Odluke

1. **Sličice u Listi kamera:** beleže se kao poseban način „lista“ i podrazumevano se ne računaju u gledanje (odluka B, 2026-11-30).
2. **Čuvanje:** pojedinačne sesije se čuvaju **90 dana**, dnevni zbirovi trajno (2026-11-30).
3. **Ko vidi podatke:** Super admin uvek; ostali samo ako im je stavka „Korišćenje kamera“ odobrena kroz rolu (2026-11-30).
4. **Skriveni prozor pregledača:** već rešeno u plejeru (od verzije 1.3.26): tok se gasi 5 s posle prelaska na drugi tab ili umanjenja prozora i sam se vraća po povratku. Za merenje to znači da se vreme dok je prozor skriven ne računa (sesija se zatvara i otvara nova).
5. **Obaveštenje zaposlenima:** za sada se ne obaveštavaju (2026-11-30).
