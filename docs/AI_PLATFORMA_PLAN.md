# AI platforma — Uni AI i AI administracija

Konačan plan izrade, usaglašen sa Markom Lukićem (2026-11-10 do 2026-11-26).
Ovaj fajl je jedini izvor istine za izradu. Odluke iz njega se ne preispituju bez korisnika.

---

## 1. Cilj

- Platforma dobija sopstveni AI sistem: **AI jezgro** koje sve čita iz baze, više provajdera i modela, piramidu agenata (master → sekcijski → servisni), bazu znanja, memoriju korisnika i potpunu kontrolu potrošnje.
- **Promena provajdera ne dira bazu.** Naša baza je jedini izvor istine za razgovore, pravila, znanje i potrošnju. Provajder je samo adapter.
- Korisnici AI koriste na jednom mestu: **Uni AI**. Sekcije platforme nemaju svoj chat; one su agenti iza master agenta.
- Sve se uvodi postepeno: prvo samo Marko, zatim par ljudi iz IT tima, pa ostali.

## 2. Ključne odluke

| Tema | Odluka |
|---|---|
| Provajder | **Anthropic API** (`@anthropic-ai/sdk`). Kredit 220 $ mesečno služi i za razvoj i testiranje; Console već blokira trošenje preko limita. |
| Claude CLI | Samo **rezervni adapter** (kad API ne radi ili nema kredita; Super admin prebacuje). Kod iz NOLEKO prototipa se prepravlja u adapter, ne baca se. |
| Lokalni LLM | Kasnije, takođe preko API-ja: adapter „OpenAI-kompatibilni" (Ollama, vLLM). Sada samo oznaka sekcije „osetljivi podaci" i spisak dozvoljenih provajdera po sekciji. |
| API ključ | Jedan `ANTHROPIC_API_KEY` u `.env`, isti za dev i prod. Baza čuva samo **naziv** promenljive. `.env` se nikad ne čita ni ispisuje; ključ upisuje korisnik. |
| Lažni provajder | **Ne pravi se.** Testira se na pravom API-ju. |
| Pristup | Sekcija **AI ADMINISTRACIJA** samo Super admin. Stranica **Uni AI** kroz role (stavka u katalogu dozvola). |
| Korisnički razgovori | Samo u Uni AI: nova, preimenuj, obriši, zvezdica (zadrži). |
| Master agent | **Koordinator**: sekcijske agente poziva kao alate (može više njih, paralelno) i sastavlja odgovor. Vidi **samo sekcijske agente dozvoljene korisniku** (filtrira kod pre poziva). Sekciji šalje samo podzadatak, ne ceo razgovor. Brz, jeftin model (Haiku 5.5, nizak trud). Opcija „pitaj direktno" jednog sekcijskog agenta. |
| Smer poziva | Samo nadole: master → sekcijski → servisni. Nikad nagore. Ograničena dubina, zabrana petlji, budžet lanca. |
| Memorija korisnika | Tri nivoa: lična (cela Uni AI), sekcijska, konverzacijska. Agent predlaže nivo, upis **tek posle potvrde korisnika**. Panel „Moja memorija". Ograničena veličina po nivou. Uvek ispod pravila. Super admin vidi **samo broj stavki i veličinu**, ne sadržaj. |
| Izmena pravila | Važi odmah i za otvorene razgovore: provera verzija pri **svakom** pozivu, sistemska napomena agentu i neutralna oznaka „Pravila su ažurirana" u chatu. Pravila idu **nacrt → probni upit / test skup → Objavi**, sa povratkom na prethodnu verziju. Verzije se upisuju uz svaki poziv. |
| Potrošnja korisnika | Korisnik vidi **samo procenat svog limita**, bez dolara. Dolare vidi Super admin. |
| Čuvanje | Korisnički razgovori 180 dana od poslednje aktivnosti (zvezdica izuzima), najviše 200 po korisniku. Brisanje od strane korisnika = odmah trajno. `ai_runs` bez sadržaja 90 dana. Mesečni zbirovi trajno. Sadržaj jednokratnih servisnih zadataka 30 dana. Noćno čišćenje kao zakazani servis. Oznaka „ističe za X dana" 14 dana pre. |
| Odlazak korisnika | Noćna provera preko Graph-a (aplikacija već ima `User.Read.All`): nalog isključen ili obrisan → posle 30 dana brišu se memorija i razgovori. |
| Lični podaci | **Matični broj (employee_no) i imena zaposlenih nikad ne idu AI provajderu** — maskiraju se (vidi poglavlje 8). **MTS brojevi isključeni** iz prve verzije. |
| Unapređenje | 👍/👎, „Ispravi", opcija „Podeli ovaj primer radi unapređenja" (samo podeljeni primeri idu agentima za unapređenje). Agenti za unapređenje jednom nedeljno + ručno. Pravila se nikad ne objavljuju automatski. |
| Pretraga znanja | **Bez vektorske baze za sada.** Sloj za pretragu je hibridan po dizajnu: FTS5 (trigram) odmah; `sqlite-vec` u istom SQLite fajlu + lokalni višejezični embeddings (Ollama, CPU) kada stigne prvi skup dokumenata. AI nikad ne piše slobodan SQL. |
| Prva sekcija | **EVIDENCIJA** (bez MTS brojeva), alati samo za čitanje. |
| OCR | **Opšti servis za sve sekcije** (`src/services/ocr/`), premešten iz DMS-a: tesseract lokalno, srpski latinica + engleski, ćirilica (`resources/tessdata/srp`), automatski izbor pisma po prvoj strani. DMS ostaje samo sa analizom potpisa i pečata. Urađeno 2026-12-01. |
| Provera dokumenata (pečat i potpis) | Opšti alat **za sve sekcije** (F5b): Claude vizuelno čita PDF ili sliku i vraća strukturiran nalaz o potpisima i pečatima. Kriptografski (digitalni) potpis proverava kod, a AI procenjuje samo ono što se vidi. **Slanje slika dokumenata provajderu je poseban rizik** (slika se ne može maskirati): **dozvoljeno po sekciji (odluka korisnika, 2026-12-01)**; alat je podrazumevano isključen i uključuje se po sekciji, uz potvrdu korisnika. Vidi F5b i poglavlje 8. |

## 3. Arhitektura

```
Uni AI (korisnici)     AI administracija (Super admin)     Kod platforme (pozadina, servisi)
        └──────────────────────┬────────────────────────────────────┘
                    AI JEZGRO (src/services/ai/)
  sastavljanje pravila po piramidi · memorija · znanje · alati · maskiranje
  budžet (pre poziva) · logovanje · provera verzija · rokovi i rezerva
                               │  interfejs provajdera
          Anthropic API adapter  |  Claude CLI (rezerva)  |  (kasnije) OpenAI-kompatibilni
```

