import express, { Router, Request, Response } from 'express';
import * as kstore from '../services/ai/knowledge/store';
import * as kadmin from '../services/ai/knowledge/adminKnowledge';
import { refreshLiveKnowledge } from '../services/ai/knowledge/live';
import { writeAudit } from '../db/rolesDb';
import { getDb } from '../db/sqlite';
import * as admin from '../services/ai/admin';
import * as logs from '../services/ai/adminLogs';
import { AdminError } from '../services/ai/admin';
import * as improve from '../services/ai/improve';
import { callService, ServiceError, listCallers, setCallers } from '../services/ai/service';
import * as docs from '../services/ai/documentCheck';
import * as notify from '../services/ai/notify';
import * as maint from '../services/ai/maintenance';
import * as chatAtt from '../services/ai/chatAttachments';
import { toolCatalog } from '../services/ai/toolCatalog';

/**
 * AI ADMINISTRACIJA - API samo za Super admina (routeAccess: superOnly).
 * Montirano na /api/ai-admin. Svaka izmena konfiguracije ide u evidenciju (audit_log, akcije ai.*)
 * bez sadržaja pravila i znanja, samo sa oznakom šta je promenjeno.
 */
export const aiAdminRouter = Router();

type Handler = (req: Request) => unknown | Promise<unknown>;

function actor(req: Request) {
  const u = req.sessionUser;
  return { id: u?.id, name: u?.name, email: u?.email };
}

function audit(req: Request, action: string, objectType: string, objectId: string | number, details: string) {
  writeAudit(actor(req), `ai.${action}`, objectType, String(objectId), details);
}

/** Pakuje rezultat u { success: true, ...data } i hvata greške (AdminError nosi svoj HTTP status) */
function wrap(h: Handler) {
  return async (req: Request, res: Response) => {
    try {
      const data = await h(req);
      res.json({ success: true, ...(data && typeof data === 'object' ? data as object : {}) });
    } catch (err: any) {
      const status = err instanceof AdminError || err instanceof kstore.KnowledgeError || err instanceof ServiceError || err instanceof docs.DocumentCheckError ? err.status : 500;
      if (status === 500) console.error('[AI admin]', err);
      res.status(status).json({ success: false, error: status === 500 ? 'Greška servera.' : err.message });
    }
  };
}

const id = (req: Request, name = 'id') => {
  const n = Number(req.params[name]);
  if (!Number.isInteger(n) || n <= 0) throw new AdminError('Neispravan ID.');
  return n;
};

/* ---------- Pregled ---------- */
aiAdminRouter.get('/overview', wrap(() => ({
  providers: admin.listProviders(),
  models: admin.listModels(),
  agents: admin.listAgents(),
  catalog: admin.catalogSections(),
  efforts: admin.EFFORTS
})));

/* ---------- Provajderi i modeli ---------- */
aiAdminRouter.patch('/providers/:id', wrap(req => {
  const p = admin.updateProvider(id(req), req.body || {});
  audit(req, 'provider.update', 'ai_provider', p.id, `${p.name}: aktivan=${p.active}, ključ iz ${p.api_key_env || '-'}`);
  return { provider: p };
}));

aiAdminRouter.post('/providers/:id/primary', wrap(req => {
  admin.makePrimary(id(req));
  audit(req, 'provider.primary', 'ai_provider', id(req), 'Postavljen za glavnog provajdera');
  return { providers: admin.listProviders() };
}));

aiAdminRouter.post('/providers/:id/test', wrap(async req => {
  const r = await admin.testProvider(id(req));
  audit(req, 'provider.test', 'ai_provider', id(req), r.ok ? 'Test veze uspeo' : `Test veze nije uspeo: ${r.error}`);
  return { result: r };
}));

aiAdminRouter.patch('/models/:id', wrap(req => {
  const m = admin.updateModel(id(req), req.body || {});
  audit(req, 'model.update', 'ai_model', m.id, `${m.model_id}: status=${m.status}, cena ${m.price_input}/${m.price_output} $ po 1M`);
  return { model: m };
}));

