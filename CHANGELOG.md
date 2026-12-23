# Istorija verzija - UNIPROMET platforma

Svako puštanje na produkcijski server (spajanje `dev` → `main`) je nova verzija.
Brojevi verzija: `GLAVNA.MANJA.ISPRAVKA` (npr. 1.2.3), uz četvrti broj za sitne dorade (npr. 1.3.9.1)

- **DORADA** (1.3.9 → 1.3.9.1 → 1.3.9.2): sitne dorade i brze ispravke (od 2026-11-17), da ne troše broj ISPRAVKA
- **ISPRAVKA** (1.0.0 → 1.0.1): ispravke grešaka i sitne izmene postojećih stranica
- **MANJA** (1.0.1 → 1.1.0): nova funkcionalnost (nova stranica, novi modul, nova opcija)
- **GLAVNA** (1.4.2 → 2.0.0): velike promene celog sistema, samo kad korisnik to odluči

Verzija se vodi u `package.json`, a svaka puštena verzija ima git tag `vX.Y.Z` (ili `vX.Y.Z.W`) i GitHub Release.
Verzija se vidi na platformi (bočna traka i Kontrolna tabla → informacije o sistemu) i u mejlu „Server ažuriran“.

## [Neobjavljeno]

## [1.3.33.1] - 2026-12-23

- Monitoring: dugmad izabranog taba (izmena, deljenje, rotacija, prikaz, novi prozor, ceo ekran) premeštena su u traku ispod tabova koja se stapa sa izabranim tabom, pa tabovi imaju više mesta. „Povuci tabove“ (sinhronizacija, samo Super admin) je sada u zaglavlju stranice; dugme za sakrivene deljene tabove ostaje uz tabove.

## [1.3.33] - 2026-12-21

- Video nadzor, prikaz uživo: kamere koje šalju H.265 (većina nas) sada rade i u pregledačima bez podrške za H.265 (npr. stariji računari sa Intel HD grafikom, greška „codecs not matched: video:H265“). Kad pregledač ne može da prikaže tok, platforma se sama prebaci na pretvorenu (H.264) varijantu iste kamere, samo za tog gledaoca; kamere koje već šalju H.264 se ne pretvaraju. Pretvaranje radi ffmpeg preko video gateway-a i troši procesor servera (oko 6% jednog jezgra za pomoćni tok), pa je broj istovremenih pretvorenih tokova ograničen (H264_MAX_STREAMS u .env, podrazumevano 6). Važi za prozor kamere, listu kamera, Monitoring i prozor sa veze iz Excela.

## [1.3.32.3] - 2026-12-18

- Evidencija opreme, kartica opreme: deo sa tehničkim podacima sada prikazuje sva popunjena polja (matična ploča, procesor, RAM, disk, grafička karta, operativni sistem, IP adresa, gateway, MAC, CD-DVD, monitor, zvučnici, TV karta, modem, radio), svako u svom polju. Prazna polja se više ne prikazuju (ranije su stajale crtice „—“), a operativni sistem i IP adresa, kao i disk i matična ploča, više ne dele jedno polje.

## [1.3.32.2] - 2026-12-15

- Video nadzor, arhiva: traka sa zelenom arhivom je za kamere sa mnogo snimljenih segmenata (npr. „CI - unutra 3“) stajala posle prvih 64 segmenata dana (npr. u 02:40), iako je snimač snimao do sada. Snimač vraća rezultate pretrage po stranicama, a aplikacija je čitala samo prvu; sada čita sve stranice. Snimak je na snimaču bio sačuvan, pa ništa nije izgubljeno.

## [1.3.32.1] - 2026-12-15

