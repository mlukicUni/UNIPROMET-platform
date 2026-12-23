# Plan: NAV alati za sekciju Evidencija i poređenje sa evidencijom platforme

Datum: 2026-12-08. Status: plan, ništa nije izgrađeno. Sve se radi samo na dev-u (kao i ostatak AI platforme).
Polazni dokument: `docs/NAV_EVIDENCIJA_PRAVILA.md` (tehnička pravila čitanja NAV-a).

## 1. Cilj

Agent sekcije **Evidencija** treba da čita podatke o računarskoj i mrežnoj opremi iz NAV-a i da ih koristi **zajedno** sa
evidencijom platforme, ali **samo kad korisnik to traži**. Primeri pitanja:

- „Šta Z-7 ima zaduženo po NAV-u?“
- „Da li se laptopovi na Z-7 u evidenciji poklapaju sa NAV-om?“
- „Koji laptopovi su u NAV-u aktivni, a kod nas rashodovani?“
- „Napravi Excel razlika između evidencije i NAV-a za lokaciju MOTOREMONT.“

## 2. Odluke (sve donete 2026-12-08)

| Odluka | Posledica |
|---|---|
| Značenje `Entry Type` i `Source No_` nam ne treba | Zaduženja se ne izvode iz kretanja (`Item Ledger Entry`). |
| `TRANZIT` nam ne treba | Ne koristi se. |
| Pogled `RADNA.dbo.Zaduzenje_SI_OS_racunarska` ostaje ovakav | Za sitni inventar po zaposlenom koristi se on, uz jasnu napomenu da nije potpun. |
| NAV se koristi **isključivo kad upit korisnika to traži** | Poređenje sa NAV-om ili podaci iz NAV-a. Za sva ostala pitanja agent radi samo sa evidencijom platforme (pravilo, tačka 4.5). |
| Pravo pristupa: **isto kao za opremu** (bez nove stavke u rolama) | NAV alate dobija korisnik koji ima pravo na Računarsku opremu (`evidencija.oprema`). |
| „U upotrebi“ pri poređenju (tabela ispod) | Razlika u statusu se prijavljuje samo kad jedna strana kaže aktivno, a druga neaktivno. |
| **Bez ključnih reči** (nema klasifikatora vrste po nazivu) | Obim se određuje izvorom (vidi 3), pretraga po nazivu je običan tekst koji zada agent. |
| Master agent **nema nikakve veze** sa NAV alatima | NAV alate ima isključivo agent sekcije Evidencija (ni brza staza ni direktan poziv). |
| Model: **Haiku, napor low** | Model i napor se podešavaju po agentu, pa važe za sva pitanja agenta Evidencija (danas Haiku, medium). Menja se u N4, uz test. |
| Agent ne piše SQL (plan AI platforme) | Agent bira filtere, kod sastavlja i izvršava fiksne upite. |
| Imena i matični brojevi nikad ne idu modelu | Šifre zaposlenih iz NAV-a postaju iste oznake Z-n kao u evidenciji. |

Statusi pri poređenju:

| Evidencija | Odgovara NAV-u |
|---|---|
| ISPRAVNO, ISPRAVNO U RC, NEISPRAVNO, NA SERVISU, EXTERNI | aktivno (`Inactive = 0`) |
| RASHODOVANO, PRODATO | neaktivno (`Inactive = 1`) |

## 3. Izvori podataka i obim

