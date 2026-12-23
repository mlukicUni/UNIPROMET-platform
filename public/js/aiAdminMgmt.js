/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - AI ADMINISTRACIJA → AI AGENT MENADŽMENT (Super admin)
 * Provajderi i modeli (test veze, status zastareo), globalna pravila, master
 * agent, servisni agenti (ugovor, veze, probni poziv), baza znanja, budžeti, agenti za
 * unapređenje, predlozi i tabla nalaza, pregled alata koje agenti koriste.
 * ==========================================================================
 */
(function () {
  'use strict';
  const A = window.AIA;
  if (!A) return;
  const { $, esc, notify, icons, tryApi, api, fmtNum, fmtUsd, fmtTime, badge, options } = A;

  const S = { init: false, tabs: null, serviceSel: null, impSel: null, impTimer: null };

  const TABS = [
    { id: 'providers', icon: 'server', label: 'Provajderi i modeli' },
    { id: 'global', icon: 'shield-check', label: 'Globalna pravila' },
    { id: 'master', icon: 'bot', label: 'Master agent' },
    { id: 'service', icon: 'wrench', label: 'Servisni agenti' },
    { id: 'tools', icon: 'hammer', label: 'Alati' },
    { id: 'knowledge', icon: 'book-open', label: 'Baza znanja' },
    { id: 'budgets', icon: 'coins', label: 'Budžeti' },
    { id: 'improve', icon: 'sparkles', label: 'Unapređenje' },
    { id: 'proposals', icon: 'lightbulb', label: 'Predlozi za unapređenje' },
    { id: 'findings', icon: 'clipboard-list', label: 'Tabla nalaza' },
    { id: 'documents', icon: 'scan-search', label: 'Provera dokumenata' },
    { id: 'maintenance', icon: 'eraser', label: 'Održavanje' }
  ];

  const masterAgent = () => A.D.agents.find(a => a.kind === 'master');

  /* ==========================================================================
     PROVAJDERI I MODELI
     ========================================================================== */
  const TYPE_NAME = { anthropic: 'Anthropic API', claude_cli: 'Claude CLI (pretplata)', openai_compat: 'OpenAI-kompatibilni (lokalni LLM)' };

  function renderProviders(pane) {
    const D = A.D;
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Ključevi se ne čuvaju u bazi: ovde se vidi samo naziv promenljive iz <b>.env</b> fajla servera i da li postoji. Glavni provajder odgovara na pitanja; rezerva preuzima kad glavni ne radi, odbije ključ ili nema kredita (samo za pozive bez alata).</span></div>
      <div class="aia-grid" id="aia-prov-cards">${D.providers.map(p => `
        <div class="aia-card" data-prov="${p.id}">
          <div class="aia-card-head">
            <div><h6>${esc(p.name)}</h6><p class="aia-card-sub">${esc(TYPE_NAME[p.type] || p.type)}</p></div>
            <div class="aia-card-actions">
              ${p.role === 'primary' ? badge('Glavni', 'gold', 'star') : badge('Rezerva', 'info', 'life-buoy')}
              ${p.active ? badge('Aktivan', 'ok') : badge('Isključen', 'err')}
            </div>
          </div>
          <dl class="aia-kv">
            <dt>Ključ iz .env</dt><dd><span class="aia-mono">${esc(p.api_key_env || '—')}</span> ${p.api_key_env ? (p.keyConfigured ? badge('postoji', 'ok') : badge('nedostaje', 'err')) : ''}</dd>
            <dt>Adresa</dt><dd>${esc(p.base_url || 'podrazumevana')}</dd>
            <dt>Lokalni model</dt><dd>${p.local ? 'Da (podaci ne izlaze iz firme)' : 'Ne (oblak)'}</dd>
            <dt>Modela</dt><dd>${p.modelCount}</dd>
          </dl>
          <div class="aia-toolbar">
            <button class="btn-dark-sm" data-p="test" data-id="${p.id}"><i data-lucide="zap"></i><span>Test veze</span></button>
            ${p.role !== 'primary' ? `<button class="btn-dark-outline-sm" data-p="primary" data-id="${p.id}"><i data-lucide="star"></i><span>Postavi za glavnog</span></button>` : ''}
            <button class="btn-dark-outline-sm" data-p="edit" data-id="${p.id}"><i data-lucide="pencil"></i><span>Izmeni</span></button>
          </div>
          <div data-p="result" data-id="${p.id}"></div>
        </div>`).join('')}</div>

      <div class="aia-card">
        <div class="aia-card-head">
          <div><h6>Modeli</h6><p class="aia-card-sub">Cene u $ za 1M tokena. Cena poziva se računa u trenutku poziva i čuva uz poziv, pa promena cenovnika ne menja istoriju.</p></div>
          <button class="btn-yellow-solid-sm" data-m="new"><i data-lucide="plus-circle"></i><span>Novi model</span></button>
        </div>
        <div class="inv-table-wrapper" style="margin-top:0;"><table class="inv-camera-table">
          <thead><tr><th>MODEL</th><th>PROVAJDER</th><th>NIVO</th><th class="num">ULAZ</th><th class="num">IZLAZ</th><th class="num">KEŠ UPIS</th><th class="num">KEŠ ČITANJE</th><th class="num">KONTEKST</th><th>STATUS</th><th></th></tr></thead>
          <tbody>${D.models.map(m => `<tr>
            <td><b>${esc(m.display_name)}</b><div class="aia-mono aia-dim">${esc(m.model_id)}</div></td>
            <td class="aia-muted">${esc(m.provider_name)}</td><td>${esc(m.tier || '—')}</td>
            <td class="num">${m.price_input}</td><td class="num">${m.price_output}</td><td class="num">${m.price_cache_write}</td><td class="num">${m.price_cache_read}</td>
            <td class="num">${fmtNum(m.context_window)}</td>
            <td>${m.status === 'aktivan' ? badge('Aktivan', 'ok') : badge('Zastareo', 'warn')}</td>
            <td><div class="aia-actions-cell">
              <button class="btn-inv-action" data-m="test" data-id="${m.id}" title="Test modela (jedan mali poziv)"><i data-lucide="zap"></i></button>
              <button class="btn-inv-action" data-m="edit" data-id="${m.id}" title="Izmeni"><i data-lucide="pencil"></i></button>
              <button class="btn-inv-action" data-m="toggle" data-id="${m.id}" title="${m.status === 'aktivan' ? 'Označi kao zastareo' : 'Vrati u aktivne'}"><i data-lucide="${m.status === 'aktivan' ? 'archive' : 'rotate-ccw'}"></i></button>
            </div></td></tr>`).join('')}</tbody></table></div>
      </div>`;
    icons();

    pane.querySelectorAll('[data-p="test"]').forEach(b => b.addEventListener('click', async () => {
      const out = pane.querySelector(`[data-p="result"][data-id="${b.getAttribute('data-id')}"]`);
      out.innerHTML = '<div class="aia-empty" style="padding:8px;">Testiram vezu...</div>';
      b.disabled = true;
      const r = await tryApi(`/providers/${b.getAttribute('data-id')}/test`, 'POST');
      b.disabled = false;
      out.innerHTML = r ? resultLine(r.result) : '';
      icons();
    }));
    pane.querySelectorAll('[data-p="primary"]').forEach(b => b.addEventListener('click', async () => {
      if (!(await A.confirmBox({ title: 'Postavi za glavnog', text: 'Ovaj provajder preuzima sva pitanja, a dosadašnji glavni postaje rezerva.', okLabel: 'Postavi', okIcon: 'star' }))) return;
      if (await tryApi(`/providers/${b.getAttribute('data-id')}/primary`, 'POST')) { notify('Glavni provajder je promenjen.', 'success'); reloadAll('providers'); }
    }));
    pane.querySelectorAll('[data-p="edit"]').forEach(b => b.addEventListener('click', () => providerModal(D.providers.find(p => String(p.id) === b.getAttribute('data-id')))));
    pane.querySelector('[data-m="new"]').addEventListener('click', () => modelModal(null));
    pane.querySelectorAll('[data-m="edit"]').forEach(b => b.addEventListener('click', () => modelModal(D.models.find(m => String(m.id) === b.getAttribute('data-id')))));
    pane.querySelectorAll('[data-m="toggle"]').forEach(b => b.addEventListener('click', async () => {
      const m = D.models.find(x => String(x.id) === b.getAttribute('data-id'));
      if (await tryApi('/models/' + m.id, 'PATCH', { status: m.status === 'aktivan' ? 'zastareo' : 'aktivan' })) { notify('Status modela je promenjen.', 'success'); reloadAll('providers'); }
    }));
    pane.querySelectorAll('[data-m="test"]').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      const r = await tryApi(`/models/${b.getAttribute('data-id')}/test`, 'POST');
      b.disabled = false;
      if (r) notify(r.result.ok ? `Model odgovara (${r.result.durationMs} ms, ${fmtUsd(r.result.costUsd)})` : `Test nije uspeo: ${r.result.error}`, r.result.ok ? 'success' : 'error');
    }));
  }

  function resultLine(r) {
    return `<div class="aia-answer ${r.ok ? '' : 'err'}" style="margin-top:8px;">
      ${r.ok ? `Veza radi. Odgovor: „${esc(r.text)}“` : `Veza ne radi: ${esc(r.error || r.status)}`}
      <div class="aia-answer-meta">${A.statusBadge(r.status)} ${badge(r.model || '—', 'info')} ${badge(A.fmtMs(r.durationMs), '')} ${badge(fmtUsd(r.costUsd), 'gold')}</div></div>`;
  }

  function providerModal(p) {
    A.modal({
      title: 'Izmena provajdera', subtitle: p.name, icon: 'server',
      body: `
        <div class="aia-form">
          <div class="aia-field wide"><label>Naziv</label><input class="glass-input" id="aia-pv-name" maxlength="80" value="${esc(p.name)}"></div>
          <div class="aia-field wide"><label>Promenljiva sa ključem u .env</label><input class="glass-input aia-mono" id="aia-pv-env" maxlength="80" value="${esc(p.api_key_env)}"><div class="aia-hint">Samo naziv (npr. CLAUDE_SERVICE_API_KEY). Sam ključ upisuje administrator servera u .env i restartuje server.</div></div>
          <div class="aia-field wide"><label>Adresa (opciono)</label><input class="glass-input" id="aia-pv-url" maxlength="300" value="${esc(p.base_url)}" placeholder="Za lokalni LLM, npr. http://localhost:11434"></div>
          <div class="aia-field"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-pv-active" ${p.active ? 'checked' : ''}> Aktivan</label></div>
          <div class="aia-field"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-pv-local" ${p.local ? 'checked' : ''}> Lokalni (podaci ostaju u firmi)</label></div>
        </div>`,
      onOk: async (el) => {
        await api('/providers/' + p.id, 'PATCH', {
          name: el.querySelector('#aia-pv-name').value, apiKeyEnv: el.querySelector('#aia-pv-env').value.trim(),
          baseUrl: el.querySelector('#aia-pv-url').value, active: el.querySelector('#aia-pv-active').checked, local: el.querySelector('#aia-pv-local').checked
        });
        notify('Provajder je sačuvan.', 'success');
        reloadAll('providers');
      }
    });
  }

  function modelModal(m) {
    const D = A.D;
    const v = m || {};
    const num = (id, label, val, hint) => `<div class="aia-field"><label>${label}</label><input class="glass-input" type="number" step="any" min="0" id="${id}" value="${esc(val ?? 0)}">${hint ? `<div class="aia-hint">${hint}</div>` : ''}</div>`;
    A.modal({
      title: m ? 'Izmena modela' : 'Novi model', subtitle: m ? m.model_id : 'Tačan naziv modela kod provajdera', icon: 'cpu', wide: true,
      body: `
        <div class="aia-form">
          ${m ? '' : `<div class="aia-field"><label>Provajder</label><select class="glass-select" id="aia-md-prov">${options(D.providers.map(p => ({ value: p.id, label: p.name })), '')}</select></div>
          <div class="aia-field"><label>Tačan naziv modela</label><input class="glass-input aia-mono" id="aia-md-id" maxlength="120" placeholder="npr. claude-sonnet-5-5"></div>`}
          <div class="aia-field"><label>Naziv za prikaz</label><input class="glass-input" id="aia-md-name" maxlength="80" value="${esc(v.display_name || '')}"></div>
          ${m ? '' : `<div class="aia-field"><label>Nivo (haiku / sonnet / opus)</label><input class="glass-input" id="aia-md-tier" maxlength="20"><div class="aia-hint">Po nivou se bira rezervni model.</div></div>`}
          ${num('aia-md-in', 'Cena ulaza ($ / 1M)', v.price_input)}
          ${num('aia-md-out', 'Cena izlaza ($ / 1M)', v.price_output)}
          ${num('aia-md-cw', 'Keš upis 5 min ($ / 1M)', v.price_cache_write)}
          ${num('aia-md-cw1', 'Keš upis 1 h ($ / 1M)', v.price_cache_write_1h)}
          ${num('aia-md-cr', 'Keš čitanje ($ / 1M)', v.price_cache_read)}
          ${num('aia-md-ctx', 'Kontekst (tokena)', v.context_window)}
          ${num('aia-md-max', 'Najduži odgovor (tokena)', v.max_output)}
          ${num('aia-md-lt', 'Prag dugog upita (tokena)', v.long_prompt_threshold, '0 = bez posebne cene za duge upite')}
          ${num('aia-md-lm', 'Množilac za dugi upit', v.long_prompt_multiplier ?? 1, 'Haiku 5.5: 5 iznad 100000 tokena')}
        </div>`,
      onOk: async (el) => {
        const g = (id) => el.querySelector('#' + id);
        const body = {
          displayName: g('aia-md-name').value, priceInput: Number(g('aia-md-in').value), priceOutput: Number(g('aia-md-out').value),
          priceCacheWrite: Number(g('aia-md-cw').value), priceCacheWrite1h: Number(g('aia-md-cw1').value), priceCacheRead: Number(g('aia-md-cr').value),
          contextWindow: Number(g('aia-md-ctx').value), maxOutput: Number(g('aia-md-max').value),
          longPromptThreshold: Number(g('aia-md-lt').value), longPromptMultiplier: Number(g('aia-md-lm').value)
        };
        if (m) await api('/models/' + m.id, 'PATCH', body);
        else await api('/models', 'POST', { ...body, providerId: Number(g('aia-md-prov').value), modelId: g('aia-md-id').value.trim(), tier: g('aia-md-tier').value.trim() });
        notify('Model je sačuvan.', 'success');
        reloadAll('providers');
      }
    });
  }

  /* ==========================================================================
     GLOBALNA PRAVILA / MASTER AGENT
     ========================================================================== */
  function renderGlobal(pane) {
    const master = masterAgent();
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Globalna pravila važe za sve agente i ne mogu se zaobići: najvišeg su prioriteta, ispred pravila master agenta, sekcije i korisnikove memorije. Probni upit ide master agentu.</span></div>
      <div class="aia-card"><div class="aia-card-head"><h6>Globalna pravila platforme</h6></div><div id="aia-rules-global"></div></div>`;
    icons();
    A.ruleEditor($('aia-rules-global'), { level: 'global', scopeId: 0, agentId: master && master.id, defaultTitle: 'Globalna pravila platforme' });
  }

  function renderMaster(pane) {
    const master = masterAgent();
    if (!master) { pane.innerHTML = '<div class="aia-empty">Master agent ne postoji.</div>'; return; }
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Master agent je koordinator: sekcijske agente poziva kao alate i sastavlja odgovor. Vidi samo agente sekcija dozvoljenih korisniku. Treba da bude brz i jeftin (Haiku, nizak trud).</span></div>
      <div class="aia-card"><div class="aia-card-head"><h6>Podešavanje master agenta</h6></div><div id="aia-master-card"></div></div>
      <div class="aia-card"><div class="aia-card-head"><h6>Pravila master agenta</h6></div><div id="aia-rules-master"></div></div>
      <div class="aia-card"><div class="aia-card-head"><div><h6>Prilozi u opštem razgovoru</h6><p class="aia-card-sub">Korisnik uz poruku može da priloži sliku, PDF, Word ili tekstualni fajl (npr. snimak ekrana sa greškom, uputstvo, spisak). Slika i PDF se ne mogu maskirati: sve što piše na njima ide spoljnom provajderu, pa korisnik pri svakom slanju potvrđuje. Tekstualni prilozi prolaze kroz maskiranje imena i matičnih brojeva. Fajl se čuva najviše 24 h. Za razgovor direktno sa agentom jedne sekcije prekidač je u AI sekcije → Pregled.</p></div></div>
        <div id="aia-master-att"></div></div>`;
    A.agentCard($('aia-master-card'), master, { onSaved: () => A.loadOverview() });
    attachmentsCard($('aia-master-att'));
    A.ruleEditor($('aia-rules-master'), { level: 'master', scopeId: 0, agentId: master.id, defaultTitle: 'Pravila master agenta' });
  }

  async function attachmentsCard(host) {
    const r = await tryApi('/attachments/settings');
    if (!r) { host.innerHTML = '<div class="aia-empty">Podešavanje nije učitano.</div>'; return; }
    const s = r.settings;
    const l = s.limits;
    host.innerHTML = `
      <div class="aia-field"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-att-master" ${s.masterEnabled ? 'checked' : ''}> Korisnici smeju da prilažu fajlove u razgovoru sa Uni AI (master agent)</label></div>
      <div class="aia-hint">Granice: najviše ${l.maxPerMessage} priloga uz poruku; slika do ${l.imageBytes / 1048576} MB; PDF do ${l.pdfBytes / 1048576} MB i ${l.pdfPages} strana; tekst do ${l.textBytes / 1024} KB. Direktno sa agentom sekcije prilozi rade samo u sekcijama kojima je uključeno slanje dokumenata (${s.sectionIds.length} sada).</div>
      <div class="aia-toolbar"><button class="btn-yellow-solid-sm" id="aia-att-save"><i data-lucide="save"></i><span>Sačuvaj</span></button></div>`;
    icons();
    $('aia-att-save').addEventListener('click', async () => {
      if (await tryApi('/attachments/settings', 'PUT', { masterEnabled: $('aia-att-master').checked })) notify('Podešavanje priloga je sačuvano.', 'success');
    });
  }

  /* ==========================================================================
     SERVISNI AGENTI
     ========================================================================== */
  function renderService(pane) {
    const list = A.D.agents.filter(a => a.kind === 'service');
    if (!list.find(a => a.id === S.serviceSel)) S.serviceSel = list[0] ? list[0].id : null;
    const cur = list.find(a => a.id === S.serviceSel);
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Servisni agenti rade jednokratne zadatke (npr. sažimanje, klasifikacija) za sekcije i kod platforme, bez razgovora. Pozivaju se iz koda i nikad ne zovu agente iznad sebe.</span></div>
      <div class="aia-split">
        <div>
          <button class="btn-yellow-solid-sm" data-s="new" style="width:100%;margin-bottom:10px;"><i data-lucide="plus-circle"></i><span>Novi servisni agent</span></button>
          <div class="aia-list">${list.length ? list.map(a => `
            <button class="aia-list-item ${a.id === S.serviceSel ? 'active' : ''}" data-s="pick" data-id="${a.id}"><i data-lucide="wrench"></i><span class="aia-li-main">${esc(a.name)}</span>${a.active ? '' : badge('isključen', 'err')}</button>`).join('') : '<div class="aia-empty">Nema servisnih agenata.</div>'}</div>
        </div>
        <div>${cur ? `
          <div class="aia-card" style="margin-top:0;"><div class="aia-card-head"><div><h6>${esc(cur.name)}</h6><p class="aia-card-sub aia-mono">${esc(cur.agent_key)}${cur.section_name ? ' · sekcija ' + esc(cur.section_name) : ''}</p></div></div><div id="aia-svc-card"></div></div>
          <div class="aia-card"><div class="aia-card-head"><h6>Uloga i pravila agenta</h6></div><div id="aia-svc-rules"></div></div>
          <div id="aia-svc-extra"></div>` : '<div class="aia-empty">Izaberite ili napravite servisnog agenta.</div>'}</div>
      </div>`;
    icons();
    pane.querySelector('[data-s="new"]').addEventListener('click', () => newServiceModal());
    pane.querySelectorAll('[data-s="pick"]').forEach(b => b.addEventListener('click', () => { S.serviceSel = Number(b.getAttribute('data-id')); renderService(pane); }));
    if (cur) {
      A.agentCard($('aia-svc-card'), cur, { onSaved: () => A.loadOverview().then(() => renderService(pane)) });
      A.ruleEditor($('aia-svc-rules'), { level: 'agent', scopeId: cur.id, agentId: cur.id, defaultTitle: `Uloga: ${cur.name}` });
      serviceExtras($('aia-svc-extra'), cur);
    }
  }

  /* ---------- Servisni agent: ugovor (šeme), ko ga sme da poziva, probni poziv ---------- */
  function serviceExtras(host, cur) {
    let io = {};
    try { io = JSON.parse(cur.io_schema || '{}'); } catch (e) { io = {}; }
    const pretty = (v) => (v ? JSON.stringify(v, null, 2) : '');
    host.innerHTML = `
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Ugovor agenta (ulaz i izlaz)</h6><p class="aia-card-sub">Ulaz se proverava po šemi pre poziva. Izlaz model mora da vrati po šemi (sva polja su obavezna), a odgovor se validira. Bez šeme izlaza agent vraća običan tekst.</p></div></div>
        <div class="aia-form">
          <div class="aia-field wide"><label>Kratko uputstvo uz svaki zadatak (opciono)</label><input class="glass-input" data-c="task" maxlength="1000" value="${esc(io.task || '')}"></div>
          <div class="aia-field wide"><label>Šema ulaza (JSON, opciono)</label><textarea class="glass-textarea aia-mono" rows="6" data-c="input" placeholder='{ "type": "object", "properties": { "tekst": { "type": "string" } }, "required": ["tekst"] }'>${esc(pretty(io.input))}</textarea></div>
          <div class="aia-field wide"><label>Šema izlaza (JSON, opciono)</label><textarea class="glass-textarea aia-mono" rows="6" data-c="output" placeholder='{ "type": "object", "properties": { "sazetak": { "type": "string" } } }'>${esc(pretty(io.output))}</textarea></div>
        </div>
        <div class="aia-toolbar"><button class="btn-yellow-solid-sm" data-c="save"><i data-lucide="save"></i><span>Sačuvaj ugovor</span></button></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Ko sme da poziva ovog agenta</h6><p class="aia-card-sub">Samo agenti sekcija i drugi servisni agenti sa ove liste dobijaju alat za poziv. Smer je uvek nadole: petlje se odbijaju, a ceo lanac deli budžet.</p></div></div>
        <div id="aia-svc-callers"><div class="aia-empty">Učitavanje...</div></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Probni poziv servisa</h6><p class="aia-card-sub">Isti put kao pravi poziv iz koda (${esc(cur.agent_key)}); troši budžet i upisuje se u logove.</p></div></div>
        <div class="aia-field wide"><label>Ulaz (JSON objekat, ili običan tekst ako agent nema šemu ulaza)</label><textarea class="glass-textarea aia-mono" rows="5" data-c="callin"></textarea></div>
        <div class="aia-toolbar"><div class="aia-spacer"></div><button class="btn-yellow-solid-sm" data-c="call"><i data-lucide="play"></i><span>Pozovi</span></button></div>
        <div data-c="callout"></div>
      </div>`;
    icons();
    const q = (n) => host.querySelector(`[data-c="${n}"]`);

    q('save').addEventListener('click', async () => {
      const r = await tryApi(`/agents/${cur.id}`, 'PATCH', { ioSchema: { task: q('task').value, input: q('input').value, output: q('output').value } });
      if (r) { notify('Ugovor agenta je sačuvan.', 'success'); Object.assign(cur, r.agent); }
    });

    (async () => {
      const box = $('aia-svc-callers');
      const r = await tryApi(`/agents/${cur.id}/callers`);
      if (!r) { box.innerHTML = '<div class="aia-empty">Veze nisu učitane.</div>'; return; }
      const on = new Set(r.callers);
      const group = (kind, title) => {
        const list = r.candidates.filter(c => c.kind === kind);
        if (!list.length) return '';
        return `<div class="aia-field wide"><label>${title}</label><div style="display:flex;flex-wrap:wrap;gap:6px 18px;">${list.map(c => `
          <label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" data-caller="${c.id}" ${on.has(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</div></div>`;
      };
      box.innerHTML = `<div class="aia-form">${group('section', 'Agenti sekcija')}${group('service', 'Drugi servisni agenti')}</div>
        ${r.candidates.length ? '' : '<div class="aia-empty">Nema agenata koji mogu da pozivaju servis.</div>'}
        <div class="aia-toolbar"><button class="btn-dark-outline-sm" data-c="save-callers"><i data-lucide="save"></i><span>Sačuvaj veze</span></button></div>`;
      icons();
      box.querySelector('[data-c="save-callers"]').addEventListener('click', async () => {
        const ids = [...box.querySelectorAll('[data-caller]')].filter(x => x.checked).map(x => Number(x.getAttribute('data-caller')));
        if (await tryApi(`/agents/${cur.id}/callers`, 'PUT', { callerIds: ids })) notify('Veze su sačuvane.', 'success');
      });
    })();

    q('call').addEventListener('click', async () => {
      const raw = q('callin').value.trim();
      if (!raw) { notify('Upišite ulaz.', 'error'); return; }
      let input = raw;
      try { const v = JSON.parse(raw); if (v && typeof v === 'object') input = v; } catch (e) { /* običan tekst */ }
      const out = q('callout');
      out.innerHTML = '<div class="aia-empty">Čekam odgovor...</div>';
      const btn = q('call'); btn.disabled = true;
      const r = await tryApi(`/agents/${cur.id}/service-call`, 'POST', { input });
      btn.disabled = false;
      if (!r) { out.innerHTML = '<div class="aia-answer err">Poziv nije uspeo.</div>'; return; }
      const x = r.result;
      const body = x.ok ? (typeof x.output === 'string' ? x.output : JSON.stringify(x.output, null, 2)) : (x.userMessage || x.error || x.status);
      out.innerHTML = `<div class="aia-answer ${x.ok ? '' : 'err'}"><pre style="white-space:pre-wrap;margin:0;">${esc(body)}</pre></div>
        <div class="aia-answer-meta">${A.statusBadge(x.ok ? 'ok' : (x.status === 'schema' ? 'error' : x.status))} ${badge(fmtUsd(x.costUsd), 'gold')}${x.error && !x.ok ? ' ' + badge(x.error.slice(0, 120), 'warn') : ''}</div>`;
      icons();
    });
  }


  function newServiceModal(sectionId, onDone) {
    A.modal({
      title: 'Novi servisni agent', subtitle: sectionId ? 'Pripada ovoj sekciji' : '', icon: 'wrench',
      body: `
        <div class="aia-form">
          <div class="aia-field wide"><label>Naziv</label><input class="glass-input" id="aia-sv-name" maxlength="80" placeholder="npr. Sažimanje izveštaja"></div>
          <div class="aia-field wide"><label>Ključ (poziva se iz koda)</label><input class="glass-input aia-mono" id="aia-sv-key" maxlength="60" placeholder="npr. sazimanje_izvestaja"><div class="aia-hint">Mala slova, brojevi i _ ; ne može se menjati.</div></div>
          <div class="aia-field wide"><label>Model</label><select class="glass-select" id="aia-sv-model">${A.modelOptions('', true, true)}</select></div>
          <div class="aia-field wide"><label>Opis</label><input class="glass-input" id="aia-sv-desc" maxlength="500"></div>
        </div>`,
      okLabel: 'Napravi',
      onOk: async (el) => {
        const r = await api('/agents', 'POST', {
          name: el.querySelector('#aia-sv-name').value, key: el.querySelector('#aia-sv-key').value.trim(),
          modelId: el.querySelector('#aia-sv-model').value === '' ? null : Number(el.querySelector('#aia-sv-model').value), description: el.querySelector('#aia-sv-desc').value,
          sectionId: sectionId || undefined
        });
        notify('Servisni agent je napravljen.', 'success');
        S.serviceSel = r.agent.id;
        if (typeof onDone === 'function') await onDone(r.agent); else reloadAll('service');
      }
    });
  }

  /* ==========================================================================
     BAZA ZNANJA (tekstualne stavke, dokumenti i automatsko znanje)
     ========================================================================== */
  const KTYPE = { tekst: ['Tekst', ''], dokument: ['Dokument', 'info'], generisano: ['Automatski', 'gold'] };

  async function renderKnowledge(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const [k, sec] = await Promise.all([tryApi('/knowledge'), tryApi('/sections')]);
    const items = (k && k.knowledge) || [];
    const sections = (sec && sec.sections) || [];
    const linkName = (l) => l.type === 'section' ? (sections.find(s => s.id === l.id)?.name || `sekcija ${l.id}`) : (A.D.agents.find(a => a.id === l.id)?.name || `agent ${l.id}`);
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Znanje su podaci i referentni materijal, a ne naredbe. Stavka označena „uvek u kontekstu“ ide agentu sa svakim pozivom (neka bude kratka), a ostalo agent nalazi alatom „pretraži znanje“ koji u kontekst ubacuje samo najrelevantnije delove, sa izvorom (dokument i strana). Pretraga ne pravi razliku između latinice i ćirilice. Znanje vide samo agenti i korisnici sekcija sa kojima je povezano.</span></div>
      <div class="aia-toolbar">
        <button class="btn-yellow-solid-sm" data-k="import"><i data-lucide="upload-cloud"></i><span>Uvezi dokument</span></button>
        <button class="btn-dark-sm" data-k="search"><i data-lucide="search"></i><span>Probna pretraga</span></button>
        <button class="btn-dark-outline-sm" data-k="live" title="Šifarnici Evidencije (bez brojeva stavki); osvežava se i svake noći u 03:30"><i data-lucide="refresh-cw"></i><span>Osveži živo znanje</span></button>
        <div class="aia-spacer"></div>
        <button class="btn-dark-outline-sm" data-k="new"><i data-lucide="plus-circle"></i><span>Nova tekstualna stavka</span></button>
      </div>
      <div class="inv-table-wrapper"><table class="inv-camera-table">
        <thead><tr><th>NASLOV</th><th>VRSTA</th><th>UVEK U KONTEKSTU</th><th>POVEZANO SA</th><th>VERZIJA</th><th class="num">DELOVA</th><th class="num">≈ TOKENA</th><th>IZMENJENO</th><th></th></tr></thead>
        <tbody>${items.length ? items.map(i => {
          const t = KTYPE[i.type] || [i.type, ''];
          const future = i.valid_from && i.valid_from > new Date().toISOString().slice(0, 10);
          return `<tr>
          <td><b>${esc(i.title)}</b>${i.source && i.type === 'dokument' ? `<div class="aia-dim" style="font-size:.7rem;">${esc(i.source)}</div>` : ''}${i.valid_from ? `<div class="aia-dim" style="font-size:.7rem;">${future ? 'još ne važi · ' : ''}važi od ${esc(i.valid_from)}</div>` : ''}</td>
          <td>${badge(t[0], t[1])}</td>
          <td>${i.always_in_context ? badge('Da', 'gold') : badge('Ne', '')}</td>
          <td>${i.links.length ? i.links.map(l => badge(linkName(l), l.type === 'section' ? 'info' : '')).join(' ') : '<span class="aia-dim">nije povezano</span>'}</td>
          <td>${i.published_version} <span class="aia-dim">/ ${i.version_count}</span></td>
          <td class="num">${fmtNum(i.chunk_count)}${i.chunk_count ? `<div class="aia-dim aia-nowrap" style="font-size:.66rem;">kontekst: ${i.context_count}</div>` : ''}</td>
          <td class="num">${fmtNum(i.token_estimate)}</td>
          <td class="aia-muted aia-nowrap">${fmtTime(i.updated_at || i.created_at)}</td>
          <td><div class="aia-actions-cell">
            <button class="btn-inv-action" data-k="chunks" data-id="${i.id}" title="Delovi za pretragu"><i data-lucide="list"></i></button>
            ${i.has_original ? `<a class="btn-inv-action" href="/api/ai-admin/knowledge/${i.id}/${i.published_version}/original" title="Preuzmi original (aktuelna verzija)"><i data-lucide="download"></i></a>` : ''}
            ${i.type === 'dokument' ? `<button class="btn-inv-action" data-k="newver" data-id="${i.id}" title="Nova verzija (zameni fajl)"><i data-lucide="file-up"></i></button>` : ''}
            ${i.type !== 'tekst' || i.chunk_count ? `<button class="btn-inv-action" data-k="ctx" data-id="${i.id}" title="Dodaj kontekst-rečenice delovima (jeftin model; delovi sa imenima zaposlenih se preskaču)"><i data-lucide="sparkles"></i></button>` : ''}
            <button class="btn-inv-action" data-k="edit" data-id="${i.id}" title="Izmeni"><i data-lucide="pencil"></i></button>
            <button class="btn-inv-action btn-danger" data-k="del" data-id="${i.id}" title="Obriši"><i data-lucide="trash-2"></i></button>
          </div></td></tr>`;
        }).join('') : '<tr><td colspan="9" class="aia-empty">Još nema stavki znanja. Uvezite dokument ili napravite tekstualnu stavku.</td></tr>'}</tbody></table></div>`;
    icons();
    const again = () => renderKnowledge(pane);
    pane.querySelector('[data-k="new"]').addEventListener('click', () => knowledgeModal(null, sections, pane));
    pane.querySelector('[data-k="import"]').addEventListener('click', () => importModal(null, sections, again));
    pane.querySelector('[data-k="search"]').addEventListener('click', () => searchModal(sections));
    pane.querySelector('[data-k="live"]').addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      const r = await tryApi('/knowledge/refresh-live', 'POST');
      if (r) { notify(r.result.changed ? `Živo znanje je osveženo (verzija ${r.result.version}).` : 'Živo znanje je već aktuelno.', 'success'); again(); } else e.currentTarget.disabled = false;
    });
    pane.querySelectorAll('[data-k="edit"]').forEach(b => b.addEventListener('click', async () => {
      const r = await tryApi('/knowledge/' + b.getAttribute('data-id'));
      if (r) knowledgeModal(r.item, sections, pane);
    }));
    pane.querySelectorAll('[data-k="newver"]').forEach(b => b.addEventListener('click', () => importModal(items.find(i => String(i.id) === b.getAttribute('data-id')), sections, again)));
    pane.querySelectorAll('[data-k="chunks"]').forEach(b => b.addEventListener('click', () => chunksModal(Number(b.getAttribute('data-id')))));
    pane.querySelectorAll('[data-k="ctx"]').forEach(b => b.addEventListener('click', () => contextJob(Number(b.getAttribute('data-id')), again)));
    pane.querySelectorAll('[data-k="del"]').forEach(b => b.addEventListener('click', async () => {
      if (!(await A.confirmBox({ title: 'Obriši stavku znanja', text: 'Trajno se brišu stavka, sve njene verzije, delovi i originalni fajlovi.', okLabel: 'Obriši', okIcon: 'trash-2' }))) return;
      if (await tryApi('/knowledge/' + b.getAttribute('data-id'), 'DELETE')) { notify('Stavka je obrisana.', 'success'); again(); }
    }));
  }

  /** Uvoz dokumenta (PDF, DOCX, TXT, MD) ili nova verzija postojećeg; obrada ide u pozadini, OCR skeniranog PDF-a traje */
  function importModal(existing, sections, done) {
    const isNew = !existing;
    const ctl = A.modal({
      title: isNew ? 'Uvezi dokument' : 'Nova verzija dokumenta', subtitle: isNew ? 'PDF, DOCX, TXT ili MD, do 25 MB' : existing.title, icon: 'upload-cloud', wide: true,
      body: `
        <div class="aia-form">
          <div class="aia-field wide"><label>Fajl</label><input type="file" class="glass-input" id="aia-im-file" accept=".pdf,.docx,.txt,.md"></div>
          <div class="aia-field wide"><label>Naslov</label><input class="glass-input" id="aia-im-title" maxlength="160" value="${esc(existing ? existing.title : '')}"></div>
          <div class="aia-field"><label>Važi od (opciono)</label><input class="glass-input" type="date" id="aia-im-from" value="${esc(existing ? existing.valid_from || '' : '')}"></div>
          ${isNew ? `<div class="aia-field wide"><label>Dostupno sekcijama</label>
            <div class="aia-checks">${sections.length ? sections.map(s => `<label class="aia-check"><input type="checkbox" data-il="section" value="${s.id}" checked> ${esc(s.name)}</label>`).join('') : '<span class="aia-dim">Nema AI sekcija.</span>'}</div>
            <div class="aia-hint">Dokument vide samo agenti i korisnici sekcija koje su ovde izabrane. Bez izabrane sekcije niko ga ne vidi.</div></div>` : ''}
        </div>
        <div class="aia-note"><i data-lucide="info"></i><span>Originalni fajl se čuva na serveru (po verziji) i otvara se samo preko platforme, uz istu proveru prava kao pretraga. Skenirani PDF se čita OCR-om (srpski latinica + engleski): traje oko 10 s po strani. Pri novoj verziji pretraga odmah koristi novu, a stara ostaje u istoriji.</span></div>
        <div id="aia-im-status" class="aia-card-sub" style="margin-top:10px;"></div>`,
      okLabel: 'Uvezi', okIcon: 'upload-cloud',
      onOpen: (el) => {
        el.querySelector('#aia-im-file').addEventListener('change', (e) => {
          const f = e.target.files[0];
          const t = el.querySelector('#aia-im-title');
          if (f && !t.value.trim()) t.value = f.name.replace(/\.[^.]+$/, '');
        });
      },
      onOk: async (el) => {
        const f = el.querySelector('#aia-im-file').files[0];
        if (!f) { notify('Izaberite fajl.', 'error'); return false; }
        const status = el.querySelector('#aia-im-status');
        const links = Array.from(el.querySelectorAll('[data-il]:checked')).map(c => ({ type: c.getAttribute('data-il'), id: Number(c.value) }));
        const qs = new URLSearchParams({ filename: f.name, title: el.querySelector('#aia-im-title').value.trim() || f.name });
        if (el.querySelector('#aia-im-from').value) qs.set('validFrom', el.querySelector('#aia-im-from').value);
        if (existing) qs.set('knowledgeId', String(existing.id)); else qs.set('links', JSON.stringify(links));
        status.textContent = 'Šaljem fajl...';
        const res = await fetch('/api/ai-admin/knowledge/import?' + qs.toString(), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: await f.arrayBuffer() });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        for (;;) {
          await new Promise(r => setTimeout(r, 1000));
          const j = (await A.api('/knowledge/import/' + data.jobId)).job;
          if (j.state === 'radi') { status.textContent = j.progress ? `OCR: strana ${j.progress.done} / ${j.progress.total}` : 'Čitam i delim dokument...'; continue; }
          if (j.state === 'greska') throw new Error(j.error || 'Uvoz nije uspeo.');
          notify(`Dokument je uvezen: ${j.result.chunks} delova${j.result.pages ? `, ${j.result.pages} strana` : ''}${j.result.ocr ? ' (OCR)' : ''}, verzija ${j.result.version}.`, 'success');
          break;
        }
        done();
      }
    });
    return ctl;
  }

  /** Delovi dokumenta kako ih vidi pretraga */
  async function chunksModal(id) {
    const r = await tryApi(`/knowledge/${id}/chunks`);
    if (!r) return;
    const c = r.result;
    A.modal({
      title: c.title, subtitle: `Verzija ${c.version} · ${c.chunks.length} delova · pretraga: ${c.backend}`, icon: 'list', wide: true, hideOk: true,
      body: c.chunks.length ? c.chunks.map(x => `
        <div class="aia-card" style="margin-top:8px;padding:10px 14px;">
          <div class="aia-card-head" style="margin-bottom:4px;"><span class="aia-dim" style="font-size:.74rem;">#${x.no} ${x.label ? '· ' + esc(x.label) : ''}</span><span class="aia-dim" style="font-size:.68rem;">id ${x.id}</span></div>
          ${x.context ? `<div style="font-size:.78rem;color:var(--yellow-light);margin-bottom:4px;"><i>${esc(x.context)}</i></div>` : ''}
          <div style="font-size:.8rem;white-space:pre-wrap;color:#e2e8f0;">${esc(x.text.length > 900 ? x.text.slice(0, 900) + '…' : x.text)}</div>
        </div>`).join('') : '<div class="aia-empty">Verzija nema delova za pretragu.</div>'
    });
  }

  /** Probna pretraga kao što je vidi agent: izaberi sekciju (ili sve) i postavi pitanje */
  function searchModal(sections) {
    A.modal({
      title: 'Probna pretraga znanja', subtitle: 'Šta bi agent dobio za ovo pitanje', icon: 'search', wide: true, hideOk: true,
      body: `
        <div class="aia-toolbar" style="margin-top:0;">
          <select class="glass-select" id="aia-ks-sec" style="max-width:240px;"><option value="">Sve sekcije (bez provere prava)</option>${sections.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
          <input class="glass-input" id="aia-ks-q" placeholder="npr. Šta se radi sa opremom kad zaposleni napusti firmu?" style="flex:1;min-width:240px;">
          <button class="btn-yellow-solid-sm" id="aia-ks-go"><i data-lucide="search"></i><span>Traži</span></button>
        </div>
        <div id="aia-ks-out" style="margin-top:12px;"></div>`,
      onOpen: (el) => {
        const go = async () => {
          const q = el.querySelector('#aia-ks-q').value.trim();
          if (!q) return;
          const out = el.querySelector('#aia-ks-out');
          out.innerHTML = '<div class="aia-empty">Tražim...</div>';
          const r = await tryApi('/knowledge/search', 'POST', { query: q, sectionId: el.querySelector('#aia-ks-sec').value ? Number(el.querySelector('#aia-ks-sec').value) : undefined });
          if (!r) { out.innerHTML = ''; return; }
          const res = r.result;
          out.innerHTML = `<div class="aia-card-sub">Pozadina: ${esc(res.backend)} · ${res.ms} ms · ${res.hits.length} pogodaka (prikazani su samo dovoljno jaki pogoci)</div>` + (res.hits.length ? res.hits.map(h => `
            <div class="aia-card" style="margin-top:8px;padding:10px 14px;">
              <div class="aia-card-head" style="margin-bottom:4px;"><b style="font-size:.84rem;">${esc(h.title)}${h.label ? ', ' + esc(h.label) : ''}</b><div class="aia-card-actions">${badge(`ocena ${Math.abs(h.rank).toFixed(1)}`, 'gold')}${h.hasOriginal ? `<a class="btn-dark-outline-sm" target="_blank" href="/api/ai-admin/knowledge/${h.knowledgeId}/${h.version}/original"><i data-lucide="external-link"></i><span>Original</span></a>` : ''}</div></div>
              ${h.context ? `<div style="font-size:.76rem;color:var(--yellow-light);margin-bottom:4px;"><i>${esc(h.context)}</i></div>` : ''}
              <div style="font-size:.8rem;white-space:pre-wrap;color:#e2e8f0;">${esc(h.text)}</div></div>`).join('') : '<div class="aia-empty">Nema pogodaka.</div>');
          icons();
        };
        el.querySelector('#aia-ks-go').addEventListener('click', go);
        el.querySelector('#aia-ks-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      }
    });
  }

  /** Kontekst-rečenice u pozadini: prati se napredak */
  async function contextJob(id, done) {
    const r = await tryApi(`/knowledge/${id}/context`, 'POST');
    if (!r) return;
    notify('Kontekst-rečenice se prave u pozadini...', 'info');
    for (;;) {
      await new Promise(res => setTimeout(res, 1500));
      const j = (await tryApi(`/knowledge/${id}/context`) || {}).job;
      if (!j || j.state === 'radi') continue;
      if (j.state === 'greska') { notify('Nije uspelo: ' + (j.error || ''), 'error'); return; }
      notify(`Kontekst-rečenice: ${j.done - j.skipped} dodato${j.skipped ? `, ${j.skipped} preskočeno (imena zaposlenih ili greška)` : ''}. Cena ${fmtUsd(j.costUsd)}.`, 'success');
      done();
      return;
    }
  }

  /** Prozor za tekstualnu stavku (ili izmenu podataka dokumenta); koristi i stranica AI sekcije (zadate veze unapred) */
  function knowledgeModal(item, sections, pane, presetLinks, onDone) {
    const isText = !item || item.type === 'tekst';
    const cur = item && isText ? item.versions.find(v => v.version === item.published_version) : null;
    const links = item ? item.links : (presetLinks || []);
    const has = (type, id) => links.some(l => l.type === type && l.id === id);
    A.modal({
      title: item ? (isText ? 'Izmena znanja' : 'Izmena podataka') : 'Nova tekstualna stavka', icon: 'book-open', wide: true,
      body: `
        <div class="aia-form">
          <div class="aia-field wide"><label>Naslov</label><input class="glass-input" id="aia-kn-title" maxlength="160" value="${esc(item ? item.title : '')}"></div>
          ${isText ? `<div class="aia-field wide"><label>Sadržaj</label><textarea class="glass-textarea aia-code" id="aia-kn-content" spellcheck="false">${esc(cur ? cur.content : '')}</textarea>
            <div class="aia-hint">Izmena sadržaja pravi novu verziju koja se odmah objavljuje; stare verzije ostaju u istoriji. Podržani su Markdown naslovi (#), koji postaju oznaka mesta u izvoru.</div></div>`
            : `<div class="aia-note wide" style="grid-column:1/-1;"><i data-lucide="info"></i><span>Sadržaj ${item.type === 'dokument' ? 'dokumenta dolazi iz fajla: za izmenu učitajte novu verziju fajla' : 'nastaje automatski iz baze'}.</span></div>`}
          ${isText ? `<div class="aia-field"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-kn-always" ${item && item.always_in_context ? 'checked' : ''}> Uvek u kontekstu (bez pretrage)</label></div>` : ''}
          <div class="aia-field"><label>Važi od (opciono)</label><input class="glass-input" type="date" id="aia-kn-from" value="${esc(item ? item.valid_from || '' : '')}"></div>
          <div class="aia-field wide"><label>Dostupno sekcijama</label>
            <div class="aia-checks">${sections.length ? sections.map(s => `<label class="aia-check"><input type="checkbox" data-kl="section" value="${s.id}" ${has('section', s.id) ? 'checked' : ''}> ${esc(s.name)}</label>`).join('') : '<span class="aia-dim">Nema AI sekcija.</span>'}</div></div>
          <div class="aia-field wide"><label>Dostupno agentima</label>
            <div class="aia-checks">${A.D.agents.map(a => `<label class="aia-check"><input type="checkbox" data-kl="agent" value="${a.id}" ${has('agent', a.id) ? 'checked' : ''}> ${esc(a.name)}</label>`).join('')}</div></div>
        </div>`,
      onOk: async (el) => {
        const body = {
          title: el.querySelector('#aia-kn-title').value, validFrom: el.querySelector('#aia-kn-from').value,
          links: Array.from(el.querySelectorAll('[data-kl]:checked')).map(c => ({ type: c.getAttribute('data-kl'), id: Number(c.value) }))
        };
        if (isText) { body.content = el.querySelector('#aia-kn-content').value; body.alwaysInContext = el.querySelector('#aia-kn-always').checked; }
        if (item) await api('/knowledge/' + item.id, 'PUT', body);
        else await api('/knowledge', 'POST', body);
        notify('Znanje je sačuvano.', 'success');
        if (onDone) onDone(); else if (pane) renderKnowledge(pane);
      }
    });
  }

  /* ==========================================================================
     BUDŽETI / PREDLOZI
     ========================================================================== */
  function renderBudgets(pane) {
    pane.innerHTML = '<div class="aia-card"><div class="aia-card-head"><div><h6>Globalni i lični budžeti</h6><p class="aia-card-sub">Budžeti sekcija i agenata podešavaju se na stranici AI sekcije</p></div></div><div id="aia-budgets-host"></div></div>';
    A.budgetsPanel($('aia-budgets-host'), {
      filter: b => b.scope === 'global' || b.scope === 'user',
      scopes: [{ value: 'global', label: 'Cela platforma' }, { value: 'user', label: 'Korisnik' }],
      intro: 'Pri 80 % stiže upozorenje, a pri 100 % se odbijaju novi zahtevi.'
    });
  }

  /* ==========================================================================
     UNAPREĐENJE: agenti, pokretanje, predlozi i tabla nalaza (F5)
     ========================================================================== */
  const KIND = { znanje: ['Znanje', 'info'], pravilo: ['Pravilo', 'warn'], model: ['Model / trud / keš', 'gold'], alat: ['Alat', ''], kartica: ['Kartica sposobnosti', 'info'] };
  const VERDICT = { bolje: ['bolje na testu', 'ok'], isto: ['isto na testu', 'info'], gore: ['gore na testu', 'err'] };
  const RUN_ST = { running: ['U toku', 'warn'], gotovo: ['Gotovo', 'ok'], greska: ['Greška', 'err'], prekinut: ['Prekinut', ''] };

  async function renderImprove(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    if (S.impTimer) { clearInterval(S.impTimer); S.impTimer = null; }
    const r = await tryApi('/improvement');
    const sec = await tryApi('/sections');
    const runs = (r && r.runs) || [];
    const sections = ((sec && sec.sections) || []).filter(s => s.active);
    const agents = A.D.agents.filter(a => a.kind === 'improvement');
    if (!agents.find(a => a.id === S.impSel)) S.impSel = agents[0] ? agents[0].id : null;
    const cur = agents.find(a => a.id === S.impSel);
    const running = runs.find(x => x.status === 'running');

    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Četiri agenta (analitičar kvaliteta, urednik pravila, urednik znanja, optimizator) rade jednom nedeljno (nedeljom u 04:00, kao zakazani servis) i ručno. Dobijaju samo statistiku poziva, <b>podeljene</b> primere korisnika, neuspele testove i trenutna pravila. Predlozi se odmah probaju na delu test skupa sekcije i čekaju vašu odluku; pravila se nikad ne objavljuju sama (odobrenje pravi samo nacrt).</span></div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Pokretanje</h6><p class="aia-card-sub">Obuhvata poslednjih 30 dana. Trošak se vidi u logovima (agenti za unapređenje) i ograničen je na oko 3 $ po pokretanju.</p></div></div>
        <div class="aia-toolbar">
          <select class="glass-select" id="aia-imp-sec" style="max-width:260px;"><option value="">Sve sekcije</option>${sections.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
          <button class="btn-yellow-solid-sm" id="aia-imp-run" ${running ? 'disabled' : ''}><i data-lucide="play"></i><span>Pokreni unapređenje</span></button>
          <span class="aia-card-sub" id="aia-imp-state"></span>
        </div>
        <div id="aia-imp-log"></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><h6>Poslednja pokretanja</h6></div>
        <div class="inv-table-wrapper"><table class="inv-camera-table">
          <thead><tr><th>#</th><th>POČELO</th><th>POKRENUO</th><th>SEKCIJA</th><th>STATUS</th><th class="num">TROŠAK</th><th>REZIME</th></tr></thead>
          <tbody>${runs.length ? runs.map(x => {
            const st = RUN_ST[x.status] || [x.status, ''];
            const sc = x.section_id ? (sections.find(s => s.id === x.section_id) || {}).name || x.section_id : 'sve';
            return `<tr><td>${x.id}</td><td class="aia-nowrap">${fmtTime(x.started_at)}</td><td>${esc(x.started_by || '—')}</td><td>${esc(sc)}</td><td>${badge(st[0], st[1])}</td><td class="num">${fmtUsd(x.cost_usd)}</td><td style="max-width:420px;">${esc(x.summary || '')}</td></tr>`;
          }).join('') : '<tr><td colspan="7" class="aia-empty">Još nije pokretano.</td></tr>'}</tbody></table></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><h6>Agenti za unapređenje</h6></div>
        <div class="aia-split">
          <div><div class="aia-list">${agents.map(a => `
            <button class="aia-list-item ${a.id === S.impSel ? 'active' : ''}" data-i="pick" data-id="${a.id}"><i data-lucide="sparkles"></i><span class="aia-li-main">${esc(a.name)}</span>${a.active ? '' : badge('isključen', 'err')}</button>`).join('')}</div></div>
          <div>${cur ? `
            <div class="aia-card" style="margin-top:0;"><div class="aia-card-head"><div><h6>${esc(cur.name)}</h6><p class="aia-card-sub">${esc(cur.description || '')}</p></div></div><div id="aia-imp-card"></div></div>
            <div class="aia-card"><div class="aia-card-head"><h6>Uloga i pravila agenta</h6></div><div id="aia-imp-rules"></div></div>` : '<div class="aia-empty">Agenti za unapređenje nisu napravljeni.</div>'}</div>
        </div>
      </div>`;
    icons();

    pane.querySelectorAll('[data-i="pick"]').forEach(b => b.addEventListener('click', () => { S.impSel = Number(b.getAttribute('data-id')); renderImprove(pane); }));
    if (cur) {
      A.agentCard($('aia-imp-card'), cur, { onSaved: () => A.loadOverview() });
      A.ruleEditor($('aia-imp-rules'), { level: 'agent', scopeId: cur.id, agentId: cur.id, defaultTitle: `Uloga: ${cur.name}` });
    }

    const poll = (runId) => {
      const logBox = $('aia-imp-log');
      const stateEl = $('aia-imp-state');
      const tick = async () => {
        if (!logBox || !document.body.contains(logBox)) { clearInterval(S.impTimer); S.impTimer = null; return; }
        const rr = await tryApi(`/improvement/runs/${runId}`);
        if (!rr) return;
        const run = rr.run;
        logBox.innerHTML = `<pre class="aia-mono" style="white-space:pre-wrap;margin:8px 0 0;font-size:.78rem;max-height:220px;overflow:auto;">${esc((run.log || []).join('\n'))}</pre>`;
        const st = RUN_ST[run.status] || [run.status, ''];
        stateEl.innerHTML = `${badge(st[0], st[1])} ${fmtUsd(run.cost_usd)}`;
        if (run.status !== 'running') {
          clearInterval(S.impTimer); S.impTimer = null;
          notify(run.status === 'gotovo' ? 'Unapređenje je završeno.' : 'Unapređenje nije uspelo.', run.status === 'gotovo' ? 'success' : 'error');
          renderImprove(pane);
        }
      };
      tick();
      S.impTimer = setInterval(tick, 4000);
    };

    $('aia-imp-run').addEventListener('click', async () => {
      const sid = $('aia-imp-sec').value;
      const x = await tryApi('/improvement/run', 'POST', sid ? { sectionId: Number(sid) } : {});
      if (x) { $('aia-imp-run').disabled = true; poll(x.runId); }
    });
    if (running) poll(running.id);
  }

  /* ---------- Predlozi ---------- */
  function lineDiff(oldText, newText) {
    const o = String(oldText || '').split('\n'), n = String(newText || '').split('\n');
    const oSet = new Set(o.map(l => l.trim())), nSet = new Set(n.map(l => l.trim()));
    const out = [];
    o.forEach(l => { if (l.trim() && !nSet.has(l.trim())) out.push(['-', l]); });
    n.forEach(l => { if (l.trim() && !oSet.has(l.trim())) out.push(['+', l]); });
    return out;
  }

  async function proposalModal(pane, id) {
    const r = await tryApi(`/proposals/${id}`);
    if (!r) return;
    const p = r.proposal, pl = p.payload || {};
    const k = KIND[p.kind] || [p.kind, ''];
    let main = '';
    if (p.kind === 'pravilo') {
      const diff = lineDiff(p.currentRule && p.currentRule.text, pl.text);
      main = `<div class="aia-field wide"><label>Razlike u odnosu na trenutno pravilo${p.currentRule ? ` (verzija ${p.currentRule.version})` : ''}</label>
        <div class="aia-answer" style="max-height:260px;overflow:auto;">${diff.length ? diff.map(d => `<div style="white-space:pre-wrap;color:${d[0] === '+' ? 'var(--green, #3ecf8e)' : 'var(--red, #f87171)'};">${d[0]} ${esc(d[1])}</div>`).join('') : '<span class="aia-dim">Nema razlika u redovima.</span>'}</div></div>
        <div class="aia-field wide"><label>Predloženi tekst pravila</label><textarea class="glass-textarea" rows="10" readonly>${esc(pl.text || '')}</textarea></div>`;
    } else if (p.kind === 'znanje') {
      main = `<div class="aia-field wide"><label>Nova stavka znanja: ${esc(pl.title || '')}</label><textarea class="glass-textarea" rows="8" readonly>${esc(pl.text || '')}</textarea></div>`;
    } else if (p.kind === 'kartica') {
      main = `<div class="aia-field wide"><label>Nova kartica sposobnosti</label><textarea class="glass-textarea" rows="6" readonly>${esc(pl.text || '')}</textarea></div>
        <div class="aia-field wide"><label>Dosadašnja kartica</label><textarea class="glass-textarea" rows="4" readonly>${esc(pl.before || '')}</textarea></div>`;
    } else if (p.kind === 'model') {
      main = `<div class="aia-field wide"><label>Predložena promena za agenta ${esc(pl.agentName || '')}</label><div class="aia-answer">${[
        pl.modelId ? `Model: ${esc(pl.modelName || pl.modelId)}` : '', pl.effort ? `Trud: ${esc(A.EFFORT_LABEL[pl.effort] || pl.effort)}` : '', pl.cacheTtl ? `Rok keša: ${esc(pl.cacheTtl)}` : ''
      ].filter(Boolean).join('<br>')}</div></div>`;
    } else {
      main = `<div class="aia-field wide"><label>Opis alata koji nedostaje</label><div class="aia-answer">${esc(pl.text || p.content)}</div></div>`;
    }
    const d = p.details || {};
    const test = `<div class="aia-field wide"><label>Proba na test skupu</label><div class="aia-answer">${esc(p.test_result || 'Nije probano.')}${d.verdict ? '<br>' + badge((VERDICT[d.verdict] || [d.verdict, ''])[0], (VERDICT[d.verdict] || [d.verdict, ''])[1]) : ''}</div></div>`;
    const pending = p.status === 'na_cekanju';
    A.modal({
      title: p.title || k[0], subtitle: `${k[0]} · ${p.section_name || ''} · ${p.agent_name || ''}`, icon: 'lightbulb', wide: true, hideOk: true,
      body: `<div class="aia-form"><div class="aia-field wide"><label>Obrazloženje agenta</label><div class="aia-answer" style="white-space:pre-wrap;">${esc(p.content)}</div></div>${main}${test}
        ${p.applied_note ? `<div class="aia-field wide"><label>Ishod odluke</label><div class="aia-answer">${esc(p.applied_note)}</div></div>` : ''}</div>
        ${pending ? `<div class="aia-toolbar"><div class="aia-spacer"></div>
          <button class="btn-dark-outline-sm" data-d="odbijen"><i data-lucide="x"></i><span>Odbij</span></button>
          <button class="btn-yellow-solid-sm" data-d="odobren"><i data-lucide="check"></i><span>Odobri</span></button></div>` : ''}`,
      onOpen: (el) => {
        el.querySelectorAll('[data-d]').forEach(b => b.addEventListener('click', async () => {
          const dec = b.getAttribute('data-d');
          if (dec === 'odobren' && !(await A.confirmBox({ title: 'Odobri predlog', text: APPLY_TEXT[p.kind] || 'Predlog se primenjuje.', okLabel: 'Odobri', okIcon: 'check' }))) return;
          const x = await tryApi(`/proposals/${p.id}/decide`, 'POST', { decision: dec });
          if (x) { notify(x.note || 'Odluka je upisana.', 'success'); const cl = el.querySelector('.modal-close-icon'); if (cl) cl.click(); renderProposals(pane); }
        }));
      }
    });
  }

  const APPLY_TEXT = {
    pravilo: 'Odobrenjem nastaje NACRT pravila sekcije. Ništa se ne objavljuje: nacrt probate i objavite u AI sekcije → Pravila.',
    znanje: 'Odobrenjem se odmah pravi i objavljuje nova stavka znanja povezana sa sekcijom.',
    kartica: 'Odobrenjem se odmah menja kartica sposobnosti agenta sekcije (master agent je koristi za rutiranje).',
    model: 'Odobrenjem se odmah menja model, trud ili rok keša agenta.',
    alat: 'Predlog za razvoj se samo beleži kao odobren; ništa se ne menja automatski.'
  };

  async function renderProposals(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi('/proposals');
    const list = (r && r.proposals) || [];
    const ST = { na_cekanju: ['Na čekanju', 'warn'], odobren: ['Odobren', 'ok'], odbijen: ['Odbijen', 'err'] };
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Predlozi agenata za unapređenje. Svaki se proba na delu test skupa sekcije u poređenju sa trenutnim stanjem. Pravila se nikad ne objavljuju automatski: odobrenje pravi nacrt. Pokretanje i agenti su na podstranici „Unapređenje“.</span></div>
      <div class="inv-table-wrapper"><table class="inv-camera-table">
        <thead><tr><th>VRSTA</th><th>SEKCIJA</th><th>PREDLOG</th><th>PROBA NA TEST SKUPU</th><th>STATUS</th><th>VREME</th><th></th></tr></thead>
        <tbody>${list.length ? list.map(p => {
          const st = ST[p.status] || [p.status, ''];
          const k = KIND[p.kind] || [p.kind, ''];
          const v = VERDICT[p.verdict];
          return `<tr><td>${badge(k[0], k[1])}</td><td>${esc(p.section_name || '—')}</td>
            <td style="max-width:360px;"><b>${esc(p.title || '')}</b><div class="aia-muted" style="white-space:pre-wrap;">${esc((p.content || '').slice(0, 220))}</div></td>
            <td style="max-width:300px;">${esc(p.test_result || '—')}${v ? '<br>' + badge(v[0], v[1]) : ''}</td>
            <td>${badge(st[0], st[1])}</td><td class="aia-muted aia-nowrap">${fmtTime(p.created_at)}</td>
            <td><div class="aia-actions-cell"><button class="btn-inv-action" data-pr="open" data-id="${p.id}" title="Detalji i odluka"><i data-lucide="eye"></i></button></div></td></tr>`;
        }).join('') : '<tr><td colspan="7" class="aia-empty">Još nema predloga.</td></tr>'}</tbody></table></div>`;
    icons();
    pane.querySelectorAll('[data-pr="open"]').forEach(b => b.addEventListener('click', () => proposalModal(pane, Number(b.getAttribute('data-id')))));
  }

  /* ---------- Tabla nalaza ---------- */
  const CAT = { kvalitet: 'Kvalitet', znanje: 'Znanje', trosak: 'Trošak', sigurnost: 'Sigurnost', ostalo: 'Ostalo' };

  async function renderFindings(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi('/findings');
    const list = (r && r.findings) || [];
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Nalazi analitičara kvaliteta: uočene pojave u radu sekcija. Važe 60 dana; prikazuju se samo vama i služe agentima za unapređenje da ne ponavljaju isto.</span></div>
      <div class="inv-table-wrapper"><table class="inv-camera-table">
        <thead><tr><th>SEKCIJA</th><th>KATEGORIJA</th><th>NALAZ</th><th>AGENT</th><th>VAŽI DO</th><th></th></tr></thead>
        <tbody>${list.length ? list.map(f => `<tr><td>${esc(f.section_name || '—')}</td><td>${badge(CAT[f.category] || f.category || '—', 'info')}</td>
          <td style="max-width:520px;"><b>${esc(f.title || '')}</b><div class="aia-muted" style="white-space:pre-wrap;">${esc(f.content)}</div></td>
          <td>${esc(f.agent_name || '—')}</td><td class="aia-muted aia-nowrap">${fmtTime(f.valid_until)}</td>
          <td><div class="aia-actions-cell"><button class="btn-inv-action btn-danger" data-f="del" data-id="${f.id}" title="Obriši"><i data-lucide="trash-2"></i></button></div></td></tr>`).join('') : '<tr><td colspan="6" class="aia-empty">Nema aktivnih nalaza.</td></tr>'}</tbody></table></div>`;
    icons();
    pane.querySelectorAll('[data-f="del"]').forEach(b => b.addEventListener('click', async () => {
      if (!(await A.confirmBox({ title: 'Obriši nalaz', text: 'Nalaz se trajno briše sa table.', okLabel: 'Obriši', okIcon: 'trash-2' }))) return;
      if (await tryApi(`/findings/${b.getAttribute('data-id')}`, 'DELETE')) { notify('Nalaz je obrisan.', 'success'); renderFindings(pane); }
    }));
  }

  /* ==========================================================================
     PROVERA DOKUMENATA: PEČAT I POTPIS (F5b)
     ========================================================================== */
  const SIG_KIND = { svojerucni: 'Svojeručni', digitalni_vidljivi: 'Digitalni (vidljiv)', otkucano_ime: 'Samo otkucano ime / prazna linija' };
  const STAMP_KIND = { okrugli: 'Okrugli', pravougaoni: 'Pravougaoni', drugi: 'Drugi' };
  const REVIEW = { '': 'Bez ocene', tacno: 'Tačno', delimicno: 'Delimično tačno', netacno: 'Netačno' };
  const pct = (v) => (typeof v === 'number' ? Math.round(v * 100) + ' %' : '—');

  function checkResultHtml(res, meta) {
    const ai = res.ai || {};
    const u = ai.ukupno || {};
    const present = u.sve_ocekivano_prisutno === 'da' ? badge('Sve očekivano je uočeno', 'ok') : u.sve_ocekivano_prisutno === 'ne' ? badge('Nešto očekivano nije uočeno', 'err') : badge('Očekivanja nisu zadata', '');
    const code = res.digitalni_potpisi_kod || [];
    return `
      <div class="aia-answer-meta" style="margin-top:0;">
        ${badge(u.ima_potpis ? 'Potpis uočen' : 'Potpis nije uočen', u.ima_potpis ? 'ok' : 'warn')}
        ${badge(u.ima_pecat ? 'Pečat uočen' : 'Pečat nije uočen', u.ima_pecat ? 'ok' : 'warn')}
        ${present} ${badge('sigurnost ' + pct(u.sigurnost), 'info')}
        ${meta ? `${badge(meta.model, 'info')} ${meta.escalated ? badge('potvrdio jači model: ' + ((res.eskalacija && res.eskalacija.razlog) || ''), 'gold') : ''} ${badge(fmtUsd(meta.costUsd), 'gold')} ${badge(meta.pages + ' str.', '')}` : ''}
      </div>
      ${(ai.nedostaje || []).length ? `<div class="aia-answer err"><b>Nedostaje:</b><ul style="margin:6px 0 0 18px;">${ai.nedostaje.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
      ${(ai.upozorenja || []).length ? `<div class="aia-answer"><b>Upozorenja:</b><ul style="margin:6px 0 0 18px;">${ai.upozorenja.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
      <div class="aia-card" style="margin-top:10px;">
        <div class="aia-card-head"><div><h6>Digitalni potpisi (proverio kod)</h6><p class="aia-card-sub">Kriptografska provera ugrađenih potpisa u PDF-u: izvor istine za digitalni potpis.</p></div></div>
        ${code.length ? `<div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>POTPISNIK</th><th>IZDAVALAC</th><th>VREME</th><th>ISPRAVAN</th><th>NAPOMENA</th></tr></thead><tbody>
          ${code.map(c => `<tr><td>${esc(c.signer || '—')}${c.isTimestamp ? ' ' + badge('vremenski žig', '') : ''}</td><td>${esc(c.issuer || '—')}</td><td class="aia-nowrap">${c.signingTime ? fmtTime(c.signingTime) : '—'}</td>
            <td>${c.valid ? badge('Da', 'ok') : badge('Ne', 'err')}</td><td>${esc([c.error, c.certExpired ? 'sertifikat je istekao' : '', c.coversWholeFile ? '' : `posle potpisa dodato ${c.unsignedBytes} B`].filter(Boolean).join('; ') || '—')}</td></tr>`).join('')}</tbody></table></div>`
          : '<div class="aia-empty">Nema ugrađenih digitalnih potpisa (ili dokument nije PDF).</div>'}
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Ono što se vidi (procena AI)</h6><p class="aia-card-sub">Nalaz je procena, ne dokaz: „nije uočeno“ ne znači da ne postoji.</p></div></div>
        ${(ai.strane || []).length ? `<div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>STRANA</th><th>POTPISI</th><th>PEČATI</th><th>NAPOMENA</th></tr></thead><tbody>
          ${ai.strane.map(s => `<tr><td>${s.broj}</td>
            <td>${(s.potpisi || []).length ? s.potpisi.map(p => `<div>${badge(SIG_KIND[p.vrsta] || p.vrsta, p.vrsta === 'otkucano_ime' ? 'warn' : 'ok')} ${esc(p.uloga_ili_oznaka || '')} <span class="aia-muted">${esc(p.pozicija || '')} · ${pct(p.sigurnost)}</span></div>`).join('') : '<span class="aia-dim">nije uočeno</span>'}</td>
            <td>${(s.pecati || []).length ? s.pecati.map(p => `<div>${badge(STAMP_KIND[p.vrsta] || p.vrsta, 'ok')} ${esc(p.tekst_na_pecatu || '')} <span class="aia-muted">${esc(p.pozicija || '')} · ${pct(p.sigurnost)}</span></div>`).join('') : '<span class="aia-dim">nije uočeno</span>'}</td>
            <td>${esc(s.napomene || '')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="aia-empty">Nema nalaza po stranama.</div>'}
      </div>`;
  }

  async function renderDocuments(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const cfg = await tryApi('/documents/config');
    if (!cfg) { pane.innerHTML = '<div class="aia-empty">Podaci nisu učitani.</div>'; return; }
    const sections = cfg.sections.filter(s => s.active);
    const enabled = sections.filter(s => s.allowDocuments);
    const hist = await tryApi('/documents/checks');
    const checks = (hist && hist.checks) || [];
    const acc = (hist && hist.accuracy) || [];
    const tpl = ((await tryApi('/documents/templates')) || {}).templates || [];
    const c = cfg.config;

    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="shield-alert"></i><span><b>Slika dokumenta se ne može maskirati:</b> sve što piše na dokumentu (imena, matični brojevi, iznosi) ide spoljnom AI provajderu. Zato je provera isključena dok je ne uključite za sekciju (AI sekcije → Pregled → „Sme da šalje dokumente provajderu“), a svako slanje potvrđujete. Za sada je dostupna samo Super adminu. Fajl se ne čuva (briše se odmah po završetku); rezultat bez sadržaja dokumenta ostaje ${c.retentionDays} dana. Granice: ${c.maxMb} MB i ${c.maxPages} strana po proveri.</span></div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Nova provera</h6><p class="aia-card-sub">Digitalni potpisi se čitaju kodom; svojeručne potpise i pečate procenjuje AI (prvo Haiku, a jači model potvrđuje kad nešto nedostaje ili je sigurnost niska).</p></div></div>
        ${enabled.length ? `
        <div class="aia-form">
          <div class="aia-field"><label>Sekcija</label><select class="glass-select" id="aia-dc-sec">${enabled.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></div>
          <div class="aia-field"><label>Šablon očekivanih potpisa i pečata</label><select class="glass-select" id="aia-dc-tpl"></select></div>
          <div class="aia-field wide"><label>Dokument (PDF ili slika: JPEG, PNG, WEBP, GIF)</label><input type="file" class="glass-input" id="aia-dc-file" accept=".pdf,image/jpeg,image/png,image/webp,image/gif"></div>
          <div class="aia-field"><label>Očekivani potpisi (jedan po redu)</label><textarea class="glass-textarea" rows="3" id="aia-dc-sig" placeholder="npr. davalac&#10;primalac"></textarea></div>
          <div class="aia-field"><label>Očekivani pečati (jedan po redu)</label><textarea class="glass-textarea" rows="3" id="aia-dc-stamp" placeholder="npr. pečat firme"></textarea></div>
          <div class="aia-field"><label>Strane (opciono)</label><input class="glass-input" id="aia-dc-pages" maxlength="40" placeholder="npr. 2-3 (model dobija ceo dokument, a proverava ove strane)"></div>
          <div class="aia-field"><label>Napomena (opciono)</label><input class="glass-input" id="aia-dc-note" maxlength="500"></div>
          <div class="aia-field wide"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-dc-confirm"> Potvrđujem da se ovaj dokument šalje spoljnom AI provajderu (Anthropic) radi provere.</label></div>
        </div>
        <div class="aia-toolbar"><div class="aia-spacer"></div><button class="btn-yellow-solid-sm" id="aia-dc-run"><i data-lucide="scan-search"></i><span>Proveri dokument</span></button></div>
        <div id="aia-dc-out"></div>` : '<div class="aia-empty">Nijedna sekcija nema uključeno slanje dokumenata. Uključite ga u AI sekcije → Pregled.</div>'}
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Šabloni očekivanih potpisa i pečata</h6><p class="aia-card-sub">Po vrsti dokumenta; piše ih Super admin. Šablon se bira pri proveri.</p></div>
          <button class="btn-dark-outline-sm" id="aia-dt-new" ${sections.length ? '' : 'disabled'}><i data-lucide="plus-circle"></i><span>Novi šablon</span></button></div>
        <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>NAZIV</th><th>SEKCIJA</th><th>POTPISI</th><th>PEČATI</th><th></th></tr></thead><tbody>
          ${tpl.length ? tpl.map(t => `<tr><td><b>${esc(t.name)}</b><div class="aia-muted">${esc(t.description || '')}</div></td><td>${esc((sections.find(s => s.id === t.section_id) || {}).name || t.section_id)}</td>
            <td>${esc(t.expected_signatures.join(', ') || '—')}</td><td>${esc(t.expected_stamps.join(', ') || '—')}</td>
            <td><div class="aia-actions-cell"><button class="btn-inv-action" data-dt="edit" data-id="${t.id}" title="Izmeni"><i data-lucide="pencil"></i></button>
              <button class="btn-inv-action btn-danger" data-dt="del" data-id="${t.id}" title="Obriši"><i data-lucide="trash-2"></i></button></div></td></tr>`).join('') : '<tr><td colspan="5" class="aia-empty">Nema šablona.</td></tr>'}</tbody></table></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Poslednje provere</h6><p class="aia-card-sub">Rezultati bez sadržaja dokumenta, ${c.retentionDays} dana. Ocenite nalaz da se izmeri tačnost pre nego što se alat ponudi drugima.</p></div></div>
        <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>VREME</th><th>FAJL</th><th>SEKCIJA</th><th>STR.</th><th>MODEL</th><th class="num">CENA</th><th>OCENA</th><th></th></tr></thead><tbody>
          ${checks.length ? checks.map(k => `<tr><td class="aia-nowrap">${fmtTime(k.created_at)}</td><td>${esc(k.file_name)}</td><td>${esc(k.section_name || '—')}</td><td>${k.pages}</td>
            <td>${esc(k.model)} ${k.escalated ? badge('eskalacija', 'gold') : ''}</td><td class="num">${fmtUsd(k.cost_usd)}</td>
            <td><select class="glass-select" data-rv="${k.id}" style="min-width:150px;">${options(Object.keys(REVIEW).map(v => ({ value: v, label: REVIEW[v] })), k.review)}</select></td>
            <td><div class="aia-actions-cell"><button class="btn-inv-action" data-dk="open" data-id="${k.id}" title="Prikaži nalaz"><i data-lucide="eye"></i></button></div></td></tr>`).join('') : '<tr><td colspan="8" class="aia-empty">Još nema provera.</td></tr>'}</tbody></table></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Tačnost po modelu (prema vašim ocenama)</h6></div></div>
        <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>MODEL</th><th>NAČIN</th><th class="num">PROVERA</th><th class="num">OCENJENO</th><th class="num">TAČNO</th><th class="num">DELIMIČNO</th><th class="num">NETAČNO</th><th class="num">PROSEČNA CENA</th><th class="num">PROSEČNO VREME</th></tr></thead><tbody>
          ${acc.length ? acc.map(a => `<tr><td>${esc(a.model || '—')}</td><td>${a.escalated ? 'potvrda posle eskalacije' : 'prvi prolaz'}</td><td class="num">${a.total}</td><td class="num">${a.reviewed}</td><td class="num">${a.correct}</td><td class="num">${a.partial}</td><td class="num">${a.wrong}</td><td class="num">${fmtUsd(a.avg_cost)}</td><td class="num">${A.fmtMs(a.avg_ms)}</td></tr>`).join('') : '<tr><td colspan="9" class="aia-empty">Nema podataka.</td></tr>'}</tbody></table></div>
      </div>`;
    icons();

    // šabloni po izabranoj sekciji
    const secSel = $('aia-dc-sec');
    const tplSel = $('aia-dc-tpl');
    const fillTpl = () => {
      if (!secSel) return;
      const list = tpl.filter(t => String(t.section_id) === secSel.value);
      tplSel.innerHTML = `<option value="">— bez šablona —</option>${list.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}`;
    };
    if (secSel) {
      secSel.addEventListener('change', fillTpl);
      fillTpl();
      tplSel.addEventListener('change', () => {
        const t = tpl.find(x => String(x.id) === tplSel.value);
        if (t) { $('aia-dc-sig').value = t.expected_signatures.join('\n'); $('aia-dc-stamp').value = t.expected_stamps.join('\n'); }
      });
      $('aia-dc-run').addEventListener('click', async () => {
        const file = $('aia-dc-file').files[0];
        if (!file) { notify('Izaberite dokument.', 'error'); return; }
        if (!$('aia-dc-confirm').checked) { notify('Potvrdite slanje dokumenta spoljnom AI provajderu.', 'error'); return; }
        const lines = (id) => $(id).value.split('\n').map(x => x.trim()).filter(Boolean);
        const meta = { expectedSignatures: lines('aia-dc-sig'), expectedStamps: lines('aia-dc-stamp'), pages: $('aia-dc-pages').value.trim(), note: $('aia-dc-note').value.trim(), templateId: tplSel.value ? Number(tplSel.value) : null, confirmed: true };
        const out = $('aia-dc-out');
        const btn = $('aia-dc-run');
        out.innerHTML = '<div class="aia-empty">Provera je u toku (do nekoliko desetina sekundi za duže dokumente)...</div>';
        btn.disabled = true;
        try {
          const qs = `sectionId=${encodeURIComponent(secSel.value)}&filename=${encodeURIComponent(file.name)}&meta=${encodeURIComponent(JSON.stringify(meta))}`;
          const res = await fetch(`/api/ai-admin/documents/check?${qs}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) throw new Error(data.error || `HTTP ${res.status}`);
          const html = checkResultHtml(data.check.result, data.check);
          notify('Provera je završena.', 'success');
          await renderDocuments(pane);
          const out2 = $('aia-dc-out');
          if (out2) { out2.innerHTML = html; icons(); }
          return;
        } catch (err) {
          out.innerHTML = `<div class="aia-answer err">${esc(err.message)}</div>`;
        } finally { btn.disabled = false; }
      });
    }

    pane.querySelectorAll('[data-rv]').forEach(sel => sel.addEventListener('change', async () => {
      if (await tryApi(`/documents/checks/${sel.getAttribute('data-rv')}/review`, 'PATCH', { review: sel.value })) notify('Ocena je sačuvana.', 'success');
    }));
    pane.querySelectorAll('[data-dk="open"]').forEach(b => b.addEventListener('click', () => {
      const k = checks.find(x => String(x.id) === b.getAttribute('data-id'));
      if (k) A.modal({ title: k.file_name, subtitle: `${k.section_name || ''} · ${fmtTime(k.created_at)}`, icon: 'scan-search', wide: true, hideOk: true, body: checkResultHtml(k.result, { model: k.model, escalated: k.escalated, costUsd: k.cost_usd, pages: k.pages }) });
    }));

    const tplModal = (t) => {
      A.modal({
        title: t ? 'Izmena šablona' : 'Novi šablon', icon: 'file-check',
        body: `<div class="aia-form">
          <div class="aia-field wide"><label>Sekcija</label><select class="glass-select" id="aia-dt-sec">${sections.map(s => `<option value="${s.id}" ${t && t.section_id === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></div>
          <div class="aia-field wide"><label>Naziv (vrsta dokumenta)</label><input class="glass-input" id="aia-dt-name" maxlength="120" value="${esc(t ? t.name : '')}" placeholder="npr. Ugovor o zakupu opreme"></div>
          <div class="aia-field wide"><label>Opis (opciono)</label><input class="glass-input" id="aia-dt-desc" maxlength="500" value="${esc(t ? t.description : '')}"></div>
          <div class="aia-field"><label>Očekivani potpisi (jedan po redu)</label><textarea class="glass-textarea" rows="4" id="aia-dt-sig">${esc(t ? t.expected_signatures.join('\n') : '')}</textarea></div>
          <div class="aia-field"><label>Očekivani pečati (jedan po redu)</label><textarea class="glass-textarea" rows="4" id="aia-dt-stamp">${esc(t ? t.expected_stamps.join('\n') : '')}</textarea></div></div>`,
        onOk: async (el) => {
          const lines = (id) => el.querySelector(id).value.split('\n').map(x => x.trim()).filter(Boolean);
          const body = { sectionId: Number(el.querySelector('#aia-dt-sec').value), name: el.querySelector('#aia-dt-name').value, description: el.querySelector('#aia-dt-desc').value, expectedSignatures: lines('#aia-dt-sig'), expectedStamps: lines('#aia-dt-stamp') };
          await api(t ? `/documents/templates/${t.id}` : '/documents/templates', t ? 'PUT' : 'POST', body);
          notify('Šablon je sačuvan.', 'success');
          renderDocuments(pane);
        }
      });
    };
    $('aia-dt-new').addEventListener('click', () => tplModal(null));
    pane.querySelectorAll('[data-dt="edit"]').forEach(b => b.addEventListener('click', () => tplModal(tpl.find(x => String(x.id) === b.getAttribute('data-id')))));
    pane.querySelectorAll('[data-dt="del"]').forEach(b => b.addEventListener('click', async () => {
      if (!(await A.confirmBox({ title: 'Obriši šablon', text: 'Šablon se trajno briše.', okLabel: 'Obriši', okIcon: 'trash-2' }))) return;
      if (await tryApi(`/documents/templates/${b.getAttribute('data-id')}`, 'DELETE')) { notify('Šablon je obrisan.', 'success'); renderDocuments(pane); }
    }));
  }

  /* ==========================================================================
     ODRŽAVANJE I OBAVEŠTENJA (F6)
     ========================================================================== */
  const ALERT_TYPE = { budget: 'Budžet', provider: 'Provajder ne radi', fallback: 'Prelazak na rezervu', errors: 'Porast grešaka', model: 'Model ukinut', test: 'Probni' };

  function reportHtml(rep) {
    if (!rep) return '<div class="aia-empty">Održavanje još nije pokretano.</div>';
    const u = rep.users || {};
    const m = rep.models || {};
    const row = (label, val, hint) => `<tr><td>${esc(label)}</td><td class="num"><b>${esc(val)}</b></td><td class="aia-muted">${esc(hint || '')}</td></tr>`;
    return `
      <div class="aia-card-sub" style="margin-bottom:6px;">${rep.dryRun ? badge('Probni prolaz (ništa nije obrisano)', 'info') : badge('Stvarno održavanje', 'ok')} ${fmtTime(rep.startedAt)}</div>
      <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>STAVKA</th><th class="num">${rep.dryRun ? 'BILO BI OBRISANO' : 'OBRISANO'}</th><th>NAPOMENA</th></tr></thead><tbody>
        ${row('Razgovori', rep.sessions, 'bez aktivnosti 180 dana, bez zvezdice')}
        ${row('Pozivi (ai_runs)', rep.runs, 'stariji od 90 dana; mesečni zbirovi ostaju')}
        ${row('Servisni zadaci (sadržaj)', rep.serviceTasks, '30 dana')}
        ${row('Servisni razgovori', rep.serviceSessions, '30 dana')}
        ${row('Provere dokumenata', rep.documentChecks, '90 dana')}
        ${row('Privremeni prilozi', rep.attachments, '24 h')}
        ${row('Nalazi (istekli)', rep.findings, '')}
        ${row('Pokretanja unapređenja i obaveštenja', (rep.improvementRuns || 0) + (rep.alerts || 0), 'starija od 180 dana')}
        ${row('Mesečni zbirovi dopunjeni', (rep.monthsRebuilt || []).length, (rep.monthsRebuilt || []).join(', '))}
        ${row('Korisnici koji su otišli', `${u.departed || 0}${u.purged ? ` (obrisani podaci: ${u.purged})` : ''}`, u.skipped ? `Preskočeno: ${u.skipped}` : `provereno ${u.checked || 0}, aktivnih ${u.active || 0}, nepoznato ${u.errors || 0}`)}
        ${row('Modeli', (m.marked || []).length ? `zastareli: ${m.marked.join(', ')}` : 'svi dostupni', m.skipped ? `Preskočeno: ${m.skipped}` : `provereno ${m.checked || 0}${(m.missing || []).length ? ', nedostaje kod provajdera (prvi put): ' + m.missing.join(', ') : ''}`)}
      </tbody></table></div>
      ${(rep.errors || []).length ? `<div class="aia-answer err"><b>Greške:</b><ul style="margin:6px 0 0 18px;">${rep.errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}`;
  }

  async function renderMaintenance(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi('/maintenance');
    if (!r) { pane.innerHTML = '<div class="aia-empty">Podaci nisu učitani.</div>'; return; }
    const s = r.settings;
    const ret = r.retention;
    const shown = r.lastDry && (!r.last || new Date(r.lastDry.startedAt) > new Date(r.last.startedAt)) ? r.lastDry : r.last;
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Noćno održavanje (zakazani servis „AI: noćno održavanje“, 02:30) čuva samo ono što plan dozvoljava: razgovori ${ret.sessionsDays} dana od poslednje aktivnosti (zvezdica izuzima), pozivi ${ret.runsDays} dana (mesečni zbirovi ostaju trajno), sadržaj servisnih zadataka ${ret.serviceTaskDays} dana. Ako je nalog korisnika isključen ili obrisan u Microsoft 365, posle ${ret.departedGraceDays} dana se brišu njegovi razgovori i memorija. Na dev serveru je zakazivač isključen: održavanje se pokreće ručno ovde.</span></div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Obaveštenja mejlom</h6><p class="aia-card-sub">Šalju se kad se potroši 80 % i 100 % budžeta (lični limiti samo pri 100 %), kad provajder ne radi (ključ, kredit), pri prelasku na rezervu, pri naglom porastu grešaka i kad provajder ukine model. Isti događaj se ne ponavlja u istom periodu.</p></div></div>
        <div class="aia-form">
          <div class="aia-field"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" id="aia-al-on" ${s.enabled ? 'checked' : ''}> Slanje obaveštenja je uključeno</label></div>
          <div class="aia-field wide"><label>Primaoci (adrese odvojene zarezom; prazno = podrazumevani administratori)</label><textarea class="glass-textarea" rows="2" id="aia-al-rcpt" placeholder="npr. marko.lukic@unipromet.co.rs, andrija.borovnjak@unipromet.co.rs">${esc((s.customRecipients || []).join(', '))}</textarea>
            <div class="aia-hint">Trenutno šalje na: ${esc(s.recipients.join(', '))}${s.redirectActive ? '. <b>Ovaj server ima podešeno preusmeravanje mejlova</b>: svi mejlovi idu samo na jednu adresu iz .env (dev).' : ''}</div></div>
        </div>
        <div class="aia-toolbar"><button class="btn-yellow-solid-sm" id="aia-al-save"><i data-lucide="save"></i><span>Sačuvaj</span></button>
          <button class="btn-dark-outline-sm" id="aia-al-test"><i data-lucide="send"></i><span>Pošalji probni mejl</span></button></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Održavanje</h6><p class="aia-card-sub">Probni prolaz samo prebroji šta bi bilo obrisano. Stvarno pokretanje briše trajno.</p></div></div>
        <div class="aia-toolbar"><button class="btn-dark-outline-sm" id="aia-mt-dry"><i data-lucide="search-check"></i><span>Probni prolaz (samo broji)</span></button>
          <button class="btn-yellow-solid-sm" id="aia-mt-run"><i data-lucide="eraser"></i><span>Pokreni održavanje sada</span></button></div>
        <div id="aia-mt-report">${reportHtml(shown)}</div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Korisnici čiji je nalog isključen ili obrisan</h6><p class="aia-card-sub">Podaci se brišu posle ${ret.departedGraceDays} dana. Ako nalog bude ponovo aktivan, odbrojavanje se prekida.</p></div></div>
        <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>KORISNIK</th><th>STANJE</th><th>OD</th><th>PREOSTALO</th><th class="num">RAZGOVORA</th></tr></thead><tbody>
          ${r.departed.length ? r.departed.map(d => `<tr><td>${esc(d.name || d.email || d.user_id)}<div class="aia-muted">${esc(d.email || '')}</div></td>
            <td>${d.state === 'obrisano' ? badge('Podaci obrisani', 'err') : badge('Čeka brisanje', 'warn')} <span class="aia-muted">${esc(d.reason || '')}</span></td>
            <td class="aia-nowrap">${fmtTime(d.departed_since)}</td><td>${d.daysLeft === null ? '—' : d.daysLeft + ' dana'}</td><td class="num">${d.sessions}</td></tr>`).join('') : '<tr><td colspan="5" class="aia-empty">Nema takvih korisnika.</td></tr>'}</tbody></table></div>
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><h6>Poslata obaveštenja</h6></div>
        <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>VREME</th><th>VRSTA</th><th>NASLOV</th><th>PRIMAOCI</th><th>ISHOD</th></tr></thead><tbody>
          ${r.alerts.length ? r.alerts.map(a => `<tr><td class="aia-nowrap">${fmtTime(a.sent_at)}</td><td>${badge(ALERT_TYPE[a.type] || a.type, 'info')}</td><td style="max-width:420px;">${esc(a.title)}</td><td class="aia-muted">${esc(a.recipients)}</td>
            <td>${a.success ? badge('Poslato', 'ok') : badge('Nije poslato', 'err')}${a.error ? `<div class="aia-muted">${esc(a.error)}</div>` : ''}</td></tr>`).join('') : '<tr><td colspan="5" class="aia-empty">Još nije poslato nijedno obaveštenje.</td></tr>'}</tbody></table></div>
      </div>`;
    icons();

    $('aia-al-save').addEventListener('click', async () => {
      const x = await tryApi('/maintenance/alerts', 'PUT', { enabled: $('aia-al-on').checked, recipients: $('aia-al-rcpt').value });
      if (x) { notify('Podešavanja obaveštenja su sačuvana.', 'success'); renderMaintenance(pane); }
    });
    $('aia-al-test').addEventListener('click', async () => {
      const btn = $('aia-al-test'); btn.disabled = true;
      const x = await tryApi('/maintenance/test-mail', 'POST', {});
      btn.disabled = false;
      if (x) { notify(x.result.sent ? 'Probni mejl je poslat.' : 'Probni mejl nije poslat: ' + (x.result.error || ''), x.result.sent ? 'success' : 'error'); renderMaintenance(pane); }
    });
    const run = async (dry) => {
      const box = $('aia-mt-report');
      box.innerHTML = '<div class="aia-empty">Radi... (provera korisnika u Microsoft 365 može da traje desetak sekundi)</div>';
      $('aia-mt-dry').disabled = true; $('aia-mt-run').disabled = true;
      const x = await tryApi('/maintenance/run', 'POST', { dryRun: dry });
      $('aia-mt-dry').disabled = false; $('aia-mt-run').disabled = false;
      if (x) { box.innerHTML = reportHtml(x.report); icons(); notify(dry ? 'Probni prolaz je završen.' : 'Održavanje je završeno.', 'success'); }
      else box.innerHTML = reportHtml(shown);
    };
    $('aia-mt-dry').addEventListener('click', () => run(true));
    $('aia-mt-run').addEventListener('click', async () => {
      if (!(await A.confirmBox({ title: 'Pokreni održavanje', text: `Trajno briše stare razgovore (${ret.sessionsDays} dana), pozive (${ret.runsDays} dana), servisne zadatke i rezultate provere dokumenata po rokovima, i podatke korisnika čiji je nalog nestao duže od ${ret.departedGraceDays} dana. Mesečni zbirovi ostaju.`, okLabel: 'Pokreni', okIcon: 'eraser' }))) return;
      run(false);
    });
  }

  /* ==========================================================================
     ALATI (samo pregled: ko ih dobija, prava, parametri)
     ========================================================================== */
  const TOOL_GROUP = { section: ['Alat sekcije', 'info', 'database'], platform: ['Alat platforme', 'gold', 'layers'], service: ['Servisni agent', 'ok', 'wrench'] };
  const TOOL_ACCESS = { read: ['Samo čitanje', 'ok'], write: ['Pravi ili predlaže', 'warn'], model: ['Poziva drugi agent', 'info'] };

  async function renderTools(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi('/tools');
    if (!r) { pane.innerHTML = '<div class="aia-empty">Spisak alata nije učitan.</div>'; return; }
    const list = r.tools || [];
    const groups = Object.keys(TOOL_GROUP);
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Alati kojima agenti čitaju podatke i rade zadatke. Spisak se sastavlja iz istih definicija koje agenti dobijaju, pa uvek odgovara kodu. Alat sekcije postoji za korisnika samo ako njegova rola ima pravo bar na jednu navedenu stavku (šta vidi određena rola: AI sekcije → Kao rola). Novi alati se dodaju u kodu.</span></div>
      <div class="aia-toolbar">
        <input class="glass-input" id="aia-tl-q" placeholder="Pretraga po nazivu ili opisu" style="min-width:260px;">
        <select class="glass-select" id="aia-tl-s" title="Alati koje koristi agent izabrane sekcije (ili master agent)"><option value="">Sve sekcije</option>${(r.filters || []).map(x => `<option value="${esc(x.id)}">${esc(x.id === 'master' ? x.name : 'Sekcija ' + x.name)}</option>`).join('')}</select>
        <label class="aia-check" id="aia-tl-off-wrap" style="display:none;"><input type="checkbox" id="aia-tl-off"> Prikaži i isključene</label>
        <select class="glass-select" id="aia-tl-g"><option value="">Sve vrste</option>${groups.map(g => `<option value="${g}">${TOOL_GROUP[g][0]}</option>`).join('')}</select>
        <div class="aia-spacer"></div>
        ${groups.map(g => badge(`${TOOL_GROUP[g][0]}: ${list.filter(t => t.group === g).length}`, TOOL_GROUP[g][1], TOOL_GROUP[g][2])).join(' ')}
      </div>
      <div class="inv-table-wrapper"><table class="inv-camera-table">
        <thead><tr><th>ALAT</th><th>VRSTA</th><th>KO GA KORISTI</th><th>POTREBNO PRAVO</th><th class="num">PARAMETRI</th><th></th></tr></thead>
        <tbody id="aia-tl-body"></tbody></table></div>`;
    const open = new Set();
    const paint = () => {
      const q = ($('aia-tl-q').value || '').trim().toLowerCase();
      const g = $('aia-tl-g').value;
      const s = $('aia-tl-s').value;
      const withOff = $('aia-tl-off').checked;
      $('aia-tl-off-wrap').style.display = s ? '' : 'none';
      const userOf = (t) => (t.users || []).find(u => u.id === s);
      const shown = list.filter(t => (!s || (userOf(t) && (withOff || userOf(t).on))) && (!g || t.group === g) && (!q || (t.name + ' ' + t.label + ' ' + t.description + ' ' + (t.sectionName || '')).toLowerCase().includes(q)));
      $('aia-tl-body').innerHTML = shown.length ? shown.map(t => {
        const grp = TOOL_GROUP[t.group] || [t.group, ''];
        const acc = TOOL_ACCESS[t.access] || [t.access, ''];
        const isOpen = open.has(t.name);
        return `<tr>
          <td><b>${esc(t.label)}</b><div class="aia-mono aia-dim">${esc(t.name)}</div></td>
          <td>${badge(grp[0], grp[1])}${t.sectionName ? `<div class="aia-muted" style="margin-top:4px;">${esc(t.sectionName)}</div>` : ''}</td>
          <td>${s && userOf(t) && !userOf(t).on ? `<div style="margin-bottom:4px;">${badge('Isključen za ovog agenta', 'warn')}</div>` : ''}${t.usedBy.map(u => `<div>${esc(u)}</div>`).join('')}</td>
          <td>${t.permissions.length ? t.permissions.map(p => `<div title="${esc(p.key)}">${esc(p.label)}</div>`).join('') : '<span class="aia-muted">Bez posebnog prava</span>'}</td>
          <td class="num">${t.params.length}</td>
          <td><div class="aia-actions-cell"><button class="btn-inv-action" data-tl="${esc(t.name)}" title="${isOpen ? 'Sakrij detalje' : 'Prikaži opis i parametre'}"><i data-lucide="${isOpen ? 'chevron-up' : 'chevron-down'}"></i></button></div></td>
        </tr>${isOpen ? `<tr><td colspan="6" style="background:rgba(255,255,255,0.02);">
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">${badge(acc[0], acc[1])}</div>
          <div class="aia-muted" style="white-space:pre-wrap;margin-bottom:10px;">${esc(t.description)}</div>
          ${t.params.length ? `<table class="inv-camera-table" style="margin:0 0 10px;"><thead><tr><th>PARAMETAR</th><th>TIP</th><th>OBAVEZAN</th><th>OPIS</th></tr></thead><tbody>${t.params.map(p => `<tr><td class="aia-mono">${esc(p.name)}</td><td class="aia-muted">${esc(p.type)}</td><td>${p.required ? badge('Da', 'warn') : '<span class="aia-muted">Ne</span>'}</td><td class="aia-muted">${esc(p.description || '—')}</td></tr>`).join('')}</tbody></table>` : ''}
          ${t.notes.length ? `<ul class="aia-muted" style="margin:0;padding-left:18px;">${t.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
        </td></tr>` : ''}`;
      }).join('') : '<tr><td colspan="6" class="aia-empty">Nema alata za zadatu pretragu.</td></tr>';
      icons();
      pane.querySelectorAll('[data-tl]').forEach(b => b.addEventListener('click', () => {
        const n = b.getAttribute('data-tl');
        if (open.has(n)) open.delete(n); else open.add(n);
        paint();
      }));
    };
    $('aia-tl-q').addEventListener('input', paint);
    $('aia-tl-g').addEventListener('change', paint);
    $('aia-tl-s').addEventListener('change', paint);
    $('aia-tl-off').addEventListener('change', paint);
    icons();
    paint();
  }

  /* ==========================================================================
     OPŠTE
     ========================================================================== */
  const RENDER = {
    providers: renderProviders, global: renderGlobal, master: renderMaster, service: renderService, tools: renderTools,
    knowledge: renderKnowledge, budgets: renderBudgets, improve: renderImprove, proposals: renderProposals, findings: renderFindings, documents: renderDocuments, maintenance: renderMaintenance
  };

  async function reloadAll(tabId) {
    try { await A.loadOverview(); } catch (err) { notify(err.message, 'error'); return; }
    if (S.tabs) S.tabs.show(tabId || S.tabs.current());
  }

  async function onTabActivated() {
    const body = $('aia-mgmt-body');
    if (!body) return;
    if (!S.init) {
      S.init = true;
      const actions = $('aia-mgmt-actions');
      actions.innerHTML = '<button class="btn-dark-sm" id="aia-mgmt-refresh" title="Osveži podatke sa servera"><i data-lucide="rotate-cw"></i><span>Osveži</span></button>';
      icons();
      $('aia-mgmt-refresh').addEventListener('click', () => reloadAll());
    }
    try { await A.loadOverview(); } catch (err) { body.innerHTML = `<div class="aia-empty">Podaci nisu učitani: ${esc(err.message)}</div>`; return; }
    if (!S.tabs) S.tabs = A.tabs(body, TABS, (id, pane) => RENDER[id](pane));
    else S.tabs.show(S.tabs.current());
  }

  /** Otvara stranicu Servisni agenti sa izabranim agentom (poziva stranica AI sekcije) */
  function openService(agentId) {
    S.serviceSel = agentId;
    const nav = document.querySelector('.nav-tab-btn[data-tab="ai_agent_mgmt"]');
    if (nav) nav.click();
    setTimeout(() => { if (S.tabs) S.tabs.show('service'); }, 50);
  }

  window.AiAdminMgmt = { onTabActivated, knowledgeModal, newServiceModal, openService };
})();
