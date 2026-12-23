import express, { Router, Request, Response } from 'express';
import { getDb } from '../db/sqlite';
import { getAccess } from '../services/accessService';
import { availableSections, canSeeNames, ChatEvent, sendMessage, stopRun } from '../services/ai/unaiChat';
import * as store from '../services/ai/unaiSessions';
import { userLimitPercent } from '../services/ai/usage';
import { MaskingUnavailableError } from '../services/ai/masking';
import { canSeeKnowledge } from '../services/ai/knowledge/search';
import { originalFile } from '../services/ai/knowledge/store';
import { writeAudit } from '../db/rolesDb';
import * as att from '../services/ai/chatAttachments';

/**
 * UNI AI - API za korisnike (F3). Montirano na /api/ai; routeAccess traži pravo na stranicu „Uni AI“.
 * Svaki korisnik radi isključivo sa svojim razgovorima i svojom memorijom.
 */
export const uniAiRouter = Router();

const user = (req: Request) => req.sessionUser!;
const accessOf = (req: Request) => req.access || getAccess(req.sessionUser!);

function wrap(h: (req: Request) => unknown | Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      const data = await h(req);
      res.json({ success: true, ...(data && typeof data === 'object' ? data as object : {}) });
    } catch (err: any) {
      const status = err instanceof store.UniAiError ? err.status : 500;
      if (status === 500) console.error('[Uni AI]', err);
      res.status(status).json({ success: false, error: status === 500 ? 'Greška servera.' : err.message });
    }
  };
}

function masterAgentId(): number {
  const m = getDb().prepare("SELECT id FROM ai_agents WHERE kind = 'master' AND active = 1 LIMIT 1").get() as { id: number } | undefined;
  if (!m) throw new store.UniAiError('Uni AI još nije podešen.', 503);
  return m.id;
}

/** Početno stanje stranice: dostupne oblasti, razgovori, procenat ličnog limita */
uniAiRouter.get('/bootstrap', wrap(req => {
  const u = user(req);
  const sections = availableSections(accessOf(req));
  return {
    limitPct: userLimitPercent(u.id),
    sections: sections.map(s => ({ id: s.section.id, key: s.section.permission_key, name: s.section.name, agentId: s.agent.id })),
    sessions: store.listSessions(u.id),
    canSeeNames: canSeeNames(accessOf(req)),
    limits: { maxSessions: store.MAX_SESSIONS_PER_USER, maxMessage: store.MAX_MESSAGE_LENGTH, retentionDays: store.RETENTION_DAYS },
    attachments: att.attachmentSettings()
  };
}));

uniAiRouter.get('/sessions', wrap(req => ({ sessions: store.listSessions(user(req).id) })));

/** Novi razgovor: sa master agentom (podrazumevano) ili direktno sa agentom jedne dozvoljene oblasti */
uniAiRouter.post('/sessions', wrap(req => {
  const u = user(req);
  let agentId = masterAgentId();
  const sectionId = Number(req.body?.sectionId);
  if (sectionId) {
    const sec = availableSections(accessOf(req)).find(s => s.section.id === sectionId);
    if (!sec) throw new store.UniAiError('Nemate pristup toj oblasti.', 403);
    agentId = sec.agent.id;
  }
  const id = store.createSession(u.id, u.email, agentId, '');
  return { id };
}));

uniAiRouter.patch('/sessions/:id', wrap(req => { store.updateSession(user(req).id, req.params.id, req.body || {}); return {}; }));
uniAiRouter.delete('/sessions/:id', wrap(req => { store.deleteSession(user(req).id, req.params.id); return {}; }));

uniAiRouter.get('/sessions/:id/messages', wrap(async req => store.getMessages(user(req).id, req.params.id, canSeeNames(accessOf(req)))));

uniAiRouter.post('/sessions/:id/stop', wrap(req => { store.getOwnSession(user(req).id, req.params.id); return { stopped: stopRun(req.params.id) }; }));