| Šta | Odakle | Obim (šta je „IT oprema“) | Ključ za poređenje |
|---|---|---|---|
| Osnovna sredstva | NAV `Fixed Asset` (121.18) | potklasa `12RAČUNARI` | `[No_]` = `OS…` = inventarski broj u evidenciji; zaduženi = `[Responsible Employee]` |
| Sitni inventar po zaposlenom | Pogled `RADNA` (121.20) | ono što pogled vraća (on već bira IT grupe i lokacije) | `art_br` (A…) + `sifra_zap_os`, količina `preostala_kol` |
| Šifarnik artikala | NAV `Item` (121.18) | traži se po šifri ili tekstu naziva | `[No_]` (A…) |
| Stanje artikla po lokaciji (informacija) | NAV `Item Ledger Entry`, zbir `Remaining Quantity` po artiklu i lokaciji, uvek za zadati artikal | — | `[Item No_]` |
| Evidencija platforme | lokalna baza (`equipment`) | kategorije na koje korisnik ima pravo | `inventory_no`, `employee_no` |

Pošto nema ključnih reči, „vrsta“ (laptop, monitor…) u NAV-u se **ne određuje**. Obim daju potklasa i pogled, a pretraga
po nazivu je tekst koji zada agent (npr. „LAPTOP“). Takva pretraga može da vrati i „TORBA ZA LAPTOP“: agent prikazuje šta
je našao i ne izbacuje ništa sam. Grupa proizvoda i potklasa se vraćaju samo kao informacija.

Podaci iz evidencije koji omogućavaju poređenje (dev, 2026-12-08): 423 stavke imaju `OS…`, 664 imaju `A…`, 325 su bez
inventarskog broja. Šifre zaposlenih su `ZAP…`/`OP…` kao u NAV-u, pa ista osoba dobija **istu oznaku Z-n** u oba izvora.

`A…` je šifra **artikla**, ne komada (npr. `A05148` ima 91 stavku u evidenciji). Sitni inventar se zato poredi **po broju
komada** (zaposleni + artikal), a osnovna sredstva **jedan na jedan** (`OS…`).

Vrednosti (`FA Ledger Entry`, cene) se **ne čitaju**.

## 4. Šta se gradi

### 4.1 Sloj za čitanje NAV-a (kod)

Novi servis `src/services/nav/navInventory.ts`:

- postojeća veza ka 121.18 (`navisionService`, nalog iz `.env`) i nova veza ka bazi `RADNA` na 121.20;
- samo fiksni, parametrizovani `SELECT` upiti, `WITH (NOLOCK)`, `TOP`, uvek firma `Unipromet d_o_o`;
- `Item Ledger Entry` se čita samo za zadati artikal, nikad cela tabela;
- osnovna sredstva iz potklase `12RAČUNARI` (bez vrednosti) keširaju se u memoriji (npr. 1 h);
- pogled `RADNA` se čita po zaposlenom ili artiklu, uživo;
- kolona `zaposleni_os` (ime) se nikad ne čita;
- ako NAV ili `RADNA` nisu dostupni, alat vraća jasnu poruku („NAV trenutno nije dostupan“), bez delimičnog rezultata
  koji bi izgledao potpun.

### 4.2 Alati agenta sekcije Evidencija

Svi samo čitaju i vraćaju do 50 stavki modelu, a pri izvozu u Excel/PDF (`env.exportRows`) do 2.000 redova. Šifre
zaposlenih se vraćaju kao Z-n, a naziv prolazi kroz `maskText`. Pravo: `evidencija.oprema`. Master agent ih ne dobija.

| Alat | Šta radi | Filteri |
|---|---|---|
| `nav_osnovna_sredstva` | Osnovna sredstva iz NAV-a: oznaka OS, inventarski broj, naziv, potklasa, aktivno, zaduženo Z-n | zaposleni, oznaka OS, inventarski broj, aktivno, tekst u nazivu |
| `nav_zaduzenja` | Zaduženja sitnog inventara iz pogleda `RADNA`: artikal, naziv, količina, preostalo, dokument, datum | zaposleni, artikal, tekst u nazivu, otvoreno. Uvek vraća napomenu da pogled nije potpun (bez grupe 331 i drugih lokacija). |
| `nav_artikal` | Artikal iz šifarnika: naziv, grupa (informativno) i stanje po lokacijama | artikal (obavezno za stanje) ili tekst u nazivu za pretragu šifarnika |
| `uporedi_sa_nav` | **Poređenje evidencije i NAV-a u kodu** (vidi 4.3) | zaposleni, kategorija/status/lokacija iz evidencije, šta se poredi (OS, sitni inventar ili oba) |

