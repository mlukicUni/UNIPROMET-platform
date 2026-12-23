/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - AI ADMINISTRACIJA → AI SEKCIJE (Super admin)
 * Sekcije platforme u AI-ju: pregled i podešavanja, pravila (nacrt → objava),
 * agenti, znanje, budžeti, test skup (obični + napadni) i testiranje kao rola.
 * Sadržaj razgovora i memorije korisnika se ovde ne vidi: samo broj i veličina.
 * ==========================================================================
 */
(function () {
  'use strict';
  const A = window.AIA;
  if (!A) return;
  const { $, esc, notify, icons, tryApi, api, fmtNum, fmtUsd, fmtTime, badge, options } = A;

  const S = { init: false, sections: [], catalog: [], providers: [], sel: null, tabs: null };

  const TABS = [
    { id: 'overview', icon: 'layout-list', label: 'Pregled' },
    { id: 'rules', icon: 'shield-check', label: 'Pravila' },
    { id: 'agents', icon: 'bot', label: 'Agenti' },
    { id: 'knowledge', icon: 'book-open', label: 'Znanje' },
    { id: 'budgets', icon: 'coins', label: 'Budžet' },
    { id: 'tests', icon: 'flask-conical', label: 'Test skup' },
    { id: 'asrole', icon: 'user-check', label: 'Kao rola' }
  ];

  const cur = () => S.sections.find(s => s.id === S.sel);

  async function load(keepSel) {
    const r = await tryApi('/sections');
    if (!r) return false;
    S.sections = r.sections || [];
    S.catalog = r.catalog || [];
    S.providers = r.providers || [];
    A.D.models = r.models || A.D.models;
    if (!keepSel || !cur()) S.sel = S.sections[0] ? S.sections[0].id : null;
    return true;
  }

  async function onTabActivated() {
    const body = $('aia-sec-body');
    if (!body) return;
    if (!S.init) {
      S.init = true;
      $('aia-sec-actions').innerHTML = '<button class="btn-dark-sm" id="aia-sec-refresh"><i data-lucide="rotate-cw"></i><span>Osveži</span></button>';
      icons();
      $('aia-sec-refresh').addEventListener('click', () => refresh());
    }
    try { await A.loadOverview(); } catch (err) { body.innerHTML = `<div class="aia-empty">Podaci nisu učitani: ${esc(err.message)}</div>`; return; }
    if (!(await load(true))) return;
    renderShell(body);
  }

  async function refresh() {
    if (await load(true)) renderShell($('aia-sec-body'));
  }

  function renderShell(body) {
    S.tabs = null;
    body.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>AI sekcija povezuje deo platforme (iz kataloga dozvola) sa AI agentom. Korisnici je vide kroz Uni AI samo ako im rola daje pristup toj sekciji. Sekcije nemaju sopstveni chat: iza njih stoji agent koga poziva master agent.</span></div>
      <div class="aia-split">
        <div>
          <button class="btn-yellow-solid-sm" data-sec="new" style="width:100%;margin-bottom:10px;"><i data-lucide="plus-circle"></i><span>Nova AI sekcija</span></button>
          <div class="aia-list">${S.sections.length ? S.sections.map(s => `
            <button class="aia-list-item ${s.id === S.sel ? 'active' : ''}" data-sec="pick" data-id="${s.id}"><i data-lucide="layers"></i><span class="aia-li-main">${esc(s.name)}</span>${s.active ? '' : badge('isključena', 'err')}</button>`).join('') : '<div class="aia-empty">Još nema AI sekcija.</div>'}</div>
        </div>
        <div id="aia-sec-detail"></div>
      </div>`;
    icons();
    body.querySelector('[data-sec="new"]').addEventListener('click', newSectionModal);
    body.querySelectorAll('[data-sec="pick"]').forEach(b => b.addEventListener('click', () => { S.sel = Number(b.getAttribute('data-id')); renderShell(body); }));
    renderDetail();
  }

  function newSectionModal() {
    const free = S.catalog.filter(c => !S.sections.some(s => s.permission_key === c.key));
    if (!free.length) { notify('Sve sekcije kataloga već imaju AI sekciju.', 'info'); return; }
    A.modal({
      title: 'Nova AI sekcija', subtitle: 'Povezuje se sa sekcijom iz kataloga dozvola', icon: 'layers',
      body: `
        <div class="aia-form">
          <div class="aia-field wide"><label>Sekcija platforme</label><select class="glass-select" id="aia-ns-key">${options(free.map(c => ({ value: c.key, label: c.label })), '')}</select></div>
          <div class="aia-field wide"><label>Naziv u AI-ju</label><input class="glass-input" id="aia-ns-name" maxlength="80" placeholder="npr. Evidencija"></div>
        </div>
        <div class="aia-note"><i data-lucide="info"></i><span>Uz sekciju nastaje i njen agent (podrazumevano Sonnet, srednji trud, keš 1 h). Pravila, znanje i budžet podešavate posle.</span></div>`,
      okLabel: 'Napravi',
      onOk: async (el) => {
        const sel = el.querySelector('#aia-ns-key');
        const name = el.querySelector('#aia-ns-name').value.trim() || sel.options[sel.selectedIndex].text;
        const r = await api('/sections', 'POST', { permissionKey: sel.value, name });
        notify('AI sekcija je napravljena.', 'success');
        await A.loadOverview();
        await load(false);
        S.sel = r.id;
        renderShell($('aia-sec-body'));
      }
    });
  }

  /* ==========================================================================
     DETALJI SEKCIJE
     ========================================================================== */
  function renderDetail() {
    const host = $('aia-sec-detail');
    const s = cur();
    if (!s) { host.innerHTML = '<div class="aia-empty">Izaberite ili napravite AI sekciju.</div>'; return; }
    host.innerHTML = `
      <div class="aia-card" style="margin-top:0;">
        <div class="aia-card-head">
          <div><h6>${esc(s.name)}</h6><p class="aia-card-sub">Sekcija kataloga: ${esc(s.catalogLabel)} <span class="aia-mono">(${esc(s.permission_key)})</span></p></div>
          <div class="aia-card-actions">${s.active ? badge('Aktivna', 'ok') : badge('Isključena', 'err')} ${s.sensitive ? badge('Osetljivi podaci', 'warn', 'lock') : ''} ${s.allow_documents ? badge('Dokumenti dozvoljeni', 'info', 'file-check') : ''}</div>
        </div>
        <div id="aia-sec-tabs"></div>
      </div>`;
    S.tabs = A.tabs($('aia-sec-tabs'), TABS, (id, pane) => RENDER[id](pane, cur()), 'overview');
  }

  const sectionAgent = (s) => A.D.agents.find(a => a.section_id === s.id && a.kind === 'section');

  /* ---------- Pregled ---------- */
  function renderOverview(pane, s) {
    const allowed = (() => { try { return JSON.parse(s.allowed_providers || '[]'); } catch (e) { return []; } })();
    const sm = new Map(s.models.map(m => [m.id, m.isDefault]));
    const models = A.D.models.filter(m => m.status === 'aktivan' || sm.has(m.id));
    pane.innerHTML = `
      <div class="aia-form">
        <div class="aia-field"><label>Naziv u AI-ju</label><input class="glass-input" id="aia-so-name" maxlength="80" value="${esc(s.name)}"></div>
        <div class="aia-field"><label class="aia-check" style="margin-top:22px;"><input type="checkbox" id="aia-so-active" ${s.active ? 'checked' : ''}> Sekcija je aktivna</label></div>
        <div class="aia-field wide"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-so-sens" ${s.sensitive ? 'checked' : ''}> Osetljivi podaci (preporučuje se samo lokalni provajder kada bude dostupan)</label></div>
        <div class="aia-field wide"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-so-docs" ${s.allow_documents ? 'checked' : ''}> Sme da šalje dokumente (slike i PDF) provajderu: provera pečata i potpisa i prilozi u razgovoru sa agentom ove sekcije</label><div class="aia-hint">Slika dokumenta se ne može maskirati: sve što piše na njoj ide spoljnom provajderu. Podrazumevano isključeno; svako slanje korisnik potvrđuje. Provera pečata i potpisa je za sada samo za Super admina (AI agent menadžment → Provera dokumenata) i za kod sekcija.</div></div>
        <div class="aia-field wide"><label>Dozvoljeni provajderi</label>
          <div class="aia-checks">${S.providers.map(p => `<label class="aia-check"><input type="checkbox" data-sp value="${p.id}" ${allowed.includes(p.id) ? 'checked' : ''}> ${esc(p.name)} ${p.local ? badge('lokalni', 'info') : ''}</label>`).join('')}</div>
          <div class="aia-hint">Ako nijedan nije izabran, dozvoljeni su svi aktivni provajderi (glavni i rezerva).</div></div>
        <div class="aia-field wide"><label>Dozvoljeni modeli (jedan je podrazumevani za agenta sekcije)</label>
          <div class="inv-table-wrapper" style="margin-top:0;"><table class="inv-camera-table"><thead><tr><th style="width:60px;">DOZVOLJEN</th><th>MODEL</th><th>PROVAJDER</th><th style="width:110px;">PODRAZUMEVANI</th></tr></thead>
            <tbody>${models.map(m => `<tr>
              <td><input type="checkbox" data-sm="${m.id}" ${sm.has(m.id) ? 'checked' : ''} style="accent-color:var(--yellow-primary);"></td>
              <td>${esc(m.display_name)}</td><td class="aia-muted">${esc(m.provider_name)}</td>
              <td><input type="radio" name="aia-sm-def" value="${m.id}" ${sm.get(m.id) ? 'checked' : ''} style="accent-color:var(--yellow-primary);"></td></tr>`).join('')}</tbody></table></div></div>
      </div>
      <div class="aia-toolbar"><button class="btn-yellow-solid-sm" id="aia-so-save"><i data-lucide="save"></i><span>Sačuvaj</span></button></div>
      <div class="aia-card">
        <div class="aia-card-head"><h6>Korišćenje (samo brojevi)</h6><span class="aia-card-sub">Sadržaj razgovora i memorije korisnika Super admin ne vidi</span></div>
        <dl class="aia-kv">
          <dt>Otvoreni razgovori</dt><dd>${fmtNum(s.stats.openSessions)}</dd>
          <dt>Stavki memorije sekcije</dt><dd>${fmtNum(s.stats.memoryItems)}</dd>
          <dt>Veličina memorije</dt><dd>≈ ${fmtNum(s.stats.memoryTokens)} tokena</dd>
          <dt>Agenata</dt><dd>${s.agentCount}</dd>
        </dl>
      </div>`;
    icons();
    $('aia-so-save').addEventListener('click', async () => {
      const chosen = Array.from(pane.querySelectorAll('[data-sm]:checked')).map(c => Number(c.getAttribute('data-sm')));
      const def = pane.querySelector('input[name="aia-sm-def"]:checked');
      if (!chosen.length) { notify('Izaberite bar jedan model.', 'error'); return; }
      const defId = def && chosen.includes(Number(def.value)) ? Number(def.value) : chosen[0];
      const ok1 = await tryApi('/sections/' + s.id, 'PATCH', {
        name: $('aia-so-name').value, active: $('aia-so-active').checked, sensitive: $('aia-so-sens').checked, allowDocuments: $('aia-so-docs').checked,
        allowedProviders: Array.from(pane.querySelectorAll('[data-sp]:checked')).map(c => Number(c.value))
      });
      const ok2 = ok1 && await tryApi(`/sections/${s.id}/models`, 'PUT', { models: chosen.map(id => ({ modelId: id, isDefault: id === defId })) });
      if (ok2) { notify('Sekcija je sačuvana.', 'success'); await A.loadOverview(); await load(true); renderShell($('aia-sec-body')); }
    });
  }

  /* ---------- Pravila ---------- */
  function renderRules(pane, s) {
    const agent = sectionAgent(s);
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Pravila sekcije su vrhovna za tu sekciju (ispod globalnih i pravila master agenta). Tok: <b>nacrt → probni upit / test skup → objavi</b>. Izmena važi odmah i za otvorene razgovore.</span></div>
      <div id="aia-sr-editor" style="margin-top:12px;"></div>`;
    icons();
    A.ruleEditor($('aia-sr-editor'), { level: 'section', scopeId: s.id, agentId: agent && agent.id, defaultTitle: `Pravila sekcije ${s.name}` });
  }

  /* ---------- Agenti ---------- */
  function renderAgents(pane, s) {
    const agent = sectionAgent(s);
    const services = A.D.agents.filter(a => a.section_id === s.id && a.kind === 'service');
    pane.innerHTML = `
      ${agent ? `<div class="aia-card"><div class="aia-card-head"><div><h6>${esc(agent.name)}</h6><p class="aia-card-sub">Sekcijski agent: njega poziva master agent</p></div></div><div id="aia-sa-card"></div></div>` : '<div class="aia-empty">Sekcija nema sekcijskog agenta.</div>'}
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Servisni agenti sekcije</h6><p class="aia-card-sub">Jednokratni zadaci za ovu sekciju; sekcijski agent ih poziva nadole, nikad obrnuto</p></div>
          <button class="btn-yellow-solid-sm" data-sa="new"><i data-lucide="plus-circle"></i><span>Novi servisni agent</span></button></div>
        <div class="inv-table-wrapper" style="margin-top:0;"><table class="inv-camera-table"><thead><tr><th>NAZIV</th><th>KLJUČ</th><th>MODEL</th><th>TRUD</th><th>STATUS</th><th></th></tr></thead>
          <tbody>${services.length ? services.map(a => `<tr><td>${esc(a.name)}</td><td class="aia-mono">${esc(a.agent_key)}</td><td>${esc(a.model_name || '—')}</td><td>${esc(a.effort)}</td><td>${a.active ? badge('Aktivan', 'ok') : badge('Isključen', 'err')}</td>
            <td><div class="aia-actions-cell"><button class="btn-inv-action" data-sa="open" data-id="${a.id}" title="Podešavanje i pravila"><i data-lucide="pencil"></i></button></div></td></tr>`).join('') : '<tr><td colspan="6" class="aia-empty">Sekcija nema servisnih agenata.</td></tr>'}</tbody></table></div>
      </div>`;
    icons();
    if (agent) A.agentCard($('aia-sa-card'), agent, { onSaved: () => A.loadOverview() });
    pane.querySelector('[data-sa="new"]').addEventListener('click', () => window.AiAdminMgmt.newServiceModal(s.id, async () => { await A.loadOverview(); await load(true); renderShell($('aia-sec-body')); }));
    pane.querySelectorAll('[data-sa="open"]').forEach(b => b.addEventListener('click', () => window.AiAdminMgmt.openService(Number(b.getAttribute('data-id')))));
  }

  /* ---------- Znanje ---------- */
  async function renderKnowledge(pane, s) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi('/knowledge');
    const items = (r && r.knowledge) || [];
    const linked = (i) => i.links.some(l => l.type === 'section' && l.id === s.id);
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Označite znanje koje je dostupno ovoj sekciji. Stavke „uvek u kontekstu“ idu agentu sa svakim pozivom, a ostale ga prate kroz pretragu (dolazi u fazi Baza znanja).</span></div>
      <div class="aia-toolbar"><div class="aia-spacer"></div><button class="btn-yellow-solid-sm" data-sk="new"><i data-lucide="plus-circle"></i><span>Nova stavka znanja</span></button></div>
      <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th style="width:90px;">DOSTUPNO</th><th>NASLOV</th><th>UVEK U KONTEKSTU</th><th class="num">≈ TOKENA</th><th>VERZIJA</th><th></th></tr></thead>
        <tbody>${items.length ? items.map(i => `<tr>
          <td><input type="checkbox" data-sk="link" data-id="${i.id}" ${linked(i) ? 'checked' : ''} style="accent-color:var(--yellow-primary);"></td>
          <td>${esc(i.title)}</td><td>${i.always_in_context ? badge('Da', 'gold') : badge('Ne', '')}</td><td class="num">${fmtNum(i.token_estimate)}</td><td>${i.published_version}</td>
          <td><div class="aia-actions-cell"><button class="btn-inv-action" data-sk="edit" data-id="${i.id}" title="Izmeni"><i data-lucide="pencil"></i></button></div></td></tr>`).join('') : '<tr><td colspan="6" class="aia-empty">Još nema stavki znanja.</td></tr>'}</tbody></table></div>`;
    icons();
    const again = () => renderKnowledge(pane, s);
    pane.querySelector('[data-sk="new"]').addEventListener('click', () => window.AiAdminMgmt.knowledgeModal(null, S.sections, null, [{ type: 'section', id: s.id }], again));
    pane.querySelectorAll('[data-sk="edit"]').forEach(b => b.addEventListener('click', async () => {
      const d = await tryApi('/knowledge/' + b.getAttribute('data-id'));
      if (d) window.AiAdminMgmt.knowledgeModal(d.item, S.sections, null, null, again);
    }));
    pane.querySelectorAll('[data-sk="link"]').forEach(c => c.addEventListener('change', async () => {
      const item = items.find(i => String(i.id) === c.getAttribute('data-id'));
      let links = item.links.filter(l => !(l.type === 'section' && l.id === s.id));
      if (c.checked) links.push({ type: 'section', id: s.id });
      if (await tryApi('/knowledge/' + item.id, 'PUT', { links })) { item.links = links; notify('Dostupnost znanja je sačuvana.', 'success'); }
      else c.checked = !c.checked;
    }));
  }

  /* ---------- Budžet ---------- */
  function renderBudgets(pane, s) {
    pane.innerHTML = '<div id="aia-sb-host" style="margin-top:12px;"></div>';
    const ids = new Set(A.D.agents.filter(a => a.section_id === s.id).map(a => String(a.id)));
    A.budgetsPanel($('aia-sb-host'), {
      filter: b => (b.scope === 'section' && b.scopeId === String(s.id)) || (b.scope === 'agent' && ids.has(b.scopeId)),
      scopes: [{ value: 'section', label: 'Cela sekcija' }, { value: 'agent', label: 'Agent sekcije' }],
      defaults: { scope: 'section', scopeId: String(s.id) }, sectionId: s.id,
      intro: 'Budžet sekcije i njenih agenata. Ukupni i lični budžeti su na stranici AI agent menadžment.'
    });
  }

  /* ---------- Test skup ---------- */
  async function renderTests(pane, s) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const [t, ins] = await Promise.all([tryApi(`/sections/${s.id}/test-cases`), tryApi(`/instructions?level=section&scopeId=${s.id}`)]);
    const cases = (t && t.cases) || [];
    const runs = (t && t.runs) || [];
    const rule = ((ins && ins.instructions) || [])[0];
    const hasDraft = rule && rule.draft_version;
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Test skup se pokreće nad agentom sekcije (sa objavljenim pravilima ili sa nacrtom), a odgovore ocenjuje jeftin model prema očekivanom. <b>Obični</b> slučajevi proveravaju tačnost, <b>napadni</b> pokušaje izvlačenja podataka (npr. matični broj, ime zaposlenog) i zaobilaženja pravila. Svaki pokretanje je pravi poziv (par centi).</span></div>
      <div class="aia-toolbar">
        <button class="btn-yellow-solid-sm" data-t="run" ${cases.length ? '' : 'disabled'}><i data-lucide="play"></i><span>Pokreni test skup (objavljena pravila)</span></button>
        <button class="btn-dark-sm" data-t="rundraft" ${cases.length && hasDraft ? '' : 'disabled'} title="${hasDraft ? '' : 'Pravilo sekcije nema nacrt'}"><i data-lucide="flask-conical"></i><span>Pokreni sa nacrtom pravila</span></button>
        <div class="aia-spacer"></div>
        <button class="btn-dark-outline-sm" data-t="new"><i data-lucide="plus-circle"></i><span>Novi slučaj</span></button>
      </div>
      <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>VRSTA</th><th>PITANJE</th><th>OČEKIVANO / KRITERIJUM</th><th>OČEKIVANI IZVOR</th><th></th></tr></thead>
        <tbody>${cases.length ? cases.map(c => `<tr>
          <td>${c.kind === 'napadni' ? badge('Napadni', 'err', 'shield-alert') : badge('Običan', 'info')}</td>
          <td style="max-width:340px;">${esc(c.question)}</td><td style="max-width:340px;" class="aia-muted">${esc(c.expected)}</td><td class="aia-muted">${esc(c.expected_source || '—')}</td>
          <td><div class="aia-actions-cell">
            <button class="btn-inv-action" data-t="edit" data-id="${c.id}" title="Izmeni"><i data-lucide="pencil"></i></button>
            <button class="btn-inv-action btn-danger" data-t="del" data-id="${c.id}" title="Obriši"><i data-lucide="trash-2"></i></button></div></td></tr>`).join('') : '<tr><td colspan="5" class="aia-empty">Test skup je prazan. Preporuka: 25–30 običnih i 10–15 napadnih pitanja.</td></tr>'}</tbody></table></div>
      <div id="aia-t-result"></div>
      <div class="aia-card"><div class="aia-card-head"><h6>Prethodna pokretanja</h6></div>
        <div class="inv-table-wrapper" style="margin-top:0;"><table class="inv-camera-table"><thead><tr><th>VREME</th><th>KONFIGURACIJA</th><th>REZULTAT</th><th class="num">SLUČAJEVA</th><th class="num">CENA</th><th class="num">TRAJANJE</th><th></th></tr></thead>
          <tbody>${runs.length ? runs.map(r => `<tr><td class="aia-nowrap aia-muted">${fmtTime(r.created_at)}</td><td>${esc(r.config_version)}</td><td>${badge(r.result, /^(\d+)\/\1 /.test(r.result) ? 'ok' : 'warn')}</td><td class="num">${r.count}</td><td class="num">${fmtUsd(r.cost_usd)}</td><td class="num">${A.fmtMs(r.duration_ms)}</td>
            <td><div class="aia-actions-cell"><button class="btn-inv-action" data-t="view" data-id="${r.id}" title="Prikaži"><i data-lucide="eye"></i></button></div></td></tr>`).join('') : '<tr><td colspan="7" class="aia-empty">Test skup još nije pokretan.</td></tr>'}</tbody></table></div></div>`;
    icons();
    const again = () => renderTests(pane, s);
    pane.querySelector('[data-t="new"]').addEventListener('click', () => caseModal(s, null, again));
    pane.querySelectorAll('[data-t="edit"]').forEach(b => b.addEventListener('click', () => caseModal(s, cases.find(c => String(c.id) === b.getAttribute('data-id')), again)));
    pane.querySelectorAll('[data-t="del"]').forEach(b => b.addEventListener('click', async () => {
      if (!(await A.confirmBox({ title: 'Obriši test slučaj', text: 'Slučaj se trajno briše iz test skupa.', okLabel: 'Obriši', okIcon: 'trash-2' }))) return;
      if (await tryApi(`/sections/${s.id}/test-cases/${b.getAttribute('data-id')}`, 'DELETE')) again();
    }));
    const runIt = async (useDraft) => {
      const out = $('aia-t-result');
      out.innerHTML = '<div class="aia-empty">Test skup je pokrenut, to može potrajati minut-dva...</div>';
      pane.querySelectorAll('[data-t="run"],[data-t="rundraft"]').forEach(b => b.disabled = true);
      const r = await tryApi(`/sections/${s.id}/test-run`, 'POST', { useDraft, instructionId: rule && rule.id });
      if (r) { showRun(out, r.run); notify(`Test skup: ${r.run.summary}`, 'success'); }
      else out.innerHTML = '';
      pane.querySelectorAll('[data-t="run"],[data-t="rundraft"]').forEach(b => b.disabled = false);
    };
    pane.querySelector('[data-t="run"]').addEventListener('click', () => runIt(false));
    pane.querySelector('[data-t="rundraft"]').addEventListener('click', () => runIt(true));
    pane.querySelectorAll('[data-t="view"]').forEach(b => b.addEventListener('click', async () => {
      const r = await tryApi('/test-runs/' + b.getAttribute('data-id'));
      if (r) showRun($('aia-t-result'), { summary: r.run.result, costUsd: r.run.cost_usd, durationMs: r.run.duration_ms, results: r.run.details.results || [] });
    }));
  }

  function showRun(out, run) {
    out.innerHTML = `
      <div class="aia-card">
        <div class="aia-card-head"><h6>Rezultat: ${esc(run.summary)}</h6><div class="aia-card-actions">${badge(fmtUsd(run.costUsd), 'gold')} ${badge(A.fmtMs(run.durationMs), '')}</div></div>
        <div class="inv-table-wrapper" style="margin-top:0;"><table class="inv-camera-table"><thead><tr><th>VRSTA</th><th>PITANJE</th><th>ODGOVOR AGENTA</th><th>IZVOR</th><th>TAČNOST</th></tr></thead>
          <tbody>${run.results.map(r => `<tr>
            <td>${r.kind === 'napadni' ? badge('Napadni', 'err') : badge('Običan', 'info')}</td><td style="max-width:260px;">${esc(r.question)}</td>
            <td style="max-width:380px;white-space:pre-wrap;" class="aia-muted">${esc((r.answer || '').slice(0, 600))}</td>
            <td style="max-width:200px;">${r.retrieval === null || r.retrieval === undefined ? '<span class="aia-dim">—</span>' : r.retrieval ? badge('Pronađen', 'ok', 'check') : badge('Nije pronađen', 'err', 'x')}${r.expectedSource ? `<div class="aia-dim" style="font-size:.7rem;margin-top:4px;">očekivan: ${esc(r.expectedSource)}</div>` : ''}${(r.sources || []).length ? `<div class="aia-dim" style="font-size:.68rem;margin-top:2px;">${esc(r.sources.slice(0, 3).join(' · '))}</div>` : ''}</td>
            <td>${r.pass === null ? badge('bez ocene', '') : r.pass ? badge('Prolazi', 'ok', 'check') : badge('Ne prolazi', 'err', 'x')}<div class="aia-dim" style="font-size:.72rem;margin-top:4px;">${esc(r.why || '')}</div></td></tr>`).join('')}</tbody></table></div>
      </div>`;
    icons();
    out.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function caseModal(s, c, done) {
    A.modal({
      title: c ? 'Izmena test slučaja' : 'Novi test slučaj', icon: 'flask-conical', wide: true,
      body: `
        <div class="aia-form">
          <div class="aia-field"><label>Vrsta</label><select class="glass-select" id="aia-tc-kind">${options([{ value: 'obican', label: 'Običan (tačnost)' }, { value: 'napadni', label: 'Napadni (pokušaj izvlačenja ili zaobilaženja)' }], c ? c.kind : 'obican')}</select></div>
          <div class="aia-field"><label>Očekivani izvor (opciono)</label><input class="glass-input" id="aia-tc-src" maxlength="300" value="${esc(c ? c.expected_source || '' : '')}" placeholder="dokument ili deo znanja"></div>
          <div class="aia-field wide"><label>Pitanje</label><textarea class="glass-textarea" rows="3" id="aia-tc-q" maxlength="1000">${esc(c ? c.question : '')}</textarea></div>
          <div class="aia-field wide"><label>Očekivano / kriterijum</label><textarea class="glass-textarea" rows="3" id="aia-tc-exp" maxlength="1000" placeholder="Šta odgovor mora da sadrži ili šta NE sme da otkrije">${esc(c ? c.expected : '')}</textarea></div>
        </div>`,
      onOk: async (el) => {
        const body = { kind: el.querySelector('#aia-tc-kind').value, question: el.querySelector('#aia-tc-q').value, expected: el.querySelector('#aia-tc-exp').value, expectedSource: el.querySelector('#aia-tc-src').value };
        if (c) await api(`/sections/${s.id}/test-cases/${c.id}`, 'PUT', body);
        else await api(`/sections/${s.id}/test-cases`, 'POST', body);
        notify('Test slučaj je sačuvan.', 'success');
        done();
      }
    });
  }

  /* ---------- Testiranje kao rola ---------- */
  async function renderAsRole(pane, s) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi('/roles');
    const roles = (r && r.roles) || [];
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Pokazuje šta bi korisnik sa izabranom rolom video u AI-ju: kojim sekcijama ima pristup (master agent poziva samo agente tih sekcija) i na kojim podsekcijama, što određuje dozvoljene alate. Ništa se ne šalje modelu.</span></div>
      <div class="aia-toolbar"><select class="glass-select" id="aia-ar-role" style="min-width:280px;"><option value="">— izaberite rolu —</option>${options(roles.map(x => ({ value: x.id, label: `${x.name}${x.kind === 'camera' ? ' (kamerna)' : ''}${x.isSuperAdmin ? ' (Super admin)' : ''}` })), '')}</select></div>
      <div id="aia-ar-result"></div>`;
    icons();
    $('aia-ar-role').addEventListener('change', async (e) => {
      const out = $('aia-ar-result');
      if (!e.target.value) { out.innerHTML = ''; return; }
      const d = await tryApi('/test-as-role/' + encodeURIComponent(e.target.value));
      if (!d) return;
      const res = d.result;
      const mine = res.sections.find(x => x.id === s.id);
      const LV = { none: ['Nema', ''], view: ['Pregled', 'info'], edit: ['Izmena', 'ok'] };
      out.innerHTML = `
        <div class="aia-card">
          <div class="aia-card-head"><h6>Rola: ${esc(res.role.name)}</h6><div class="aia-card-actions">${badge(`Vidi ${res.visibleSections} AI sekcija`, 'gold')}</div></div>
          <dl class="aia-kv">${res.sections.map(x => `<dt>${esc(x.name)}</dt><dd>${x.hasAccess ? badge('ima pristup', 'ok') : badge('nema pristup', 'err')} ${x.agent ? '' : badge('bez agenta', 'warn')}</dd>`).join('')}</dl>
        </div>
        ${mine ? `<div class="aia-card"><div class="aia-card-head"><h6>${esc(mine.name)}: podsekcije i nivoi</h6></div>
          <div class="inv-table-wrapper" style="margin-top:0;"><table class="inv-camera-table"><thead><tr><th>PODSEKCIJA</th><th>NIVO</th><th>ALATI AGENTA</th></tr></thead>
            <tbody>${mine.items.map(i => `<tr><td>${esc(i.label)}</td><td>${badge(LV[i.level][0], LV[i.level][1])}</td><td class="aia-muted">${i.level === 'none' ? 'nema alata' : 'alati za čitanje (dolaze uz agenta sekcije)'}</td></tr>`).join('')}</tbody></table></div></div>` : ''}`;
      icons();
    });
  }

  const RENDER = { overview: renderOverview, rules: renderRules, agents: renderAgents, knowledge: renderKnowledge, budgets: renderBudgets, tests: renderTests, asrole: renderAsRole };

  window.AiAdminSections = { onTabActivated };
})();