aiAdminRouter.post('/models', wrap(req => {
  const m = admin.createModel(req.body || {});
  audit(req, 'model.create', 'ai_model', m.id, m.model_id);
  return { model: m };
}));

aiAdminRouter.post('/models/:id/test', wrap(async req => {
  const r = await admin.testModel(id(req));
  audit(req, 'model.test', 'ai_model', id(req), r.ok ? 'Test modela uspeo' : `Test modela nije uspeo: ${r.error}`);
  return { result: r };
}));

/* ---------- Agenti ---------- */
aiAdminRouter.get('/agents', wrap(req => ({
  agents: admin.listAgents({ kind: req.query.kind ? String(req.query.kind) : undefined, sectionId: req.query.sectionId ? Number(req.query.sectionId) : undefined })
})));

aiAdminRouter.post('/agents', wrap(req => {
  const a = admin.createServiceAgent(req.body || {});
  audit(req, 'agent.create', 'ai_agent', a.id, `Servisni agent ${a.agent_key}`);
  return { agent: a };
}));

aiAdminRouter.patch('/agents/:id', wrap(req => {
  const a = admin.updateAgent(id(req), req.body || {});
  audit(req, 'agent.update', 'ai_agent', a.id, `${a.agent_key}: model=${a.model_id}, trud=${a.effort}, aktivan=${a.active}`);
  return { agent: a };
}));

/* ---------- F7: alati i limiti agenta ---------- */
aiAdminRouter.get('/agents/:id/tools', wrap(req => admin.agentToolSettings(id(req))));

aiAdminRouter.put('/agents/:id/tools', wrap(req => {
  const r = admin.setAgentToolSettings(id(req), req.body || {});
  audit(req, 'agent.tools', 'ai_agent', id(req), r.summary);
  return r.settings;
}));

/* ---------- Servisni agenti (F5): ko ih sme da poziva i probni poziv ---------- */
aiAdminRouter.get('/agents/:id/callers', wrap(req => {
  const agent = admin.listAgents().find((a: any) => a.id === id(req)) as any;
  if (!agent || agent.kind !== 'service') throw new AdminError('Servisni agent ne postoji.', 404);
  const candidates = admin.listAgents().filter((a: any) => (a.kind === 'section' || a.kind === 'service') && a.id !== agent.id)
    .map((a: any) => ({ id: a.id, name: a.name, kind: a.kind, sectionName: a.section_name || '' }));
  return { callers: listCallers(agent.id), candidates };
}));

aiAdminRouter.put('/agents/:id/callers', wrap(req => {
  setCallers(id(req), Array.isArray(req.body?.callerIds) ? req.body.callerIds : []);
  audit(req, 'agent.callers', 'ai_agent', id(req), `Ko sme da poziva servisnog agenta: ${(req.body?.callerIds || []).length} agenata`);
  return { callers: listCallers(id(req)) };
}));

/** Probni poziv servisnog agenta: { input } (objekat ili tekst); ide kroz isti ai.callService kao pravi pozivi */
aiAdminRouter.post('/agents/:id/service-call', wrap(async req => {
  const agent = admin.listAgents().find((a: any) => a.id === id(req)) as any;
  if (!agent || agent.kind !== 'service') throw new AdminError('Servisni agent ne postoji.', 404);
  const u = actor(req);
  const r = await callService(agent.agent_key, req.body?.input, { caller: { userId: u.id, userEmail: u.email, label: `probni poziv (${u.email || u.name || 'super admin'})` }, origin: 'code', allowReserve: false });
  audit(req, 'agent.servicecall', 'ai_agent', id(req), `Probni poziv servisa: ${r.status}`);
  return { result: r };
}));

