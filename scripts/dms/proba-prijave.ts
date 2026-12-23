/**
 * Proba DMS alata (src/services/eps/epsDmsSource.ts): nalazi i preuzima račun za struju za sledeći mesec koji platformi fali.
 * Ništa ne knjiži i ništa ne menja u DMS-u; PDF samo sačuva u data/dms-proba/.
 *
 *   npx tsx --env-file=.env scripts/dms/proba-prijave.ts            sledeći mesec koji fali
 *   npx tsx --env-file=.env scripts/dms/proba-prijave.ts 2026-07    zadati mesec
 *   ... --vidljivo                                                  pregledač na ekranu
 */
import fs from 'fs';
import path from 'path';
import { fetchFromDms, nextMissingMonth } from '../../src/services/eps/epsDmsSource';

const OUT = path.join(process.cwd(), 'data', 'dms-proba');

(async () => {
  const arg = process.argv.slice(2).find(a => /^\d{4}-\d{1,2}$/.test(a));
  const target = arg ? { year: Number(arg.slice(0, 4)), month: Number(arg.slice(5)) } : nextMissingMonth();
  const t0 = Date.now();
  const inv = await fetchFromDms({ target, visible: process.argv.includes('--vidljivo'), log: l => console.log(l), debugDir: OUT });
  if (!inv) { console.log(`Nema računa za ${target.month}/${target.year} (${Math.round((Date.now() - t0) / 1000)} s).`); return; }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, inv.fileName), inv.pdf);
  console.log(`GOTOVO za ${Math.round((Date.now() - t0) / 1000)} s: račun ${inv.number} za ${inv.month}/${inv.year}, izdat ${inv.issuedOn}, iz DMS-a ${inv.dmsName}.`);
  console.log(`PDF: data/dms-proba/${inv.fileName}`);
})().catch(err => { console.error('GREŠKA: ' + err.message + ' (snimak ekrana, ako postoji: data/dms-proba/greska.png)'); process.exit(1); });
