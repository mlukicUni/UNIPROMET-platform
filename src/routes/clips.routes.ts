import { Router, Request, Response } from 'express';
import { writeAudit } from '../db/rolesDb';
import {
  planClip, fastIsWorthIt, createJob, getJob, listJobs, cancelJob, removeJob, jobFile, freeBytes,
  maxClipSeconds, legacyMaxSeconds, ffmpegPath
} from '../services/clipExportService';

/**
 * Izvoz isečaka snimaka (VIDEO NADZOR → Lista kamera → Snimci → Preuzmi isečak).
 *  - POST /api/clips/export     proverava mogućnosti i bira način: brzi (ISAPI + ffmpeg, red čekanja) ili stari (go2rtc, u realnom vremenu)
 *  - GET  /api/clips            moji izvozi
 *  - GET  /api/clips/:id        stanje jednog izvoza;  /:id/file preuzimanje;  DELETE /:id otkazivanje i brisanje
 * Pravo: kao za gledanje snimaka te kamere (pravila u routeAccess). Svaki korisnik vidi samo svoje izvoze.
 */
export const clipsRouter = Router();

const keyOf = (req: Request) => ((req.sessionUser?.email || req.sessionUser?.id || '') as string).trim().toLowerCase();
const fail = (res: Response, msg: string, status = 400) => res.status(status).json({ success: false, error: msg });

function own(req: Request, res: Response) {
  const job = getJob(String(req.params.id));
  if (!job || job.userKey !== keyOf(req)) { fail(res, 'Izvoz nije pronađen', 404); return null; }
  return job;
}

clipsRouter.post('/export', async (req: Request, res: Response) => {
  try {
    const ip = String(req.body?.ip || '');
    const startTime = String(req.body?.startTime || '');
    const endTime = String(req.body?.endTime || '');
    const s = new Date(startTime).getTime(), e = new Date(endTime).getTime();
    if (!ip || isNaN(s) || isNaN(e) || e <= s) return fail(res, 'Nevažeći kamera ili vremenski raspon.');
    const sec = (e - s) / 1000;
    if (sec > maxClipSeconds()) return fail(res, `Maksimalna dužina jednog isečka je ${Math.round(maxClipSeconds() / 60)} minuta.`);

    const user = req.sessionUser!;
    const key = keyOf(req);
    const plan = await planClip(ip, startTime, endTime);
    const worth = fastIsWorthIt(plan, sec);

    if (!worth) {
      // Stari način (reprodukcija u realnom vremenu) ima granicu od 30 minuta
      if (sec > legacyMaxSeconds()) {
        return fail(res, plan.ok
          ? 'Za ovako dugačak isečak brzi izvoz nije moguć (snimač nema snimak za ceo period). Izaberite kraći period.'
          : `Brzi izvoz trenutno nije dostupan (${plan.error || 'nepoznat razlog'}), a stari izvoz podržava najviše 30 minuta.`);
      }
      return res.json({ success: true, method: 'legacy', reason: plan.ok ? 'Kratak isečak: reprodukcija je brža nego čitanje celog fajla sa snimača.' : plan.error, estSeconds: Math.round(sec) });
    }

    const active = listJobs(key, 50).filter(j => j.status === 'queued' || j.status === 'running').length;
    if (active >= 4) return fail(res, 'Imate već 4 izvoza u toku. Sačekajte da se neki završi.', 429);
    const need = Math.max(plan.estOutBytes, plan.estBytesRead) * 2 + 500 * 1024 * 1024;
    if (freeBytes() < need) return fail(res, 'Na serveru nema dovoljno slobodnog prostora za ovaj isečak. Pokušajte kraći period ili javite administratoru.', 507);

    const job = createJob({ key, name: user.name || user.email || '' }, ip, startTime, endTime, plan);
    writeAudit(user, 'camera.clip', 'camera', job.cameraId || ip, `IP ${ip} ${startTime} → ${endTime} (brzi izvoz)`);
    res.json({ success: true, method: 'fast', estSeconds: plan.fastSec, job });
  } catch (err: any) { fail(res, err?.message || String(err), 500); }
});

/** Koji je način dostupan (za prikaz u prozoru izvoza) */
clipsRouter.get('/capabilities', (_req: Request, res: Response) => {
  res.json({ success: true, fast: !!ffmpegPath(), maxMinutes: Math.round(maxClipSeconds() / 60), legacyMaxMinutes: Math.round(legacyMaxSeconds() / 60) });
});

clipsRouter.get('/', (req: Request, res: Response) => {
  try { res.json({ success: true, items: listJobs(keyOf(req)) }); } catch (err: any) { fail(res, err?.message || String(err), 500); }
});

clipsRouter.get('/:id', (req: Request, res: Response) => {
  const job = own(req, res);
  if (job) res.json({ success: true, job });
});

clipsRouter.get('/:id/file', (req: Request, res: Response) => {
  const job = own(req, res);
  if (!job) return;
  const file = jobFile(job.id);
  if (!file) return fail(res, 'Fajl nije dostupan (izvoz nije gotov ili je istekao)', 404);
  writeAudit(req.sessionUser || null, 'camera.clip', 'camera', job.cameraId || job.cameraIp, `IP ${job.cameraIp} preuzet isečak ${job.startTime} → ${job.endTime}`);
  res.download(file, job.fileName);
});

clipsRouter.delete('/:id', (req: Request, res: Response) => {
  const job = own(req, res);
  if (!job) return;
  if (job.status === 'queued' || job.status === 'running') cancelJob(job.id);
  else removeJob(job.id);
  res.json({ success: true });
});