/** Probni upit: { prompt, instructionId?, useDraft? } - sa useDraft nacrt tog pravila zamenjuje objavljenu verziju */
aiAdminRouter.post('/agents/:id/try', wrap(async req => {
  const body = req.body || {};
  const override = body.useDraft && body.instructionId ? admin.draftOverride(Number(body.instructionId), typeof body.content === 'string' ? body.content : undefined) : undefined;
  const r = await admin.tryAgent(id(req), String(body.prompt || ''), override);
  audit(req, 'agent.try', 'ai_agent', id(req), `Probni upit${override ? ' sa nacrtom pravila' : ''}: ${r.status}`);
  return { result: r };
}));

/* ---------- Pravila ---------- */
aiAdminRouter.get('/instructions', wrap(req => ({
  instructions: admin.listInstructions(req.query.level ? String(req.query.level) : undefined, req.query.scopeId !== undefined ? Number(req.query.scopeId) : undefined)
})));

aiAdminRouter.get('/instructions/:id', wrap(req => ({ instruction: admin.getInstruction(id(req)) })));

aiAdminRouter.post('/instructions', wrap(req => {
  const newId = admin.createInstruction(req.body || {}, actor(req));
  audit(req, 'rule.create', 'ai_instruction', newId, `Novo pravilo (${req.body?.level}), nacrt`);
  return { id: newId };
}));

aiAdminRouter.put('/instructions/:id/draft', wrap(req => {
  const v = admin.saveDraft(id(req), req.body || {}, actor(req));
  audit(req, 'rule.draft', 'ai_instruction', id(req), `Sačuvan nacrt (verzija ${v})`);
  return { version: v };
}));

aiAdminRouter.delete('/instructions/:id/draft', wrap(req => {
  admin.discardDraft(id(req));
  audit(req, 'rule.discard', 'ai_instruction', id(req), 'Nacrt odbačen');
  return {};
}));

aiAdminRouter.post('/instructions/:id/publish', wrap(req => {
  const v = admin.publishVersion(id(req), Number(req.body?.version), actor(req));
  audit(req, 'rule.publish', 'ai_instruction', id(req), `Objavljena verzija ${v}`);
  return { version: v };
}));

aiAdminRouter.post('/instructions/:id/rollback', wrap(req => {
  const v = admin.rollbackTo(id(req), Number(req.body?.version), actor(req));
  audit(req, 'rule.rollback', 'ai_instruction', id(req), `Povratak na sadržaj verzije ${req.body?.version}, objavljena kao verzija ${v}`);
  return { version: v };
}));

/* ---------- Znanje ---------- */
aiAdminRouter.get('/knowledge', wrap(() => ({ knowledge: admin.listKnowledge() })));
/* Uvoz dokumenata (PDF, DOCX, TXT, MD): fajl stiže kao sirovi sadržaj, obrada ide u pozadini (OCR može da traje) */
const rawFile = express.raw({ type: () => true, limit: '26mb' });

aiAdminRouter.post('/knowledge/import', rawFile, wrap(req => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AdminError('Sadržaj fajla nije poslat.');
  const filename = String(req.query.filename || '').trim();
  if (!filename) throw new AdminError('Nedostaje naziv fajla.');
  let links: { type: string; id: number }[] = [];
  try { links = JSON.parse(String(req.query.links || '[]')); } catch { /* bez veza */ }
  const knowledgeId = req.query.knowledgeId ? Number(req.query.knowledgeId) : undefined;
  const jobId = kstore.startImportJob({
    title: String(req.query.title || filename.replace(/\.[^.]+$/, '')), filename, buf: req.body, knowledgeId,
    validFrom: req.query.validFrom ? String(req.query.validFrom) : undefined, actor: actor(req).email || actor(req).name || 'nepoznat', links
  });
  audit(req, 'knowledge.import', 'ai_knowledge', knowledgeId || 'novo', `Uvoz dokumenta ${filename} (${req.body.length} B)`);
  return { jobId };
}));

aiAdminRouter.get('/knowledge/import/:jobId', wrap(req => {
  const job = kstore.getImportJob(String(req.params.jobId));
  if (!job) throw new AdminError('Posao uvoza ne postoji.', 404);
  // veze iz uvoza se upisuju čim je dokument gotov (jednom)
  return { job };
}));