Opis svakog NAV alata počinje rečenicom da se koristi samo kad korisnik traži NAV ili poređenje sa NAV-om.

### 4.3 Poređenje dve baze

Kad korisnik traži poređenje, agent ne poredi sam dva spiska. Zove `uporedi_sa_nav`, koji:

1. iz evidencije uzima stavke istim filterima kao `pretrazi_opremu` (isti kod, ista prava po kategoriji);
2. iz NAV-a uzima osnovna sredstva (potklasa `12RAČUNARI`) i/ili zaduženja iz pogleda `RADNA` za iste zaposlene;
3. upari stavke po ključu (OS jedan na jedan; sitni inventar po zaposlenom i artiklu, po broju komada);
4. vraća zbir i spiskove po vrsti razlike:

| Vrsta razlike | Primer |
|---|---|
| `poklapa_se` | isti OS, ista osoba, isti status (po tabeli iz tačke 2) |
| `samo_u_evidenciji` | laptop OS1546 u evidenciji, nema ga u NAV-u |
| `samo_u_nav` | osnovno sredstvo zaduženo u NAV-u, nema ga u evidenciji |
| `drugi_zaposleni` | isti OS, u evidenciji Z-3, u NAV-u Z-5 |
| `razlika_kolicine` | artikal A51960: u evidenciji 2 komada, u pogledu `RADNA` 1 |
| `razlika_statusa` | u NAV-u aktivno, u evidenciji RASHODOVANO (ili obrnuto) |

Kad je u evidenciji zadat filter kategorije (npr. LAPTOP), `samo_u_nav` se ne može suziti na laptopove jer NAV nema
vrstu: alat tada vraća NAV stavke bez para posebno, sa nazivom, uz napomenu da nisu filtrirane po vrsti.

Rezultat poređenja može biti izvor za `napravi_excel` i `napravi_pdf`, pa ceo spisak razlika ide u fajl bez prolaska
kroz model.

### 4.4 Kada agent koristi koji izvor

- Pitanje ne pominje NAV ni poređenje → samo alati evidencije (kao danas), NAV se ne dira.
- „Po NAV-u“, „u NAV-u“, „šta piše u NAV-u“ → NAV alati.
- „Uporedi“, „poklapa li se“, „razlike između evidencije i NAV-a“ → `uporedi_sa_nav`.
- Jednostavna provera jedne stavke („da li je OS1546 u NAV-u?“) → `pretrazi_opremu` + `nav_osnovna_sredstva`.

### 4.5 Pravila sekcije Evidencija (nova verzija)

Kratko, samo ponašanje:

- podatke iz NAV-a uzimaj **isključivo kad upit korisnika to zahteva**: kad traži podatke iz NAV-a ili poređenje
  evidencije sa NAV-om; za sva ostala pitanja koristi samo evidenciju platforme;
- za poređenje uvek koristi `uporedi_sa_nav`, ne poredi spiskove sam;
- uvek reci iz kog izvora je podatak; kad se izvori razlikuju, prikaži oba i ne biraj sam;
- pogled zaduženja sitnog inventara nije potpun: ne predstavljaj ga kao kompletan spisak;
- NAV nema vrstu uređaja: pretraga po nazivu može vratiti i pribor (npr. „TORBA ZA LAPTOP“); pokaži šta je nađeno i
  naznači sumnjive stavke, ne izbacuj ih sam;
- mobilni telefoni, odeća, nameštaj i alat nisu računarska oprema;
- kad NAV nije dostupan, reci to i ponudi odgovor samo iz evidencije.

Kartica sposobnosti sekcije dobija rečenicu o NAV-u i poređenju.

### 4.6 Test skup