/** Poruka: odgovor stiže kao tok događaja (SSE) dok nastaje */
uniAiRouter.post('/sessions/:id/messages', async (req: Request, res: Response) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  const write = (ev: ChatEvent) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`); };
  const beat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
  try {
    await sendMessage({
      user: user(req), access: accessOf(req), sessionId: req.params.id, text: req.body?.text, signal: controller.signal, emit: write,
      attachmentIds: req.body?.attachments, confirmAttachments: req.body?.confirmAttachments === true
    });
  } catch (err: any) {
    const known = err instanceof store.UniAiError || err instanceof MaskingUnavailableError;
    if (!known) console.error('[Uni AI] poruka:', err);
    write({ type: 'error', message: known ? err.message : 'Došlo je do greške. Pokušajte ponovo.' });
  } finally {
    clearInterval(beat);
    res.end();
  }
});

/* ---------- Prilozi uz poruku (slika, PDF, tekstualni fajl) ---------- */
const rawUpload = express.raw({ type: () => true, limit: '12mb' });

/** Otprema prilog za razgovor: samo ako su prilozi uključeni za agenta tog razgovora (master ili agent sekcije) */
uniAiRouter.post('/sessions/:id/attachments', rawUpload, wrap(async req => {
  const u = user(req);
  const session = store.getOwnSession(u.id, req.params.id);
  const agent = session.agent_id ? getDb().prepare('SELECT * FROM ai_agents WHERE id = ? AND active = 1').get(session.agent_id) as any : null;
  if (!agent || !att.agentAllowsAttachments(agent)) throw new store.UniAiError('Prilozi nisu uključeni za ovaj razgovor.', 403);
  if (agent.kind === 'section' && !availableSections(accessOf(req)).some(s => s.agent.id === agent.id)) throw new store.UniAiError('Nemate pristup toj oblasti.', 403);
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new store.UniAiError('Sadržaj fajla nije poslat.');
  const a = await att.saveUpload(u.id, session.id, req.body, String(req.query.filename || ''));
  return { attachment: a };
}));

uniAiRouter.delete('/attachments/:id', wrap(req => { att.deleteOwn(user(req).id, req.params.id); return {}; }));

/** Prilog za prikaz (sličica slike u poruci) ili Excel/PDF iz odgovora za preuzimanje: samo vlasniku i dok postoji */
uniAiRouter.get('/attachments/:id', (req: Request, res: Response) => {
  const f = att.fileFor(user(req).id, req.params.id);
  if (!f) return res.status(404).json({ success: false, error: 'Prilog više nije dostupan.' });
  res.setHeader('Content-Type', f.row.kind === 'text' ? 'text/plain; charset=utf-8' : f.row.mime);
  // Excel i PDF koje je napravio agent se preuzimaju; slika i tekst se prikazuju u pregledaču
  res.setHeader('Content-Disposition', `${f.row.kind === 'excel' || f.row.kind === 'pdf_out' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.row.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(f.file);
});

/* ---------- Memorija ---------- */
const allowedSectionIds = (req: Request) => availableSections(accessOf(req)).map(s => s.section.id);

uniAiRouter.get('/memory', wrap(req => ({ ...store.listMemory(user(req).id), sections: availableSections(accessOf(req)).map(s => ({ id: s.section.id, name: s.section.name })) })));
uniAiRouter.post('/memory', wrap(req => ({ id: store.addMemory(user(req).id, req.body || {}, { allowedSectionIds: allowedSectionIds(req) }) })));
uniAiRouter.post('/memory/file', wrap(req => ({ id: store.addMemoryFromFile(user(req).id, req.body || {}, { allowedSectionIds: allowedSectionIds(req) }) })));
uniAiRouter.put('/memory/:id', wrap(req => { store.updateMemory(user(req).id, Number(req.params.id), req.body?.content); return {}; }));
uniAiRouter.delete('/memory/:id', wrap(req => { store.deleteMemory(user(req).id, Number(req.params.id)); return {}; }));

uniAiRouter.post('/sessions/:id/messages/:mid/proposal/:idx', wrap(req => {
  store.resolveProposal(user(req).id, req.params.id, Number(req.params.mid), Number(req.params.idx), String(req.body?.action || ''), { allowedSectionIds: allowedSectionIds(req) });
  return {};
}));

/* ---------- Original dokumenta iz izvora u odgovoru: ista provera prava kao pretraga ---------- */
uniAiRouter.get('/knowledge/:id/:version/original', (req: Request, res: Response) => {
  const kid = Number(req.params.id);
  const version = Number(req.params.version);
  const scope = { sectionIds: availableSections(accessOf(req)).map(s => s.section.id) };
  if (!Number.isInteger(kid) || !canSeeKnowledge(kid, scope)) return res.status(404).json({ success: false, error: 'Dokument ne postoji ili nemate pravo da ga vidite.' });
  const f = originalFile(kid, version);
  if (!f) return res.status(404).json({ success: false, error: 'Original ne postoji.' });
  writeAudit(user(req), 'ai.knowledge.open', 'ai_knowledge', String(kid), `Otvoren original (verzija ${version}) iz odgovora Uni AI`);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.sendFile(f.file);
});

/* ---------- Povratne informacije ---------- */
uniAiRouter.post('/sessions/:id/feedback', wrap(req => { store.saveFeedback(user(req).id, req.params.id, req.body || {}); return {}; }));