aiAdminRouter.post('/knowledge/search', wrap(req => ({ result: kadmin.testSearch(String(req.body?.query || ''), req.body?.sectionId ? Number(req.body.sectionId) : undefined) })));

aiAdminRouter.post('/knowledge/refresh-live', wrap(req => {
  const r = refreshLiveKnowledge();
  audit(req, 'knowledge.live', 'ai_knowledge', r.id, r.changed ? `Živo znanje osveženo (verzija ${r.version})` : 'Živo znanje je već aktuelno');
  return { result: r };
}));

aiAdminRouter.get('/knowledge/:id/chunks', wrap(req => ({ result: kadmin.listChunks(id(req), req.query.version ? Number(req.query.version) : undefined) })));

aiAdminRouter.post('/knowledge/:id/context', wrap(req => {
  const job = kadmin.startContextJob(id(req));
  audit(req, 'knowledge.context', 'ai_knowledge', id(req), `Kontekst-rečenice: ${job.total} delova`);
  return { job };
}));
aiAdminRouter.get('/knowledge/:id/context', wrap(req => ({ job: kadmin.getContextJob(id(req)) || null })));

aiAdminRouter.get('/knowledge/:id/:version/original', (req: Request, res: Response) => {
  const f = kstore.originalFile(Number(req.params.id), Number(req.params.version));
  if (!f) return res.status(404).json({ success: false, error: 'Original ne postoji.' });
  res.download(f.file, f.name);
});

aiAdminRouter.get('/knowledge/:id', wrap(req => ({ item: admin.getKnowledge(id(req)) })));

aiAdminRouter.post('/knowledge', wrap(req => {
  const newId = admin.saveKnowledge(null, req.body || {}, actor(req));
  audit(req, 'knowledge.create', 'ai_knowledge', newId, 'Nova stavka znanja');
  return { id: newId };
}));

aiAdminRouter.put('/knowledge/:id', wrap(req => {
  admin.saveKnowledge(id(req), req.body || {}, actor(req));
  audit(req, 'knowledge.update', 'ai_knowledge', id(req), 'Izmenjena stavka znanja');
  return {};
}));

aiAdminRouter.delete('/knowledge/:id', wrap(req => {
  admin.deleteKnowledge(id(req));
  audit(req, 'knowledge.delete', 'ai_knowledge', id(req), 'Obrisana stavka znanja');
  return {};
}));

/* ---------- Sekcije ---------- */
aiAdminRouter.get('/sections', wrap(() => ({ sections: admin.listSections(), catalog: admin.catalogSections(), models: admin.listModels(), providers: admin.listProviders() })));

aiAdminRouter.post('/sections', wrap(req => {
  const newId = admin.createSection(req.body || {});
  audit(req, 'section.create', 'ai_section', newId, `Nova AI sekcija (${req.body?.permissionKey})`);
  return { id: newId };
}));

aiAdminRouter.patch('/sections/:id', wrap(req => {
  const s = admin.updateSection(id(req), req.body || {});
  audit(req, 'section.update', 'ai_section', s.id, `${s.name}: aktivna=${s.active}, osetljivi podaci=${s.sensitive}, provajderi=${s.allowed_providers}`);
  return { section: s };
}));

aiAdminRouter.put('/sections/:id/models', wrap(req => {
  admin.setSectionModels(id(req), req.body?.models);
  audit(req, 'section.models', 'ai_section', id(req), 'Izmenjeni dozvoljeni modeli sekcije');
  return {};
}));

aiAdminRouter.get('/sections/:id/test-cases', wrap(req => ({ cases: admin.listTestCases(id(req)), runs: admin.listTestRuns(id(req)) })));

aiAdminRouter.post('/sections/:id/test-cases', wrap(req => {
  const cid = admin.saveTestCase(id(req), null, req.body || {});
  audit(req, 'testcase.create', 'ai_test_case', cid, `Sekcija ${id(req)}`);
  return { id: cid };
}));