Novi slučajevi u test skupu sekcije Evidencija (lokalno, ne idu u pravila ni znanje), na primer:

- pitanje bez pominjanja NAV-a („koliko laptopova ima Z-7?“) → NAV alati se ne pozivaju;
- osnovno sredstvo `OS2913` ne postoji u NAV-u → poređenje ga prikazuje kao `samo_u_evidenciji`;
- monitor `A53189` ne postoji u pogledu `RADNA` → agent navodi da pogled nije potpun;
- poređenje za jednog zaposlenog daje iste brojeve kao ručna provera u SQL-u.

## 5. Faze

| Faza | Šta | Gotovo kad |
|---|---|---|
| N0 | Provera pristupa: nalog `itservices` čita `Item`, `Fixed Asset`, `Item Ledger Entry` (121.18) i pogled u `RADNA` (121.20); nalog ima **samo pravo čitanja** na SQL serveru (proverava korisnik ili DBA); vreme odziva upita; broj OS-ova u potklasi `12RAČUNARI` | potvrđeno, zapisano u ovom planu |
| N1 ✅ | `navInventory.ts` (veze, keš, upiti) + alati `nav_osnovna_sredstva`, `nav_zaduzenja`, `nav_artikal` + pregled alata (Alati) | direktni testovi alata na kopiji baze |
| N2 ✅ | `uporedi_sa_nav` + izvor za Excel/PDF | poređenje za 3 zaposlena se slaže sa ručnom proverom |
| N3 ✅ | pravila sekcije, kartica, test skup, Haiku low, provera sa pravim modelom, CHANGELOG | test skup prolazi, primeri iz tačke 1 rade, pitanja bez NAV-a ne diraju NAV |

Svaka faza počinje tek na korisnikov znak. Otvorenih odluka nema.

## 6. Rezultati N0 (2026-12-08, sa dev mašine)

**Pristup i prava**

| | NAV `unipromet_nav2016` (121.18) | `RADNA` (121.20) |
|---|---|---|
| Veza nalogom `itservices` | radi | radi |
| Uloga naloga | samo `db_datareader` | **`db_owner`** (sme da pravi i menja tabele, poglede, procedure; pravi backup) |
| Pisanje | nema (INSERT/UPDATE/DELETE = 0) | **ima** |

NAV je samo za čitanje, kako treba. U bazi `RADNA` nalog ima puna prava. Kod će slati samo fiksne `SELECT` upite, ali
pouzdana zaštita je na serveru: za AI alate poseban nalog sa samo `db_datareader` na `RADNA` (ili oduzimanje `db_owner`,
ako ga ništa drugo ne koristi). Isti nalog na 121.20 koristi i dvosmerna sinhronizacija sa bazom `Racunari`, pa mu tamo
pravo pisanja mora ostati. Odluku i izmenu radi korisnik ili DBA.

**Brzina:** upiti nad `Fixed Asset` i `Item` 5–20 ms, stanje jednog artikla iz `Item Ledger Entry` 14 ms (tabela ima
indekse sa `Item No_` na prvom mestu), ceo pogled `RADNA` grupisan oko 1 s, uzorak 0,4 s.

**Obim podataka**

- Osnovna sredstva, potklasa `12RAČUNARI`: 378 aktivnih, 61 neaktivno, 359 sa zaduženim zaposlenim.
- Artikala u šifarniku: 52.973.
- Pogled `RADNA`: OS aktivno 327 redova (225 zaposlenih), OS neaktivno 57, OS u pripremi 1, SI otvorene stavke 591
  (220 zaposlenih). Pogled sadrži i osnovna sredstva, ne samo sitni inventar.

**Poklapanje evidencije i NAV-a (osnovna sredstva)**

- U evidenciji je 361 različita oznaka `OS…`; 357 postoji u NAV-u, 4 ne postoji (`OS`, `OS0018`, `OS0052`, `OS0391`).
- Od 357 nađenih, 345 je u potklasi `12RAČUNARI`, a 12 u drugim potklasama (`OPR_OST` 6, `OPR_PROIZ` 4, `OPR_MONT` 1,
  `ALAT` 1).
