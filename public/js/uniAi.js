/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - UNI AI (stranica za korisnike)
 * Razgovori (nova, preimenuj, obriši, zvezdica, „ističe za X dana"), odgovor se ispisuje dok nastaje,
 * popunjenost konteksta, procenat ličnog limita, „Moja memorija", 👍/👎 / „Ispravi" / „Podeli primer",
 * linkovi ka platformi i prikaz imena umesto oznaka (Z-n) samo onome ko sme da ih vidi.
 * ==========================================================================
 */
(function () {
  'use strict';

  const MD = window.UniMarkdown;
  if (!MD) return;
  const esc = MD.esc;
  const API = '/api/ai';

  const S = {
    init: false,
    boot: null,
    sessions: [],
    cur: null,          // id otvorenog razgovora
    curMeta: null,      // { title, agentId, starred, contextTokens, contextWindow }
    messages: [],
    names: {},          // oznaka -> ime (samo za otvoreni razgovor)
    running: false,
    controller: null,
    stream: null,       // { bubble, status, text, proposals }
    pending: []         // prilozi otpremljeni, a još neposlati: { id, name, kind, mime, size }
  };

  const $ = (id) => document.getElementById(id);
  const notify = (m, t) => { if (typeof window.showToast === 'function') window.showToast(m, t || 'info'); };
  const icons = () => { if (window.lucide && window.lucide.createIcons) window.lucide.createIcons(); };

  async function api(path, method, body) {
    const res = await fetch(API + path, {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* nije JSON */ }
    if (!res.ok || (data && data.success === false)) throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    return data || {};
  }

  function fmtK(n) {
    n = Number(n) || 0;
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return String(n);
  }

  function fmtAgo(iso) {
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return 'upravo';
    if (s < 3600) return `pre ${Math.floor(s / 60)} min`;
    if (s < 86400) return `pre ${Math.floor(s / 3600)} h`;
    return new Date(iso).toLocaleDateString('sr-RS', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  /* ==========================================================================
     PROZORI (isti izgled kao ostatak platforme)
     ========================================================================== */
  function modal(opts) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.style.display = 'none';
    el.innerHTML = `
      <div class="modal-window modal-glass eq-modal-window" style="max-width: ${opts.wide ? '720px' : '480px'}; width: 95vw;">
        <div class="modal-header">
          <div class="modal-title-wrap">
            <div class="modal-icon-circle" style="background: rgba(255, 184, 0, 0.15); color: var(--yellow-primary);"><i data-lucide="${esc(opts.icon || 'sparkles')}"></i></div>
            <div><h3 class="modal-title">${esc(opts.title || '')}</h3>${opts.subtitle ? `<p class="modal-subtitle">${esc(opts.subtitle)}</p>` : ''}</div>
          </div>
          <button class="modal-close-icon" type="button" title="Zatvori"><i data-lucide="x"></i></button>
        </div>
        <div class="modal-body-content" style="padding: 18px 24px; max-height: 68vh; overflow-y: auto;${opts.body ? '' : ' display:none;'}">${opts.body || ''}</div>
        <div class="modal-bottom-actions" style="justify-content: flex-end; padding: 14px 24px; border-top: 1px solid rgba(255,255,255,0.08); background: rgba(0,0,0,0.2); gap: 10px;">
          <button type="button" class="btn-dark-outline-sm btn-modal-cancel"><span>${esc(opts.cancelLabel || 'Zatvori')}</span></button>
          ${opts.onOk ? `<button type="button" class="${opts.danger ? 'btn-danger-solid-sm' : 'btn-yellow-solid-sm'}" data-ok><i data-lucide="${esc(opts.okIcon || 'check')}"></i><span>${esc(opts.okLabel || 'Sačuvaj')}</span></button>` : ''}
        </div>
      </div>`;
    document.body.appendChild(el);
    const obs = new MutationObserver(() => { if (el.style.display === 'none') { obs.disconnect(); setTimeout(() => el.remove(), 0); } });
    obs.observe(el, { attributes: true, attributeFilter: ['style'] });
    const ctl = { el, close() { if (typeof window.closeModal === 'function') window.closeModal(el); else el.style.display = 'none'; } };
    const ok = el.querySelector('[data-ok]');
    if (ok) ok.addEventListener('click', async () => {
      if (ok.disabled) return;
      ok.disabled = true;
      try { if ((await opts.onOk(el, ctl)) !== false) ctl.close(); } catch (err) { notify(err.message || String(err), 'error'); } finally { ok.disabled = false; }
    });
    el.style.display = 'flex';
    icons();
    if (opts.onOpen) opts.onOpen(el, ctl);
    return ctl;
  }

  function confirmBox(title, text, okLabel) {
    return new Promise((resolve) => {
      let answered = false;
      const ctl = modal({ title, subtitle: text, icon: 'alert-triangle', danger: true, okLabel: okLabel || 'Obriši', okIcon: 'trash-2', cancelLabel: 'Otkaži', onOk: () => { answered = true; resolve(true); } });
      const obs = new MutationObserver(() => { if (ctl.el.style.display === 'none') { obs.disconnect(); if (!answered) resolve(false); } });
      obs.observe(ctl.el, { attributes: true, attributeFilter: ['style'] });
    });
  }

  /* ==========================================================================
     PRIKAZ TEKSTA: oznake → imena, veze ka platformi, Markdown
     ========================================================================== */
  function applyNames(text) {
    return String(text).replace(/\bZ-(\d{1,6})\b/g, (m) => {
      if (S.names[m]) return S.names[m];
      return S.boot && S.boot.canSeeNames ? m : '[zaposleni]';
    });
  }

  function renderRich(text) {
    let t = applyNames(text);
    t = t.replace(/\[([^\]\n]+)\]\(uni:([a-z]+)\/(\d+)(?:\/(\d+))?\)/g, (m, txt, kind, id, ver) => `[${txt}](https://uni.local/${kind}/${id}${ver ? '/' + ver : ''})`);
    let html = MD.render(t).html;
    html = html.replace(/<a href="https:\/\/uni\.local\/([a-z]+)\/(\d+)(?:\/(\d+))?"[^>]*>/g, (m, kind, id, ver) => `<a href="#" class="uai-link" data-uni="${kind}/${id}${ver ? '/' + ver : ''}">`);
    return html;
  }

  /** Link ka platformi: oprema → kartica stavke, linija → detalji linije */
  function openUniLink(ref) {
    const [kind, idRaw, verRaw] = ref.split('/');
    const id = Number(idRaw);
    if (kind === 'znanje') { window.open(`/api/ai/knowledge/${id}/${Number(verRaw) || 1}/original`, '_blank', 'noopener'); return; }
    const goTab = (tab) => {
      if (window.UniAccess && !window.UniAccess.canOpenTab(tab)) { notify('Nemate pristup toj stranici.', 'error'); return false; }
      const btn = document.querySelector(`.nav-tab-btn[data-tab="${tab}"]`);
      if (btn) btn.click();
      return true;
    };
    if (kind === 'oprema' && window.EquipmentModule && typeof window.EquipmentModule.viewCard === 'function') {
      window.EquipmentModule.viewCard(id);
    } else if (kind === 'linija' && window.linesModule) {
      if (goTab('equipment_lines')) setTimeout(() => window.linesModule.openDetailsModal(id), 400);
    } else {
      notify('Ova veza se ne može otvoriti.', 'info');
    }
  }

  /* ==========================================================================
     OKVIR STRANICE
     ========================================================================== */
  function buildLayout() {
    $('uai-layout').innerHTML = `
      <aside class="uai-side">
        <div class="uai-new">
          <button class="btn-yellow-solid-sm" id="uai-new" style="width:100%;justify-content:center;"><i data-lucide="plus-circle"></i><span>Nova konverzacija</span></button>
          <select class="glass-select" id="uai-target" title="Sa kim razgovarate"></select>
        </div>
        <div class="uai-list" id="uai-list"></div>
        <div class="uai-side-foot">
          <div><div class="uai-meter-label"><span>Moj limit potrošnje</span><b id="uai-limit-pct">0%</b></div><div class="uai-meter" id="uai-limit-bar"><span style="width:0%"></span></div></div>
          <button class="btn-dark-outline-sm" id="uai-mem" style="width:100%;justify-content:center;"><i data-lucide="brain"></i><span>Moja memorija</span></button>
        </div>
      </aside>
      <section class="uai-main">
        <div class="uai-head" id="uai-head"></div>
        <div class="uai-messages" id="uai-messages"></div>
        <div class="uai-composer" id="uai-composer">
          <div class="uai-att-row" id="uai-att-row" style="display:none;"></div>
          <div class="uai-composer-row">
            <button class="btn-dark-outline-sm uai-clip" id="uai-clip" title="Priloži sliku, PDF, Word ili tekstualni fajl" style="height:44px;display:none;"><i data-lucide="paperclip"></i></button>
            <input type="file" id="uai-file" multiple hidden accept="image/*,.pdf,.docx,.txt,.md,.csv,.log,.json,.xml,.ini,.conf,.cfg,.yml,.yaml,.tsv,.sql">
            <textarea class="glass-textarea uai-input" id="uai-input" rows="1" maxlength="4000" placeholder="Postavite pitanje..."></textarea>
            <button class="btn-yellow-solid-sm" id="uai-send" style="height:44px;"><i data-lucide="send"></i><span>Pošalji</span></button>
            <button class="btn-dark-outline-sm" id="uai-stop" style="height:44px;display:none;"><i data-lucide="square"></i><span>Zaustavi</span></button>
          </div>
          <label class="uai-att-confirm" id="uai-att-confirm" style="display:none;"><input type="checkbox" id="uai-att-ok"> Potvrđujem da se priložena slika ili PDF šalje spoljnom AI provajderu. Na njoj se imena i matični brojevi ne mogu sakriti, pa priložite samo ono što sme da napusti firmu.</label>
          <div class="uai-composer-hint"><span>Enter šalje, Shift+Enter novi red. Imena i matični brojevi zaposlenih nikad ne idu AI-ju.</span><span id="uai-count">0 / 4000</span></div>
        </div>
      </section>`;
    icons();
    $('uai-new').addEventListener('click', () => newConversation());
    $('uai-mem').addEventListener('click', () => openMemory());
    $('uai-send').addEventListener('click', () => send());
    $('uai-stop').addEventListener('click', () => stop());
    $('uai-clip').addEventListener('click', () => $('uai-file').click());
    $('uai-file').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    const composer = $('uai-composer');
    composer.addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
    composer.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); } });
    const input = $('uai-input');
    // nalepljena slika (npr. snimak ekrana) postaje prilog
    input.addEventListener('paste', (e) => {
      const files = [...((e.clipboardData && e.clipboardData.files) || [])].filter(f => f.type.startsWith('image/'));
      if (files.length) { e.preventDefault(); addFiles(files); }
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 180) + 'px';
      $('uai-count').textContent = `${input.value.length} / 4000`;
    });
    $('uai-messages').addEventListener('click', (e) => {
      const a = e.target.closest('a.uai-link');
      if (a) { e.preventDefault(); openUniLink(a.getAttribute('data-uni')); }
    });
  }

  function renderTargets() {
    const sel = $('uai-target');
    const sections = (S.boot && S.boot.sections) || [];
    sel.innerHTML = `<option value="">Uni AI (automatski izbor oblasti)</option>` +
      sections.map(s => `<option value="${s.id}">Direktno: ${esc(s.name)}</option>`).join('');
    sel.style.display = sections.length ? '' : 'none';
    sel.onchange = () => renderAttachments();
  }

  function renderLimit() {
    const pct = S.boot ? S.boot.limitPct : 0;
    $('uai-limit-pct').textContent = pct + '%';
    const bar = $('uai-limit-bar');
    bar.className = 'uai-meter' + (pct >= 100 ? ' err' : pct >= 80 ? ' warn' : '');
    bar.firstElementChild.style.width = Math.min(pct, 100) + '%';
  }

  function renderList() {
    const host = $('uai-list');
    if (!S.sessions.length) { host.innerHTML = '<div class="uai-empty">Još nema razgovora.<br>Počnite novi.</div>'; return; }
    host.innerHTML = S.sessions.map(s => `
      <div class="uai-conv ${s.id === S.cur ? 'active' : ''}" data-id="${esc(s.id)}">
        <div class="uai-conv-main">
          <div class="uai-conv-title">${esc(s.title || 'Nova konverzacija')}</div>
          <div class="uai-conv-sub"><span>${esc(fmtAgo(s.lastActivityAt))}</span>${s.direct ? `<span>· ${esc((s.agentName || '').replace(/^Agent sekcije\s*/, ''))}</span>` : ''}${s.expiresInDays !== null ? `<span class="uai-expire">· ističe za ${s.expiresInDays} ${s.expiresInDays === 1 ? 'dan' : 'dana'}</span>` : ''}</div>
        </div>
        <div class="uai-conv-actions">
          <button class="uai-ico ${s.starred ? 'on' : ''}" data-a="star" title="${s.starred ? 'Ukloni zvezdicu (razgovor može isteći)' : 'Zvezdica: zadrži razgovor'}"><i data-lucide="star"></i></button>
          <button class="uai-ico" data-a="rename" title="Preimenuj"><i data-lucide="pencil"></i></button>
          <button class="uai-ico" data-a="delete" title="Obriši"><i data-lucide="trash-2"></i></button>
        </div>
      </div>`).join('');
    icons();
    host.querySelectorAll('.uai-conv').forEach(el => {
      const id = el.getAttribute('data-id');
      el.addEventListener('click', (e) => {
        const act = e.target.closest('[data-a]');
        if (act) { e.stopPropagation(); convAction(id, act.getAttribute('data-a')); return; }
        if (id !== S.cur) openSession(id);
      });
    });
    host.querySelectorAll('.uai-conv-main').forEach(m => m.addEventListener('dblclick', (e) => convAction(m.parentElement.getAttribute('data-id'), 'rename')));
  }

  async function convAction(id, action) {
    const s = S.sessions.find(x => x.id === id);
    if (!s) return;
    if (action === 'star') {
      try { await api('/sessions/' + id, 'PATCH', { starred: !s.starred }); await reloadSessions(); } catch (e) { notify(e.message, 'error'); }
    } else if (action === 'rename') {
      modal({
        title: 'Preimenuj konverzaciju', icon: 'pencil', okLabel: 'Sačuvaj',
        body: `<div class="form-group"><div class="modal-input-wrap"><input class="glass-input" id="uai-rename" maxlength="80" value="${esc(s.title)}"></div></div>`,
        onOk: async (el) => { await api('/sessions/' + id, 'PATCH', { title: el.querySelector('#uai-rename').value }); await reloadSessions(); if (id === S.cur) renderHead(); }
      });
    } else if (action === 'delete') {
      if (!(await confirmBox('Obriši konverzaciju', 'Konverzacija se odmah i trajno briše.', 'Obriši'))) return;
      try {
        await api('/sessions/' + id, 'DELETE');
        if (id === S.cur) { S.pending = []; S.cur = null; S.curMeta = null; S.messages = []; renderAttachments(); }
        await reloadSessions();
        if (!S.cur) { if (S.sessions[0]) openSession(S.sessions[0].id); else { renderHead(); renderMessages(); } }
      } catch (e) { notify(e.message, 'error'); }
    }
  }

  function renderHead() {
    const head = $('uai-head');
    const m = S.curMeta;
    if (!m) { head.innerHTML = '<h4>Uni AI</h4>'; return; }
    const sess = S.sessions.find(x => x.id === S.cur);
    const pct = m.contextWindow ? Math.max(Math.round((m.contextTokens / m.contextWindow) * 100), m.contextTokens ? 1 : 0) : 0;
    head.innerHTML = `
      <div style="min-width:0;"><h4>${esc((sess && sess.title) || m.title || 'Nova konverzacija')}</h4>
        <div class="uai-head-sub">${sess && sess.direct ? 'Direktan razgovor sa agentom oblasti' : 'Uni AI koordinator'}</div></div>
      <div class="uai-ctx" title="Popunjenost konteksta razgovora"><div class="uai-meter-label"><span>Kontekst</span><span>${fmtK(m.contextTokens)} / ${fmtK(m.contextWindow)}</span></div>
        <div class="uai-meter ${pct >= 85 ? 'err' : pct >= 60 ? 'warn' : ''}"><span style="width:${Math.min(pct, 100)}%"></span></div></div>`;
  }

  /* ==========================================================================
     PORUKE
     ========================================================================== */
  const SUGGESTIONS = ['Koliko laptopova ima u evidenciji?', 'Koje statuse opreme imamo i koliko stavki je u svakom?', 'Pokaži neispravne switcheve i gde se nalaze.', 'Koliko štampača ima po lokacijama?'];

  const ATT_ICON = { image: 'image', pdf: 'file-text', text: 'file-text' };
  const fmtSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

  /** Prilog u poruci: sličica (slika, dok traje 24 h) ili oznaka sa nazivom */
  function attHtml(a) {
    if (a.kind === 'image' && a.available) {
      return `<a class="uai-att-thumb-link" href="${API}/attachments/${esc(a.id)}" target="_blank" rel="noopener" title="${esc(a.name)}"><img class="uai-att-thumb" src="${API}/attachments/${esc(a.id)}" alt="${esc(a.name)}" onerror="this.parentNode.style.display='none'"></a>`;
    }
    return `<span class="uai-att-chip static" title="${a.available === false ? 'Prilog je istekao (čuva se 24 h)' : ''}"><i data-lucide="${ATT_ICON[a.kind] || 'paperclip'}"></i>${esc(a.name)} <span class="uai-att-size">${fmtSize(a.size)}${a.available === false ? ' · istekao' : ''}</span></span>`;
  }

  /** Excel ili PDF koji je agent napravio: dugme za preuzimanje (fajl se čuva 7 dana) */
  function fileHtml(f) {
    const few = n => n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14);
    const one = n => n % 10 === 1 && n % 100 !== 11;
    const isPdf = f.kind === 'pdf';
    const icon = isPdf ? 'file-text' : 'file-spreadsheet';
    const count = isPdf
      ? (f.pages ? `${f.pages} ${one(f.pages) ? 'strana' : few(f.pages) ? 'strane' : 'strana'} · ` : '')
      : (f.rows ? `${f.rows} ${one(f.rows) ? 'red' : few(f.rows) ? 'reda' : 'redova'} · ` : '');
    const info = `${count}${fmtSize(f.size)}`;
    if (f.available === false) return `<span class="uai-file off" title="Fajl se čuva 7 dana; zatražite ga ponovo"><i data-lucide="${icon}"></i><span class="uai-file-name">${esc(f.name)}</span><span class="uai-file-info">istekao</span></span>`;
    return `<a class="uai-file${isPdf ? ' pdf' : ''}" href="${API}/attachments/${esc(f.id)}" download="${esc(f.name)}" title="Preuzmi ${isPdf ? 'PDF' : 'Excel'}"><i data-lucide="${icon}"></i><span class="uai-file-name">${esc(f.name)}</span><span class="uai-file-info">${info}</span><i data-lucide="download" class="uai-file-dl"></i></a>`;
  }

  function msgHtml(m) {
    if (m.role === 'system') return `<div class="uai-rules-note">${esc(m.text)}</div>`;
    if (m.role === 'user') {
      const atts = (m.meta && m.meta.attachments) || [];
      return `<div class="uai-msg user"><div class="uai-bubble">${atts.length ? `<div class="uai-att-list">${atts.map(attHtml).join('')}</div>` : ''}${esc(applyNames(m.text))}</div></div>`;
    }
    const props = (m.meta && m.meta.proposals) || [];
    const fb = m.feedback;
    return `
      <div class="uai-msg assistant" data-mid="${m.id}">
        <div class="uai-bubble ${m.meta && m.meta.incomplete ? 'err' : ''}">${renderRich(m.text)}</div>
        ${m.meta && m.meta.files && m.meta.files.length ? `<div class="uai-files">${m.meta.files.map(fileHtml).join('')}</div>` : ''}
        <div class="uai-meta">
          ${m.meta && m.meta.sections ? `<span class="uai-from">Odgovorio: ${esc(m.meta.sections.join(', '))}</span>` : ''}
          <button class="uai-ico ${fb && fb.rating === 'up' ? 'on' : ''}" data-fb="up" title="Dobar odgovor"><i data-lucide="thumbs-up"></i></button>
          <button class="uai-ico ${fb && fb.rating === 'down' ? 'on' : ''}" data-fb="down" title="Loš odgovor"><i data-lucide="thumbs-down"></i></button>
          <button class="uai-ico ${fb && fb.shared ? 'on' : ''}" data-fb="fix" title="Ispravi odgovor ili podeli primer radi unapređenja"><i data-lucide="message-square-plus"></i></button>
        </div>
        ${props.map((p, i) => `
          <div class="uai-proposal ${p.status ? 'done' : ''}" data-idx="${i}">
            <i data-lucide="brain" style="width:16px;height:16px;"></i>
            <span class="uai-proposal-text">${esc(applyNames(p.text))} <span class="aia-dim" style="color:var(--text-dim);">(${p.level === 'personal' ? 'lično' : p.level === 'section' ? 'oblast: ' + esc(p.scopeName) : 'ovaj razgovor'})</span></span>
            ${p.status ? `<span>${p.status === 'saved' ? 'Zapamćeno' : 'Odbačeno'}</span>` : `<button class="btn-yellow-solid-sm" data-pr="accept">Zapamti</button><button class="btn-dark-outline-sm" data-pr="dismiss">Ne</button>`}
          </div>`).join('')}
      </div>`;
  }

  function renderMessages() {
    const host = $('uai-messages');
    if (!S.cur || !S.messages.length) {
      const hasSections = S.boot && S.boot.sections.length;
      host.innerHTML = `
        <div class="uai-welcome">
          <div class="uai-welcome-icon"><i data-lucide="sparkles"></i></div>
          <h5>Dobrodošli u Uni AI</h5>
          <p>${hasSections ? 'Pitajte o podacima platforme na koje imate pravo (npr. evidencija opreme). AI samo čita podatke i ne menja ništa.' : 'Za vašu rolu još nema dostupnih oblasti. Obratite se administratoru.'}</p>
          ${hasSections ? `<div class="uai-suggest">${SUGGESTIONS.map(s => `<span class="uai-chip" data-sug="${esc(s)}">${esc(s)}</span>`).join('')}</div>` : ''}
        </div>`;
      host.querySelectorAll('[data-sug]').forEach(c => c.addEventListener('click', () => { $('uai-input').value = c.getAttribute('data-sug'); send(); }));
    } else {
      host.innerHTML = S.messages.map(msgHtml).join('');
    }
    icons();
    wireMessageButtons();
    host.scrollTop = host.scrollHeight;
  }

  function wireMessageButtons() {
    const host = $('uai-messages');
    host.querySelectorAll('.uai-msg.assistant').forEach(el => {
      const mid = Number(el.getAttribute('data-mid'));
      el.querySelectorAll('[data-fb]').forEach(b => b.addEventListener('click', () => feedback(mid, b.getAttribute('data-fb'))));
      el.querySelectorAll('[data-pr]').forEach(b => b.addEventListener('click', async () => {
        const idx = Number(b.closest('.uai-proposal').getAttribute('data-idx'));
        try {
          await api(`/sessions/${S.cur}/messages/${mid}/proposal/${idx}`, 'POST', { action: b.getAttribute('data-pr') });
          notify(b.getAttribute('data-pr') === 'accept' ? 'Zapamćeno.' : 'Predlog je odbačen.', 'success');
          const m = S.messages.find(x => x.id === mid);
          if (m && m.meta.proposals[idx]) m.meta.proposals[idx].status = b.getAttribute('data-pr') === 'accept' ? 'saved' : 'dismissed';
          renderMessages();
        } catch (e) { notify(e.message, 'error'); }
      }));
    });
  }

  async function feedback(mid, kind) {
    const m = S.messages.find(x => x.id === mid);
    if (!m) return;
    if (kind === 'up' || kind === 'down') {
      try {
        await api(`/sessions/${S.cur}/feedback`, 'POST', { messageId: mid, rating: kind });
        m.feedback = { ...(m.feedback || {}), rating: kind };
        renderMessages();
        notify('Hvala na oceni.', 'success');
      } catch (e) { notify(e.message, 'error'); }
      return;
    }
    modal({
      title: 'Ispravi odgovor', subtitle: 'Šta nije u redu i kako treba da glasi', icon: 'message-square-plus', wide: true,
      body: `
        <div class="form-group"><label>Ocena</label>
          <select class="glass-select" id="uai-fb-rating"><option value="">Bez ocene</option><option value="up"${m.feedback && m.feedback.rating === 'up' ? ' selected' : ''}>Dobar odgovor</option><option value="down"${m.feedback && m.feedback.rating === 'down' ? ' selected' : ''}>Loš odgovor</option></select></div>
        <div class="form-group" style="margin-top:12px;"><label>Šta nije u redu (opciono)</label><input class="glass-input" id="uai-fb-reason" maxlength="500"></div>
        <div class="form-group" style="margin-top:12px;"><label>Ispravan odgovor (opciono)</label><textarea class="glass-textarea" id="uai-fb-corr" rows="4" maxlength="1500"></textarea></div>
        <label style="display:flex;gap:8px;align-items:flex-start;margin-top:12px;font-size:.84rem;color:#e2e8f0;cursor:pointer;">
          <input type="checkbox" id="uai-fb-share" ${m.feedback && m.feedback.shared ? 'checked' : ''} style="accent-color:var(--yellow-primary);margin-top:3px;">
          <span>Podeli ovaj primer radi unapređenja (pitanje i odgovor, bez imena i matičnih brojeva, vide samo agenti za unapređenje i administrator)</span></label>`,
      okLabel: 'Pošalji',
      onOk: async (el) => {
        await api(`/sessions/${S.cur}/feedback`, 'POST', {
          messageId: mid, rating: el.querySelector('#uai-fb-rating').value, reason: el.querySelector('#uai-fb-reason').value,
          correction: el.querySelector('#uai-fb-corr').value, shared: el.querySelector('#uai-fb-share').checked
        });
        m.feedback = { rating: el.querySelector('#uai-fb-rating').value, shared: el.querySelector('#uai-fb-share').checked };
        renderMessages();
        notify('Hvala, povratna informacija je sačuvana.', 'success');
      }
    });
  }

  /* ==========================================================================
     RAZGOVORI
     ========================================================================== */
  async function reloadSessions() {
    const r = await api('/sessions');
    S.sessions = r.sessions;
    renderList();
  }

  async function newConversation() {
    if (S.running) return;
    const sel = $('uai-target');
    try {
      const r = await api('/sessions', 'POST', { sectionId: sel && sel.value ? Number(sel.value) : undefined });
      await reloadSessions();
      await openSession(r.id);
      $('uai-input').focus();
    } catch (e) { notify(e.message, 'error'); }
  }

  async function openSession(id) {
    if (S.running) return;
    try {
      const r = await api(`/sessions/${id}/messages`);
      if (S.cur !== id) discardPending();
      S.cur = id;
      S.curMeta = r.session;
      S.messages = r.messages;
      S.names = r.names || {};
      renderList();
      renderHead();
      renderMessages();
      renderAttachments();
    } catch (e) { notify(e.message, 'error'); }
  }

  /* ==========================================================================
     SLANJE PORUKE (tok događaja)
     ========================================================================== */
  function setRunning(on) {
    S.running = on;
    $('uai-send').style.display = on ? 'none' : '';
    $('uai-stop').style.display = on ? '' : 'none';
    $('uai-input').disabled = on;
    $('uai-new').disabled = on;
    $('uai-clip').disabled = on;
  }

  function stop() {
    if (S.cur) api(`/sessions/${S.cur}/stop`, 'POST').catch(() => {});
    if (S.controller) S.controller.abort();
  }

  function paintStream() {
    if (!S.stream) return;
    const st = S.stream;
    st.bubble.innerHTML = st.text ? renderRich(st.text) : '';
    st.bubble.style.display = st.text ? '' : 'none';
    st.status.style.display = st.statusText ? '' : 'none';
    st.status.querySelector('span.uai-status-text').textContent = st.statusText || '';
    const host = $('uai-messages');
    host.scrollTop = host.scrollHeight;
  }

  /** Novi razgovor se otvara čim je potreban (prvo slanje poruke ili prvi prilog) */
  async function ensureSession() {
    if (S.cur) return true;
    try {
      const sel = $('uai-target');
      const r = await api('/sessions', 'POST', { sectionId: sel && sel.value ? Number(sel.value) : undefined });
      await reloadSessions();
      S.cur = r.id; S.curMeta = { title: '', contextTokens: 0, contextWindow: 0 }; S.messages = []; S.names = {};
      renderList();
      return true;
    } catch (e) { notify(e.message, 'error'); return false; }
  }

  /* ==========================================================================
     PRILOZI
     ========================================================================== */
  /** Da li prilozi važe za izabranog sagovornika (opšti razgovor ili agent sekcije) */
  function attachmentsAllowed() {
    const att = S.boot && S.boot.attachments;
    if (!att) return false;
    let sectionId = null;
    if (S.cur) {
      const s = S.sessions.find(x => x.id === S.cur);
      if (s && s.direct) { const sec = S.boot.sections.find(x => x.agentId === s.agentId); sectionId = sec ? sec.id : -1; }
    } else {
      const sel = $('uai-target');
      if (sel && sel.value) sectionId = Number(sel.value);
    }
    if (sectionId !== null) return att.sectionIds.includes(sectionId);
    return !!att.masterEnabled;
  }

  function renderAttachments() {
    const clip = $('uai-clip');
    if (!clip) return;
    const allowed = attachmentsAllowed();
    clip.style.display = allowed ? '' : 'none';
    if (!allowed && S.pending.length) discardPending();
    const row = $('uai-att-row');
    row.style.display = S.pending.length ? '' : 'none';
    row.innerHTML = S.pending.map(a => `<span class="uai-att-chip" data-id="${esc(a.id)}"><i data-lucide="${ATT_ICON[a.kind] || 'paperclip'}"></i>${esc(a.name)} <span class="uai-att-size">${fmtSize(a.size)}</span><button class="uai-att-x" data-rm="${esc(a.id)}" title="Ukloni prilog"><i data-lucide="x"></i></button></span>`).join('');
    row.querySelectorAll('[data-rm]').forEach(b => b.addEventListener('click', () => removePending(b.getAttribute('data-rm'))));
    const needConfirm = S.pending.some(a => a.kind !== 'text');
    $('uai-att-confirm').style.display = needConfirm ? '' : 'none';
    if (!needConfirm) $('uai-att-ok').checked = false;
    icons();
  }

  function removePending(id) {
    S.pending = S.pending.filter(a => a.id !== id);
    fetch(`${API}/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    renderAttachments();
  }

  /** Neposlati prilozi se odbacuju kad se promeni razgovor ili sagovornik */
  function discardPending() {
    for (const a of S.pending) fetch(`${API}/attachments/${encodeURIComponent(a.id)}`, { method: 'DELETE' }).catch(() => {});
    S.pending = [];
    if ($('uai-att-row')) renderAttachments();
  }

  async function addFiles(files) {
    if (S.running) return;
    if (!attachmentsAllowed()) { notify('Prilozi nisu uključeni za ovaj razgovor.', 'error'); return; }
    const max = S.boot.attachments.limits.maxPerMessage;
    for (const f of [...files]) {
      if (S.pending.length >= max) { notify(`Najviše ${max} priloga uz jednu poruku.`, 'error'); break; }
      if (!(await ensureSession())) return;
      try {
        const res = await fetch(`${API}/sessions/${S.cur}/attachments?filename=${encodeURIComponent(f.name || 'prilog')}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.error || `HTTP ${res.status}`);
        S.pending.push(data.attachment);
      } catch (e) { notify(`${f.name || 'Prilog'}: ${e.message}`, 'error'); }
      renderAttachments();
    }
  }

  async function send() {
    if (S.running) return;
    const input = $('uai-input');
    const text = input.value.trim();
    if (!text && !S.pending.length) return;
    const atts = S.pending.slice();
    const needConfirm = atts.some(a => a.kind !== 'text');
    if (needConfirm && !$('uai-att-ok').checked) { notify('Potvrdite da se prilog šalje spoljnom AI provajderu.', 'error'); return; }
    if (!(await ensureSession())) return;
    input.value = '';
    input.style.height = 'auto';
    $('uai-count').textContent = '0 / 4000';
    S.pending = [];
    S.messages.push({ id: 0, role: 'user', text: text || 'Pogledaj prilog.', meta: atts.length ? { attachments: atts.map(a => ({ ...a, available: true })) } : {} });
    renderAttachments();
    renderMessages();

    // mesto za odgovor koji nastaje
    const host = $('uai-messages');
    const wrap = document.createElement('div');
    wrap.className = 'uai-msg assistant';
    wrap.innerHTML = '<div class="uai-bubble" style="display:none;"></div><div class="uai-status"><span class="uai-dots"><span></span><span></span><span></span></span><span class="uai-status-text">Razmišljam...</span></div>';
    host.appendChild(wrap);
    S.stream = { bubble: wrap.querySelector('.uai-bubble'), status: wrap.querySelector('.uai-status'), text: '', statusText: 'Razmišljam...', wrap, failed: false };
    host.scrollTop = host.scrollHeight;

    setRunning(true);
    S.controller = new AbortController();
    let raf = 0;
    const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paintStream(); }); };
    let doneEv = null;

    try {
      const res = await fetch(`${API}/sessions/${S.cur}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, attachments: atts.map(a => a.id), confirmAttachments: needConfirm }), signal: S.controller.signal
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = chunk.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue;
          let ev; try { ev = JSON.parse(line.slice(6)); } catch (e) { continue; }
          const st = S.stream;
          if (ev.type === 'delta') { st.text += ev.text; st.statusText = ''; schedule(); }
          else if (ev.type === 'reset') { st.text = ''; schedule(); }
          else if (ev.type === 'status') { st.statusText = ev.text; schedule(); }
          else if (ev.type === 'names') { Object.assign(S.names, ev.names); schedule(); }
          else if (ev.type === 'rules_updated') { const n = document.createElement('div'); n.className = 'uai-rules-note'; n.textContent = 'Pravila su ažurirana'; host.insertBefore(n, st.wrap); }
          else if (ev.type === 'error') { st.failed = true; st.text = ''; st.bubble.className = 'uai-bubble err'; st.bubble.style.display = ''; st.bubble.textContent = ev.message; st.statusText = ''; paintErr(ev.message); }
          else if (ev.type === 'done') { doneEv = ev; }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') paintErr(err.message || 'Veza sa serverom je prekinuta.');
    } finally {
      cancelAnimationFrame(raf);
      const failed = S.stream && S.stream.failed;
      S.stream = null;
      setRunning(false);
      if (doneEv) {
        S.boot.limitPct = doneEv.limitPct;
        renderLimit();
      } else { refreshLimit(); }
      // osveži iz baze: ID poruke, meta (predlozi memorije), ime razgovora, kontekst
      await reloadSessions();
      if (!failed || doneEv) await openSession(S.cur);
      $('uai-input').focus();
    }
  }

  function paintErr(msg) {
    const st = S.stream;
    if (!st) return;
    st.bubble.className = 'uai-bubble err';
    st.bubble.style.display = '';
    st.bubble.textContent = msg;
    st.status.style.display = 'none';
    st.failed = true;
  }

  async function refreshLimit() {
    try { const b = await api('/bootstrap'); S.boot.limitPct = b.limitPct; renderLimit(); } catch (e) { /* tiho */ }
  }

  /* ==========================================================================
     MOJA MEMORIJA
     ========================================================================== */
  async function openMemory() {
    let data;
    try { data = await api('/memory'); } catch (e) { notify(e.message, 'error'); return; }
    const draw = (d) => {
      const grp = (level, title, items) => `
        <div class="uai-mem-group"><h6>${title}<span>≈ ${d.usage[level]} / ${d.caps[level]} tokena</span></h6>
          ${items.length ? items.map(i => `<div class="uai-mem-item"><div class="uai-mem-text">${esc(i.content)}${i.scopeName ? `<div class="uai-mem-src">${esc(i.scopeName)}</div>` : ''}</div><span class="uai-mem-src">${esc(i.source === 'agent' ? 'AI' : i.source === 'file' ? 'fajl' : 'ručno')}</span>
            <button class="uai-ico" data-mdel="${i.id}" title="Obriši"><i data-lucide="trash-2"></i></button></div>`).join('') : '<div class="uai-empty" style="padding:6px;">Prazno</div>'}
        </div>`;
      return `
        <div style="font-size:.78rem;color:var(--text-muted);margin-bottom:12px;">Memorija je najnižeg prioriteta: pravila platforme uvek pobeđuju. Agent samo predlaže, upis je tek posle vaše potvrde. Administrator vidi samo broj stavki i veličinu, ne sadržaj.</div>
        ${grp('personal', 'Lično (cela Uni AI)', d.items.filter(i => i.level === 'personal'))}
        ${grp('section', 'Po oblastima', d.items.filter(i => i.level === 'section'))}
        ${grp('session', 'Konverzacije', d.items.filter(i => i.level === 'session'))}
        <div class="uai-mem-group"><h6>Dodaj stavku</h6>
          <div class="uai-mem-add">
            <select class="glass-select" id="uai-mem-level" style="max-width:190px;"><option value="personal">Lično</option>${d.sections.map(s => `<option value="section:${s.id}">Oblast: ${esc(s.name)}</option>`).join('')}${S.cur ? '<option value="session">Ovaj razgovor</option>' : ''}</select>
            <input class="glass-input" id="uai-mem-text" maxlength="1500" placeholder="npr. Odgovaraj kratko i bez tabela">
            <button class="btn-yellow-solid-sm" id="uai-mem-add"><i data-lucide="plus"></i><span>Dodaj</span></button>
          </div>
          <div style="margin-top:8px;"><label class="btn-dark-outline-sm" style="cursor:pointer;display:inline-flex;"><i data-lucide="upload-cloud"></i><span>Učitaj fajl (.md, .txt)</span><input type="file" id="uai-mem-file" accept=".md,.txt" style="display:none;"></label></div>
        </div>`;
    };
    const ctl = modal({ title: 'Moja memorija', subtitle: 'Šta Uni AI pamti o vama', icon: 'brain', wide: true, body: draw(data), cancelLabel: 'Zatvori' });
    const rewire = async (refetch) => {
      if (refetch) { try { data = await api('/memory'); } catch (e) { notify(e.message, 'error'); return; } }
      const body = ctl.el.querySelector('.modal-body-content');
      body.innerHTML = draw(data);
      icons();
      body.querySelectorAll('[data-mdel]').forEach(b => b.addEventListener('click', async () => {
        try { await api('/memory/' + b.getAttribute('data-mdel'), 'DELETE'); await rewire(true); } catch (e) { notify(e.message, 'error'); }
      }));
      const levelBody = () => {
        const v = body.querySelector('#uai-mem-level').value;
        return v.startsWith('section:') ? { level: 'section', scopeId: v.split(':')[1] } : v === 'session' ? { level: 'session', scopeId: S.cur } : { level: 'personal' };
      };
      body.querySelector('#uai-mem-add').addEventListener('click', async () => {
        const text = body.querySelector('#uai-mem-text').value.trim();
        if (!text) return;
        try { await api('/memory', 'POST', { ...levelBody(), content: text }); await rewire(true); } catch (e) { notify(e.message, 'error'); }
      });
      body.querySelector('#uai-mem-file').addEventListener('change', async (e) => {
        const f = e.target.files[0];
        if (!f) return;
        try { await api('/memory/file', 'POST', { ...levelBody(), name: f.name, text: await f.text() }); notify('Fajl je dodat u memoriju.', 'success'); await rewire(true); } catch (err) { notify(err.message, 'error'); }
      });
    };
    rewire(false);
  }

  /* ==========================================================================
     POKRETANJE
     ========================================================================== */
  async function onTabActivated() {
    const layout = $('uai-layout');
    if (!layout) return;
    if (!S.init) {
      S.init = true;
      buildLayout();
      try {
        S.boot = await api('/bootstrap');
      } catch (e) { layout.innerHTML = `<div class="uai-empty" style="margin:auto;">Uni AI nije dostupan: ${esc(e.message)}</div>`; S.init = false; return; }
      S.sessions = S.boot.sessions;
      renderTargets();
      renderLimit();
      renderList();
      renderHead();
      renderAttachments();
      if (S.sessions[0]) await openSession(S.sessions[0].id); else renderMessages();
    } else if (!S.running) {
      try {
        const b = await api('/bootstrap');
        S.boot = b; S.sessions = b.sessions;
        renderTargets(); renderLimit(); renderList(); renderAttachments();
      } catch (e) { /* tiho */ }
    }
  }

  window.UniAi = { onTabActivated };
})();