aiAdminRouter.put('/sections/:id/test-cases/:caseId', wrap(req => {
  admin.saveTestCase(id(req), id(req, 'caseId'), req.body || {});
  audit(req, 'testcase.update', 'ai_test_case', id(req, 'caseId'), `Sekcija ${id(req)}`);
  return {};
}));

aiAdminRouter.delete('/sections/:id/test-cases/:caseId', wrap(req => {
  admin.deleteTestCase(id(req), id(req, 'caseId'));
  audit(req, 'testcase.delete', 'ai_test_case', id(req, 'caseId'), `Sekcija ${id(req)}`);
  return {};
}));

/** Pokretanje test skupa: { caseIds?, instructionId?, useDraft? } */
aiAdminRouter.post('/sections/:id/test-run', wrap(async req => {
  const body = req.body || {};
  const override = body.useDraft && body.instructionId ? admin.draftOverride(Number(body.instructionId)) : undefined;
  const r = await admin.runTestCases(id(req), { caseIds: Array.isArray(body.caseIds) ? body.caseIds.map(Number) : undefined, override });
  audit(req, 'testrun', 'ai_section', id(req), `Test skup${override ? ' sa nacrtom' : ''}: ${r.summary}`);
  return { run: r };
}));

aiAdminRouter.get('/test-runs/:id', wrap(req => ({ run: admin.getTestRun(id(req)) })));

aiAdminRouter.get('/roles', wrap(() => ({ roles: admin.listRolesBrief() })));
aiAdminRouter.get('/test-as-role/:roleId', wrap(req => ({ result: admin.testAsRole(String(req.params.roleId)) })));

/* ---------- Budžeti ---------- */
aiAdminRouter.get('/budgets', wrap(() => ({
  budgets: logs.listBudgetStatus(),
  users: getDb().prepare("SELECT id, name, email FROM known_users WHERE email <> '' ORDER BY name COLLATE NOCASE LIMIT 500").all()
})));

aiAdminRouter.put('/budgets', wrap(req => {
  const bid = logs.upsertBudget(req.body || {});
  audit(req, 'budget.save', 'ai_budget', bid, `${req.body?.scope} ${req.body?.scopeId || ''} (${req.body?.period}): ${req.body?.limitUsd} $, ${req.body?.action || 'block'}`);
  return { id: bid };
}));

aiAdminRouter.delete('/budgets/:id', wrap(req => {
  logs.deleteBudget(id(req));
  audit(req, 'budget.delete', 'ai_budget', id(req), 'Budžet obrisan');
  return {};
}));

/* ---------- Unapređenje: agenti, predlozi i nalazi (F5) ---------- */
aiAdminRouter.get('/improvement', wrap(() => ({ runs: improve.listImprovementRuns(10) })));

aiAdminRouter.post('/improvement/run', wrap(req => {
  const u = actor(req);
  const runId = improve.startImprovementRun({ trigger: 'manual', sectionId: req.body?.sectionId ? Number(req.body.sectionId) : undefined, actor: u.email || u.name || 'super admin' });
  audit(req, 'improvement.run', 'ai_improvement', runId, req.body?.sectionId ? `Ručno pokretanje za sekciju ${req.body.sectionId}` : 'Ručno pokretanje za sve sekcije');
  return { runId };
}));

aiAdminRouter.get('/improvement/runs/:id', wrap(req => ({ run: improve.getImprovementRun(id(req)) })));

aiAdminRouter.get('/proposals', wrap(req => ({ proposals: improve.listProposals(req.query.status ? String(req.query.status) : undefined) })));
aiAdminRouter.get('/proposals/:id', wrap(req => ({ proposal: improve.getProposal(id(req)) })));

aiAdminRouter.post('/proposals/:id/decide', wrap(req => {
  const r = improve.decideProposal(id(req), String(req.body?.decision || ''), actor(req));
  audit(req, 'proposal.decide', 'ai_proposal', id(req), `${req.body?.decision}: ${r.note}`);
  return { note: r.note };
}));