- Log video gateway-a: lozinka se sada maskira i u URL-enkodovanom obliku adrese (rtsp%3A%2F%2F...) kada sadrži specijalne znakove (npr. # ili @, enkodovane kao %23 i %40); ranije je takva lozinka ostajala vidljiva u logu

## [1.3.32] - 2026-12-15

- Automatska upozorenja (kamere, snimači, WiFi AP, štampači): jutarnji prolaz šalje sve trenutno aktivne probleme (prvi uspešan prolaz u danu), a ostali prolazi u toku dana šalju samo nove probleme. Problem koji nestane pa se vrati istog dana javlja se kao nov. Sledećeg dana, ako problem ostane, javlja se opet u jutarnjem mejlu. RF čitači ostaju kakvi jesu. Stanje se čuva u novim tabelama `alert_state` i `alert_day`; naslov mejla pokazuje „svi aktivni problemi" ili „novi problemi". Dnevni izveštaj o tonerima (07:20) i urgentni servis dele stanje štampača.
- Sigurnost logova video gateway-a: lozinke kamera više se ne ispisuju u logu (RTSP adrese se prikazuju kao `korisnik:***@`), a isto upozorenje o nedostupnoj kameri se u logu javlja najviše jednom na 10 minuta, uz napomenu koliko je puta ponovljeno.

## [1.3.31] - 2026-12-08

- Kamerne dozvole: posebno pravo „Preuzimanje“ odvojeno od „Snimci“ (VIDEO NADZOR → Dozvole za pristup)
  - Uz svako pravilo (sve kamere / snimač / pojedinačna kamera) sada postoje tri prekidača: Uživo, Snimci i Preuzimanje. Moguće je dati samo pregled snimaka bez preuzimanja isečka; Preuzimanje važi samo uz Snimci (uključivanje preuzimanja uključuje i snimke, a gašenje snimaka gasi preuzimanje)
  - Postojeće dozvole zadržavaju preuzimanje (migracija ne menja ničiji trenutni pristup); ograničenje se podešava ručno po dozvoli
  - Server odbija izvoz isečka („Preuzmi isečak“, brzi izvoz i stari izvoz) i otvaranje adresa stream.mp4/stream.m3u8 za snimke bez prava Preuzimanje; pregled snimaka u pregledaču radi kao do sada. Dugme „Preuzmi isečak“ se kod korisnika bez prava ne prikazuje
  - Dodavanje kamere u dozvolu (dugme štita u listi kamera) ima i izbor Preuzimanje; pregledi dozvola (po dozvolama, korisnicima i kamerama), filteri („Ima preuzimanje“, „Snimci bez preuzimanja“) i Excel izvoz imaju kolonu Preuzimanje
  - Napomena: ovo sprečava preuzimanje preko platforme; snimanje ekrana ne može da se spreči

## [1.3.30] - 2026-12-01
- Brži izvoz isečaka snimaka (Lista kamera → Snimci → Preuzmi isečak). Snimač se sada čita preko ISAPI preuzimanja brzinom mreže (2 minuta snimka za oko 12 s umesto 2 minuta), a **ffmpeg** seče traženi period i pravi MP4 bez ponovnog kodiranja (H.265 dobija oznaku `hvc1` da ga otvore Windows i Apple plejeri). Najduži isečak je 240 min (ranije 30). Period preko više fajlova snimača se spaja, a praznine bez snimka se navode u beleški. Izvoz radi u pozadini u redu čekanja (najviše 1 po snimaču i 3 ukupno), prozor može da se zatvori, napredak se vidi u listi „Moji izvozi“, gotov fajl se sam preuzima i stoji 24 h. Server sam bira način: kratak isečak pri kraju velikog fajla na snimaču i dalje ide starim načinom (reprodukcija u realnom vremenu) jer je brži; isto važi ako ffmpeg nije instaliran ili snimač ne odgovara. Zahteva ffmpeg na serveru (Linux: `sudo apt install ffmpeg`; dev Windows: `bin/ffmpeg.exe`, nije u repozitorijumu). Nova tabela `clip_exports` nastaje sama; privremeni fajlovi su u `data/clip_exports/`. Podešavanja (neobavezno, u `.env`): `FFMPEG_PATH`, `CLIP_MAX_MINUTES`, `CLIP_KEEP_HOURS`. Prava kao do sada (snimci te kamere), svako vidi samo svoje izvoze, upis u Evidenciju `camera.clip`.
- Naziv kamere je veza ka pregledu te kamere (`/kamera/<id>`, ista kao u Excel izvozima) i otvara se u novom tabu. Važi u VIDEO NADZOR → Dozvole za pristup (pregledi po dozvolama, korisnicima i kamerama, editor dozvole, Proveri korisnika) i u Korišćenje kamera (pregled, po korisniku, po kameri, dnevnik sesija, spisak „uživo“). Klik na naziv ne otvara i ne zatvara red u tabeli. Samo prikaz, bez izmena na serveru i u bazi.

## [1.3.29] - 2026-11-30
- Nova podsekcija VIDEO NADZOR → Korišćenje kamera: beleži se ko je gledao koje kamere, kada i koliko dugo, i na koji način: **pojedinačno** (prozor kamere iz liste, dvoklik/uvećanje u tabu, veza iz Excela), **monitoring tab** (ćelije taba, i u zasebnom prozoru), **snimci**, i posebno **lista kamera** (sličice koje se same puštaju; podrazumevano se ne računaju u gledanje). Beleži pregledač (core/view-tracker.js) javljanjima na ~30 s, a server proverava prijavu i pravo na kameru; prekid kraći od 30 s nastavlja istu sesiju, sesije bez javljanja zatvaraju se same posle 90 s, a prozor pokriven drugim prozorom i dalje se računa kao aktivna sesija (skriveni prozor plejer ionako gasi posle 5 s). Pojedinačne sesije se čuvaju 90 dana, dnevni zbir trajno. Podsekcija ima traku **Uživo** (broj korisnika i kamera koje se trenutno gledaju; klik prikazuje ko šta gleda, po korisniku ili po kameri), pregled sa kontrolnom tablom (ukupno vreme, način gledanja, po satima i danima, najgledanije kamere, najaktivniji korisnici), **Po korisniku** i **Po kameri** (sa detaljima, pretraga sa pilulama, filter „Nikad gledane“), **Dnevnik sesija**, filtere (period, način, lokacija, snimač, najkraća sesija) i izvoz u Excel (svaki izabrani korisnik ili kamera u svom listu, sesije u svom redu, uz vezu „Otvori kameru“). Pristup samo za Super admina i uloge sa novom stavkom „Korišćenje kamera“ (posebno pravo, ne nasleđuje se sa sekcije); otvaranje pregleda i izvoz upisuju se u Evidenciju. Nove tabele `camera_view_sessions` i `camera_view_daily` nastaju same pri pokretanju.

## [1.3.28] - 2026-11-30
- Video nadzor → Lista kamera: na svakoj kameri je novo dugme „Dodaj kameru u dozvolu“ (pored dugmeta za dodavanje u monitoring tab), vidljivo samo onima koji upravljaju kamernim dozvolama (Super admin ili stavka „Dozvole za pristup kamerama“). Otvara prozor sa svim kamernim dozvolama i prikazom šta svaka već daje za tu kameru (uživo / snimci i preko čega: sve kamere, snimač ili pojedinačno); biraju se prava i klikom na „Dodaj“ kamera se upisuje kao pojedinačno pravilo u dozvolu (postojeća pravila se ne diraju, prava se samo dopunjuju). Server proverava pravo upravljanja i upisuje promenu u Evidenciju.
- Loader stranice: pokriva celu vidljivu oblast sadržaja (ranije samo deo, pa donji redovi nisu bili pokriveni) i ostaje na mestu pri skrolovanju (ranije se pomerao sa sadržajem). Pozadina je malo jača radi čitljivosti

## [1.3.27] - 2026-11-27
- Dugmad u prozorima (modalima) prate dizajn platforme: Sačuvaj čvorište i Sačuvaj liniju su žuta kao ostala čuvanja (umesto ljubičastog); dugmad za brisanje su crvena kao u ostalim prozorima; dugme za preuzimanje snimka je žuto. Ti prozori su koristili klase koje nisu imale stil
- Lista kamera (Video nadzor): živi tok se pokreće samo za pločice koje su u vidnom polju (ili tik uz njega, 200 px), a ostale prikazuju poslednju sliku. Kad pločica izađe iz vidnog polja, tok se gasi i vraća se slika; kad uđe, tok se pokreće ponovo (postepeno, 100 ms između pločica). Ranije su svih do 26 pločica na strani istovremeno vukle tok. Pregledači bez `IntersectionObserver` rade kao ranije.
- Gateway (go2rtc): pri svakom pokretanju iz `config/go2rtc.yaml` se brišu zaostali `playback_*` i `export_*` tokovi. go2rtc ih upisuje u konfiguraciju zajedno sa RTSP lozinkom snimača, pa su ostajali zauvek ako se playback ne zaustavi uredno.
- Čvorišta: uživo osvežavanje (SSE) proveravalo je pogrešno polje (`data.event`), pa se lista nije osvežavala kad drugi korisnik doda, izmeni ili obriše čvorište; sada proverava `data.type`.

## [1.3.26] - 2026-11-27
- Video uživo: manje nepotrebnog rada i sigurniji gateway (optimizacija, faza 2D), bez promene izgleda:
  - Monitoring: kad uvećate jednu kameru (dvoklik), tokovi ostalih, skrivenih ćelija se gase (ranije su svi nastavljali da dekodiraju i troše mrežu, do 63 toka), a pri povratku na grid se postepeno ponovo pokreću. Ćelija koja bi se u međuvremenu pokrenula (npr. posle promene statusa kamere) ne pokreće tok dok je neka druga uvećana.
  - Video plejer: ispravljeno curenje slušalaca `visibilitychange` (svaka pločica ga je dodavala na `document`, a nikad nije skidala, pa je svako ponovno crtanje liste kamera ostavljalo još jedan i držalo uklonjenu pločicu u memoriji); sada se skida kad se pločica ukloni i vraća ako se vrati u stranicu.
  - Gateway (go2rtc): server više ne restartuje go2rtc (što prekida sve tokove svih gledalaca) čim jedna provera od 1 s ne uspe. Ako je proces zaista ugašen, pokreće se odmah kao i ranije; ako je samo zauzet, čeka se do ~7 s (3 pokušaja sa rokom od 2 s) pre restarta; ishod provere važi 5 s. Kad korisnik zatvori tok, odmah se prekida i veza ka go2rtc-u.

## [1.3.25] - 2026-11-27
- Manje pozadinskog rada servera (optimizacija, faza 2C), bez promene funkcionalnosti:
  - Grupe korisnika iz Microsoft Graph-a osvežavaju se na 10 min (bilo 30 s po aktivnom korisniku): manje Graph poziva i nema rizika od ograničenja (429). Promena grupe u Microsoft 365 važi do 10 min kasnije; ručno osvežavanje prava (forceRefresh) i dalje važi odmah. Graph pozivi imaju rok od 15 s (zaglavljen poziv više ne drži osvežavanje korisnika), a istovremeni zahtevi za token dele jedan zahtev.
  - Mesečno zakazano uzimanje slika kamera (traje 15–25 min) ide kroz isti scan lock kao ostala skeniranja, pa se ne preklapa sa skeniranjem kamera i proverom snimača (Sophos/WAN). Ručno pokrenuto uzimanje slika radi kao ranije.
  - Uklonjene dve nekorišćene skripte (`public/js/core/api.js`, `public/js/core/modal.js`) koje nijedna stranica nije učitavala.

## [1.3.24] - 2026-11-27
- Brža i odzivnija platforma u pregledaču (optimizacija, faza 2B, prvi deo; plan: `docs/OPTIMIZACIJA_PLAN.md`), bez promene funkcionalnosti:
  - Promena stranice: loader se zadržava najmanje 100 ms (bilo 450 ms), pa stranice deluju trenutno; i dalje se vidi ako podaci stvarno kasne.
  - Polja za pretragu reaguju posle 300 ms pauze u kucanju (bilo 800 ms).
  - Moduli Oprema, MTS, Mrežna oprema i Čvorišta dele jednu SSE vezu za žive događaje (`public/js/core/sse.js`) umesto četiri; pregledač sme samo 6 istovremenih veza ka serveru, pa je ranije posle obilaska ove četiri stranice ostajalo 2 za sve ostalo (podatke, slike, skripte).
  - Stil: moduli koje je `style.css` učitavao preko `@import` sada su običan `<link>` u `index.html` i `monitor.html` (isti redosled), pa se preuzimaju paralelno, a ne tek posle `style.css`.
  - Pokretanje: odgovor `/auth/me` koji učita `access.js` koristi se i za widget prijave (ranije dva ista zahteva). Provera polja pretrage (✕ dugme) radi na 1 s i ne radi dok je prozor skriven.

## [1.3.23] - 2026-11-27
- Manje opterećenje servera (optimizacija, faza 2A; plan: `docs/OPTIMIZACIJA_PLAN.md`), bez promene funkcionalnosti:
  - Sinhronizacija sa starom bazom (MSSQL .121.20): provera na 15 s umesto na 3 s; pri promeni se podaci čitaju pa upisuju u jednoj transakciji, a oprema i detalji se upisuju samo ako se zaista razlikuju (ranije se svih ~1400 redova prepisivalo pri svakoj promeni uz višesekundno blokiranje servera). Kad stara baza nije dostupna, veza se pravilno zatvara i ponovni pokušaji idu sve ređe (15 s do 5 min), webhook i dvostruki upis se odmah povezuju.
  - Navision: rezultati pretrage zaposlenih pamte se 45 s, nakon greške veze server 30 s ne pokušava ponovo (umesto čekanja 5 s po zahtevu), a povezivanje telefona sa zaposlenima koristi mapu umesto pretraživanja za svaki broj (MTS lista i izvoz).
  - Kamere i LAN uređaji: kad je keš skeniranja istekao, `/api/cameras`, `/api/cameras/offline` i `/api/network/devices` odmah vraćaju poslednje podatke, a novo skeniranje ide u pozadini (isti tempo i isti scan lock). Prvi poziv bez podataka, „osveži“/force i zakazane provere rade kao ranije. Lista nedostupnih kamera pamti se 60 s. Switches: keš po IP adresi (ranije jedan zajednički, pa je druga IP adresa mogla dobiti podatke prvog switcha).
  - Prijava i prava: korisnik iz sesije se čita jednom po zahtevu (ranije 3 puta), potpis cookie-ja i ključ keša prava se ne računaju iznova, a Graph osvežavanje grupa proverava se bez dodatnog čitanja sesije. Odjava i promena role važe od sledećeg zahteva kao i ranije.
  - Status kamera: upis u bazu samo kad se rezultat zaista promenio, ceo spisak u jednoj transakciji; pripremljene SQL naredbe za sesiju, prava i kamere se ne kompajliraju pri svakom zahtevu.
  - Baza: dodati indeksi (oprema po prostoriji/lokaciji/objektu/kodu, prostorije, objekti, kamere po snimaču). Server se pokreće brže (biblioteka za sertifikat se učitava tek kad treba). Auto-ažuriranje servera pokreće `npm ci` i build sa niskim prioritetom (`nice`) da ne usporava rad uživo (važi posle ponovnog pokretanja `deploy/install-services.sh`).

## [1.3.22] - 2026-11-26
- Brže učitavanje platforme (optimizacija, faza 1; plan: `docs/OPTIMIZACIJA_PLAN.md`), bez promene funkcionalnosti:
  - Server sada kompresuje odgovore (brotli/gzip): početna stranica 470 → 64 KB, `app.js` 520 → ~100 KB, DMS izveštaj 5,5 MB → ~0,9 MB. Tokovi uživo (video, SSE osvežavanje) se ne kompresuju. Novi paket `compression`.
  - JS/CSS/HTML više nisu `no-store`: pregledač ih čuva, ali pre svakog korišćenja pita server (ETag → odgovor 304 bez prenosa); posle ažuriranja servera korisnik i dalje odmah dobija novi kod.
  - Ikone (Lucide), fontovi (Inter, Outfit, JetBrains Mono) i biblioteke DMS-a (SheetJS, Chart.js) služe se lokalno iz `public/vendor` i `public/fonts` (zakucane verzije), umesto sa interneta (unpkg, Google Fonts, cdnjs): prvi prikaz više ne čeka spoljne servere i radi i bez interneta.
  - DMS: ispravljena provera keša izveštaja (regex bez `\`) zbog koje se svaki zahtev ponovo sinhrono parsirao 5–10 MB Excel/JSON i zamrzavao ceo server; sada se keš koristi (zahtev ~0,1 s, ponovni ~0,02 s).
  - Klik na stavku menija više ne obrađuje se dvaput (bila su dva slušaoca): podaci se vuku i crtaju jednom, kamere se ne montiraju i razmontiraju dvaput, a stranica Switches šalje jedan prinudni SNMP poziv umesto dva.
  - Telemetrija Kontrolne table (`/api/status`, `/api/stats`) osvežava se na 15 s (bilo 4 s) i samo dok je Dashboard otvoren i prozor vidljiv; pri povratku se osvežava odmah.
  - Pozadinske čestice crtaju se na 30 fps (kretanje isto), miruju uz otvoren prozor ili stranice CCTV i Monitoring, i poštuju „smanji animacije“ sistema.
  - Baza: `initSchema()` se izvršava jednom po vezi (ranije pri svakom čitanju kamera/štampača/snimača, pa i pri svakom video zahtevu); podešen keš, privremeni podaci u memoriji, ograničen WAL fajl i povremeno sažimanje (`wal_checkpoint`, `optimize`).
  - Dnevnik servera u memoriji ograničen na 1000 zapisa; pozadinski zahtevi (status, statistika, status kamera, video) ne ulaze u log; veze ostaju otvorene do 65 s (manje ponovnih TLS rukovanja); neuhvaćena odbijena obećanja se samo beleže u log; servis dobija `NODE_ENV=production` (uz ponovno pokretanje `deploy/install-services.sh` na serveru).

## [1.3.21] - 2026-11-26
- Dugme „Nazad“ (i „Napred“) pregledača radi na platformi: svaka promena stranice je novi korak u istoriji, pa Nazad vraća na stranicu koju si prethodno gledao, umesto da napusti platformu. Ponovni klik na istu stranicu, prvo učitavanje i preusmerenje (kad nemaš pravo na traženu stranicu) ne prave nove korake; ručna izmena adrese (npr. `#logs`) takođe menja stranicu. Nazad ne zatvara otvoren prozor niti vraća unutrašnje kartice stranice
- AI platforma, faza 0 (plan: `docs/AI_PLATFORMA_PLAN.md`): uklonjena stranica NOLEKO AI → „AI agent prototip“ (stavka u meniju i u pravima rola, API `/api/ai-agent`, ekran, skripta i stil). Pri pokretanju servera jednom se brišu njegove tabele `ai_conversations` i `ai_messages`, prava `noleko.agent_prototip` u rolama i radni folder `data/ai-agent-workspace`. Logika pokretanja Claude CLI-ja je sačuvana u `src/services/ai/providers/claudeCliRunner.ts` kao osnova za rezervni provajder nove AI platforme. Stranice „AI razvojni plan“ i „Fazni razvoj“ ostaju.
- Veza ka kameri (/kamera/<ID kamere>, npr. iz Excel izvoza dozvola) otvara laku samostalnu stranicu samo sa video prikazom te kamere uživo (bez učitavanja cele platforme, menija i ostalih skripti, pa se otvara brzo; podrazumevano brzi prikaz, uz dugmad HD, Ceo ekran i „Otvori u platformi“ za snimke i ostalo). Server pri otvaranju proverava prijavu, pristup platformi i dozvolu za kameru: ko nije prijavljen prvo se prijavi pa se vraća na kameru, ko nema dozvolu dobija poruku na toj stranici.
- Stranica kamere iz Excel veze: ispravljen prvi pokušaj posle prijave (kamera se nije prikazivala dok se ne klikne „Pokušaj ponovo“). Stranica je pokretala video pre nego što se učitao video plejer, pa se prvi put nije povezivala; sada sačeka plejer, a ako se video ipak ne pojavi za nekoliko sekundi, sama jednom ponovo pokuša.

## [1.3.20] - 2026-11-26
- Kamere na snimaču Pogon 8 i BBC (kanali 1–24) više se ne zovu sve „nove kamere Pogon 8 i BBC“: dobile su nazive koje imaju na uređaju („Hala - Pogon8“ i „Camera 02“ ... „Camera 24“, kanal 6 je na uređaju „Camera 01“), očitane sa kamera.
- Izvoz pregleda dozvola u Excel: pored svake kamere je kolona „Otvori u platformi“ sa vezom (/kamera/<ID kamere>, adresa portala iz PUBLIC_URL). Klik otvara Video nadzor sa kamerom uživo; ko nije prijavljen prvo se prijavi pa se vraća na kameru. Ko nema pristup platformi dobija stranicu „pristup odbijen“, a ko nema dozvolu za tu kameru poruku da je ne može da gleda.

## [1.3.19.1] - 2026-11-26
- Trake za skrolovanje imaju isti izgled na celoj platformi (tanka zlatna traka na tamnoj podlozi, kao ranije u tabelama), i u meniju, prozorima, listama, DMS-u, NOLEKO stranicama, na stranici za prijavu i u zasebnom prozoru Monitoringa. Pravilo je zajedničko za svaki element (`public/css/base/scrollbars.css`), pa i svaki budući element automatski dobija taj izgled; lokalna pravila za izgled trake su uklonjena

## [1.3.19] - 2026-11-26
- Kamere i snimači: kamera se sada uvek povezuje sa snimačem iz evidencije (po ID-ju), a ne samo upisanim tekstom. U obrascu za dodavanje i izmenu kamere polje „Snimač“ je izbor iz evidencije snimača (uz opciju „Bez snimača“); server odbija snimač koji ne postoji i pri izmeni menja i naziv i vezu. Ranije ručno dodate kamere nisu bile povezane sa snimačem, pa su ispadale u „Kamere bez snimača“ i nisu ulazile u dozvole „po snimaču“. Povezano je pet kamera sa njihovim stvarnim snimačem (očitano sa snimača): CI - raskrsnica, Šator šrafovske robe 1 i 2 (Pogon 8 i BBC), Pogon 6 KV Unutra 16 i Hikvision 192.168.125.106 (KV Plava Hala).

## [1.3.18] - 2026-11-25
- Nazivi su razdvojeni: u SERVER → Korisnici i role ostaju **role**, a u VIDEO NADZOR → Dozvole za pristup to su sada **dozvole** (kamerne dozvole): u svim tekstovima, pregledima, izvozu u Excel i deljenju Monitoring tabova. Naziv rola i kamernih dozvola je jedinstven samo unutar svoje vrste, pa se npr. rola i dozvola mogu zvati isto („Video nadzor – Supervizor“). Pri pokretanju se tabela rola jednom obnavlja (uklanja se ograničenje jedinstvenog naziva za sve role zajedno); postojeći podaci, dodele i prava ostaju netaknuti. Pri prvoj deobi rola na produkciji, kamerna dozvola dobija isti naziv kao rola iz koje je nastala.

## [1.3.17] - 2026-11-25
- Role su podeljene na dve vrste. Standardne role (SERVER → Korisnici i role) određuju samo ko može da otvori koju sekciju i stranicu, a pristup kamerama se podešava u kamernim rolama u novoj podsekciji VIDEO NADZOR → Dozvole za pristup (uživo i snimci, sve kamere / snimač / grupa / pojedinačna kamera, dodele korisnicima i AD grupama, grupe kamera). Kamerna rola sama otvara Listu kamera i Monitoring, pa korisnik kojem treba samo pogled na kamere ne mora da ima i standardnu rolu. Pri prvom pokretanju svaka postojeća rola koja ima prava na kamere deli se automatski na standardnu (zadržava dozvole za sekcije) i novu kamernu „<naziv> (kamere)“ sa istim pravima na kamere i istim dodelama, tako da niko ne dobija niti gubi pristup; deljenja Monitoring tabova prelaze na kamernu rolu.
- Nova posebna dozvola „Dozvole za pristup (kamerne role)“ u katalogu (VIDEO NADZOR): ko je ima (Izmena) sme da pravi i menja kamerne role, grupe kamera i njihove dodele, ali ne i standardne role. Ne nasleđuje se sa nivoa cele sekcije VIDEO NADZOR. Pažnja: ko upravlja kamernim rolama može sebi da dodeli bilo koju kameru, pa je dozvolu treba davati samo pouzdanim osobama.
- Monitoring, deljenje taba: tab se sada deli sa kamernim rolama (one određuju koje kamere članovi vide).
- VIDEO NADZOR → Dozvole za pristup, tri nova pregleda dozvola, svaki sa pretragom, filterima i izvozom u Excel (izvoz poštuje trenutnu pretragu i filtere; svaki Excel ima list sa pregledom i list sa detaljem pogodnim za filtriranje): „Pregled rola“ (po roli: pristup kamerama, korisnici, AD grupe, poznati članovi AD grupa i kamere), „Pregled korisnika“ (ko koristi kamere, kroz koje role i koje kamere vidi, uključujući Super admine) i „Pregled kamera“ (po kameri: koje role, AD grupe i korisnici je mogu gledati; može se naći i kamere kojih niko ne vidi). Filteri: dodela, pravo (uživo/snimci), lokacija, snimač, tip kamere, rola, izvor (direktno / preko AD grupe / Super admin), samo kamere bez pristupa ili u više rola. Korisnici iz AD grupa navode se samo ako su se bar jednom prijavili na platformu.
- Pregledi dozvola za kamere: Super admini su uračunati u sve preglede (u pregledu rola kao ugrađena rola „Super admin“ koja vidi sve kamere, u pregledu kamera kao rola i korisnici svake kamere); pregled rola pretražuje samo nazive rola; pregled korisnika u svakom redu prikazuje nazive kamera koje korisnik vidi (prvih šest, ostale posle klika na „+N više“), a ne samo broj.
- Izvoz pregleda dozvola u Excel je preuređen: prvi list „Pregled“ ima jedan red po stavci (naziv je veza na njen list), a svaka izvezena rola, korisnik ili kamera dobija **svoj list** sa zasebnim tabelama jednu ispod druge (podaci; spiskovi rola, AD grupa, korisnika; kamere), uvek jedna stavka po redu, uz prava uživo / snimci i rolu kroz koju je pristup dobijen (Super admini uključeni). Ako je stavki više od 80, pojedinačni listovi se ne prave (nepregledno), već zajedničke tabele sa po jednom stavkom u redu. Izvoz poštuje trenutnu pretragu i filtere.
- Pregled korisnika: pretraga traži samo po imenu i prezimenu korisnika (ne i po mejlu, roli ili kameri); ostali filteri rade kao ranije.
- Pregledi dozvola za kamere: pretraga radi kao biranje primaoca u Outlook-u. Dok se kuca, nudi se lista osoba (pregled korisnika), rola (pregled rola) ili kamera (pregled kamera); izabrana stavka postaje pilula u polju za pretragu (× ili Backspace je uklanja, strelice i Enter biraju iz liste). Prikazuju se samo izabrane stavke, pa se u izvoz u Excel može uključiti više osoba, rola ili kamera odjednom. Bez pilula, ukucani tekst i dalje sužava listu.
- Ručne grupe kamera su ukinute (ista stvar se radi kopiranjem role). Postojeća pravila po grupi automatski se pretvaraju u pravila po kameri za sve članove grupe (niko ne gubi pristup), a grupe se brišu.

## [1.3.16] - 2026-11-24
- Monitoring, traka tabova na manjem ekranu: umesto vodoravne trake za skrolovanje, kad tabovi ne staju pojavljuju se strelice levo/desno (pomeraju traku za oko tri četvrtine širine; siva strelica znači da se dalje ne može), a traka se pomera i točkićem miša preko tabova. Pored dugmeta „+“ je dugme „Svi tabovi“ (sa brojem tabova) koje otvara spisak svih tabova, odvojeno „Moji tabovi“ i „Deljeni sa mnom“, sa brojem kamera i označenim aktivnim tabom; klik prebacuje na tab i pomera traku do njega. Kad ima više od 8 tabova, spisak ima pretragu (Enter bira prvi pronađeni tab). Kad svi tabovi staju, traka izgleda kao ranije, bez strelica i bez dugmeta „Svi tabovi“

## [1.3.15] - 2026-11-24
- Mreža → Kamere: šest dugmadi iznad liste (Pronađi novu kameru, Dodaj po IP adresi, Analogni kanali, Osveži slike kamera, Izvezi u Excel, Sinhronizuj podatke) sada su u jednom dugmetu „Servisni meni“ sa padajućim spiskom. Meni se zatvara posle izbora, klikom van njega i tasterom Esc. Stavke za koje korisnik nema pravo ne prikazuju se, kao i ranije; „Osveži slike kamera“ sada vide samo korisnici sa pravom izmene kamera. Servisni meni je zajednička komponenta (`public/js/core/service-menu.js` + `public/css/components/service-menu.css`) i može se koristiti i na drugim stranicama
- Monitoring, dodela kamera u tabu: pored filtera po snimaču sada postoji i filter po lokaciji kamere (sa brojem kamera po lokaciji). Filteri se kombinuju: brojevi kod snimača važe za izabranu lokaciju, a „Popuni“ prazna polja puni kamerama iz trenutnog filtera (lokacija, snimač i pretraga). Pretraga kamera u Monitoringu sada nalazi kameru i po lokaciji

## [1.3.14] - 2026-11-24
- Jedinstven loader na svim stranicama platforme: dok se stranica učitava, preko njenog sadržaja stoji isti loader (kružić platforme, tekst „Učitavanje: naziv stranice…“ i traka). Pri svakoj promeni stranice (i na budućim stranicama) loader se prikaže odmah i stoji najmanje ~0,45 s, a duže ako stranica još čeka podatke. Prikazuje se i pri ponovnom učitavanju posle radnje korisnika (filter, strana u tabeli, osvežavanje), ali tek ako traje duže od ~0,15 s, da kratka osvežavanja ne trepću; pozadinsko automatsko osvežavanje ga ne prikazuje. Ako server ne odgovori, na vrhu stranice se pojavi traka sa dugmetom „Pokušaj ponovo“. Pokretanje platforme ima isti loader preko celog ekrana. DMS stranice koriste isti loader (sa trakom napretka); stari DMS loader je uklonjen. Zajednička komponenta: `public/js/core/page-loader.js` + `public/css/components/page-loader.css`
- Monitoring, kreator šablona: šablon i tab mogu imati do 64 polja (cela mreža 8×8). Ranije je limit bio 25, pa npr. mreža 5×6 nije mogla da se popuni i u tab nije moglo da se ubaci više od 25 kamera. Limit je podignut na serveru i u pregledaču. Napomena: tab ili šablon sa više od 25 polja prolazi sinhronizaciju tek kad i drugi server ima ovu verziju
- Kamere, dostupnost uživo: kamere koje su na ekranu (Mreža → Kamere, tekuća strana; Video nadzor; Monitoring tab; zaseban prozor Monitoringa) proveravaju se odmah pri otvaranju i ponovo na svakih 30 s dok je prikaz otvoren. Ranije je status dolazio samo iz zakazane provere (5 puta dnevno), pa je npr. „KV - portirnica“ bila offline, a lista je pokazivala online. Nema stalne provere u pozadini: provera staje kad se napusti prikaz ili kad tab pregledača nije u prvom planu. Rezultat se na serveru pamti 25 s, pa više korisnika koji gledaju iste kamere ne pravi duple upite; proverava se najviše 4 kamere istovremeno u Čačku i 2 preko WAN-a (Kraljevo). Status i vreme promene čuvaju se u novoj tabeli `camera_status`, pa uz offline kameru piše „od 10:42“; u tabelu upisuje i zakazana provera
- Kamere, tačnija provera: kamera je živa samo ako stvarno odgovori (bilo kakav HTTP odgovor na portu 80 ili RTSP odgovor na portu 554), a ne kad se samo otvori veza na port. Kada ne odgovori, proverava se još jednom sa dužim čekanjem. Analogni kanal je offline kada ne odgovara njegov snimač. Isto važi i za zakazanu proveru i mejl o offline kamerama (problem od 13.11, kada je ugašena kamera ispala online)
- Kamere, poslednja slika: za svaku kameru čuva se po jedna slika (`data/snapshots/<id>.jpg`, nova zamenjuje staru, bez istorije). Slike se uzimaju automatski jednom mesečno (prvog radnog dana od 10:30; ako tada nije urađeno, prvog sledećeg radnog dana posle 10:30), kamera po kamera sa pauzom, samo sa sačuvanim lozinkama i bez ponavljanja. Ručno: dugme „Osveži slike kamera“ u Mreža → Kamere (sve kamere, u pozadini, sa brojačem) i dugme sa slikom kod svake kamere. Neuspela slika ne briše dobru, pa offline kamera zadržava poslednju uspešnu sliku. Mesečno uzimanje radi samo gde je uključen raspored (produkcija)
- Kamere, offline prikaz: u Monitoringu, zasebnom prozoru i Video nadzoru offline kamera umesto snimka uživo prikazuje poslednju sliku (zatamnjenu) sa natpisom „OFFLINE · od 10:42 · slika od 03.11.“, bez pokušaja puštanja toka; kad se kamera vrati, snimak uživo se pokreće sam. U Mreža → Kamere uz offline status piše „od …“, a prelaskom mišem preko dugmeta sa slikom vidi se poslednja slika (klik je otvara)
- Monitoring, kreator šablona radi bez zastajkivanja. Prozori Monitoringa više nemaju zamućenu pozadinu: ispod njih su kamere uživo, pa je pregledač za svaki frejm videa i svaki pokret miša ponovo računao zamućenje (dva sloja, jer kreator stoji iznad prozora za novi tab). Pozadina je sada puna tamna. Pomeranje, crtanje i menjanje veličine polja crta se najviše jednom po frejmu ekrana i samo kad miš pređe u drugu ćeliju mreže; zauzetost mreže i dimenzije platna računaju se jednom na početku prevlačenja, a ne na svaki pokret, i običan klik na polje više ne iscrtava kreator dvaput

## [1.3.13] - 2026-11-23
- Mreža → Kamere: pilule iznad liste sada filtriraju po **lokaciji** kamere (ranije su filtrirale po snimaču, iako su se zvale lokacije, pa je npr. „Cinkara“ pokazivala kamere sa snimača Cinkara, a ne sa lokacije Cinkara). Može se izabrati više lokacija odjednom; prelazak mišem preko pilule pokazuje broj kamera na toj lokaciji. Filter po snimaču ostaje u padajućem meniju i kombinuje se sa pilulama. Izvoz u Excel navodi i izabrane lokacije, a „Prikaži kamere“ sa spiska snimača poništava izbor lokacija da bi se videle sve kamere tog snimača

## [1.3.12.1] - 2026-11-23
- Bočni meni: otvaranje i zatvaranje sekcija je ravnomerno i tečno. Animacija je ranije računala kao da je svaka sekcija visoka 3000 px (a visoke su 94–430 px), pa je zatvaranje oko četvrt sekunde stajalo pa naglo padalo, a otvaranje odmah skakalo do kraja. Sada se animira stvarna visina sekcije, krivom koja kreće odmah u kadru klika i usporava na kraju (otvaranje 260 ms, zatvaranje 200 ms). Evidencija više ne naraste naknadno posle otvaranja: brojevi pored stavki stižu tek posle klika i ranije su prelamali red u dva; oznaka broja sada od početka zauzima isto mesto, a ako se sadržaj ipak promeni tokom animacije, sekcija glatko nastavi do nove visine. Stavke menija se tokom animacije više ne sabijaju (ranije su se redovi u dva reda skupljali pa na kraju „ispravljali“, pa je sekcija naknadno rasla), a mesto za traku za skrolovanje je uvek rezervisano, pa se širina menija ne menja kad se sekcija otvori

## [1.3.12] - 2026-11-23
- Modalni prozori na celoj platformi više se ne zatvaraju klikom van prozora (na tamnu pozadinu), da se uneti podaci ne izgube slučajnim klikom. Zatvaraju se samo X-om ili dugmetom prozora (Otkaži, Sačuvaj…); taster Esc i dalje zatvara
- Sve pretrage na platformi (spiskovi uređaja, evidencije, šifarnici, kamere, role, DMS, izbor zaposlenog u formama) kreću tek kad korisnik prestane da kuca 0,8 sekundi, a ne na svaki otkucani znak. Enter pokreće pretragu odmah, a brisanje polja odmah vraća pun spisak. Pravilo je zajedničko (`public/js/core/search-delay.js`), pa važi i za buduća polja za pretragu
- Svako polje za pretragu ima ✕ za poništavanje (pojavi se čim u polju ima teksta; klik briše pretragu i odmah vraća pun spisak). Polja koja su ga već imala zadržavaju svoje; ostala ga dobijaju automatski (računari, serveri, ostali uređaji, portovi sviča, role, Monitoring, izbor zaposlenog u formama, WiFi klijenti, DMS). Pretrage portova sviča i DMS tabela (Podaci, Oscilacije, Sektori) reaguju na unos kao i ostale (ranije na pritisak tastera, bez čekanja)
- Pretraga po više reči na celoj platformi: upit se deli na reči i zapis se prikazuje ako sadrži SVAKU reč, u bilo kom polju i bilo kojim redom (npr. „odrzavanje analog“ nalazi analogne kamere na Održavanju, „marko laptop“ laptopove zadužene na Marka). Velika i mala slova i kvačice se ne razlikuju (č/ć → c, š → s, ž → z, đ/dj → d). Važi za spiskove uređaja i kamera, evidencije (oprema, mrežna oprema, čvorišta, linije, MTS, softver), šifarnike, role, Monitoring, DMS i evidenciju događaja. Zajedničko pravilo: `public/js/core/search-match.js` (ekran) i `src/utils/searchMatch.ts` (server, SQLite funkcija `unorm`); pretraga zaposlenih iz Navision-a ide reč po reč

## [1.3.11.1] - 2026-11-20
- Video nadzor → Monitoring: vlasnik taba može direktno u prikazu taba da prevuče kameru na drugo polje (i na prazno) i tako zameni mesta kamerama; novi raspored se odmah čuva u bazi, bez otvaranja izmene taba. Strimovi se pri zameni ne prekidaju (polja samo menjaju položaj). Polje na koje se spušta je označeno („Zameni mesta“), prevlačenje je isključeno dok je kamera uvećana, a tuđi deljeni tabovi i zaseban prozor ostaju samo za gledanje. Ako čuvanje ne uspe, javlja se greška i raspored se vraća sa servera

## [1.3.11] - 2026-11-20
- Mreža → Kamere: novo dugme „Izvezi u Excel“ izvozi trenutni prikaz liste kamera (sa primenjenim filterima, pretragom i svim stranama) u .xlsx. Dokument je u stilu platforme (tamno zaglavlje, zlatna linija, zebra redovi, obojen status) i ima logotip kompanije, uz opis filtera i datum izvoza
- Pretraga kamera (Mreža → Kamere, Video nadzor → Lista kamera, Monitoring → izbor kamera): kucanje „analog“ sada pronalazi sve analogne kamere (i one bez te reči u nazivu, npr. „Camera 01 Iza“ sa snimača); pretraga po „analogni kanal“ i „Analog 3“ takođe radi
- Mreža → Kamere: kartice iznad liste rade kao brzi filteri. „Ukupno u bazi“ uklanja sve filtere i pretragu, „Opseg 192.168.124.X“ i „Opseg 192.168.125.X“ prikazuju samo kamere iz tog opsega, a nova kartica „Analogne kamere“ samo analogne; ponovni klik na istu karticu vraća sve. Aktivna kartica je obeležena okvirom u svojoj boji, a filter važi i za izvoz u Excel
- Mreža → Kamere: pilule lokacija više nisu ograničene na jednu. Klik na pilulu je dodaje u izbor (može se izabrati više lokacija odjednom), ponovni klik je uklanja, a „Sve Lokacije“ poništava izbor. Padajuća lista snimača i dalje bira jedan snimač, a kad je izabrano više, prikazuje „Izabrano snimača: N“; izabrane lokacije se navode i u Excel izvozu
- Mreža → Kamere: zaglavlje Excel izvoza ima tamnu traku sa belim logotipom levo i naslovom desno (kao na platformi); logotip je ranije bio beo na beloj pozadini i nije se video

## [1.3.10.2] - 2026-11-18
- Video nadzor → Monitoring → „Povuci tabove“: dugme tokom preuzimanja piše „Preuzimanje u toku…“, a plutajuće poruke javljaju početak, rezultat (dodato / zamenjeno / preskočeno) ili grešku; uz preskočene tabove se navodi i razlog

## [1.3.10.1] - 2026-11-18
- Privremeno: povlačenje Monitoring tabova sa drugog servera (produkcija ↔ dev). Dugme „Povuci tabove“ u Video nadzor → Monitoring (samo Super admin) pregleda tabove sa drugog servera (vlasnik, naziv, broj polja, koliko kamera nedostaje) i preuzima izabrane; postojeći tab istog vlasnika i naziva se preskače ili zamenjuje po izboru. Kamere se mapiraju po IP adresi (ne po ID-u), a kamere kojih nema na ovom serveru ostaju prazna polja uz upozorenje. Lokalni tabovi se ne brišu, pre upisa se pravi rezervna kopija, a upis ide u audit. Uključuje se sa MONITORING_SYNC_ENABLED=true u .env na oba servera (bez te promenljive dugme i izvoz su isključeni), pa se lako uklanja. Pri uvozu se za svakog vlasnika sa drugog servera bira korisnik na ovom serveru (ili se unosi drugi e-mail), pa ključevi vlasnika ostaju ispravni. Deljenja sa rolama i šabloni se ne prenose

## [1.3.10] - 2026-11-18
- Analogne kamere preko snimača: na hibridnim snimačima (DVR) analogni kanali mogu da se prate uživo, u monitoringu i u arhivi kao i IP kamere. Novo dugme „Analogni kanali“ u Mreža → Kamere pročita sa izabranog snimača spisak analognih kanala (samo čitanje, po jedna slika sa svakog kanala), pokaže koji kanali daju signal i upiše izabrane u evidenciju sa nazivom koji se može izmeniti. Kanal se vodi kao kamera tipa „Analogna“ sa oznakom „<IP snimača>~ch<kanal>“ (prikazuje se kao „Analog 3“); tok i slika se uzimaju sa snimača (njegova adresa i lozinka), a pristup po rolama važi preko snimača. Analogni kanali se ne uključuju u proveru offline kamera niti u skeniranje mreže
- Mreža → Kamere: lista kamera sada ima zasebnu kolonu „Lokacija“ pored kolone „Snimač“ (lokacija se više ne prikazuje ispod naziva kamere)
- Video nadzor → Lista kamera: spisak se osvežava pri svakom ulasku u tab (nove kamere iz evidencije, npr. analogni kanali, vide se odmah bez osvežavanja stranice); analogne kamere imaju plavu oznaku „Analogna“ u tabeli i karticama
- Video nadzor → Lista kamera: mini prikaz uživo više ne prikazuje traku za premotavanje, vreme ni dugmad video plejera
- Podaci (dev): u evidenciju upisani analogni kanali sa signalom sa svih hibridnih snimača – Pogoni (kanali 11 i 15), KV Uprava stara (1–5), Ljubić (1–10), KV Plava Hala (1–14), KV blagajna (1–12), ukupno 43; nazivi su preuzeti sa snimača, a podrazumevani „Camera NN“ zamenjen sa „<snimač> - analog N“. Cinkara ima 16 analognih ulaza bez signala, ostali snimači nemaju analogne ulaze
- Podaci (dev): snimač Održavanje – analogni kanali 1–8 preimenovani na snimaču i upisani u evidenciju (OD - garaza, OD - radionica 1–3, OD - kanc 1–4); kamere „nove kamere odrzavnje / nova kamera odrzavanje iza“ dobile nazive sa snimača (Camera O1–O10, OD - Napolju 6, Camera 01 Iza, Camera 02 Iza)

## [1.3.9.2] - 2026-11-17
- Sinhronizacija kamera i snimača: svaka pojedinačna promena u pregledu ima kvačicu i može da se odbaci (kamera ili snimač koji se ne dodaje, ne menja ili ne briše ostaje kakav je na ovom serveru), uz „Označi sve / Odbaci sve“ po grupi. Brojači i dugme „Prepiši izabrane promene (N)“ se menjaju uživo, a odbačene promene se pri sledećem pregledu ponovo nude. Odbačeni broj se upisuje u audit i prikazuje posle prepisivanja

## [1.3.9.1] - 2026-11-17
- Ispravka: pregled sinhronizacije kamera je javljao „str.replace is not a function“ kada su se među izmenama nalazila brojčana polja (npr. broj kanala snimača); funkcija za prikaz teksta sada podnosi brojeve, a prazne vrednosti u pregledu se prikazuju kao „∅“

## [1.3.9] - 2026-11-16
- Mreža → Kamere: sinhronizacija evidencije kamera i snimača između produkcije i dev servera (samo Super admin). Dugme „Sinhronizuj podatke sa dev serverom“ (na produkciji) odnosno „…sa main serverom“ (na dev-u) prvo prikazuje pregled razlika (dodato / izmenjeno / uklonjeno, upozorenja za Monitoring tabove, prava i grupe koje bi bile pogođene), a posle potvrde prepisuje kamere i snimače podacima sa drugog servera (uz automatsku rezervnu kopiju baze i upis u audit). Server preuzima podatke preko API-ja `GET /api/sync/cameras/export` koji štiti zajednički token (`SYNC_API_TOKEN`; bez tokena izvoz ne postoji). Lozinke kamera se ne prenose, a role, prava i Monitoring tabovi se ne diraju. Podešavanje u `.env`: `INSTANCE_ROLE`, `SYNC_PEER_URL`, `SYNC_API_TOKEN`, `SYNC_PEER_INSECURE_TLS` (primer u `deploy/env.production.example`)
- Automatska provera kamera upisuje u log servera i spisak kamera koje je videla kao offline (naziv i IP), da se kasnije može proveriti šta je servis zaista video

## [1.3.8] - 2026-11-13
- Evidencija kamera: lokacija kamere je odvojena od snimača (kamera može biti na jednoj lokaciji, a vezana za snimač druge). Pri prvom pokretanju nove verzije lokacija svih postojećih kamera se jednom popunjava nazivom snimača, a posle se menja nezavisno. U formi kamere su sada dva polja: „Snimač“ i „Lokacija kamere“ (ako ostane prazna, upisuje se snimač; pri dodavanju prati snimač dok se ne promeni ručno). Mreža → Kamere prikazuje lokaciju i snimač posebno (i u kopiranju za Excel); Video nadzor → Lista kamera prikazuje i filtrira po lokaciji, uz naziv snimača

## [1.3.7] - 2026-11-13
- Korisnici i role: „Upravljanje DMS rolama“ je sada poseban red u sekciji DMS Analiza podataka (samo Nema / Izmena), umesto posebne akcije pod „Korisnici i službe“. Štikliranje akcije je usput uključivalo i stranicu „Korisnici i službe“, a novi red ne otvara nijednu DMS stranicu i ne nasleđuje se sa nivoa cele DMS sekcije. Role kojima je akcija već bila štiklirana automatski se prebacuju na novi red pri pokretanju servera (stranica „Korisnici i službe“ koju je akcija uključila ostaje kakva jeste i može ručno da se vrati na Nema)

## [1.3.6] - 2026-11-13
- Korisnici i role: nova posebna akcija „Upravljanje DMS rolama“ (DMS Analiza podataka → Korisnici i službe). Rola sa ovom akcijom daje isto što i članstvo u AD grupi DMS-Admins: stranicu „Korisnici i role“ ograničenu na DMS role (pravljenje, izmena, brisanje, dodela). Akcija se mora izričito štiklirati; nivo „Izmena“ na celoj DMS sekciji je ne uključuje

## [1.3.5] - 2026-11-13
- DMS Analiza podataka → Zakazani mailovi: novi automatski servis „DMS: zakazani mailovi“ u sekciji SERVER → Automatski servisi. Kad je isključen, zakazani mailovi se ne šalju automatski po terminu. Dugme „Pokreni sada“ i dalje šalje mailove kojima je došao termin i javlja koliko ih je poslato

## [1.3.4] - 2026-11-10
- DMS Analiza podataka: rola sa nivoom „Izmena“ na celoj sekciji sada ima punu kontrolu, uključujući učitavanje i brisanje izveštaja, slanje mejlova i slanje podsetnika (ranije su se te akcije morale posebno štiklirati, pa korisnici sa punim pristupom nisu mogli da učitaju izveštaj). U editoru rola te akcije se tada prikazuju kao uključene. Nivo „Pregled“ i dalje ne dozvoljava učitavanje; ostale sekcije platforme su nepromenjene

## [1.3.3] - 2026-11-09
- Pregled kamere uživo: kada kamera ne može da se prikaže, u prozoru se umesto beskonačnog „Povezivanje…“ prikazuje greška — objašnjenje na srpskom (odbijena lozinka, nepodržan video format npr. H.265, kamera ne odgovara na mreži, nepostojeći video tok) i tačna poruka koju je javio video server ili pretraživač
- Evidencija kamera: ista kamera (ista IP adresa) više ne može biti upisana dva puta. Dodavanje kamere sa adresom koja je već u evidenciji, ili izmena adrese u adresu druge kamere, odbija se uz poruku koja kamera već koristi tu adresu

## [1.3.2] - 2026-11-09
- Evidencija kamera (Mreža → Kamere): u formi za dodavanje i izmenu kamere novo polje „Lozinka koju kamera koristi“ (Lozinka 1 / Lozinka 2). Pri dodavanju nove kamere izbor je obavezan; pri izmeni je unapred izabrana trenutna lozinka i može da se promeni. Promena lozinke briše raniji rezultat provere pristupa
- Video nadzor → pregled pojedinačne kamere: uklonjena dugmad „Kopiraj RTSP za VLC“ i „Web Portal“ iz donjeg dela prozora, kao i „RTSP za VLC“ u režimu snimaka

## [1.3.1] - 2026-11-06
- Video nadzor → Lista kamera: opcija „Po strani“ umesto 20 sada nudi 26, i 26 je podrazumevano (ranije 12)

## [1.3.0] - 2026-11-06
- Korisnici i role: članovi AD grupe „DMS-Admins“ vide stranicu „Korisnici i role“, ali samo DMS role (obične role bez ijedne dozvole van sekcije DMS Analiza podataka i bez kamera). Mogu da ih prave, kopiraju, menjaju, brišu i dodeljuju korisnicima i AD grupama; u matrici dozvola vide samo sekciju DMS, a server odbija svaku dozvolu van nje. Pristup kamerama, grupe kamera, provera korisnika, evidencija i sve ostale role ostaju samo Super adminu. Ako Super admin DMS roli doda dozvolu van DMS-a, DMS administrator je više ne vidi
- Osvežavanje grupa korisnika iz Microsoft Entra: spisak grupa se zamenjuje novim, pa grupa iz koje je korisnik uklonjen nestaje i sa njom prava (ranije su se grupe samo dodavale, a uklonjene ostajale do nove prijave)
- Nova sekcija u meniju „DMS Analiza podataka“ (prenet samostalni projekat „DMS - analiza podataka“) sa pet stranica: Izveštaji i analitika (učitavanje DMS Excel izveštaja, vremenska linija, KPI kartice, trend i sedam pogleda: aktivnost korisnika, kreirani dokumenti po sektorima, nagle oscilacije, SEF statusi, vrste dokumenata, zaposleni, ispravnost dokumentacije), Korisnici i službe, Podsetnik za overu računa, Zakazani mailovi i Provera potpisa (elektronski potpisi u PDF-ovima iz zip-a i OCR skenova). Pristup preko rola (nova sekcija i akcije „Učitavanje i brisanje izveštaja“, „Slanje mejlova…“, „Slanje podsetnika“); mejlovi se šalju sa adrese platforme. Podsetnik administratorima 8., 9. i 10. u mesecu u 08:00 je novi automatski servis. Podaci stare aplikacije prenose se skriptom `src/db/migrateDmsFromFolder.ts` (zakazani mailovi se prenose isključeni). OCR jezički fajlovi su u `resources/tessdata`

## [1.2.1] - 2026-11-05
- Video nadzor → Monitoring: zatvoreni dodeljeni (deljeni) tab se ponovo otvara i preko dugmeta „+“: kad ih ima, „+“ otvara meni sa „Novi tab“ i spiskom zatvorenih dodeljenih tabova (sa imenom vlasnika); bez njih „+“ odmah otvara pravljenje novog taba kao ranije. Poruka posle zatvaranja to i kaže

## [1.2.0] - 2026-11-05
- Video nadzor → Lista kamera: uz svaku kameru dugme „Dodaj u monitoring tab“ otvara prozor za dodavanje u postojeći tab (izbor polja, zamena kamere ili proširenje rasporeda na sledeći šablon kad je tab pun) ili u novi tab sa izabranim šablonom; posle dodavanja poruka sa dugmetom „Otvori tab“. Dugme je sivo za kamere koje korisnik nema pravo da gleda uživo
- Evidencija kamera: novo dugme „Dodaj po IP adresi“ pored „Pronađi Novu Kameru“. Korisnik unese IP adresu, sistem proveri samo tu adresu (bez skeniranja opsega) i, ako je kamera nađena, otvara formu za unos detalja; ako kamere nema ili je adresa već u evidenciji, javlja to korisniku. Dozvoljene su samo adrese iz lokalnih mreža. Zahteva pravo izmene evidencije kamera
- Video nadzor → Monitoring: deljenje tabova sa rolama. Nova akcija „Deljenje tabova sa rolama“ (Uloge i prava → Monitoring) dozvoljava vlasniku taba (npr. šefu obezbeđenja) da u meniju taba (desni klik) ili dugmetom „Podeli“ pored „Izmeni“ izabere role; nude se samo role koje imaju pristup Monitoringu; uz svaku rolu piše za koliko kamera iz taba njeni članovi nemaju pravo uživo. Članovi izabranih rola vide taj tab pored svojih (plav, sa ikonicom deljenja i imenom vlasnika), samo za gledanje: mogu da ga uvećaju, otvore u zasebnom prozoru i uključe u rotaciju, da naprave svoju kopiju ili da ga sakriju za sebe (vraća se dugmetom sa okom u traci). Izmena kod vlasnika odmah važi za sve. Polja sa kamerama bez prava prikazuju „Nema pristupa“. Deljenja se upisuju u evidenciju (audit)
- Video nadzor → Monitoring → „Prečica za radnu površinu…“: prozor sa izborom pretraživača (Edge, Chrome, Opera ili Firefox) i komandom koja sadrži punu putanju do programa, pa je Windows čarobnjak „Create Shortcut“ prihvata (ranije je za „msedge“ javljao da fajl ne može da se nađe). Edge i Chrome otvaraju prozor bez adresne trake i tabova, Opera običan novi prozor (nema „app“ režim), Firefox preko celog ekrana (kiosk). Izbor se pamti
- Prijava ističe tek posle 7 dana bez korišćenja platforme; dok korisnik radi, rok se pomera (ranije je isticala 7 dana od prijave bez obzira na korišćenje)
- Prijava preko Microsoft 365: uvek se nudi izbor naloga, pa posle odjave može da se prijavi drugi nalog (ranije se automatski ponovo prijavljivao isti)

## [1.1.0] - 2026-11-02
- Gornja traka i Kontrolna tabla prikazuju zvaničnu adresu portala iz `PUBLIC_URL` (na serveru `https://portal.unipromet.local`) umesto IP adrese i porta 3000
- Nova sekcija u meniju „NOLEKO AI Development“ sa stranicama AI agent prototip, AI razvojni plan i Fazni razvoj (Fazni razvoj za sada prazan); dodata i u prava pristupa po rolama
- NOLEKO AI → AI razvojni plan: prikaz plana implementacije (iz Word dokumenta) sa sadržajem odeljaka, tabelama i kontrolnom listom; dugme Izmeni otvara uređivač sa pregledom uživo (samo uz nivo Izmena), svaka izmena je nova verzija sa istorijom i mogućnošću vraćanja stare verzije
- NOLEKO AI → AI agent prototip: chat sa AI agentom preko Claude Code CLI (lični razgovori sačuvani u bazi, indikator čekanja dok ne stigne ceo odgovor, dugme Stop, status agenta, izbor modela Sonnet/Opus/Haiku i nivoa truda Low/Medium/High/Extra/Max po poruci, indikator popunjenosti konteksta razgovora); agent radi bez alata i bez pristupa podacima platforme. Na serveru traži instaliran Claude CLI i `CLAUDE_CODE_OAUTH_TOKEN` u `.env`
- Kamere → „Pronađi Novu Kameru“: pretraga ide sporije i ravnomerno zbog Sophosa: jedna nova adresa na 250 ms, najviše 3 u isto vreme, bez obzira na to kako mreža odgovara; za 125.x duže čekanje odgovora (1 s), da spore kamere ne promaknu. Opseg je isti (124.11–230, 125.46–246). Redovna provera kamera iz evidencije nije menjana
- Kamere → spisak pronađenih novih kamera: posle upisa jedne kamere (ili odustajanja) spisak se ponovo otvara sa preostalim kamerama, pa se sve mogu upisati bez novog skeniranja. Adrese pronađenih kamera se beleže i u log servera

## [1.0.2] - 2026-10-29
- Štampač KV uprava (Canon iR C5235i, 192.168.121.40): greška „izlazna fioka prepunjena“ se privremeno ne prijavljuje mejlom (kvar čeka servisera)

## [1.0.1] - 2026-10-29
- deploy.log beleži ishod mejla o ažuriranju: poslat (sa odgovorom SMTP servera), greška, ili primalac nije podešen

## [1.0.0] - 2026-10-28
Prva zvanična verzija, puštena na produkcijski Linux server (192.168.121.26).

- Mreža: računari, serveri, ostali uređaji, štampači, kamere i snimači, RF čitači, WiFi pristupne tačke, svičevi
- Evidencija: računarska i mrežna oprema, čvorovi, linije, MTS brojevi, softver, šifarnici
- Video nadzor: kamere uživo i monitoring (tabovi sa rasporedom kamera, rotacija tabova, zaseban prozor sa rotacijom)
- Server: kontrolna tabla, zakazani servisi, logovi, podešavanja, uloge i prava pristupa
- Prijava preko Microsoft naloga (Entra ID), prava po ulogama
- Automatsko ažuriranje servera sa GitHub grane `main`, dnevni backup baze, rotacija logova
- UNIPROMET ikonica na svim tabovima pretraživača
- Prikaz verzije platforme u bočnoj traci i na Kontrolnoj tabli; verzija u mejlu o ažuriranju servera
