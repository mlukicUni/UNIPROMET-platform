import { Router, Request, Response, raw } from 'express';
import fs from 'fs';
import { documentFile, getDocument } from '../db/epsDb';
import { writeAudit } from '../db/rolesDb';
import { documentDetail, EpsError, fetchLatest, listDocuments, removeDocument, sourceState, startProcessing, uploadInvoice } from '../services/eps/epsIntake';
import { buildAnalysis } from '../services/eps/epsAnalysis';

/**
 * EPS POTROŠNJA: računi za električnu energiju (prava pristupa su u services/routeAccess.ts)
 *  - /api/eps/...      prijem, obrada i pregled računa
 */
export const epsRouter = Router();

function fail(res: Response, err: unknown) {
  const status = err instanceof EpsError ? err.status : 500;
  if (status === 500) console.error('[EPS]', err);
  res.status(status).json({ success: false, error: (err as Error)?.message || String(err) });
}
const who = (req: Request) => req.sessionUser?.name || req.sessionUser?.email || 'nepoznat';
const inlinePdf = (res: Response, fileName: string, pdf: Buffer) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.send(pdf);
};

/** Analiza proknjiženih računa; from/to su u obliku GGGG-MM, real=1 izostavlja simulirane račune */
epsRouter.get('/analysis', (req, res) => {
  try {
    const ym = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}$/.test(v) ? v : undefined);
    res.json({ success: true, ...buildAnalysis({ from: ym(req.query.from), to: ym(req.query.to), site: typeof req.query.site === 'string' && req.query.site ? req.query.site : undefined, realOnly: req.query.real === '1' }) });
  } catch (err) { fail(res, err); }
});

epsRouter.get('/documents', (_req, res) => {
  try { res.json({ success: true, items: listDocuments(), source: sourceState() }); } catch (err) { fail(res, err); }
});

epsRouter.get('/documents/:id', (req, res) => {
  try { res.json({ success: true, ...documentDetail(Number(req.params.id)) }); } catch (err) { fail(res, err); }
});

epsRouter.get('/documents/:id/pdf', (req, res) => {
  try {
    const doc = getDocument(Number(req.params.id));
    if (!doc || !fs.existsSync(documentFile(doc))) throw new EpsError('Fajl ne postoji.', 404);
    inlinePdf(res, doc.file_name, fs.readFileSync(documentFile(doc)));
  } catch (err) { fail(res, err); }
});

/** Pokreće preuzimanje sledećeg računa iz DMS-a (u pozadini); preuzet račun se odmah čita i knjiži */
epsRouter.post('/fetch-latest', async (req, res) => {
  try {
    const r = await fetchLatest(who(req));
    writeAudit(req.sessionUser || null, 'eps.fetch', 'eps_document', String(r.documentId), r.message);
    res.json({ success: true, ...r });
  } catch (err) { fail(res, err); }
});

/** Ručno otpremanje: telo zahteva je sam PDF, naziv fajla je u parametru */
epsRouter.post('/documents/upload', raw({ type: 'application/pdf', limit: '25mb' }), (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body)) throw new EpsError('Fajl nije ispravan PDF.');
    const name = String(req.query.name || 'racun.pdf').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 150);
    const r = uploadInvoice(name, req.body, who(req));
    writeAudit(req.sessionUser || null, 'eps.upload', 'eps_document', String(r.documentId), `${name}: ${r.message}`);
    res.json({ success: true, ...r });
  } catch (err) { fail(res, err); }
});

epsRouter.post('/documents/:id/process', (req, res) => {
  try {
    const id = Number(req.params.id);
    void startProcessing(id, who(req));
    writeAudit(req.sessionUser || null, 'eps.process', 'eps_document', String(id), 'Ponovno čitanje računa');
    res.json({ success: true, message: 'Račun se čita. To traje oko minut.' });
  } catch (err) { fail(res, err); }
});

epsRouter.delete('/documents/:id', (req, res) => {
  try {
    const doc = removeDocument(Number(req.params.id));
    writeAudit(req.sessionUser || null, 'eps.delete', 'eps_document', String(doc.id), `Obrisan neproknjižen račun: ${doc.file_name}`);
    res.json({ success: true });
  } catch (err) { fail(res, err); }
});