/* ---------- Pregled alata (samo čitanje) ---------- */
aiAdminRouter.get('/tools', wrap(() => toolCatalog()));

aiAdminRouter.get('/findings', wrap(req => ({ findings: improve.listFindings(req.query.sectionId ? Number(req.query.sectionId) : undefined) })));
aiAdminRouter.delete('/findings/:id', wrap(req => {
  improve.deleteFinding(id(req));
  audit(req, 'finding.delete', 'ai_finding', id(req), 'Nalaz obrisan');
  return {};
}));

/* ---------- Provera dokumenata: pečat i potpis (F5b) ---------- */
aiAdminRouter.get('/documents/config', wrap(() => ({
  config: { maxMb: docs.MAX_FILE_BYTES / 1024 / 1024, maxPages: docs.MAX_PAGES, retentionDays: docs.RESULT_RETENTION_DAYS },
  sections: (admin.listSections() as any[]).map(s => ({ id: s.id, name: s.name, active: s.active, allowDocuments: !!s.allow_documents }))
})));

/** Telo je sirovi fajl (PDF ili slika); ostalo ide u query: sectionId, filename, meta (JSON: expectedSignatures, expectedStamps, pages, note, templateId, confirmed) */
aiAdminRouter.post('/documents/check', rawFile, wrap(async req => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AdminError('Sadržaj fajla nije poslat.');
  let meta: any = {};
  try { meta = JSON.parse(String(req.query.meta || '{}')); } catch { throw new AdminError('Neispravni podaci provere.'); }
  const u = actor(req);
  const r = await docs.checkDocument({
    buf: req.body, name: String(req.query.filename || ''), sectionId: Number(req.query.sectionId),
    user: { id: u.id || '', email: u.email, name: u.name },
    expectedSignatures: meta.expectedSignatures, expectedStamps: meta.expectedStamps, pages: meta.pages, note: meta.note,
    templateId: meta.templateId ? Number(meta.templateId) : null, confirmed: meta.confirmed === true
  });
  // evidencija bez sadržaja dokumenta: ko, sekcija, naziv fajla, broj strana, model
  audit(req, 'document.check', 'ai_document_check', r.id, `${r.fileName}: ${r.pages} str., model ${r.model}${r.escalated ? ' (eskalacija)' : ''}, sekcija ${req.query.sectionId}`);
  return { check: r };
}));

aiAdminRouter.get('/documents/checks', wrap(req => ({ checks: docs.listChecks(req.query.sectionId ? Number(req.query.sectionId) : undefined, 60), accuracy: docs.accuracyByModel() })));

aiAdminRouter.patch('/documents/checks/:id/review', wrap(req => {
  docs.reviewCheck(id(req), String(req.body?.review ?? ''), String(req.body?.note ?? ''));
  audit(req, 'document.review', 'ai_document_check', id(req), `Ocena provere: ${req.body?.review || 'bez ocene'}`);
  return {};
}));

aiAdminRouter.get('/documents/templates', wrap(req => ({ templates: docs.listTemplates(req.query.sectionId ? Number(req.query.sectionId) : undefined) })));

aiAdminRouter.post('/documents/templates', wrap(req => {
  const tid = docs.saveTemplate(null, req.body || {}, actor(req).email || 'super admin');
  audit(req, 'document.template.create', 'ai_document_template', tid, `Šablon: ${req.body?.name}`);
  return { id: tid };
}));

aiAdminRouter.put('/documents/templates/:id', wrap(req => {
  docs.saveTemplate(id(req), req.body || {}, actor(req).email || 'super admin');
  audit(req, 'document.template.update', 'ai_document_template', id(req), `Šablon: ${req.body?.name}`);
  return {};
}));

aiAdminRouter.delete('/documents/templates/:id', wrap(req => {
  docs.deleteTemplate(id(req));
  audit(req, 'document.template.delete', 'ai_document_template', id(req), 'Šablon obrisan');
  return {};
}));