- 5 oznaka OS se u evidenciji pojavljuje u više redova (npr. `OS0214` „MREŽNO ČVORIŠTE“ 54 puta).
- Od 378 aktivnih OS u `12RAČUNARI`, 81 nema u evidenciji.

**Posledice za N1 i N2**

1. Poređenje uzima iz NAV-a potklasu `12RAČUNARI` **i** svako osnovno sredstvo čija oznaka postoji u evidenciji, bez
   obzira na potklasu (inače bi tih 12 netačno ispali „samo u evidenciji“).
2. Oznaka OS koja je u evidenciji u više redova poredi se kao jedna stavka, uz broj redova u evidenciji.
3. Oznaka u evidenciji je NAV `[No_]` (`OS…`), a ne NAV `[Inventory No_]` (npr. `00153`).
4. Čitanje iz `RADNA` za AI alate čeka odluku o nalogu (vidi gore); ostalo (NAV 121.18) može odmah.

## 7. Rezultati N1–N3 (2026-12-08, dev)

**Šta je izgrađeno** (razlike u odnosu na §4):

- Obim osnovnih sredstava nije potklasa `12RAČUNARI`. Agent vidi OS-ove kroz pogled `RADNA` (opis za pretragu `IT -%` / `IT-%`) i kroz celu NAV tabelu `Fixed Asset` (keš 15 min), pa se svaka oznaka iz evidencije nađe bez obzira na potklasu.
- Alat za zaduženja se zove `nav_zaduzenja` (sitni inventar i OS iz pogleda). Filteri su zaposleni, vrsta, šifra, tekst, status i grupisanje.
- Status OS-a iz pogleda: Aktivno, Neaktivno, U pripremi (neaktivno a nije blokirano).
- Ako je OS neaktivan i u evidenciji i u NAV-u, to se računa kao poklapanje, iako je NAV obrisao zaduženog zaposlenog.
- „Samo u NAV-u“ za OS dolazi iz aktivnih i „U pripremi“ OS-ova iz pogleda. Ne prikazuje se kad je poređenje suženo bez zaposlenog.
- Sitni inventar se poredi po zaposlenom i artiklu, a u evidenciji se broje samo aktivni statusi.
- Svi NAV alati imaju `sectionOnly`, pa ih master agent nema.

**Celo poređenje (dev baza)**

- OS: poklapa se 308, drugi zaposleni 48, samo u NAV-u 34, samo u evidenciji 3, razlika statusa 1.
- Sitni inventar: poklapa se 371, samo u NAV-u 162, samo u evidenciji 52, razlika količine 11.
- `OS0014` u evidenciji ima NAV opis koji nema veze sa računarima, pa je verovatno pogrešna oznaka u evidenciji.

**Provera sa pravim modelom** (Haiku 5.5, nizak trud, pravila v7):

- Pitanje bez NAV-a nije pozvalo NAV.
- Pretraga `OS1546` je radila, kao i poređenje kroz `uporedi_sa_nav`.
- Excel sa 29 redova razlika je radio.
- Ruta preko master agenta je radila (26 s).
- Cena: direktno 10 poziva, 0,0091 $; preko mastera 4 poziva, 0,0075 $.
- Master je u sažetku napisao da su stavke „samo u NAV-u“ uglavnom mobilni telefoni i licence. To je provereno i tačno je: od 34 stavke, 22 su mobilni telefoni i 7 softverske licence (NAV ih vodi sa IT opisom za pretragu, a evidencija ih ne vodi). Ostalo su mrežni sklop, klima, laptop i 2 štampača. Podatak dolazi od agenta Evidencije, koji ga je pročitao iz naziva u rezultatu `uporedi_sa_nav`; master ga je samo preneo.
