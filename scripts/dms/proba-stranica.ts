/**
 * Provera DMS alata (src/services/eps/epsDmsSource.ts) na lokalnoj stranici koja oponaša DMS i namerno pravi greške
 * iz ranijih proba: izgubljen upis, zakasneo broj stavki, tuđa pretraga... Bez pravog DMS naloga i bez izlaska na mrežu.
 * Traje oko minut; PDF-ove uzima iz već proknjiženih računa za 2026 (samo čita bazu).
 *
 *   npx tsx scripts/dms/proba-stranica.ts            svi slučajevi
 *   npx tsx scripts/dms/proba-stranica.ts lozinka    samo slučajevi sa tom rečju u nazivu
 */
import http from 'http'; import crypto from 'crypto'; import fs from 'fs'; import path from 'path'; import AdmZip from 'adm-zip'; import Database from 'better-sqlite3';
const PIB = '103920327';
process.env.DMS_USER = 'proba'; process.env.DMS_PASS = 'proba'; process.env.DMS_BROWSER_CHANNEL = 'chrome';
const db = new Database('data/unipromet.db', { readonly: true });
const pdf: Record<number, Buffer> = {};
for (const r of db.prepare("SELECT i.month m, d.file_path f FROM eps_invoices i JOIN eps_documents d ON d.id=i.document_id WHERE i.year=2026").all() as any[]) pdf[r.m] = fs.readFileSync(path.join('data/files/eps', r.f));
interface Sc { name: string; o: any; target?: number; expect: (r: { got: number[]; err: string; log: string; dl: number }) => boolean }
const has = (...m: number[]) => (r: any) => r.got.join() === m.join() && !r.err;
const SC: Sc[] = [
  { name: 'PIB zapamcen, bez pretrage', o: { saved: PIB }, expect: r => has(8)(r) && /već u pretrazi/.test(r.log) },
  { name: 'tudja pretraga, stari spisak ostaje 0,8 s', o: { saved: '11665', stale: 800, search: 2500 }, expect: r => has(8)(r) && /zamenjeno PIB-om/.test(r.log) },
  { name: 'spora veza brise unos na prijavi', o: { saved: PIB, ws: 2500 }, expect: has(8) },
  { name: 'Arhiva se ucitava 9 s', o: { saved: '11665', load: 9000 }, expect: has(8) },
  { name: 'upis PIB-a se prvi put izgubi', o: { saved: '11665', loseType: 1 }, expect: r => has(8)(r) && /pokušaj 1\/4/.test(r.log) },
  { name: 'vrednost se vrati posle slanja', o: { saved: '11665', loseSend: 1 }, expect: r => has(8)(r) && /pokušaj 1\/4/.test(r.log) },
  { name: 'izabrano 0 stavki dva puta', o: { saved: PIB, zero: 2 }, expect: r => has(8)(r) && r.dl === 1 },
  { name: 'broj stavki kasni 2,5 s', o: { saved: PIB, late: 2500 }, expect: r => has(8)(r) && r.dl === 1 },
  { name: 'stalno 0 stavki: bez preuzimanja', o: { saved: PIB, zero: 99 }, expect: r => /izabrano 0/.test(r.err) && r.dl === 0 },
  { name: 'izabrane 2 stavke: bez preuzimanja', o: { saved: PIB, two: 1 }, expect: r => /izabrano 2/.test(r.err) && r.dl === 0 },
  { name: 'kolona PIB sklonjena', o: { saved: '11665', noPib: 1 }, expect: has(8) },
  { name: 'red se ne oboji', o: { saved: PIB, noClass: 1 }, expect: has(8) },
  { name: 'filter po koloni ostao upisan', o: { saved: PIB, colFilter: 'x' }, expect: r => has(8)(r) && !/već u pretrazi/.test(r.log) },
  { name: 'PIB zapamcen, ali ima i tudjih redova', o: { saved: PIB, foreign: 1 }, expect: r => has(8)(r) && !/već u pretrazi/.test(r.log) },
  { name: 'paket bez racuna', o: { saved: PIB, breakAt: 1 }, expect: r => /nema PDF-a/.test(r.err) },
  { name: 'prvo stigne stariji mesec', o: { saved: PIB, docs: [7, 8], lateJul: 1 }, expect: r => has(8)(r) && r.dl === 2 },
  { name: 'prvo stariji mesec, a red ostane izabran', o: { saved: PIB, docs: [7, 8], lateJul: 1, keepSel: 1 }, expect: r => has(8)(r) && /otvara iznova/.test(r.log) },
  { name: 'mesec fali, sledeci postoji', o: { saved: PIB, docs: [7, 8] }, target: 6, expect: r => r.got.length === 0 && !r.err },
  { name: 'racuna jos nema', o: { saved: PIB }, target: 11, expect: r => r.got.length === 0 && !r.err && r.dl === 0 },
  { name: 'spisak se promeni pre klika', o: { saved: PIB, shift: 1 }, expect: r => (has(8)(r) || /više nije/.test(r.err)) },
  { name: 'pogresna lozinka', o: { saved: PIB, badLogin: 1 }, expect: r => /Prijava na DMS nije uspela/.test(r.err) && r.dl === 0 }
];
const js = (o: any) => `const O=${JSON.stringify(o)},$=s=>document.querySelector(s),sleep=t=>new Promise(r=>setTimeout(r,t));
let ws=new WebSocket('ws://'+location.host+'/_blazor');const up=new Promise(r=>ws.onmessage=()=>r());`;
const loginHtml = (o: any) => `<body><form onsubmit="return false"><input id=email><input type=password id=p><button type=submit>Prijava</button></form><div class="alert"></div><script>${js(o)}
let live=false;up.then(async()=>{await sleep(150);$('#email').value='';$('#p').value='';live=true});
$('button').onclick=async()=>{if(!live)return;if(O.badLogin||!$('#email').value||!$('#p').value){$('.alert').textContent='Neispravni podaci';return}await sleep(200);location.href='/'}</script>`;
const archHtml = (o: any, saved: string, docs: number[]) => `<style>td,th{padding:4px}.table-active{background:#cde}</style><body><div class=box><input id=q value=""></div><div class="dms-spinner" style="width:20px;height:20px">.</div>
<button id=dl>Preuzmi PDF</button><table><thead><tr><th>Naziv<br><input id=cf></th><th>Datum kreiranja</th><th>Vrsta dokumenta</th><th>Naziv partnera</th>${o.noPib ? '' : '<th>PIB partnera</th>'}</tr></thead><tbody></tbody></table><p id=t>Ukupni zapisi: 0</p>
<div id=m role=dialog style="display:none"><p id=c></p><a id=no>ODUSTANI</a> <a id=da>DA</a></div><script>${js(o)}
const DOCS=${JSON.stringify(docs)};let saved=${JSON.stringify(saved)},sel=[],cnt=0,opens=0,typeLost=0,sendLost=0,foreign=O.foreign,busy=0;$('#cf').value=O.colFilter&&!sessionStorage.cf?O.colFilter:'';
const row=(n,d,k,p,b)=>'<tr><td>'+n+'</td><td>'+d+'</td><td>'+k+'</td><td>'+p+'</td>'+(O.noPib?'':'<td>'+b+'</td>')+'</tr>';
function rows(eps){let h='';if(eps){h+=DOCS.slice().reverse().map(m=>row('KM'+m,(O.lateJul&&m===7?'03.09':'14.'+String(m+1).padStart(2,'0'))+'.2026 08:35','Ulazni račun','AD EPS BEOGRAD','${PIB}')).join('')+row('UG1','02.02.2026 10:00','Ugovor','AD EPS BEOGRAD','${PIB}');if(foreign)h+=row('X9','20.10.2026 10:00','Ulazni račun','DRUGI DOO','111111111')}
 else for(let i=0;i<5;i++)h+=row('X'+i,'20.10.2026 10:00','Ulazni račun','DRUGI DOO','111111111');$('tbody').innerHTML=h;sel=[];$('#t').textContent='Ukupni zapisi: '+$('tbody').children.length;
 [...$('tbody').children].forEach(r=>r.onclick=()=>{setTimeout(()=>{sel=[r];if(!O.noClass){[...$('tbody').children].forEach(x=>x.classList.remove('table-active'));r.classList.add('table-active')}},200)})}
const load=()=>{$('tbody').innerHTML='<tr><td colspan=5><div>Loading...</div></td></tr>';$('#t').textContent='Ukupni zapisi: 0'};
(async()=>{load();await up;await sleep(100);$('#q').value=saved;await sleep(O.load||1200);$('.dms-spinner').style.display='none';rows(saved==='${PIB}');$('#q').value=saved;if(O.shift)setTimeout(()=>{$('tbody').prepend($('tbody').lastElementChild)},650)})();
$('#q').addEventListener('input',()=>{if(O.loseType&&!typeLost&&$('#q').value.length===9){typeLost=1;setTimeout(()=>$('#q').value=saved,100)}});
$('#q').addEventListener('keydown',async e=>{if(e.key!=='Enter')return;const v=$('#q').value;await sleep(O.stale||80);if(O.loseSend&&!sendLost){sendLost=1;$('#q').value=saved;return}$('.dms-spinner').style.display='';await sleep(O.search||1500);foreign=0;saved=v;$('.dms-spinner').style.display='none';rows(v==='${PIB}');$('#q').value=saved;fetch('/save?v='+v)});
$('#cf').addEventListener('keydown',e=>{if(e.key==='Enter')sessionStorage.cf=1});
$('#dl').onclick=async()=>{opens++;const n=O.two?2:opens<=(O.zero||0)?0:sel.length;$('#c').textContent='Broj izabranih stavki: '+(O.late?0:n)+'. Da li ste sigurni?';$('#m').style.display='block';if(O.late)setTimeout(()=>$('#c').textContent='Broj izabranih stavki: '+n+'. Da li ste sigurni?',O.late)};
const close=()=>{$('#m').style.display='none'};$('#no').onclick=close;
$('#da').onclick=()=>{const n=sel[0]?.children[0].textContent;close();if(!O.keepSel){sel.forEach(r=>r.classList.remove('table-active'));sel=[]}const a=document.createElement('a');a.href='/zip?n='+n;a.download=n+'.zip';a.click()}</script>`;
const frame = (n: number) => Buffer.concat([Buffer.from([0x81, 126, n >> 8, n & 255]), Buffer.alloc(n, 120)]);
async function one(sc: Sc) {
  let saved = sc.o.saved, dl = 0; const docs = sc.o.docs || [8, 9, 10];
  const srv = http.createServer((q, s) => { const u = new URL(q.url!, 'http://x'); const html = (h: string) => { s.setHeader('content-type', 'text/html; charset=utf-8'); s.end('<!doctype html><meta charset=utf-8>' + h); };
    if (u.pathname === '/login') return html(loginHtml(sc.o)); if (u.pathname === '/Archive') return html(archHtml(sc.o, saved, docs)); if (u.pathname === '/save') { saved = u.searchParams.get('v'); return s.end(); }
    if (u.pathname === '/zip') { dl++; const m = Number(u.searchParams.get('n')!.slice(2)); const inner = new AdmZip(); inner.addFile(`2026_NALOP.pdf`, Buffer.from('%PDF-x')); if (!(sc.o.breakAt === dl)) inner.addFile(`2026${m}_racun-1.pdf`, pdf[m]); const z = new AdmZip(); z.addFile('KM.zip', inner.toBuffer()); s.setHeader('content-disposition', 'attachment; filename=a.zip'); return s.end(z.toBuffer()); }
    html('pocetna'); });
  srv.on('upgrade', (q, k) => { k.on('error', () => {}); setTimeout(() => { k.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n'); for (const t of [0, 60, 120, 180]) setTimeout(() => k.write(frame(300)), t); }, sc.o.ws || 30); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`, f = path.join('scripts/dms', `_n${(srv.address() as any).port}.ts`);
  fs.writeFileSync(f, fs.readFileSync('src/services/eps/epsDmsSource.ts', 'utf8').replace("const BASE = 'https://dms2.moj-eracun.rs'", `const BASE = '${base}'`).replace("'../../db/sqlite'", "'../../src/db/sqlite'").replace("'./epsChecks'", "'../../src/services/eps/epsChecks'"));
  const log: string[] = []; let got: number[] = [], err = ''; const t = Date.now();
  try { const m = await import('./' + path.basename(f, '.ts')); const inv = await m.fetchFromDms({ target: { year: 2026, month: sc.target || 8 }, log: (l: string) => log.push(l) }); if (inv) got = [inv.month]; } catch (e) { err = (e as Error).message; }
  fs.unlinkSync(f); srv.closeAllConnections(); srv.close();
  const ok = sc.expect({ got, err, log: log.join('\n'), dl });
  console.log(ok ? 'OK ' : 'PAD', sc.name, `| ${((Date.now() - t) / 1000).toFixed(1)} s | meseci [${got}] preuzimanja ${dl}${err ? ' | ' + err : ''}`); if (!ok) console.log(log.map(l => '      ' + l).join('\n'));
  return ok;
}
(async () => { const only = process.argv[2]; const q = SC.filter(s => !only || s.name.includes(only)); let bad = 0; const w = async () => { for (let s; (s = q.shift());) if (!await one(s)) bad++; }; await Promise.all([1, 2, 3, 4].map(w)); console.log(bad ? `PALO ${bad}` : 'SVE OK'); process.exit(bad ? 1 : 0); })();