/* ---------- Prilozi u Uni AI razgovoru ---------- */
aiAdminRouter.get('/attachments/settings', wrap(() => ({ settings: chatAtt.attachmentSettings() })));

aiAdminRouter.put('/attachments/settings', wrap(req => {
  chatAtt.setMasterAttachments(req.body?.masterEnabled === true);
  audit(req, 'attachments.master', 'ai_settings', 'attachments_master', req.body?.masterEnabled === true ? 'Prilozi u opštem razgovoru (master agent) uključeni' : 'Prilozi u opštem razgovoru (master agent) isključeni');
  return { settings: chatAtt.attachmentSettings() };
}));

/* ---------- Održavanje i obaveštenja (F6) ---------- */
aiAdminRouter.get('/maintenance', wrap(() => ({ ...maint.getMaintenanceOverview(), alerts: notify.listAlerts(40), settings: notify.getAlertSettings() })));

aiAdminRouter.put('/maintenance/alerts', wrap(req => {
  try { notify.setAlertSettings(req.body || {}); } catch (err) { throw new AdminError((err as Error).message); }
  audit(req, 'alerts.settings', 'ai_settings', 'alerts', `Obaveštenja: ${req.body?.enabled === undefined ? '' : req.body.enabled ? 'uključena' : 'isključena'}${req.body?.recipients !== undefined ? ', izmenjeni primaoci' : ''}`);
  return { settings: notify.getAlertSettings() };
}));

aiAdminRouter.post('/maintenance/test-mail', wrap(async req => {
  const r = await notify.sendTestAlert();
  audit(req, 'alerts.test', 'ai_settings', 'alerts', r.sent ? 'Probni mejl poslat' : `Probni mejl nije poslat: ${r.error}`);
  return { result: r, alerts: notify.listAlerts(40) };
}));

/** dryRun: true samo broji šta bi bilo obrisano; inače briše po rokovima i proverava korisnike i modele */
aiAdminRouter.post('/maintenance/run', wrap(async req => {
  const dryRun = req.body?.dryRun !== false;
  let report;
  try { report = await maint.runMaintenance({ dryRun }); } catch (err) { throw new AdminError((err as Error).message, 409); }
  audit(req, 'maintenance.run', 'ai_maintenance', dryRun ? 'probno' : 'stvarno', maint.summarize(report));
  return { report, ...maint.getMaintenanceOverview() };
}));

/* ---------- Logovi i potrošnja ---------- */
aiAdminRouter.get('/logs/runs', wrap(req => logs.listRuns(req.query as Record<string, any>)));
aiAdminRouter.get('/logs/chain/:rootId', wrap(req => ({ runs: logs.getChain(String(req.params.rootId)) })));
aiAdminRouter.get('/logs/summary', wrap(req => ({ summary: logs.getSummary(String(req.query.range || 'month')) })));
aiAdminRouter.get('/logs/monthly', wrap(req => ({ monthly: logs.getMonthly(req.query.month ? String(req.query.month) : undefined) })));
aiAdminRouter.get('/logs/expensive', wrap(req => ({ chains: logs.getExpensive(String(req.query.range || 'month'), Number(req.query.limit) || 15) })));
aiAdminRouter.get('/logs/users', wrap(() => ({ users: logs.listRunUsers() })));
aiAdminRouter.get('/logs/audit', wrap(req => ({ audit: logs.getConfigAudit({ limit: Number(req.query.limit) || 100, offset: Number(req.query.offset) || 0, q: req.query.q ? String(req.query.q) : undefined }) })));

aiAdminRouter.get('/credit', wrap(() => ({ credit: logs.getCredit() })));
aiAdminRouter.put('/credit', wrap(req => {
  logs.setCredit(req.body || {});
  audit(req, 'credit.set', 'ai_settings', 'credit', `Ručno uneto stanje kredita: ${req.body?.balanceUsd} $`);
  return { credit: logs.getCredit() };
}));