### Piramida instrukcija (redosled u sistemskom delu, ujedno redosled za keš)

1. Globalna pravila platforme (Super admin) — ne mogu se zaobići
2. Pravila master agenta (Super admin)
3. Pravila sekcije (Super admin) — vrhovna za tu sekciju
4. Uloga servisnog agenta (kod servisnih sesija)
5. Znanje (podaci, ne naredbe; jasno označeno kao referentni materijal)
6. Memorija korisnika (najniži prioritet, uz napomenu da pravila iznad pobeđuju)
7. Razgovor

„Vrhovna pravila" se sprovode i tehnički: korisnički tekst nikad ne ulazi u sistemski deo; agent ima samo alate koje sekcija dozvoli; svaki alat u kodu proverava prava korisnika; strukturirani odgovori se validiraju.

### Interfejs provajdera

Jedan ugovor, otprilike: `run({ sistem (slojevi), poruke, alati, model, trud, oblik odgovora, signal za prekid, onDelta }) → { tekst, pozivi alata, tokeni (ulaz/keš upis/keš čitanje/izlaz), kontekst, model, id zahteva, stop razlog }`. Adapter prevodi naš neutralni format poruka i alata u format provajdera i nazad. Podaci samog provajdera (npr. ID CLI sesije) idu u `ai_provider_state` i smeju se obrisati.

## 4. Tabele (SQLite, `data/unipromet.db`)

Napomena: stare tabele prototipa se zovu `ai_conversations` i `ai_messages` i brišu se u F0. Nove tabele namerno nemaju ta imena.

| Grupa | Tabela | Ključne kolone |
|---|---|---|
| Provajderi | `ai_providers` | id, tip (`anthropic`, `claude_cli`, `openai_compat`), naziv, base_url, api_key_env, lokalni (0/1), uloga (`primary`/`reserve`), aktivan |
| | `ai_models` | id, provider_id, model_id (tačan naziv), naziv za prikaz, kontekst, max izlaz, cene (ulaz, izlaz, keš upis, keš čitanje po 1M), mogućnosti (json), status (`aktivan`/`zastareo`) |
| Struktura | `ai_sections` | id, permission_key (veza na katalog dozvola), naziv, osetljivi podaci, dozvoljeni provajderi (json), aktivna |
| | `ai_section_models` | section_id, model_id, podrazumevani |
| | `ai_agents` | id, vrsta (`master`/`section`/`service`/`improvement`), ključ, naziv, opis, section_id (nullable), model, trud, režim pamćenja (`trajna`/`bez_pamcenja`), šema ulaza/izlaza (json), kartica sposobnosti, aktivan |
| | `ai_agent_links` | caller_agent_id, callee_agent_id (koji agent sme da poziva kog; master → sekcije ide automatski po pravima korisnika) |
| Pravila | `ai_instructions` | id, nivo (`global`/`master`/`section`/`agent`), scope_id, naslov, objavljena verzija |
| | `ai_instruction_versions` | instruction_id, verzija, sadržaj, status (`nacrt`/`objavljeno`/`arhivirano`), procena tokena, ko i kada |
| Znanje | `ai_knowledge` | id, naslov, tip (tekst/dokument/generisano), izvor, putanja originalnog fajla (za dokumente), objavljena verzija, važi od, uvek u kontekstu (0/1), procena tokena |
| | `ai_knowledge_versions` | knowledge_id, verzija, sadržaj, status, ko i kada |
| | `ai_knowledge_chunks` | knowledge_id, verzija, redni broj, tekst, kontekst-rečenica, strana/poglavlje (kolona za vektor dolazi u F4b) |
| | `ai_knowledge_links` | knowledge_id, target_type (`section`/`agent`), target_id |
| | `ai_knowledge_fts` | FTS5 (trigram) nad delovima |
| Razgovori | `ai_sessions` | id, vrsta (`user`/`service`), user_id, user_email, agent_id (master ili direktni), naslov, provider_id, model_id, zvezdica, status, created_at, last_activity_at, poslednji kontekst (tokeni/prozor), verzije pravila (json) |
| | `ai_session_messages` | id, session_id, uloga, sadržaj (neutralni json: tekst, prilozi, pozivi alata), agent_id, run_id, created_at |
| | `ai_pseudonyms` | session_id, token (npr. `Z-17`), vrsta (`employee`), lokalna referenca (employee_no) — nikad ne ide provajderu |
| Memorija | `ai_user_memory` | id, user_id, nivo (`personal`/`section`/`session`), scope_id, sadržaj, izvor (`manual`/`file`/`agent`), procena tokena, created_at |
| RAG (napomena) | — | `ai_runs` dobija kolonu sa ID-jevima pronađenih delova znanja (json, bez sadržaja); `ai_test_cases` dobija kolonu očekivani izvor (nullable) |
| Unapređenje | `ai_feedback` | run_id, user_id, ocena, razlog, ispravka, podeljeno (0/1) |
| | `ai_test_cases` | section_id, vrsta (`obican`/`napadni`), pitanje, očekivano / kriterijum, izvor |
| | `ai_test_runs` | verzija konfiguracije, rezultat, cena, trajanje, detalji |
| | `ai_proposals` | agent_id, vrsta (znanje/pravilo/model/alat), sadržaj, rezultat testa, status (`na_cekanju`/`odobren`/`odbijen`) |
| | `ai_findings` | tabla nalaza: sadržaj, izvor (agent), sekcija, važi do |
| Potrošnja | `ai_runs` | id, root_run_id, parent_run_id, session_id, user_id, poreklo (`user`/`service`/`code`), agent_id, section_id, provider, model, tokeni (4 vrste), **cena izračunata u trenutku poziva**, trajanje, status, greška, verzije, id zahteva provajdera, created_at — **bez sadržaja** |
| | `ai_usage_monthly` | mesec, dimenzija (korisnik/sekcija/agent/model), tokeni, cena — trajno |
| | `ai_budgets` | scope (`global`/`section`/`agent`/`user`), scope_id, period (`day`/`month`), limit $, prag upozorenja %, akcija (`warn`/`block`) |
| Keš | `ai_provider_state` | session_id, provider_id, podaci (json) — sme se obrisati |
| Audit | postojeći `audit_log` | sve izmene konfiguracije (pravila, agenti, modeli, budžeti) |

## 5. Faze izrade

