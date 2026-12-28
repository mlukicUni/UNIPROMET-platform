import { Router, Request, Response } from 'express';
import { writeAudit } from '../db/rolesDb';
import { listDevices, updateDevice } from '../db/scadaDb';
import { machineUsage, machinesLive, machinesVsInvoices, ScadaInputError } from '../services/scada/scadaAnalysis';
import { syncHistory, syncStatus, importHistory, nightlyCheck } from '../services/scada/scadaSync';
import { getDb } from '../db/sqlite';

/**
 * EPS POTROŠNJA → mašine (SCADA PowerStudio). Prava pristupa su u services/routeAccess.ts.
 *  GET  /api/scada/status          stanje veze i povlačenja
 *  GET  /api/scada/usage           potrošnja mašina za period
 *  GET  /api/scada/compare         mašine prema računima za struju
 *  GET  /api/scada/live            trenutne vrednosti (najviše jedan poziv SCADA-i u 50 s)
 *  GET  /api/scada/devices         raspored mašina po brojilima
 *  PUT  /api/scada/devices/:name   izmena rasporeda
 *  POST /api/scada/sync            ručno povlačenje
 */
export const scadaRouter = Router();

const who = (req: Request) => req.sessionUser?.name || req.sessionUser?.email || 'nepoznat';
function fail(res: Response, err: unknown) {
  const status = err instanceof ScadaInputError ? 400 : 500;
  if (status === 500) console.error('[SCADA]', err);
  res.status(status).json({ success: false, error: (err as Error)?.message || String(err) });
}
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

scadaRouter.get('/status', (_req, res) => { try { res.json({ success: true, ...syncStatus() }); } catch (err) { fail(res, err); } });

scadaRouter.get('/usage', (req, res) => {
  try { res.json({ success: true, ...machineUsage({ from: str(req.query.from), to: str(req.query.to), meter: str(req.query.meter) || undefined }) }); } catch (err) { fail(res, err); }
});

scadaRouter.get('/compare', (_req, res) => { try { res.json({ success: true, ...machinesVsInvoices() }); } catch (err) { fail(res, err); } });

scadaRouter.get('/live', async (_req, res) => { try { res.json({ success: true, ...(await machinesLive()) }); } catch (err) { fail(res, err); } });

scadaRouter.get('/devices', (_req, res) => {
  try {
    const meters = getDb().prepare(`SELECT m.meter_no AS meter, s.name FROM eps_meters m JOIN eps_sites s ON s.site_no = m.site_no WHERE m.valid_to IS NULL AND s.active = 1 ORDER BY s.name`).all();
    res.json({ success: true, devices: listDevices(), meters });
  } catch (err) { fail(res, err); }
});

scadaRouter.put('/devices/:name', (req, res) => {
  try {
    const b = req.body || {};
    const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
    const label = text(b.label, 60);
    if (!label) throw new ScadaInputError('Naziv mašine je obavezan.');
    const meter = text(b.meter_no, 20) || null;
    if (meter && !getDb().prepare('SELECT 1 FROM eps_meters WHERE meter_no = ?').get(meter)) throw new ScadaInputError('Brojilo ne postoji u šifarniku EPS mernih mesta.');
    const old = listDevices().find(d => d.name === req.params.name);
    if (!old) throw new ScadaInputError('Uređaj ne postoji.');
    // Polje koje nije poslato ostaje kako jeste (stara verzija strane u pregledaču ne zna za nova polja)
    const keep = (k: 'work_center' | 'work_center_name' | 'fault', max: number) => (b[k] === undefined ? old[k] : text(b[k], max));
    const flag = (k: 'wc_unconfirmed' | 'continuous') => (b[k] === undefined ? !!old[k] : !!b[k]);
    updateDevice(req.params.name, {
      label, plant: text(b.plant, 40), line: text(b.line, 60), meter_no: meter, unconfirmed: !!b.unconfirmed, active: b.active !== false, note: text(b.note, 300),
      work_center: keep('work_center', 20).toUpperCase(), work_center_name: keep('work_center_name', 80), wc_unconfirmed: flag('wc_unconfirmed'), continuous: flag('continuous'), fault: keep('fault', 300)
    }, who(req));
    writeAudit(req.sessionUser || null, 'scada.device', 'scada_device', req.params.name, `${label} → brojilo ${meter || 'nije raspoređeno'}${b.unconfirmed ? ' (nepotvrđeno)' : ''}`);
    res.json({ success: true });
  } catch (err) { fail(res, err instanceof Error && err.message === 'Uređaj ne postoji.' ? new ScadaInputError(err.message) : err); }
});

/** Ručno: redovno povlačenje, noćna provera (i spisak uređaja) ili nastavak uvoza */
scadaRouter.post('/sync', async (req, res) => {
  try {
    const what = str(req.body?.what) || 'istorija';
    if (what === 'uredjaji') await nightlyCheck();
    else if (what === 'uvoz') await importHistory();
    else await syncHistory('ručno');
    writeAudit(req.sessionUser || null, 'scada.sync', 'scada', what, 'Ručno povlačenje SCADA podataka');
    res.json({ success: true, ...syncStatus() });
  } catch (err) { res.status(502).json({ success: false, error: (err as Error).message, ...syncStatus() }); }
});
