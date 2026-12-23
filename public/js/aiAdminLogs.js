/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - AI ADMINISTRACIJA → AI LOGOVI (Super admin)
 * Pregled i potrošnja, pozivi i stablo lanca, najskuplji lanci, mesečni zbirovi
 * i dnevnik izmena konfiguracije. Pozivi se čuvaju bez sadržaja (90 dana).
 * ==========================================================================
 */
(function () {
  'use strict';
  const A = window.AIA;
  if (!A) return;
  const { $, esc, notify, icons, tryApi, fmtNum, fmtUsd, fmtTime, fmtMs, badge, options } = A;

  const S = { init: false, tabs: null, range: 'month', runs: { offset: 0, limit: 50, filters: {} }, audit: { offset: 0, q: '' }, month: '' };

  const TABS = [
    { id: 'overview', icon: 'gauge', label: 'Pregled i potrošnja' },
    { id: 'runs', icon: 'list', label: 'Pozivi' },
    { id: 'expensive', icon: 'coins', label: 'Najskuplji lanci' },
    { id: 'monthly', icon: 'calendar', label: 'Mesečni zbirovi' },
    { id: 'audit', icon: 'history', label: 'Dnevnik izmena' }
  ];

  const RANGES = [
    { value: '24h', label: 'Poslednja 24 sata' }, { value: '7d', label: 'Poslednjih 7 dana' },
    { value: '30d', label: 'Poslednjih 30 dana' }, { value: 'month', label: 'Tekući mesec' }
  ];

  function rangeSelect(id) {
    return `<select class="glass-select" id="${id}">${options(RANGES, S.range)}</select>`;
  }

  const ORIGIN = { user: 'Korisnik', service: 'Servis', code: 'Kod platforme' };

  /* ==========================================================================
     PREGLED I POTROŠNJA
     ========================================================================== */
  function kpi(label, icon, value, extra, cls) {
    return `<div class="kpi-card ${cls || ''}"><div class="kpi-top"><span class="kpi-label">${esc(label)}</span><div class="kpi-icon"><i data-lucide="${icon}"></i></div></div>
      <div class="kpi-main"><span class="kpi-number">${value}</span></div><div class="kpi-bottom"><span class="kpi-extra">${extra || ''}</span></div></div>`;
  }

  function breakdown(title, rows) {
    const max = Math.max(...rows.map(r => r.cost), 0.000001);
    return `<div class="aia-card"><div class="aia-card-head"><h6>${esc(title)}</h6></div>
      <div class="inv-table-wrapper" style="margin-top:0;"><table class="inv-camera-table"><thead><tr><th>NAZIV</th><th class="num">POZIVA</th><th class="num">TOKENA</th><th style="min-width:130px;">CENA</th></tr></thead>
      <tbody>${rows.length ? rows.map(r => `<tr><td>${esc(r.label)}</td><td class="num">${fmtNum(r.runs)}</td><td class="num aia-muted">${fmtNum(r.input)} / ${fmtNum(r.output)}</td>
        <td><div style="display:flex;align-items:center;gap:8px;"><div class="aia-bar" style="flex:1;"><span style="width:${Math.max((r.cost / max) * 100, 2)}%"></span></div><span class="aia-nowrap">${fmtUsd(r.cost)}</span></div></td></tr>`).join('') : '<tr><td colspan="4" class="aia-empty">Nema podataka.</td></tr>'}</tbody></table></div></div>`;
  }

  async function renderOverview(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const [r, c] = await Promise.all([tryApi('/logs/summary?range=' + S.range), tryApi('/credit')]);
    if (!r) { pane.innerHTML = '<div class="aia-empty">Podaci nisu učitani.</div>'; return; }
    const s = r.summary, t = s.totals, ca = s.cache;
    const credit = c && c.credit;
    pane.innerHTML = `
      <div class="aia-toolbar" style="margin-top:0;">${rangeSelect('aia-lg-range')}<div class="aia-spacer"></div></div>
      <div class="kpi-grid" style="margin-top:14px;">
        ${kpi('POTROŠNJA', 'coins', fmtUsd(t.costUsd), `${fmtNum(t.runs)} poziva`, 'highlight-card')}
        ${kpi('TOKENI', 'binary', fmtNum(t.inputTokens + t.cacheWriteTokens + t.cacheReadTokens), `ulaz · ${fmtNum(t.outputTokens)} izlaz`)}
        ${kpi('PROBLEMI', 'alert-triangle', fmtNum(t.problems), `${fmtNum(t.blocked)} blokirano budžetom`)}
        ${kpi('PROSEČNO VREME', 'timer', fmtMs(t.avgMs), 'po pozivu')}
        ${kpi('KEŠ POGODAK', 'database', `${Math.round(ca.hitRate * 100)}%`, `ušteda od keša: ${fmtUsd(ca.netSavingUsd)}`)}
        ${kpi('PRELAZI NA REZERVU', 'repeat', fmtNum(t.fallbacks), 'pozivi na rezervnom provajderu')}
      </div>
      <div class="aia-card">
        <div class="aia-card-head"><div><h6>Procena preostalog kredita</h6><p class="aia-card-sub">Unesite stanje iz Anthropic Console i datum; od tada se oduzima potrošnja ovog servera</p></div>
          <button class="btn-dark-sm" data-c="set"><i data-lucide="pencil"></i><span>Unesi stanje</span></button></div>
        ${credit && credit.set ? `<div class="aia-credit"><b>≈ ${fmtUsd(credit.estimateUsd)}</b><span class="aia-muted">od unetih ${fmtUsd(credit.balanceUsd)} (${fmtTime(credit.at)}); potrošeno od tada ${fmtUsd(credit.spentSinceUsd)}</span></div>
          <div class="aia-note"><i data-lucide="info"></i><span>${esc(credit.note)}</span></div>` : '<div class="aia-empty" style="padding:12px;">Stanje kredita još nije uneto.</div>'}
      </div>
      <div class="aia-grid">${breakdown('Po korisniku', s.byUser)}${breakdown('Po sekciji', s.bySection)}${breakdown('Po agentu', s.byAgent)}${breakdown('Po modelu', s.byModel)}</div>`;
    icons();
    $('aia-lg-range').addEventListener('change', (e) => { S.range = e.target.value; renderOverview(pane); });
    pane.querySelector('[data-c="set"]').addEventListener('click', () => creditModal(credit, () => renderOverview(pane)));
  }

  function creditModal(credit, done) {
    const pad = (n) => String(n).padStart(2, '0');
    const d = new Date();
    const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    A.modal({
      title: 'Stanje kredita', subtitle: 'Ručno uneto stanje i trenutak od kog se broji potrošnja', icon: 'coins',
      body: `<div class="aia-form">
        <div class="aia-field"><label>Preostali kredit ($)</label><input class="glass-input" type="number" step="0.01" min="0" id="aia-cr-amount" value="${credit && credit.set ? credit.balanceUsd : ''}"></div>
        <div class="aia-field"><label>Stanje važi od</label><input class="glass-input" type="datetime-local" id="aia-cr-at" value="${local}"></div></div>
        <div class="aia-note"><i data-lucide="info"></i><span>Isti API ključ koriste dev i prod, a svaki server vidi samo svoju potrošnju, zato je ovo procena.</span></div>`,
      onOk: async (el) => {
        const at = el.querySelector('#aia-cr-at').value;
        await A.api('/credit', 'PUT', { balanceUsd: Number(el.querySelector('#aia-cr-amount').value), at: at ? new Date(at).toISOString() : undefined });
        notify('Stanje kredita je sačuvano.', 'success');
        done();
      }
    });
  }

  /* ==========================================================================
     POZIVI + STABLO LANCA
     ========================================================================== */
  async function renderRuns(pane) {
    const f = S.runs.filters;
    if (!pane.dataset.ready) {
      const [u, sec] = await Promise.all([tryApi('/logs/users'), tryApi('/sections')]);
      pane.dataset.ready = '1';
      pane.innerHTML = `
        <div class="aia-toolbar" style="margin-top:0;">
          <select class="glass-select" data-f="status">${options([{ value: '', label: 'Svi statusi' }, { value: 'errors', label: 'Samo problemi' }, { value: 'ok', label: 'Uspešni' }, { value: 'error', label: 'Greške' }, { value: 'timeout', label: 'Rok istekao' }, { value: 'partial', label: 'Delimični' }, { value: 'refused', label: 'Odbijeni' }, { value: 'budget_blocked', label: 'Blokirani budžetom' }], f.status || '')}</select>
          <select class="glass-select" data-f="range">${options([{ value: '', label: 'Sva vremena' }, ...RANGES], f.range || '')}</select>
          <select class="glass-select" data-f="origin">${options([{ value: '', label: 'Sva porekla' }, ...Object.entries(ORIGIN).map(([value, label]) => ({ value, label }))], f.origin || '')}</select>
          <select class="glass-select" data-f="userId">${options([{ value: '', label: 'Svi korisnici' }, ...((u && u.users) || []).map(x => ({ value: x.id, label: `${x.name} (${x.runs})` }))], f.userId || '')}</select>
          <select class="glass-select" data-f="sectionId">${options([{ value: '', label: 'Sve sekcije' }, ...((sec && sec.sections) || []).map(x => ({ value: x.id, label: x.name }))], f.sectionId || '')}</select>
          <div class="aia-spacer"></div>
          <button class="btn-dark-sm" data-r="reload"><i data-lucide="rotate-cw"></i><span>Osveži</span></button>
        </div>
        <div id="aia-runs-table"></div>`;
      icons();
      pane.querySelectorAll('[data-f]').forEach(sel => sel.addEventListener('change', () => { f[sel.getAttribute('data-f')] = sel.value; S.runs.offset = 0; renderRuns(pane); }));
      pane.querySelector('[data-r="reload"]').addEventListener('click', () => renderRuns(pane));
    }
    const host = $('aia-runs-table');
    host.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const qs = new URLSearchParams({ limit: S.runs.limit, offset: S.runs.offset });
    Object.entries(f).forEach(([k, v]) => { if (v) qs.set(k, v); });
    const r = await tryApi('/logs/runs?' + qs.toString());
    if (!r) { host.innerHTML = '<div class="aia-empty">Pozivi nisu učitani.</div>'; return; }
    host.innerHTML = `
      <div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>VREME</th><th>KORISNIK / PORIJEKLO</th><th>AGENT · SEKCIJA</th><th>MODEL</th><th class="num">TOKENI (ULAZ / KEŠ / IZLAZ)</th><th class="num">CENA</th><th class="num">TRAJANJE</th><th>STATUS</th></tr></thead>
      <tbody>${r.items.length ? r.items.map(x => `<tr class="is-clickable" data-root="${esc(x.root_run_id)}">
        <td class="aia-nowrap aia-muted">${fmtTime(x.created_at)}</td>
        <td>${esc(x.user_name || x.user_id || ORIGIN[x.origin] || x.origin)}<div class="aia-dim" style="font-size:.7rem;">${esc(ORIGIN[x.origin] || x.origin)}</div></td>
        <td>${esc(x.agent_name || '—')}<div class="aia-dim" style="font-size:.7rem;">${esc(x.section_name || '')}</div></td>
        <td>${esc(x.model)}<div class="aia-dim" style="font-size:.7rem;">${esc(x.provider_name)}${x.fallback_from ? ' · rezerva' : ''}</div></td>
        <td class="num aia-muted">${fmtNum(x.input_tokens)} / ${fmtNum(x.cache_read_tokens)} / ${fmtNum(x.output_tokens)}</td>
        <td class="num">${fmtUsd(x.cost_usd)}</td><td class="num">${fmtMs(x.duration_ms)}</td>
        <td>${A.statusBadge(x.status)}${x.error ? `<div class="aia-dim" style="font-size:.7rem;max-width:220px;white-space:normal;">${esc(x.error.slice(0, 90))}</div>` : ''}</td></tr>`).join('') : '<tr><td colspan="8" class="aia-empty">Nema poziva za izabrane filtere.</td></tr>'}</tbody></table></div>
      <div class="table-pagination-footer" style="padding:14px 4px;display:flex;align-items:center;gap:10px;">
        <span class="text-dim text-xs">Prikazano ${r.items.length ? S.runs.offset + 1 : 0}–${S.runs.offset + r.items.length} od ${fmtNum(r.total)}</span><div class="aia-spacer"></div>
        <button class="btn-dark-outline-sm" data-pg="prev" ${S.runs.offset <= 0 ? 'disabled' : ''}><i data-lucide="chevron-left"></i><span>Prethodni</span></button>
        <button class="btn-dark-outline-sm" data-pg="next" ${S.runs.offset + S.runs.limit >= r.total ? 'disabled' : ''}><span>Sledeći</span><i data-lucide="chevron-right"></i></button>
      </div>`;
    icons();
    host.querySelectorAll('tr[data-root]').forEach(tr => tr.addEventListener('click', () => chainModal(tr.getAttribute('data-root'))));
    host.querySelector('[data-pg="prev"]').addEventListener('click', () => { S.runs.offset = Math.max(S.runs.offset - S.runs.limit, 0); renderRuns(pane); });
    host.querySelector('[data-pg="next"]').addEventListener('click', () => { S.runs.offset += S.runs.limit; renderRuns(pane); });
  }

  /** Stablo lanca poziva: master → sekcijski agent → servisni agent (po parent_run_id) */
  async function chainModal(rootId) {
    const r = await tryApi('/logs/chain/' + encodeURIComponent(rootId));
    if (!r) return;
    const runs = r.runs;
    const ids = new Set(runs.map(x => x.id));
    const kids = new Map();
    runs.forEach(x => { const p = x.parent_run_id && ids.has(x.parent_run_id) ? x.parent_run_id : ''; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(x); });
    const total = runs.reduce((a, x) => a + x.cost_usd, 0);
    const rows = [];
    const walk = (parent, depth) => (kids.get(parent) || []).forEach(x => { rows.push({ x, depth }); walk(x.id, depth + 1); });
    walk('', 0);
    A.modal({
      title: 'Lanac poziva', subtitle: `${runs.length} poziva · ukupno ${fmtUsd(total)}`, icon: 'scroll-text', wide: true, hideOk: true,
      body: `<div class="aia-tree-row is-head"><span>Agent / model</span><span>Status</span><span>Tokeni</span><span>Cena</span><span>Trajanje</span></div>
        ${rows.map(({ x, depth }) => `
          <div class="aia-tree-row" style="padding-left:${10 + depth * 22}px;">
            <div class="aia-tree-name"><i data-lucide="${depth ? 'corner-down-right' : 'circle-dot'}"></i><span title="${esc(x.model)}">${esc(x.agent_name || ORIGIN[x.origin] || 'Poziv')} · ${esc(x.model)}${x.fallback_from ? ' (rezerva)' : ''}</span></div>
            <span>${A.statusBadge(x.status)}</span>
            <span class="aia-muted">${fmtNum(x.input_tokens + x.cache_read_tokens + x.cache_write_tokens)} / ${fmtNum(x.output_tokens)}</span>
            <span>${fmtUsd(x.cost_usd)}</span><span class="aia-muted">${fmtMs(x.duration_ms)}</span>
          </div>${x.error ? `<div class="aia-dim" style="padding:2px 10px 6px ${10 + depth * 22 + 22}px;font-size:.74rem;">${esc(x.error)}</div>` : ''}`).join('')}
        <div class="aia-note"><i data-lucide="info"></i><span>Verzije pravila u ovom lancu: ${esc(runs.map(x => x.rules_versions).filter(v => v && v !== '{}').filter((v, i, a) => a.indexOf(v) === i).join(' · ') || '—')}. Sadržaj razgovora se ne čuva u logu.</span></div>`
    });
  }

  /* ==========================================================================
     NAJSKUPLJI LANCI / MESEČNO / DNEVNIK IZMENA
     ========================================================================== */
  async function renderExpensive(pane) {
    pane.innerHTML = `<div class="aia-toolbar" style="margin-top:0;">${rangeSelect('aia-ex-range')}</div><div id="aia-ex-body"><div class="aia-empty">Učitavanje...</div></div>`;
    $('aia-ex-range').addEventListener('change', (e) => { S.range = e.target.value; renderExpensive(pane); });
    const r = await tryApi('/logs/expensive?range=' + S.range + '&limit=20');
    const list = (r && r.chains) || [];
    $('aia-ex-body').innerHTML = `<div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>VREME</th><th>KORISNIK</th><th>POČETNI AGENT</th><th class="num">POZIVA</th><th class="num">TRAJANJE</th><th class="num">CENA LANCA</th><th></th></tr></thead>
      <tbody>${list.length ? list.map(c => `<tr class="is-clickable" data-root="${esc(c.rootRunId)}"><td class="aia-nowrap aia-muted">${fmtTime(c.createdAt)}</td><td>${esc(c.userLabel)}</td><td>${esc(c.agentLabel || '—')}</td>
        <td class="num">${c.runs}</td><td class="num">${fmtMs(c.durationMs)}</td><td class="num"><b>${fmtUsd(c.cost)}</b></td><td>${c.hasProblem ? badge('problem', 'warn') : ''}</td></tr>`).join('') : '<tr><td colspan="7" class="aia-empty">Nema poziva u izabranom periodu.</td></tr>'}</tbody></table></div>`;
    pane.querySelectorAll('tr[data-root]').forEach(tr => tr.addEventListener('click', () => chainModal(tr.getAttribute('data-root'))));
  }

  async function renderMonthly(pane) {
    pane.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi('/logs/monthly' + (S.month ? '?month=' + S.month : ''));
    if (!r) { pane.innerHTML = '<div class="aia-empty">Podaci nisu učitani.</div>'; return; }
    const m = r.monthly;
    if (!m.month) { pane.innerHTML = '<div class="aia-empty">Još nema mesečnih zbirova.</div>'; return; }
    pane.innerHTML = `
      <div class="aia-note"><i data-lucide="info"></i><span>Mesečni zbirovi se čuvaju trajno (i posle brisanja pojedinačnih poziva posle 90 dana).</span></div>
      <div class="aia-toolbar"><select class="glass-select" id="aia-mo-month">${options(m.months.map(x => ({ value: x.month, label: `${x.month} · ${fmtUsd(x.cost)} · ${fmtNum(x.runs)} poziva` })), m.month)}</select></div>
      <div class="aia-grid">${breakdown('Po korisniku', m.user)}${breakdown('Po sekciji', m.section)}${breakdown('Po agentu', m.agent)}${breakdown('Po modelu', m.model)}</div>`;
    icons();
    $('aia-mo-month').addEventListener('change', (e) => { S.month = e.target.value; renderMonthly(pane); });
  }

  const ACTION_NAME = {
    'ai.provider.update': 'Izmena provajdera', 'ai.provider.primary': 'Promena glavnog provajdera', 'ai.provider.test': 'Test veze',
    'ai.model.update': 'Izmena modela', 'ai.model.create': 'Novi model', 'ai.model.test': 'Test modela',
    'ai.agent.create': 'Novi agent', 'ai.agent.update': 'Izmena agenta', 'ai.agent.try': 'Probni upit',
    'ai.rule.create': 'Novo pravilo', 'ai.rule.draft': 'Nacrt pravila', 'ai.rule.discard': 'Odbačen nacrt', 'ai.rule.publish': 'Objava pravila', 'ai.rule.rollback': 'Povratak pravila',
    'ai.knowledge.create': 'Novo znanje', 'ai.knowledge.update': 'Izmena znanja', 'ai.knowledge.delete': 'Brisanje znanja',
    'ai.section.create': 'Nova AI sekcija', 'ai.section.update': 'Izmena sekcije', 'ai.section.models': 'Modeli sekcije',
    'ai.testcase.create': 'Novi test slučaj', 'ai.testcase.update': 'Izmena test slučaja', 'ai.testcase.delete': 'Brisanje test slučaja', 'ai.testrun': 'Test skup',
    'ai.budget.save': 'Budžet', 'ai.budget.delete': 'Brisanje budžeta', 'ai.proposal.decide': 'Odluka o predlogu', 'ai.credit.set': 'Stanje kredita'
  };

  async function renderAudit(pane) {
    if (!pane.dataset.ready) {
      pane.dataset.ready = '1';
      pane.innerHTML = `<div class="aia-toolbar" style="margin-top:0;"><div class="search-input-wrap" style="flex:1;min-width:260px;"><i data-lucide="search" class="search-icon"></i>
        <input type="text" id="aia-au-q" class="printer-search-input" style="width:100%;" placeholder="Pretraži po korisniku, objektu ili opisu..."></div></div><div id="aia-au-body"></div>`;
      icons();
      let t;
      $('aia-au-q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { S.audit.q = e.target.value; S.audit.offset = 0; renderAudit(pane); }, 300); });
    }
    const host = $('aia-au-body');
    host.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
    const r = await tryApi(`/logs/audit?limit=50&offset=${S.audit.offset}&q=${encodeURIComponent(S.audit.q)}`);
    if (!r) { host.innerHTML = ''; return; }
    const a = r.audit;
    host.innerHTML = `<div class="inv-table-wrapper"><table class="inv-camera-table"><thead><tr><th>VREME</th><th>KO</th><th>AKCIJA</th><th>OBJEKAT</th><th>OPIS</th></tr></thead>
      <tbody>${a.items.length ? a.items.map(x => `<tr><td class="aia-nowrap aia-muted">${fmtTime(x.ts)}</td><td>${esc(x.userName || x.userEmail || '—')}</td><td>${badge(ACTION_NAME[x.action] || x.action, x.success ? 'gold' : 'err')}</td>
        <td class="aia-mono aia-muted">${esc(x.objectType)} ${esc(x.objectId)}</td><td style="max-width:460px;">${esc(x.details)}</td></tr>`).join('') : '<tr><td colspan="5" class="aia-empty">Nema zapisa.</td></tr>'}</tbody></table></div>
      <div class="table-pagination-footer" style="padding:14px 4px;display:flex;align-items:center;gap:10px;"><span class="text-dim text-xs">Prikazano ${a.items.length ? S.audit.offset + 1 : 0}–${S.audit.offset + a.items.length} od ${fmtNum(a.total)}</span><div class="aia-spacer"></div>
        <button class="btn-dark-outline-sm" data-pg="prev" ${S.audit.offset <= 0 ? 'disabled' : ''}><i data-lucide="chevron-left"></i><span>Prethodni</span></button>
        <button class="btn-dark-outline-sm" data-pg="next" ${S.audit.offset + 50 >= a.total ? 'disabled' : ''}><span>Sledeći</span><i data-lucide="chevron-right"></i></button></div>`;
    icons();
    host.querySelector('[data-pg="prev"]').addEventListener('click', () => { S.audit.offset = Math.max(S.audit.offset - 50, 0); renderAudit(pane); });
    host.querySelector('[data-pg="next"]').addEventListener('click', () => { S.audit.offset += 50; renderAudit(pane); });
  }

  const RENDER = { overview: renderOverview, runs: renderRuns, expensive: renderExpensive, monthly: renderMonthly, audit: renderAudit };

  async function onTabActivated() {
    const body = $('aia-logs-body');
    if (!body) return;
    if (!S.init) {
      S.init = true;
      $('aia-logs-actions').innerHTML = '<button class="btn-dark-sm" id="aia-logs-refresh"><i data-lucide="rotate-cw"></i><span>Osveži</span></button>';
      icons();
      $('aia-logs-refresh').addEventListener('click', () => { if (S.tabs) S.tabs.show(S.tabs.current()); });
    }
    if (!S.tabs) S.tabs = A.tabs(body, TABS, (id, pane) => RENDER[id](pane));
    else S.tabs.show(S.tabs.current());
  }

  window.AiAdminLogs = { onTabActivated };
})();
