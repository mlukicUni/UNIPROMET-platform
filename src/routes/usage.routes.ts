import { Router, Request, Response } from 'express';
import { trackUsage, getLiveSessions } from '../services/cameraUsageService';
import {
  parseUsageFilter, usageSummary, usageUsers, usageUserDetail, usageCameras, usageCameraDetail, usageSessions, usageMeta
} from '../services/cameraUsageQueries';
import { writeAudit } from '../db/rolesDb';
import { buildUsageWorkbook, UsageExportView } from '../services/cameraUsageExport';

/**
 * Korišćenje kamera (VIDEO NADZOR → Korišćenje kamera).
 *  - POST /api/usage/track  javljanja pregledača o otvorenim video tokovima (svaki korisnik video nadzora)
 *  - GET  /api/usage/...    pregledi (samo Super admin ili uloga sa stavkom „Korišćenje kamera“; pravila u routeAccess)
 */
export const usageRouter = Router();

function fail(res: Response, err: any, status = 400) {
  res.status(status).json({ success: false, error: err?.message || String(err) });
}

usageRouter.post('/track', (req: Request, res: Response) => {
  try {
    if (!req.sessionUser || !req.access) return res.status(401).json({ success: false });
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().replace(/^::ffff:/, '');
    const out = trackUsage(req.sessionUser, req.access, req.body || {}, ip);
    res.json({ success: true, ...out });
  } catch (err) {
    fail(res, err, 500);
  }
});

/** Ko trenutno gleda koje kamere */
usageRouter.get('/live', (_req: Request, res: Response) => {
  try {
    const sessions = getLiveSessions();
    res.json({
      success: true,
      users: new Set(sessions.map(s => s.userKey)).size,
      cameras: new Set(sessions.map(s => s.cameraIp)).size,
      sessions
    });
  } catch (err) {
    fail(res, err, 500);
  }
});

usageRouter.get('/meta', (req: Request, res: Response) => {
  try {
    // Otvaranje pregleda se upisuje u Evidenciju (podaci o radu zaposlenih)
    writeAudit(req.sessionUser || null, 'usage.view', 'usage', 'camera-usage', 'Otvoren pregled korišćenja kamera');
    res.json({ success: true, ...usageMeta() });
  } catch (err) { fail(res, err, 500); }
});

usageRouter.get('/summary', (req: Request, res: Response) => {
  try { res.json({ success: true, ...usageSummary(parseUsageFilter(req.query)) }); } catch (err) { fail(res, err, 500); }
});

usageRouter.get('/users', (req: Request, res: Response) => {
  try { res.json({ success: true, items: usageUsers(parseUsageFilter(req.query)) }); } catch (err) { fail(res, err, 500); }
});

usageRouter.get('/users/detail', (req: Request, res: Response) => {
  try { res.json({ success: true, ...usageUserDetail(String(req.query.key || ''), parseUsageFilter(req.query)) }); } catch (err) { fail(res, err, 500); }
});

usageRouter.get('/cameras', (req: Request, res: Response) => {
  try { res.json({ success: true, items: usageCameras(parseUsageFilter(req.query)) }); } catch (err) { fail(res, err, 500); }
});

usageRouter.get('/cameras/detail', (req: Request, res: Response) => {
  try { res.json({ success: true, ...usageCameraDetail(String(req.query.id || ''), parseUsageFilter(req.query)) }); } catch (err) { fail(res, err, 500); }
});

usageRouter.get('/sessions', (req: Request, res: Response) => {
  try {
    const out = usageSessions(parseUsageFilter(req.query), Number(req.query.limit) || 100, Number(req.query.offset) || 0);
    res.json({ success: true, ...out });
  } catch (err) { fail(res, err, 500); }
});

/** Izvoz u Excel: klijent šalje pregled, izabrane ključeve i opis filtera; podaci se računaju ponovo na serveru */
usageRouter.post('/export', async (req: Request, res: Response) => {
  try {
    const view = String(req.body?.view || '') as UsageExportView;
    if (!['overview', 'users', 'cameras', 'sessions'].includes(view)) return fail(res, new Error('Nepoznat pregled'));
    const filter = parseUsageFilter(Object.fromEntries(new URLSearchParams(String(req.body?.query || ''))));
    const keys = Array.isArray(req.body?.keys) ? req.body.keys.slice(0, 5000).map((k: unknown) => String(k)) : null;
    if (keys && keys.length === 0) return fail(res, new Error('Nema stavki za izvoz u trenutnom prikazu.'));
    const filters = Array.isArray(req.body?.filters) ? req.body.filters.slice(0, 14).map((x: unknown) => String(x)) : [];
    const wb = buildUsageWorkbook(view, filter, keys, filters);
    writeAudit(req.sessionUser || null, 'usage.export', 'usage', view, `Izvoz korišćenja kamera u Excel (${view}, ${filter.from} – ${filter.to})`);
    const names: Record<string, string> = { overview: 'Pregled', users: 'Po_korisniku', cameras: 'Po_kameri', sessions: 'Dnevnik_sesija' };
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Unipromet_Koriscenje_kamera_${names[view]}_${new Date().toISOString().slice(0, 10)}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) { fail(res, err, 500); }
});