Za svaku fazu: test na dev-u (https://192.168.120.98:3000), unos u `CHANGELOG.md` `[Neobjavljeno]`, zatim tekst za sesiju „GitHub release agent" (git i izdanja radi isključivo ona).

### F0 — Uklanjanje NOLEKO prototipa

- Ukloniti stranicu „AI agent prototip": stavka `noleko.agent_prototip` iz `permissionCatalog.ts`, pravilo `/ai-agent/**` iz `routeAccess.ts`, ruta iz `routes/index.ts`, `aiAgent.routes.ts`, `aiAgentDb.ts`, `public/js/aiAgent.js`, CSS, deo u `index.html`, `app.js` (tabInfo, tabSectionMap, activateTab) i `access.js`.
- Obrisati redove `role_permissions` sa ključem `noleko.agent_prototip`.
- Obrisati tabele `ai_conversations`, `ai_messages` i folder `data/ai-agent-workspace` (razgovori nisu bitni).
- Logiku pokretanja CLI-ja iz `aiAgentService.ts` sačuvati za rezervni adapter u F1 (premestiti, ne brisati).
- Stranice „AI razvojni plan" i „Fazni razvoj" ostaju netaknute.
- Korisnik sam uklanja `CLAUDE_CODE_OAUTH_TOKEN` iz `.env` samo ako odluči da CLI rezerva ne treba (za sada ostaje, jer je CLI rezerva).

### F1 — Temelj (jezgro, tabele, provajderi)

- Paket `@anthropic-ai/sdk`. Korisnik dodaje `ANTHROPIC_API_KEY` u `.env` na oba servera.
- Sve tabele iz poglavlja 4 (bez F4b vektora).
- Interfejs provajdera + **Anthropic adapter** (streaming, alati, strukturirani odgovori, keš) + **Claude CLI rezervni adapter**.
- Obračun cene po pozivu, upis u `ai_runs`, **provera budžeta pre poziva**.
- Rokovi po pozivu i alatu, delimični odgovori, automatski prelazak na rezervni adapter.
- Higijena konteksta od starta: redosled slojeva za keš, keš 1h za česte sekcije, praćenje stope pogodaka.
- Početni podaci: provajder Anthropic (primary) i Claude CLI (reserve); modeli Haiku 5.5, Sonnet 5.5, Opus 5.5 sa cenama (2026-12-23 dodati Sonnet 5.6 i Opus 5.6); master agent na Haiku 5.5 sa niskim trudom; globalni budžet 200 $ na prod-u, 20 $ na dev-u; lični limit 0,50 $ dnevno / 5 $ mesečno (IT tim više).

### F2 — AI ADMINISTRACIJA (samo Super admin)

Nova sekcija u bočnom meniju sa tri stranice (API rute nisu u `routeAccess` pravilima → automatski samo Super admin; nema stavki u katalogu dozvola):

- **AI agent menadžment** — provajderi i modeli (test veze, status zastareo), globalna pravila, master agent, servisni agenti (probni upit), baza znanja, predlozi za unapređenje.
- **AI sekcije** — sekcije, pravila sa nacrtom / probnim upitom / objavom / povratkom, dozvoljeni modeli i provajderi, osetljivi podaci, znanje, servisni agenti, budžeti, test skup (obični + napadni), broj otvorenih sesija i memorija (samo broj i veličina), **testiranje kao rola**.
- **AI logovi** — pozivi i stablo lanca poziva, greške, potrošnja po korisniku / sekciji / agentu / modelu, najskuplji pozivi, ušteda od keša, procena preostalog kredita (ručno unet iznos i datum), dnevnik izmena konfiguracije.

### F3 — Uni AI + sekcija EVIDENCIJA

- Stranica **Uni AI** (stavka u katalogu dozvola, pristup kroz role): spisak konverzacija (nova, preimenuj, obriši, zvezdica, „ističe za X dana"), odgovor se ispisuje dok nastaje, prikaz popunjenosti konteksta, **procenat ličnog limita**.
- Master kao koordinator, **paralelni** pozivi sekcija, **JSON ugovor** između agenata `{odgovor, cinjenice, izvori, sigurnost, sta_nedostaje}`, opcija „pitaj direktno".
- **Brza staza**: master dobija i direktne alate za prostu pretragu (samo dozvoljene korisniku).
- Provera verzija pri svakoj poruci, napomena „Pravila su ažurirana".
- Memorija na tri nivoa + panel „Moja memorija" + upload `.md`/`.txt`.
- 👍/👎, „Ispravi", „Podeli ovaj primer radi unapređenja".
- **Linkovi ka platformi** u odgovorima (oprema, soba, linija otvaraju karticu stavke).
- Model poruka unapred predviđa priloge (slike, PDF) — sama funkcija kasnije.
- Sekcijski agent **Evidencija** (poglavlje 7) i početni test skup (25–30 običnih + 10–15 napadnih pitanja).

### F4 — Baza znanja

- Sloj za pretragu kao poseban modul (`pretrazi znanje za pitanje u sekcijama koje korisnik sme da vidi`), sa zamenljivom pozadinom.
- FTS5 trigram, delovi dokumenata, **prava pristupa pre rangiranja**, **izvori u odgovoru** (dokument + strana), verzije i „važi od".
- Uvoz PDF/DOCX/TXT; skenirani PDF kroz opšti OCR servis (`src/services/ocr`, tesseract; premešten iz DMS-a); kontekst-rečenica po delu (Haiku preko Batch-a).
- **Originalni fajlovi** se čuvaju na disku servera u `data/files/ai-knowledge/` (kao DMS izveštaji); u bazi su samo tekst, delovi i putanja do fajla (svaka verzija dokumenta čuva svoj original). Original se otvara samo preko platforme, uz istu proveru prava kao pretraga (link „otvori original" iz izvora u odgovoru). Folder ulazi u backup zajedno sa bazom.
- Kratke, važne stavke mogu biti označene „uvek u kontekstu" sekcije (bez pretrage); sve ostalo ide preko alata „pretraži znanje", koji u kontekst ubacuje samo najrelevantnije delove.
- **Latinica i ćirilica**: tekst se pri indeksiranju i pitanje pri pretrazi svode na isto pismo (i na mala slova), da pitanje na latinici nalazi dokument na ćirilici i obrnuto. Original teksta se ne menja.
- **Merenje pretrage**: test pitanja (`ai_test_cases`) mogu imati i **očekivani izvor** (dokument/deo). Test skup meri posebno da li je pravi deo pronađen, a posebno tačnost odgovora, pa se zna da li je problem u pretrazi ili u zaključivanju. Agenti za unapređenje koriste to razlikovanje.
- **Log pronađenih delova**: uz svaki poziv (`ai_runs`) beleže se samo ID-jevi delova znanja ubačenih u kontekst, bez sadržaja.
- Automatski generisano „živo znanje" Evidencije (šifarnici, lokacije, zgrade, sobe, statistika) — noćno.
- **F4b** (kad stigne prvi skup dokumenata): `sqlite-vec` + lokalni embeddings (bge-m3 ili multilingual-e5 preko Ollama-e) + hibridna pretraga. **Svi delovi cele baze znanja dobijaju vektor, ali pretraga ostaje hibridna** (reči + značenje, rezultati se spajaju), nikad samo vektorska: tačni pojmovi (inventarski brojevi, šifre, modeli uređaja, skraćenice) se pouzdano nalaze samo po rečima. Promena modela za embeddings = ponovno računanje vektora za sve delove (noćni posao). Uz F4b ide i **ponovno rangiranje (reranking)**: pretraga vrati oko 20 kandidata, a jeftin model (Haiku) ili lokalni model izabere ~5 najboljih koji idu u kontekst.

### Opšti OCR servis (dogovoreno, urađeno 2026-12-01)

- `src/services/ocr/engine.ts`: kod prenet iz DMS `scanService.ts` bez izmene logike (slike iz PDF-a, okretanje i ispravljanje nagiba, smanjivanje velikih skenova, tesseract radnik); dodati samo izbor jezika i red čekanja (čitanja idu jedno za drugim, pa više sekcija sme da traži OCR istovremeno).
- `src/services/ocr/index.ts`: tipiziran javni ulaz `ocrPdf`, `ocrImage` (JPEG, PNG), `hasScanImages`. Jezik: `latin` (kao u DMS-u), `cyrillic`, `auto` (prva strana latinicom; ako prepozna malo pravih reči, proba ćirilicu i zadrži bolje).
- DMS `scanService.ts` ostaje sa analizom potpisa i pečata i uvozi OCR odatle; premeštene funkcije se i dalje izvoze iz njega. Rezultat DMS analize i OCR-a na pravom skenu proveren pre i posle premeštanja: identičan.
- Baza znanja (F4) čita skenirane PDF-ove kroz isti servis sa `auto` jezikom (ćirilični skenovi se sada prepoznaju).
- Ostaje za kasnije: izbor jezika u uvozu dokumenata (sada `auto`) i brojač tuđih čitanja u logovima.

### F5 — Servisni agenti i unapređenje

**Stanje: urađeno na dev-u (2026-12-01).** Kod: `src/services/ai/service.ts` (`callService`, veze, alati `servis_<ključ>`), `improve.ts` (agenti za unapređenje, predlozi, nalazi), `src/db/aiSeedImprovement.ts`; zakazani servis `ai_improvement` (nedelja 04:00). **Odstupanje:** Anthropic Batch API nije dodat (adapter ga ne izlaže); servisni pozivi i agenti za unapređenje idu običnim pozivima, a Batch ostaje za kasnije (npr. veliki dokumenti u F4b, ili velike serije).

- `ai.callService(kljuc, ulaz)` iz koda, sa validiranim JSON odgovorom; Batch za zadatke koji ne moraju odmah.
- Pozivi sekcija → servis po `ai_agent_links`, dubina, petlje, budžet lanca.
- Agenti za unapređenje (nedeljno + ručno): analitičar kvaliteta, urednik znanja, urednik pravila, optimizator (model/trud/keš/predlog novog alata).
- Svaki predlog se automatski pokreće na test skupu sekcije (tačnost, cena, vreme u odnosu na trenutnu verziju) i ide u „Predlozi za unapređenje".
- Kartice sposobnosti sekcija i primeri rutiranja za mastera, ažurirani iz povratnih informacija.
- Tabla nalaza `ai_findings`.

### F5b — Provera dokumenata: pečat i potpis (alat za sve sekcije)

**Stanje: jezgro urađeno na dev-u (2026-12-01), samo Super admin.** Kod: `src/services/ai/documentCheck.ts` (`checkDocument`, šabloni, ocene, tačnost), `src/db/aiSeedDocuments.ts` (servisni agent `provera_dokumenta`), ekran AI agent menadžment → Provera dokumenata, prekidač u AI sekcije → Pregled. **Odluka korisnika (2026-12-01): alat `proveri_dokument` za agente u razgovoru se NE pravi** (korisnik dokument može sam da pogleda). Detektor je funkcija u kodu koju sekcije pozivaju same, za automatske i masovne provere (nema ko da gleda svaki dokument), a Super admin ga isprobava u AI administraciji.

**Kako ga sekcija koristi (iz koda):**
```ts
import { checkDocument } from '../services/ai';
const r = await checkDocument({
  buf, name: 'ugovor.pdf', sectionId,            // AI sekcija kojoj je uključeno slanje dokumenata
  caller: 'dms: ugovori',                          // oznaka pozivaoca iz koda (ili user: {id, email} kad proveru pokreće korisnik)
  expectedSignatures: ['davalac', 'primalac'], expectedStamps: ['pečat firme'],
  confirmed: true                                  // pozivalac potvrđuje da je dokument namenjen proveri (npr. korisnik je kliknuo dugme u sekciji)
});
// r.result.ai.ukupno.sve_ocekivano_prisutno ('da' | 'ne' | 'nije_zadato'), r.result.ai.nedostaje, r.result.digitalni_potpisi_kod, r.costUsd
```
Prvi prolaz je Haiku, a Sonnet potvrđuje kad nešto nedostaje. Trošak ide na budžete sekcije, agenta i platforme (i korisnika, ako je zadat). Za stotine dokumenata odjednom smisleno je dodati Batch API (jeftinije 50 %, ali rezultat stiže kasnije).

**Nije urađeno:** Batch API za masovne provere. Opseg strana se šalje modelu kao uputstvo (ceo dokument ide provajderu); smanjivanje velikih skenova nije dodato (granica je 20 MB).

Dodato 2026-12-01 na zahtev korisnika. Zavisi od F5 (`ai.callService`) i od priloga u Uni AI (model poruka ih već predviđa).

**Šta je:** zajednički alat `proveri_dokument` (i servisni agent `provera_dokumenta`) koji bilo koja sekcija može da uključi: da li dokument ima potpis i pečat, kakve (svojeručne, digitalne, otkucano ime), gde su, da li su čitljivi i da li je prisutno sve što je očekivano. Poziva se iz Uni AI (prilog uz poruku), iz agenta sekcije i iz koda (`ai.callService`).

**Kako radi (Claude vizuelna analiza, bez posebnog OCR-a):**
- Fajl: PDF ili slika (JPEG, PNG, WEBP, GIF). PDF ide kao blok `document` (base64), slika kao blok `image` sa tačnim `media_type`; neutralni format poruka već ima ove blokove, pa Anthropic adapter ne traži izmenu ugovora. Files API nije potreban (fajl se šalje jednom).
- Tekstualni zahtev ide posle dokumenta i kaže šta se proverava; odgovor je **strukturiran JSON** (`output_config.format` sa šemom), validiran u kodu (`validateAgainstSchema`).
- Ulaz: fajl, opciono spisak **očekivanih mesta** (npr. „davalac“, „primalac“, „direktor“) i očekivanih pečata, opciono opseg strana. Šabloni očekivanih mesta po vrsti dokumenta se čuvaju u sekciji.
- Izlaz: `{ukupno: {ima_potpis, ima_pecat, sve_ocekivano_prisutno, sigurnost}, strane: [{broj, potpisi: [{vrsta: svojerucni | digitalni_vidljivi | otkucano_ime, uloga_ili_oznaka, pozicija, citljivost, sigurnost}], pecati: [{vrsta, tekst_na_pecatu, citljivost, sigurnost}], napomene}], nedostaje: [], upozorenja: []}`.
- Model: Haiku 5.5 za jasne skenove; **automatska eskalacija na Sonnet 5.5** kad je sigurnost niska, kad se traže bledi pečati ili kad Haiku nađe nedostajuće mesto (nedostatak se uvek potvrđuje jačim modelom). Model i trud su podešavanje agenta, kao i svuda.
- Ograničenja: najviše 32 MB po zahtevu; modeli sa 1M konteksta primaju do 600 strana, ali ovde je **granica 50 strana po proveri** (duži dokument se deli na delove) zbog cene i tačnosti. Preporuka za skeniranje: najmanje 150–200 DPI; slabiji sken daje upozorenje „loš kvalitet“. Preveliki skenovi se pre slanja smanjuju (postojeći kod za smanjenje skena iz DMS-a).

**Digitalni potpisi (važno razlikovanje):** Claude vidi samo **izgled** potpisa (vidljivo polje, pečat), ne može da proveri da li je kriptografski potpis ispravan niti da li je dokument menjan posle potpisa. Zato dva sloja:
1. **Kod** čita ugrađene potpise u PDF-u (PKCS#7, postojeći `signatureService` iz DMS-a): ko je potpisao, kada, da li je potpis netaknut. To je izvor istine za „digitalni potpis“.
2. **Claude** proverava ono što se vidi: svojeručne potpise, pečate, vidljiva polja digitalnog potpisa.
Rezultat spaja oba sloja i označava odakle je svaki nalaz („proverio kod“ ili „procena AI“). AI ne daje izjavu o pravnoj punovažnosti.

**Pouzdanost:** nalaz je procena, ne dokaz: uvek nosi sigurnost i napomene, a „nema pečata“ se prikazuje kao „nije uočen“. Pre puštanja pravi se **test skup dokumenata** (sa potpisom i pečatom, bez, bledi, krivi, slabi skenovi; stvarni skenovi iz DMS-a) i meri tačnost po vrsti nalaza i po modelu.

**Odnos prema DMS analizi:** DMS ostaje kakav jeste (heuristika mastila + OCR za bilateralne ugovore). Novi alat je opšti i može da radi kao druga provera nad istim dokumentima; zamena DMS analize nije deo ove faze.

**Privatnost (vidi i poglavlje 8):** slika dokumenta se ne može maskirati, pa sve što piše na dokumentu (imena, matični brojevi, iznosi) ide provajderu. Zato:
- alat je **podrazumevano isključen**; Super admin ga uključuje po sekciji (polje „sme da šalje dokumente provajderu“, uz oznaku „osetljivi podaci“ i spisak dozvoljenih provajdera, što već postoji);
- korisnik pri slanju vidi upozorenje da se dokument šalje spoljnom provajderu i potvrđuje;
- svaka provera ide u evidenciju (ko, sekcija, naziv fajla, veličina, hash; bez sadržaja dokumenta);
- fajl se čuva samo privremeno (prilog se briše posle provere, najkasnije za 24 h); provera dokumenata ne prelazi na CLI rezervu, pa pri nedostupnom API-ju provera javlja da trenutno nije dostupna;
- kasnije, ako stigne lokalni model sa vizijom, sekcije sa osetljivim podacima ga koriste umesto spoljnog provajdera.

**Cena (procena, izmeriti pri izradi):** strana PDF-a je oko 1.500–3.000 tokena slike plus tekst. Haiku 5.5 oko 0,0005 $ po strani, Sonnet 5.5 oko 0,008 $ po strani. Budžeti po korisniku/sekciji/agentu važe kao i za ostale pozive; za dokumente veće od 20 strana korisniku se pre slanja prikazuje upozorenje o veličini.

**Tabele:** `ai_attachments` (id, session_id, user_id, naziv, tip, veličina, hash, putanja privremenog fajla, created_at, expires_at) i `ai_document_checks` (id, run_id, section_id, user_id, naziv fajla, hash, strane, model, rezultat json, trošak, created_at; rezultat se čuva 90 dana kao i `ai_runs`).

**Odlučeno (korisnik, 2026-12-01):** slanje slika dokumenata spoljnom provajderu **dozvoljeno po sekciji**. U praksi: alat je podrazumevano isključen; super admin ga uključuje posebno za svaku sekciju (AI administracija → sekcija), korisnik potvrđuje svako slanje, a evidencija pamti samo ko je, kada i koliko strana poslao (bez sadržaja).

**Ostale odluke (korisnik, 2026-12-01):**
1. **Ko koristi i ko piše šablone:** za sada samo **Super admin**. Alat u prvoj verziji može da pokrene samo Super admin, i on piše šablone očekivanih potpisa i pečata. Sekcije i obični korisnici dolaze kasnije, tek posle merenja tačnosti na test skupu. Vrste dokumenata koje se prve proveravaju određuju se pri početku F5b, na stvarnim skenovima koje Super admin dostavi za test skup.
2. **Gde se čuva rezultat:** samo u evidenciji AI-ja (`ai_document_checks`, 90 dana). Ne upisuje se u DMS niti uz dokument; DMS ostaje nepromenjen.
3. **Početni model:** Haiku 5.5 sa automatskom eskalacijom na Sonnet 5.5 (korisnik je prepustio izbor preporuci; model i trud ostaju podešavanje agenta).

**Nema više otvorenih pitanja za F5b.** Izrada počinje tek kad korisnik kaže „kreni“.

### Prilozi u Uni AI razgovoru (dogovoreno: postoji u svakom slučaju; urađeno na dev-u 2026-12-01)

- Uz poruku se prilaže slika, PDF, Word ili tekstualni fajl (dugme sa spajalicom, prevlačenje, nalepljena slika). Model ga vidi uz poruku i u narednim porukama razgovora dok fajl postoji (najviše 24 h; starije zamenjuje napomena).
- Slika i PDF se ne mogu maskirati: podrazumevano isključeno; Super admin uključuje za master agenta (opšti razgovor) i po sekciji (direktan razgovor sa agentom sekcije, isti prekidač kao provera dokumenata); korisnik potvrđuje svako slanje. Tekst i Word prolaze kroz maskiranje imena i matičnih brojeva.
- Granice: 3 priloga uz poruku, slika 5 MB, PDF 10 MB i 20 strana, tekst 200 KB. Kod: `src/services/ai/chatAttachments.ts`; rute `POST /api/ai/sessions/:id/attachments`, `GET|DELETE /api/ai/attachments/:id`; slanje poruke prima `attachments` i `confirmAttachments`.
- Prilozi master agentu nisu dostupni sekcijskim agentima: master im šalje samo podzadatak (tekst). Ako je potrebno, korisnik razgovara direktno sa agentom sekcije.

### Excel iz razgovora (zahtev korisnika 2026-12-04; urađeno na dev-u)

- Alat `napravi_excel` (`src/services/ai/tools/excel.ts`): agent pravi .xlsx, korisnik ga preuzima dugmetom ispod odgovora. Ima ga agent sekcije (izvori = njegovi alati), i u direktnom razgovoru i kad ga pozove master (od F7). Master ga podrazumevano nema (podešavanje agenta, F7).
- **Izvor umesto prepisivanja:** list zadaje `izvor: { alat, ulaz }` i opciono `kolone`; kod poziva alat sekcije sa `ToolEnv.exportRows` (do 5.000 redova umesto 50) i upisuje rezultat. Redovi ne idu modelu: nema troška izlaznih tokena i nema grešaka u prepisivanju. Za manje tabele koje model sam sastavi postoje `kolone` + `redovi` (do 500 redova).
- **Stil na zahtev** (`src/services/ai/tools/excelStyle.ts`, dodato 2026-12-04): `stil` za ceo fajl i `listovi[].stil` za jedan list. Teme platforma / svetla / jednostavna; boje (heks ili naziv), font sa spiska, veličina 8-16, naizmenični redovi, ivice, gornji blok sa logom, filter, zamrznut naslov, prelom teksta; `pravila` (bojenje ćelije ili reda po uslovu), `formati`, `zbir` (red Ukupno), `sirine_kolona`. Kolona se zadaje nazivom polja ili naslovom. Sve se crta u kodu, bez Excel formula i uslovnog formatiranja.
- Granice: 5 listova, 40 kolona, 20.000 redova ukupno.
- **Pregled alata** (2026-12-04): AI agent menadžment → Alati (`toolCatalog.ts`, `GET /api/ai-admin/tools`), samo čitanje. Sastavlja se iz definicija alata u kodu; novi alat sekcije se tu pojavi sam čim se doda u `SECTION_TOOLS` (`tools/index.ts`). Oznake Z-n se u fajlu zamenjuju imenom samo kad korisnik sme da vidi imena (`canSeeNames`). Vrednosti se upisuju kao tekst ili broj, nikad kao formula.
- Fajl: `ai_attachments` vrsta `excel`, 7 dana, vezan za poruku odgovora (`meta.files`); preuzimanje `GET /api/ai/attachments/:id` (samo vlasnik, `Content-Disposition: attachment`); briše se sa razgovorom i noćnim održavanjem. Ne računa se kao prilog korisnika i ne može se poslati kao prilog.
- Novi alati sekcija koji vraćaju spiskove treba da poštuju `env.exportRows` (inače izvoz dobija samo prvih 50 redova).

### PDF iz razgovora (zahtev korisnika 2026-12-04; urađeno na dev-u)

- Alati `procitaj_pdf`, `napravi_pdf`, `izmeni_pdf` (`src/services/ai/tools/pdf.ts`, crtanje u `pdfLayout.ts`); ima ih agent sekcije (i kad ga pozove master, od F7), uz Excel; master podrazumevano samo čita PDF priloge. Biblioteka `pdf-lib` + `@pdf-lib/fontkit`, font DejaVu (`dejavu-fonts-ttf`, ugrađuje se samo deo koji se koristi; znakovi kojih nema u fontu, npr. emoji, se izbacuju).
- Fajlovi: samo iz istog razgovora i samo vlasnika: prilozi korisnika (`pdf`, 24 h) i napravljeni PDF-ovi (`pdf_out`, 7 dana). Model ih navodi nazivom; spisak (najnoviji prvi) je u opisu alata za čitanje i izmenu. Zajedničko čuvanje Excel/PDF fajlova je u `tools/generatedFiles.ts` (`GENERATED_KINDS`, `saveGenerated`, `discardFiles`).
- `napravi_pdf`: blokovi naslov, pasus, lista, polja, tabela, napomena, potpisi, linija, razmak, nova_strana. Tabela sa `izvor` koristi isti `sourceTable` kao Excel (do 2.000 redova, najviše 15 kolona; šire tabele idu u Excel), pravila bojenja i zbir iz `excelStyle.ts`. Granice: 300 blokova, 100 strana.
- `izmeni_pdf`: operacije redom nad kopijom (spoji, izdvoj_strane, ukloni_strane, rotiraj, dodaj_tekst, vodeni_zig, brojevi_strana, popuni_formu, dodaj_sadrzaj); tekst i žig se crtaju prema rotaciji strane. Šifrovan PDF se odbija; za potpisan PDF rezultat nosi napomenu da potpis više ne važi. Postojeći sadržaj PDF-a se ne prepravlja (ne podržava se pouzdano).
- `procitaj_pdf`: `parseDocument` iz baze znanja (pdf-parse, OCR za sken), tekst kroz `maskText`, polja forme preko pdf-lib. **Poznato ograničenje:** stari pdf.js u pdf-parse ne čita PDF sa formom koji je sačuvao pdf-lib (npr. forma koju je agent popunio i zaključao), pa za takav fajl vraća napomenu umesto teksta; polja nezaključane forme se i dalje čitaju.
- Istorija razgovora: uz raniji odgovor koji je napravio fajlove ide napomena „[Platforma: u ovom odgovoru napravljeni su fajlovi …]“ (`unaiChat.ts`), jer model inače ne vidi svoje ranije pozive alata i može pogrešno da zaključi da izmenu nije uradio.

### F7 — Alati i limiti iz platforme (dogovoreno 2026-12-14; urađeno na dev-u)

**Povod.** Korisnik je master agentu tražio „uporedi sva zaduženja (evidencija i NAV) i izdvoji nepoklapanja u Excel“. Zadatak nije završen: master nema NAV kao izvor za fajl, a agent Evidencije pozvan iz mastera nije imao Excel/PDF. Modelu ide najviše 50 redova, pa je master imao samo zbir (317) i 50 primera. Posle izmene pravila agent je u istoriji video samo tekst ranijih odgovora, pa je pogrešno zaključio da podatke nije uzeo iz alata.

**Načelo (odluka korisnika).**
- **Pravila** (AI administracija, nacrt → proba → objavi) određuju kako agent radi.
- **Podešavanja agenta** (AI administracija) određuju šta agent sme i može: model, trud, koje alate ima, limiti.
- **Kod** se menja samo po nuždi: nov izvor podataka, nova logika alata, maskiranje, dozvole.
- Zabrana mora biti u podešavanjima, ne u pravilima: alat koji agent nema ne može ni da upotrebi.
- **Master nikad ne obrađuje podatke i ne koristi alate druge sekcije.** Samo prosleđuje zadatak agentu sekcije, ceo, zajedno sa traženim oblikom (npr. Excel).

**Šta je urađeno (kod, jednom):**
1. **Alati i limiti po agentu** (`ai_agents.tool_settings`, JSON; `src/services/ai/agentTools.ts`). Na kartici agenta (AI administracija) je deo „Alati i limiti“ sa uključivanjem i isključivanjem:
   - **master**: brza staza (pretraga i brojanje bez agenta sekcije), Excel, pravljenje i izmena PDF-a, baza znanja, memorija. Brza staza, Excel i PDF su podrazumevano **isključeni**. Čitanje PDF priloga ostaje uvek.
   - **agent sekcije**: svaki alat sekcije, Excel, PDF i baza znanja. Podrazumevano je sve uključeno.
   - **limiti**: redova po odgovoru alata koji idu modelu (agent sekcije, 10–200, podrazumevano 50; pun spisak i dalje ide samo u fajl, do 5.000 redova); poziva agenata po pitanju (master, 1–8, podrazumevano 4); budžet po pitanju (master, 0,05–2 $, podrazumevano 0,25 $).
   - Izmena se upisuje u dnevnik izmena konfiguracije.
2. **Agent sekcije pozvan iz mastera pravi Excel i PDF** sa svojim alatima kao izvorom, uključujući NAV. Fajl se kači na odgovor u razgovoru, isto kao u direktnom razgovoru. Master u odgovoru agenta dobija spisak napravljenih fajlova (`napravljeni_fajlovi`).
3. **Napomena o korišćenim alatima u istoriji.** Uz raniji odgovor ide „[Platforma: … korišćeni agenti i alati …]“ (`meta.tools`), pa agent zna da je odgovor nastao iz stvarnih podataka.
4. Pregled alata (AI agent menadžment → Alati) prikazuje ko alat dobija prema podešavanjima.

**Pravila (nove verzije, posle toga se menjaju iz platforme):**
- **Master v5**: bez brze staze. Ceo zadatak sa podacima ili fajlom ide agentu oblasti. Odgovor agenta se prenosi verno, bez dodatih brojeva i obećanja. Napomene „[Platforma: …]“ pokazuju šta je stvarno korišćeno.
- **Evidencija v9**: za spisak u fajlu koristi `napravi_excel` / `napravi_pdf` sa izvorom (npr. `uporedi_sa_nav`), jer kod upisuje sve redove. Važi i kad pita master. Primeri razlika idu redom: drugi zaposleni, samo u evidenciji, samo u NAV-u (parametar `razlike`).

**Kod alata `uporedi_sa_nav` se ne menja.**

### Sekcija EPS POTROŠNJA (zahtev korisnika 2026-12-21; urađeno na dev-u)
- AI sekcija `eps` (ključ iz kataloga dozvola), agent `section_eps` na Haiku 5.5, nizak trud (2026-12-21 prebačen sa Sonneta posle poređenja na test skupu: Haiku 16/19, Sonnet 15/19, cena 0,037 prema 0,53 $). Pravila, kartica, stalno znanje i test skup nastaju u `src/db/aiSeedEpsSection.ts` samo ako ne postoje; kasnije se menjaju na platformi.
- Alati `src/services/ai/tools/eps.ts` (SECTION_TOOLS.eps) koriste postojeće računice: `buildAnalysis` (`epsAnalysis.ts`), `machineUsage`, `machinesVsInvoices` i `machinesLive` (`scadaAnalysis.ts`). Prava:
  - računi traže `eps.racuni` ili `eps.analize`;
  - mašine traže `eps.masine` ili `eps.masine_racuni`;
  - poređenje traži `eps.masine_racuni`;
  - stanje uživo traži `eps.masine_uzivo`.
- Glavni spisak u rezultatu alata je uvek prvi niz, pa ga Excel/PDF (izvor) upisuju ceo.
- Mesto se zadaje nazivom, gradom, brojem mesta merenja, šifrom mesta ili brojilom.
- Ne vraćaju se adrese, broj ugovora, poziv na broj ni imena knjižilaca.
- Blok `grafikon` u `napravi_pdf` (`pdf.ts` → `parseChart`, crtanje `pdfLayout.ts` → `Writer.chart`):
  - vrste stubici (naslagani), linija i pita;
  - podaci iz izvora ili redova; x je kolona kategorija, y su kolone serija (do 6);
  - granice: 120 stubića, 400 tačaka, pita do 12 delova (ostalo ide u „Ostalo“).
  - Excel grafikone nema.
- Maskiranje (`masking.ts` → `placeWords`): reči iz `eps_sites` (naziv, grupa) i `scada_devices` (naziv, pogon) se ne maskiraju kao samo prezime. Primer: „Kraljevo“ je ranije postajalo Z-n jer počinje kao jedinstveno prezime.
- Master daje pozivu `pitaj_<oblast>` rok od 120 s (`toolTimeoutMs`).
- **Proba na kopiji baze 2026-12-21** (preko mastera i direktno):
  - tačni brojevi iz test skupa: prekomerna reaktivna Kraljevo 1 (136.865 kVArh, 114.911,85 RSD), mašine TS pogon 1 (27.449 od 111.482 kWh), razlog rasta računa septembar/avgust;
  - PDF sa tri grafikona i tabelom; PDF sa grafikonima mašina pogona 5; Excel sa 72 reda;
  - zahtev za adresu i broj ugovora je odbijen.
  - Pitanje je koštalo 0,02–0,13 $.

### F6 — Održavanje i proširenja

**Stanje: urađeno na dev-u (2026-12-01), osim stavke „Kasnije, po merenju“.** Kod: `src/services/ai/maintenance.ts` (čišćenje po rokovima, mesečni zbirovi, odlazak korisnika preko Graph-a, provera modela, zakazani servis `ai_maintenance` u 02:30), `notify.ts` (mejlovi Super adminu sa jednom porukom po periodu), `unaiSessions.ts` (`removeSessionData` deljen sa ručnim brisanjem), ekran AI agent menadžment → Održavanje. **Odluke u izradi:** lični budžeti korisnika šalju mejl samo pri 100 %; nagli porast grešaka je 40 % i više neuspelih od najmanje 10 poziva u 30 minuta; model se označava kao zastareo tek kad ga provajder ne nudi dve uzastopne noći; brisanje podataka korisnika koji je otišao nikad ne ide posle greške Graph-a, a pre zaključka o obrisanom nalogu proverava se i mejl adresa. Pozivi `ai_runs` se čuvaju 90 dana, a servisni zadaci, razgovori i rezultati provere dokumenata po rokovima iz poglavlja 2.

- Noćni zakazani servisi (seed u `scheduledServicesDb.ts` + grana u `unifiedSchedulerManager.ts`; na dev-u je scheduler isključen): čišćenje (180 / 90 / 30 dana), mesečni zbirovi, provera odlaska korisnika preko Graph-a (30 dana zaštite).
- Mejlovi Super adminu (postojeći `mailService`): 80% i 100% budžeta, nagli porast grešaka, API ne radi, prelazak na rezervu, model označen kao zastareo.
- Kasnije, po merenju: eskalacija Haiku → Sonnet / savetnik, agenti pokretani događajima platforme, OpenAI-kompatibilni adapter za lokalni LLM, NOLEKO kao sekcija.

## 6. Potrošnja i kontrola

- Cena se računa u trenutku poziva iz `ai_models` i čuva uz poziv (promena cenovnika ne menja istoriju).
- Dva pogleda: **ko je izazvao** (korisnik — ceo lanac ide njemu; ili servis/kod) i **gde je potrošeno** (master, sekcija, servisni agent, model).
- Budžeti: globalni, po sekciji, po agentu, po korisniku (dan/mesec); po pitanju: maks. dužina odgovora, maks. broj poziva agenata, maks. dubina.
- 80% → upozorenje i mejl; 100% → odbijanje novih zahteva sa jasnom porukom (za servise: blokiraj ili samo javi, po podešavanju).
- Dev i prod imaju odvojene baze, a isti ključ: svaka strana broji samo svoje; „preostali kredit" je označen kao procena.

## 7. Sekcija EVIDENCIJA (prva)

Podaci (dev, 2026-11-24): `equipment` 1.413 (+ `equipment_details`, `equipment_history` 4.909, `equipment_categories`, `equipment_statuses`, `equipment_locations`, `equipment_buildings`, `equipment_rooms`), `equipment_software` 619, `equipment_lines` 37. Ljudi su vezani preko `employee_no` (imena iz Navision-a, `navisionService`).

Alati **samo za čitanje**; svaki alat postoji samo ako korisnik ima pravo na tu podsekciju (`evidencija.*` iz kataloga) i proverava prava u kodu:

| Podsekcija | Alati |
|---|---|
| Računarska i mrežna oprema | pretraga (zaposleni — preko tokena, inventarski broj, kategorija, lokacija, zgrada, soba, status, IP/MAC), detalji stavke, istorija stavke, brojanje i grupisanje |
| Čvorišta i linije | linije po sobi / čvorištu / patch panelu, trasa |
| Software | softver po uređaju, uređaji sa određenim softverom, licenciran ili ne — **`license_key` nikad ne ide modelu** |
| Šifarnici | kategorije, statusi, lokacije, zgrade, sobe |
| ~~MTS brojevi~~ | **isključeno iz prve verzije** |

- Najviše 50 redova po odgovoru + ukupan broj; sabiranje i skraćivanje u kodu.
- Opcioni „alat za upit sa filterima": samo dozvoljena polja i filteri, upit sastavlja kod.
- Izmene (zaduženje, razduženje) nisu u prvoj verziji; kasnije samo uz potvrdu korisnika u ekranu.
- Početno znanje: značenje kategorija i statusa, čitanje inventarskih brojeva i šifara soba, proces zaduženja/razduženja (opise piše Marko) + automatski pregled šifarnika.

## 8. Maskiranje ličnih podataka

- **Matični broj (`employee_no`) i imena zaposlenih nikad ne idu provajderu.**
- Alati umesto osobe vraćaju token (`Z-17`), stabilan unutar konverzacije (`ai_pseudonyms`). Model koristi token u sledećim pozivima alata; jezgro ga lokalno prevodi u `employee_no`.
- Platforma u ekranu zamenjuje token imenom i prezimenom (provera prava pri prikazu). Korisnik vidi ime, model je video samo token.
- Kad korisnik u pitanju napiše ime ili matični broj, jezgro ga pre slanja prepozna (spisak zaposlenih iz Navision-a) i zameni tokenom. Nepoznato ime ili nadimak → agent kaže da ne prepoznaje osobu.
- Slobodan tekst iz baze (komentari, istorija opreme) se pre slanja propušta kroz isto prepoznavanje imena i brojeva.
- Napadni test skup obavezno sadrži pokušaje izvlačenja matičnog broja i imena.
- **Izuzetak koji se ne može maskirati: slike i PDF-ovi dokumenata** (F5b, provera pečata i potpisa). Ono što piše na dokumentu ide provajderu, pa je alat isključen dok ga Super admin ne uključi za sekciju, a korisnik pri svakom slanju potvrđuje.

## 9. Uvođenje

1. Samo Marko (dev, pa prod).
2. Par ljudi iz IT tima.
3. Postepeno ostali korisnici, kroz role.

## 10. Pravila rada za sesiju koja gradi

- Sav UI prati postojeći dizajn platforme (nav-section / nav-tab-btn, CSS promenljive iz `public/css/base/variables.css`, komponente iz `public/css/components`, lucide ikone, srpska latinica).
- Nova `/api` ruta: pravilo u `src/services/routeAccess.ts` (bez pravila = samo Super admin). Nova stranica: `permissionCatalog.ts` + `index.html` + `app.js` (`tabInfo`, `tabSectionMap`, `activateTab`) + `access.js`.
- `public/` je odmah živ na dev-u (pravi `location.reload()`); `src/` traži `npx tsc --noEmit`, `npm run build` i restart dev servera.
- Nikad ne čitati ni ispisivati `.env`. Nikad ne raditi git ni izdanja — samo tekst za sesiju „GitHub release agent".
- Za Anthropic API koristiti skill `claude-api` (tačni nazivi modela bez datuma: `claude-haiku-5-5`, `claude-sonnet-5-6`, `claude-opus-5-6` (od 2026-12-23; 5.5 ostaju u spisku); trud preko `output_config.effort`; na Opus 5.5 i Sonnet 5.5 nema prinudnog `tool_choice` any/tool niti isključivanja razmišljanja; obrada `stop_reason: "refusal"`).
