/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - AI ADMINISTRACIJA: zajednički deo (samo Super admin)
 * Pomoćne funkcije, pilule, prozori, uređivač pravila (nacrt → probni upit →
 * objavi → povratak), kartica agenta i tabela budžeta. Koriste ga stranice
 * AI agent menadžment, AI sekcije i AI logovi (window.AIA).
 * ==========================================================================
 */
(function () {
  'use strict';

  const API = '/api/ai-admin';

  /* ==========================================================================
     POMOĆNE FUNKCIJE
     ========================================================================== */
  const $ = (id) => document.getElementById(id);

  function esc(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  function notify(msg, type) {
    if (typeof window.showToast === 'function') window.showToast(msg, type || 'info');
  }

  function icons() {
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
  }

  async function api(path, method, body) {
    const res = await fetch(API + path, {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* nije JSON */ }
    if (!res.ok || (data && data.success === false)) {
      throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    }
    return data || {};
  }

  /** Poziv sa porukom o grešci umesto izuzetka */
  async function tryApi(path, method, body) {
    try { return await api(path, method, body); } catch (err) { notify(err.message, 'error'); return null; }
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString('sr-RS', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return iso; }
  }

  function fmtUsd(n) {
    n = Number(n) || 0;
    if (n < 0) return '-' + fmtUsd(-n);
    if (n === 0) return '$0';
    if (Math.abs(n) < 0.01) return '$' + n.toFixed(5).replace(/0+$/, '').replace(/\.$/, '');
    return '$' + n.toFixed(n < 10 ? 3 : 2);
  }

  /** Iznos limita: uvek sa dve decimale (0,50 $), za razliku od cene poziva koja može biti delić centa */
  function fmtLimit(n) {
    return '$' + (Number(n) || 0).toFixed(2);
  }

  function fmtNum(n) {
    return (Number(n) || 0).toLocaleString('sr-RS');
  }

  function fmtMs(ms) {
    ms = Number(ms) || 0;
    return ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : ms + ' ms';
  }

  function badge(text, kind, icon) {
    return `<span class="aia-badge ${kind || ''}">${icon ? `<i data-lucide="${icon}"></i>` : ''}${esc(text)}</span>`;
  }

  const RUN_STATUS = {
    ok: ['Uspešno', 'ok'], partial: ['Delimično', 'warn'], error: ['Greška', 'err'], timeout: ['Rok istekao', 'err'],
    refused: ['Odbijeno', 'warn'], stopped: ['Prekinuto', ''], budget_blocked: ['Budžet', 'warn']
  };
  function statusBadge(status) {
    const s = RUN_STATUS[status] || [status, ''];
    return badge(s[0], s[1]);
  }

  /** Opcije <select> iz niza [{value,label}] */
  function options(list, selected) {
    return list.map(o => `<option value="${esc(o.value)}"${String(o.value) === String(selected) ? ' selected' : ''}>${esc(o.label)}</option>`).join('');
  }

  /* ==========================================================================
     PODACI KOJE DELE SVE STRANICE (provajderi, modeli, agenti, katalog)
     ========================================================================== */
  const D = { providers: [], models: [], agents: [], catalog: [], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] };

  async function loadOverview() {
    const data = await api('/overview');
    D.providers = data.providers || [];
    D.models = data.models || [];
    D.agents = data.agents || [];
    D.catalog = data.catalog || [];
    if (data.efforts) D.efforts = data.efforts;
    return D;
  }

  const EFFORT_LABEL = { low: 'Nizak', medium: 'Srednji', high: 'Visok', xhigh: 'Vrlo visok', max: 'Najviši' };
  const effortOptions = (sel) => options(D.efforts.map(e => ({ value: e, label: `${EFFORT_LABEL[e] || e} (${e})` })), sel);
  const modelOptions = (sel, onlyActive = true, allowEmpty = false) => {
    const list = D.models.filter(m => !onlyActive || m.status === 'aktivan' || String(m.id) === String(sel));
    const items = list.map(m => ({ value: m.id, label: `${m.display_name} · ${m.provider_name}${m.status === 'zastareo' ? ' (zastareo)' : ''}` }));
    if (allowEmpty) items.unshift({ value: '', label: '— bez modela —' });
    return options(items, sel);
  };

  /* ==========================================================================
     PILULE (podstranice jedne stranice)
     ========================================================================== */
  /**
   * Crta pilule i prazne podstranice u host. items: [{id, icon, label}]. render(id, paneEl) se poziva
   * pri svakom otvaranju podstranice (osvežava podatke). Vraća { show(id), pane(id), current() }.
   */
  function tabs(host, items, render, initial) {
    host.innerHTML = `
      <div class="eq-category-pills-bar" style="margin-top: 14px; margin-bottom: 4px;">
        ${items.map(it => `<button type="button" class="eq-pill-btn" data-aia-tab="${esc(it.id)}"><i data-lucide="${esc(it.icon)}"></i><span>${esc(it.label)}</span></button>`).join('')}
      </div>
      ${items.map(it => `<div class="aia-pane" data-aia-pane="${esc(it.id)}"></div>`).join('')}`;
    let current = null;
    const api_ = {
      current: () => current,
      pane: (id) => host.querySelector(`[data-aia-pane="${id}"]`),
      show(id) {
        current = id;
        host.querySelectorAll('[data-aia-tab]').forEach(b => b.classList.toggle('active', b.getAttribute('data-aia-tab') === id));
        host.querySelectorAll('[data-aia-pane]').forEach(p => p.classList.toggle('active', p.getAttribute('data-aia-pane') === id));
        try { sessionStorage.setItem('aia_tab_' + host.id, id); } catch (e) { /* bez memorisanja */ }
        render(id, api_.pane(id));
      }
    };
    host.querySelector('.eq-category-pills-bar').addEventListener('click', (e) => {
      const b = e.target.closest('[data-aia-tab]');
      if (b) api_.show(b.getAttribute('data-aia-tab'));
    });
    let start = initial || items[0].id;
    try {
      const saved = sessionStorage.getItem('aia_tab_' + host.id);
      if (saved && items.some(i => i.id === saved)) start = saved;
    } catch (e) { /* bez memorisanja */ }
    api_.show(start);
    icons();
    return api_;
  }

  /* ==========================================================================
     PROZORI
     ========================================================================== */
  /**
   * Prozor u izgledu platforme. opts: { title, subtitle, icon, body (HTML), okLabel, okIcon, cancelLabel,
   * wide, hideOk, onOk(el) -> false zadržava prozor, onOpen(el) }.
   * Zatvaranje X-om / dugmetom / ESC radi opšti sistem platforme; element se posle uklanja.
   */
  function modal(opts) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.style.display = 'none';
    el.innerHTML = `
      <div class="modal-window modal-glass eq-modal-window" style="max-width: ${opts.wide ? '980px' : '560px'}; width: 95vw;">
        <div class="modal-header">
          <div class="modal-title-wrap">
            <div class="modal-icon-circle" style="background: rgba(255, 184, 0, 0.15); color: var(--yellow-primary);"><i data-lucide="${esc(opts.icon || 'cpu')}"></i></div>
            <div>
              <h3 class="modal-title">${esc(opts.title || '')}</h3>
              ${opts.subtitle ? `<p class="modal-subtitle">${esc(opts.subtitle)}</p>` : ''}
            </div>
          </div>
          <button class="modal-close-icon" type="button" title="Zatvori"><i data-lucide="x"></i></button>
        </div>
        <div class="modal-body-content" style="padding: 18px 24px; max-height: 70vh; overflow-y: auto;">${opts.body || ''}</div>
        <div class="modal-bottom-actions" style="justify-content: flex-end; padding: 14px 24px; border-top: 1px solid rgba(255, 255, 255, 0.08); background: rgba(0, 0, 0, 0.2); gap: 10px;">
          <button type="button" class="btn-dark-outline-sm btn-modal-cancel"><span>${esc(opts.cancelLabel || 'Zatvori')}</span></button>
          ${opts.hideOk ? '' : `<button type="button" class="btn-yellow-solid-sm" data-aia-ok><i data-lucide="${esc(opts.okIcon || 'check')}"></i><span>${esc(opts.okLabel || 'Sačuvaj')}</span></button>`}
        </div>
      </div>`;
    document.body.appendChild(el);

    const obs = new MutationObserver(() => {
      if (el.style.display === 'none') { obs.disconnect(); setTimeout(() => el.remove(), 0); }
    });
    obs.observe(el, { attributes: true, attributeFilter: ['style'] });

    const ctl = {
      el,
      close() { if (typeof window.closeModal === 'function') window.closeModal(el); else { el.style.display = 'none'; } },
      q(sel) { return el.querySelector(sel); }
    };
    const ok = el.querySelector('[data-aia-ok]');
    if (ok && opts.onOk) {
      ok.addEventListener('click', async () => {
        if (ok.disabled) return;
        ok.disabled = true;
        try {
          const keep = await opts.onOk(el, ctl);
          if (keep !== false) ctl.close();
        } catch (err) {
          notify(err.message || String(err), 'error');
        } finally {
          ok.disabled = false;
        }
      });
    }
    el.style.display = 'flex';
    icons();
    if (opts.onOpen) opts.onOpen(el, ctl);
    return ctl;
  }

  function confirmBox({ title, text, okLabel, okIcon }) {
    return new Promise((resolve) => {
      let answered = false;
      const ctl = modal({
        title: title || 'Potvrda', subtitle: text || '', icon: 'alert-triangle', body: '', okLabel: okLabel || 'Potvrdi', okIcon: okIcon || 'check', cancelLabel: 'Otkaži',
        onOk: () => { answered = true; resolve(true); }
      });
      ctl.el.querySelector('.modal-body-content').style.display = 'none';
      const obs = new MutationObserver(() => {
        if (ctl.el.style.display === 'none') { obs.disconnect(); if (!answered) resolve(false); }
      });
      obs.observe(ctl.el, { attributes: true, attributeFilter: ['style'] });
    });
  }

  /* ==========================================================================
     UREĐIVAČ PRAVILA: nacrt → probni upit → objavi → povratak na verziju
     ========================================================================== */
  const LEVEL_NAME = { global: 'Globalna pravila', master: 'Pravila master agenta', section: 'Pravila sekcije', agent: 'Pravila agenta' };
  const VER_STATUS = { nacrt: ['Nacrt', 'info'], objavljeno: ['Objavljeno', 'ok'], arhivirano: ['Arhivirano', ''] };

  /**
   * opts: { level, scopeId, agentId (agent za probni upit), defaultTitle }
   * Pravila važe odmah posle objave i za već otvorene razgovore (provera verzija pri svakom pozivu).
   */
  function ruleEditor(host, opts) {
    const S = { list: [], current: null, data: null, dirty: false, busy: false };

    async function load(selectId) {
      host.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
      const q = `?level=${encodeURIComponent(opts.level)}&scopeId=${opts.scopeId || 0}`;
      const r = await tryApi('/instructions' + q);
      if (!r) { host.innerHTML = '<div class="aia-empty">Pravila nisu učitana.</div>'; return; }
      S.list = r.instructions || [];
      S.current = S.list.find(i => i.id === selectId)?.id ?? S.list[0]?.id ?? null;
      if (S.current) {
        const d = await tryApi('/instructions/' + S.current);
        S.data = d ? d.instruction : null;
      } else S.data = null;
      S.dirty = false;
      render();
    }

    function newRuleModal() {
      modal({
        title: 'Novo pravilo', subtitle: LEVEL_NAME[opts.level], icon: 'file-plus',
        body: `
          <div class="aia-form">
            <div class="aia-field wide"><label>Naslov</label><input class="glass-input" id="aia-nr-title" maxlength="120" value="${esc(opts.defaultTitle || LEVEL_NAME[opts.level])}"></div>
            <div class="aia-field wide"><label>Sadržaj pravila</label><textarea class="glass-textarea aia-code" id="aia-nr-content" placeholder="Pravila se pišu na srpskom, kao uputstvo agentu..."></textarea></div>
          </div>
          <div class="aia-note"><i data-lucide="info"></i><span>Novo pravilo nastaje kao nacrt. Pre objave ga isprobajte probnim upitom.</span></div>`,
        okLabel: 'Napravi nacrt',
        onOk: async (el) => {
          const r = await api('/instructions', 'POST', {
            level: opts.level, scopeId: opts.scopeId || 0,
            title: el.querySelector('#aia-nr-title').value, content: el.querySelector('#aia-nr-content').value
          });
          notify('Nacrt je napravljen.', 'success');
          load(r.id);
        }
      });
    }

    function render() {
      if (!S.data) {
        host.innerHTML = `
          <div class="aia-empty">Još nema pravila na ovom nivou.<br><br>
            <button class="btn-yellow-solid-sm" data-r="new"><i data-lucide="plus-circle"></i><span>Napravi pravilo</span></button>
          </div>`;
        host.querySelector('[data-r="new"]').addEventListener('click', newRuleModal);
        icons();
        return;
      }
      const d = S.data;
      const draft = d.versions.find(v => v.status === 'nacrt');
      const published = d.versions.find(v => v.status === 'objavljeno');
      const shown = draft || published || d.versions[0];
      const multi = S.list.length > 1;

      host.innerHTML = `
        <div class="aia-toolbar" style="margin-top: 0;">
          ${multi ? `<select class="glass-select" data-r="pick">${options(S.list.map(i => ({ value: i.id, label: i.title })), d.id)}</select>` : ''}
          <div class="aia-spacer"></div>
          <button class="btn-dark-outline-sm" data-r="new"><i data-lucide="plus-circle"></i><span>Novo pravilo</span></button>
        </div>
        <div class="aia-rule-note" style="margin-top: 10px;">
          ${published ? badge(`Objavljena verzija ${published.version}`, 'ok', 'check-circle') : badge('Nije objavljeno', 'warn', 'alert-triangle')}
          ${draft ? badge(`Nacrt (verzija ${draft.version})`, 'info', 'pencil') : ''}
          <span data-r="dirty" class="aia-dim"></span>
          <span class="aia-dim" data-r="tokens"></span>
        </div>
        <div class="aia-field"><label>Naslov</label><input class="glass-input" data-r="title" maxlength="120" value="${esc(d.title)}"></div>
        <div class="aia-field" style="margin-top: 10px;"><label>Sadržaj ${draft ? '(nacrt)' : '(objavljena verzija; izmena pravi novi nacrt)'}</label>
          <textarea class="glass-textarea aia-code" data-r="content" spellcheck="false">${esc(shown ? shown.content : '')}</textarea></div>
        <div class="aia-toolbar">
          <button class="btn-dark-sm" data-r="save"><i data-lucide="save"></i><span>Sačuvaj nacrt</span></button>
          <button class="btn-dark-outline-sm" data-r="try"><i data-lucide="flask-conical"></i><span>Probni upit</span></button>
          <button class="btn-yellow-solid-sm" data-r="publish"><i data-lucide="check-circle"></i><span>Objavi</span></button>
          ${draft ? '<button class="btn-dark-outline-sm" data-r="discard"><i data-lucide="trash-2"></i><span>Odbaci nacrt</span></button>' : ''}
        </div>
        <div data-r="try-box"></div>
        <div class="aia-card">
          <div class="aia-card-head"><h6>Verzije</h6><span class="aia-card-sub">Izmena važi odmah i za otvorene razgovore; povratak pravi novu verziju sa starim sadržajem</span></div>
          <div class="inv-table-wrapper" style="margin-top: 0;"><table class="inv-camera-table">
            <thead><tr><th>VERZIJA</th><th>STATUS</th><th>AUTOR</th><th>VREME</th><th class="num">≈ TOKENA</th><th></th></tr></thead>
            <tbody>${d.versions.map(v => {
              const st = VER_STATUS[v.status] || [v.status, ''];
              return `<tr>
                <td>${v.version}</td><td>${badge(st[0], st[1])}</td><td class="aia-muted">${esc(v.created_by || '—')}</td>
                <td class="aia-muted aia-nowrap">${fmtTime(v.created_at)}</td><td class="num">${fmtNum(v.token_estimate)}</td>
                <td><div class="aia-actions-cell">
                  <button class="btn-inv-action" data-r="load" data-v="${v.version}" title="Učitaj u uređivač"><i data-lucide="eye"></i></button>
                  ${v.status === 'arhivirano' ? `<button class="btn-inv-action" data-r="rollback" data-v="${v.version}" title="Vrati ovu verziju (objavljuje se kao nova)"><i data-lucide="undo-2"></i></button>` : ''}
                </div></td></tr>`;
            }).join('')}</tbody></table></div>
        </div>`;
      icons();
      wire();
      updateMeta();
    }

    const q = (sel) => host.querySelector(`[data-r="${sel}"]`);

    function updateMeta() {
      const ta = q('content');
      if (!ta) return;
      q('tokens').textContent = `≈ ${fmtNum(Math.ceil(ta.value.length / 3))} tokena`;
      q('dirty').textContent = S.dirty ? 'Nesačuvane izmene' : '';
    }

    function wire() {
      const ta = q('content');
      ta.addEventListener('input', () => { S.dirty = true; updateMeta(); });
      q('title').addEventListener('input', () => { S.dirty = true; updateMeta(); });
      q('new').addEventListener('click', newRuleModal);
      const pick = q('pick');
      if (pick) pick.addEventListener('change', () => load(Number(pick.value)));
      q('save').addEventListener('click', () => saveDraft());
      q('try').addEventListener('click', () => tryBox());
      q('publish').addEventListener('click', () => publish());
      const discard = q('discard');
      if (discard) discard.addEventListener('click', async () => {
        if (!(await confirmBox({ title: 'Odbaci nacrt', text: 'Nacrt se trajno briše; objavljena verzija ostaje.', okLabel: 'Odbaci', okIcon: 'trash-2' }))) return;
        if (await tryApi(`/instructions/${S.data.id}/draft`, 'DELETE')) { notify('Nacrt je odbačen.', 'success'); load(S.data.id); }
      });
      host.querySelectorAll('[data-r="load"]').forEach(b => b.addEventListener('click', () => {
        const v = S.data.versions.find(x => String(x.version) === b.getAttribute('data-v'));
        if (v) { ta.value = v.content; S.dirty = true; updateMeta(); notify(`Učitana verzija ${v.version}; sačuvajte kao nacrt da bi važila.`, 'info'); }
      }));
      host.querySelectorAll('[data-r="rollback"]').forEach(b => b.addEventListener('click', async () => {
        const ver = b.getAttribute('data-v');
        if (!(await confirmBox({ title: `Vrati verziju ${ver}`, text: 'Sadržaj te verzije se odmah objavljuje kao nova verzija i važi za sve razgovore.', okLabel: 'Vrati i objavi', okIcon: 'undo-2' }))) return;
        if (await tryApi(`/instructions/${S.data.id}/rollback`, 'POST', { version: Number(ver) })) { notify('Povratak je objavljen.', 'success'); load(S.data.id); }
      }));
    }

    async function saveDraft(silent) {
      const r = await tryApi(`/instructions/${S.data.id}/draft`, 'PUT', { content: q('content').value, title: q('title').value });
      if (r && !silent) { notify(`Nacrt je sačuvan (verzija ${r.version}).`, 'success'); await load(S.data.id); }
      return r;
    }

    async function publish() {
      const text = q('content').value;
      const draft = S.data.versions.find(v => v.status === 'nacrt');
      const published = S.data.versions.find(v => v.status === 'objavljeno');
      if (!draft && published && published.content === text) { notify('Nema izmena za objavu.', 'info'); return; }
      if (!(await confirmBox({ title: 'Objavi pravilo', text: 'Nova verzija važi odmah i za već otvorene razgovore. Korisnici vide samo neutralnu oznaku „Pravila su ažurirana“.', okLabel: 'Objavi', okIcon: 'check-circle' }))) return;
      const saved = await saveDraft(true);
      if (!saved) return;
      if (await tryApi(`/instructions/${S.data.id}/publish`, 'POST', { version: saved.version })) { notify('Pravilo je objavljeno.', 'success'); load(S.data.id); }
    }

    function tryBox() {
      const box = q('try-box');
      if (!opts.agentId) { box.innerHTML = '<div class="aia-note"><i data-lucide="info"></i><span>Za ovaj nivo nema agenta za probni upit.</span></div>'; icons(); return; }
      if (box.innerHTML) { box.innerHTML = ''; return; }
      box.innerHTML = `
        <div class="aia-card">
          <div class="aia-card-head"><h6>Probni upit</h6><span class="aia-card-sub">Pravi poziv modelu (košta par desetinki centa); ne ulazi u lične limite korisnika</span></div>
          <div class="aia-field"><label>Pitanje</label><textarea class="glass-textarea" data-r="prompt" rows="2" maxlength="4000" placeholder="Npr. šta radiš i šta ne smeš?"></textarea></div>
          <div class="aia-toolbar">
            <label class="aia-check"><input type="checkbox" data-r="usedraft" checked> Koristi tekst iz uređivača (nacrt) umesto objavljene verzije</label>
            <div class="aia-spacer"></div>
            <button class="btn-yellow-solid-sm" data-r="run"><i data-lucide="play"></i><span>Pošalji</span></button>
          </div>
          <div data-r="result"></div>
        </div>`;
      icons();
      q('run').addEventListener('click', async () => {
        const prompt = q('prompt').value.trim();
        if (!prompt) { notify('Upišite pitanje.', 'error'); return; }
        const useDraft = q('usedraft').checked;
        const resBox = q('result');
        resBox.innerHTML = '<div class="aia-empty">Čekam odgovor...</div>';
        q('run').disabled = true;
        const r = await tryApi(`/agents/${opts.agentId}/try`, 'POST', {
          prompt, useDraft, instructionId: S.data.id, content: q('content').value
        });
        q('run').disabled = false;
        resBox.innerHTML = r ? renderTryResult(r.result) : '<div class="aia-answer err">Poziv nije uspeo.</div>';
        icons();
      });
    }

    load();
    return { reload: load };
  }

  function renderTryResult(r) {
    const body = r.text || r.userMessage || r.error || '(prazan odgovor)';
    return `
      <div class="aia-answer ${r.status === 'ok' ? '' : 'err'}">${esc(body)}</div>
      <div class="aia-answer-meta">
        ${statusBadge(r.status)} ${badge(r.model || '—', 'info')} ${badge(fmtUsd(r.costUsd), 'gold')} ${badge(fmtMs(r.durationMs), '')}
        ${badge(`${fmtNum(r.usage.inputTokens + r.usage.cacheWriteTokens + r.usage.cacheReadTokens)} ulaz / ${fmtNum(r.usage.outputTokens)} izlaz`, '')}
        ${(r.layers || []).map(l => badge(`${l.kind}${l.version !== null ? ' v' + l.version : ''} · ≈${fmtNum(l.tokens)}`, '')).join(' ')}
      </div>`;
  }

  /* ==========================================================================
     KARTICA AGENTA (model, trud, keš, pamćenje) + probni upit sa objavljenim pravilima
     ========================================================================== */
  function agentCard(host, agent, opts) {
    opts = opts || {};
    const a = agent;
    host.innerHTML = `
      <div class="aia-form">
        <div class="aia-field"><label>Naziv</label><input class="glass-input" data-f="name" maxlength="80" value="${esc(a.name)}"></div>
        <div class="aia-field"><label>Model</label><select class="glass-select" data-f="modelId">${modelOptions(a.model_id, true, true)}</select></div>
        <div class="aia-field"><label>Trud (dubina razmišljanja)</label><select class="glass-select" data-f="effort">${effortOptions(a.effort)}</select></div>
        <div class="aia-field"><label>Najduži odgovor (tokena)</label><input class="glass-input" type="number" min="64" max="128000" data-f="maxTokens" value="${esc(a.max_tokens)}"></div>
        <div class="aia-field"><label>Rok keša</label><select class="glass-select" data-f="cacheTtl">${options([{ value: '5m', label: '5 minuta' }, { value: '1h', label: '1 sat (za česte sekcije)' }], a.cache_ttl)}</select></div>
        <div class="aia-field"><label>Pamćenje razgovora</label><select class="glass-select" data-f="memoryMode">${options([{ value: 'trajna', label: 'Trajna (pamti razgovor)' }, { value: 'bez_pamcenja', label: 'Bez pamćenja (svaki poziv zasebno)' }], a.memory_mode)}</select></div>
        <div class="aia-field wide"><label>Opis</label><input class="glass-input" data-f="description" maxlength="500" value="${esc(a.description || '')}"></div>
        <div class="aia-field wide"><label>Kartica sposobnosti (master agent je koristi za rutiranje)</label><textarea class="glass-textarea" rows="2" data-f="capabilityCard" maxlength="2000">${esc(a.capability_card || '')}</textarea></div>
        <div class="aia-field"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;"><input type="checkbox" data-f="active" ${a.active ? 'checked' : ''}> Agent je aktivan</label></div>
      </div>
      <div class="aia-toolbar">
        <button class="btn-yellow-solid-sm" data-a="save"><i data-lucide="save"></i><span>Sačuvaj agenta</span></button>
        <button class="btn-dark-outline-sm" data-a="try"><i data-lucide="flask-conical"></i><span>Probni upit</span></button>
      </div>
      <div data-a="try-box"></div>
      <div data-a="tools-box"></div>`;
    icons();
    if (a.kind === 'master' || a.kind === 'section') agentToolsPanel(host.querySelector('[data-a="tools-box"]'), a);
    const f = (n) => host.querySelector(`[data-f="${n}"]`);
    host.querySelector('[data-a="save"]').addEventListener('click', async () => {
      const r = await tryApi(`/agents/${a.id}`, 'PATCH', {
        name: f('name').value, modelId: f('modelId').value === '' ? null : Number(f('modelId').value), effort: f('effort').value,
        maxTokens: Number(f('maxTokens').value), cacheTtl: f('cacheTtl').value, memoryMode: f('memoryMode').value,
        description: f('description').value, capabilityCard: f('capabilityCard').value, active: f('active').checked
      });
      if (r) { notify('Agent je sačuvan.', 'success'); Object.assign(a, r.agent); if (opts.onSaved) opts.onSaved(r.agent); }
    });
    host.querySelector('[data-a="try"]').addEventListener('click', () => {
      const box = host.querySelector('[data-a="try-box"]');
      if (box.innerHTML) { box.innerHTML = ''; return; }
      box.innerHTML = `
        <div class="aia-card">
          <div class="aia-card-head"><h6>Probni upit (objavljena pravila)</h6></div>
          <div class="aia-field"><label>Pitanje</label><textarea class="glass-textarea" rows="2" data-p="prompt" maxlength="4000"></textarea></div>
          <div class="aia-toolbar"><div class="aia-spacer"></div><button class="btn-yellow-solid-sm" data-p="run"><i data-lucide="play"></i><span>Pošalji</span></button></div>
          <div data-p="result"></div>
        </div>`;
      icons();
      const run = box.querySelector('[data-p="run"]');
      run.addEventListener('click', async () => {
        const prompt = box.querySelector('[data-p="prompt"]').value.trim();
        if (!prompt) { notify('Upišite pitanje.', 'error'); return; }
        const out = box.querySelector('[data-p="result"]');
        out.innerHTML = '<div class="aia-empty">Čekam odgovor...</div>';
        run.disabled = true;
        const r = await tryApi(`/agents/${a.id}/try`, 'POST', { prompt });
        run.disabled = false;
        out.innerHTML = r ? renderTryResult(r.result) : '<div class="aia-answer err">Poziv nije uspeo.</div>';
        icons();
      });
    });
  }

  /* ==========================================================================
     ALATI I LIMITI AGENTA (F7): šta agent sme i može; menja se ovde, ne u kodu
     ========================================================================== */
  const LIMIT_LABEL = {
    rows: ['Redova po odgovoru alata za model', 'Pun spisak i dalje ide u Excel/PDF (do 5.000 redova).'],
    agentCalls: ['Najviše poziva agenata po pitanju', ''],
    chainCost: ['Budžet jednog pitanja (USD)', 'Zbir svih poziva u lancu jednog pitanja.']
  };

  async function agentToolsPanel(box, a) {
    const r = await tryApi(`/agents/${a.id}/tools`, 'GET');
    if (!r || !r.supported) { box.innerHTML = ''; return; }
    const intro = r.kind === 'master'
      ? 'Master samo prosleđuje zadatke agentima sekcija. Isključeno = master taj alat nema i ne može da ga upotrebi; posao radi agent sekcije.'
      : 'Isključen alat agent nema ni u direktnom razgovoru ni kad ga pozove master. Excel i PDF koriste uključene alate sekcije kao izvor.';
    box.innerHTML = `
      <div class="aia-card">
        <div class="aia-card-head"><h6>Alati i limiti</h6></div>
        <div class="aia-muted" style="margin-bottom:10px;">${esc(intro)}</div>
        <div class="aia-form">
          ${r.switches.map(s => `
            <div class="aia-field"><label class="aia-check" style="text-transform:none;letter-spacing:0;font-size:.84rem;" title="${esc(s.description)}">
              <input type="checkbox" data-t="${esc(s.key)}" ${s.on ? 'checked' : ''}> ${esc(s.label)}</label>
              <div class="aia-muted" style="font-size:.74rem;">${esc(s.description)}</div></div>`).join('')}
        </div>
        <div class="aia-form" style="margin-top:12px;">
          ${Object.entries(r.limits || {}).map(([k, l]) => `
            <div class="aia-field"><label>${esc(LIMIT_LABEL[k][0])}</label>
              <input class="glass-input" type="number" data-l="${k}" min="${l.min}" max="${l.max}" step="${k === 'chainCost' ? '0.05' : '1'}" value="${esc(l.value)}">
              <div class="aia-muted" style="font-size:.74rem;">${esc(`${l.min}–${l.max}, podrazumevano ${l.def}. ${LIMIT_LABEL[k][1]}`)}</div></div>`).join('')}
        </div>
        <div class="aia-toolbar"><div class="aia-spacer"></div>
          <button class="btn-yellow-solid-sm" data-t-save><i data-lucide="save"></i><span>Sačuvaj alate i limite</span></button></div>
      </div>`;
    icons();
    box.querySelector('[data-t-save]').addEventListener('click', async () => {
      const off = [...box.querySelectorAll('[data-t]')].filter(c => !c.checked).map(c => c.dataset.t);
      const body = { off };
      box.querySelectorAll('[data-l]').forEach(i => { body[i.dataset.l] = Number(i.value); });
      const saved = await tryApi(`/agents/${a.id}/tools`, 'PUT', body);
      if (saved) { notify('Alati i limiti su sačuvani. Važe od sledeće poruke.', 'success'); agentToolsPanel(box, a); }
    });
  }

  /* ==========================================================================
     BUDŽETI (tabela sa potrošnjom + izmena)
     ========================================================================== */
  const SCOPE_NAME = { global: 'Globalni', section: 'Sekcija', agent: 'Agent', user: 'Korisnik' };
  const PERIOD_NAME = { day: 'dnevno', month: 'mesečno' };

  /**
   * filter: (budget) => bool; defaults: početne vrednosti za „Novi budžet" { scope, scopeId } (opseg se tada ne bira)
   * scopes: koji opsezi se nude ({value,label}); ime opsega se razrešava preko sekcija/agenata/korisnika
   */
  function budgetsPanel(host, cfg) {
    const S = { rows: [], users: [], sections: [], agents: [] };

    async function load() {
      host.innerHTML = '<div class="aia-empty">Učitavanje...</div>';
      const r = await tryApi('/budgets');
      if (!r) { host.innerHTML = '<div class="aia-empty">Budžeti nisu učitani.</div>'; return; }
      S.rows = (r.budgets || []).filter(cfg.filter || (() => true));
      S.users = r.users || [];
      S.sections = (await tryApi('/sections'))?.sections || [];
      S.agents = (await tryApi('/agents'))?.agents || [];
      render();
    }

    function label(b) {
      if (b.scope === 'global') return 'Cela platforma';
      if (b.scope === 'user') {
        if (b.scopeId === '*') return 'Svi korisnici (podrazumevano)';
        const u = S.users.find(x => x.id === b.scopeId);
        return u ? `${u.name || u.email}` : b.scopeId;
      }
      if (b.scope === 'section') return S.sections.find(s => String(s.id) === b.scopeId)?.name || `Sekcija ${b.scopeId}`;
      return S.agents.find(a => String(a.id) === b.scopeId)?.name || `Agent ${b.scopeId}`;
    }

    function render() {
      host.innerHTML = `
        <div class="aia-toolbar" style="margin-top: 0;">
          ${cfg.intro ? `<span class="aia-card-sub">${esc(cfg.intro)}</span>` : ''}
          <div class="aia-spacer"></div>
          <button class="btn-yellow-solid-sm" data-b="new"><i data-lucide="plus-circle"></i><span>Novi budžet</span></button>
        </div>
        <div class="inv-table-wrapper"><table class="inv-camera-table">
          <thead><tr><th>OPSEG</th><th>NA ŠTA SE ODNOSI</th><th>PERIOD</th><th class="num">LIMIT</th><th style="min-width:170px;">POTROŠENO</th><th>UPOZORENJE</th><th>AKCIJA</th><th></th></tr></thead>
          <tbody>${S.rows.length ? S.rows.map(b => {
            const cls = b.pct === null ? '' : b.pct >= 100 ? 'err' : b.pct >= b.warnPct ? 'warn' : '';
            return `<tr>
              <td>${esc(SCOPE_NAME[b.scope] || b.scope)}</td><td>${esc(label(b))}</td><td>${PERIOD_NAME[b.period]}</td><td class="num">${fmtLimit(b.limitUsd)}</td>
              <td>${b.pct === null ? '<span class="aia-dim">—</span>' : `<div style="display:flex;align-items:center;gap:8px;"><div class="aia-bar ${cls}" style="flex:1;"><span style="width:${Math.min(b.pct, 100)}%"></span></div><span class="aia-nowrap">${fmtUsd(b.spentUsd)} · ${b.pct}%</span></div>`}</td>
              <td>${b.warnPct}%</td><td>${b.action === 'block' ? badge('Blokira', 'err') : badge('Samo upozorava', 'warn')}</td>
              <td><div class="aia-actions-cell">
                <button class="btn-inv-action" data-b="edit" data-id="${b.id}" title="Izmeni"><i data-lucide="pencil"></i></button>
                ${b.scope === 'global' ? '' : `<button class="btn-inv-action btn-danger" data-b="del" data-id="${b.id}" title="Obriši"><i data-lucide="trash-2"></i></button>`}
              </div></td></tr>`;
          }).join('') : '<tr><td colspan="8" class="aia-empty">Nema budžeta.</td></tr>'}</tbody></table></div>`;
      icons();
      host.querySelector('[data-b="new"]').addEventListener('click', () => edit(null));
      host.querySelectorAll('[data-b="edit"]').forEach(btn => btn.addEventListener('click', () => edit(S.rows.find(r => String(r.id) === btn.getAttribute('data-id')))));
      host.querySelectorAll('[data-b="del"]').forEach(btn => btn.addEventListener('click', async () => {
        if (!(await confirmBox({ title: 'Obriši budžet', text: 'Bez budžeta ta stavka više nije ograničena.', okLabel: 'Obriši', okIcon: 'trash-2' }))) return;
        if (await tryApi('/budgets/' + btn.getAttribute('data-id'), 'DELETE')) { notify('Budžet je obrisan.', 'success'); load(); }
      }));
    }

    function edit(b) {
      const scopes = cfg.scopes || [{ value: 'global', label: 'Cela platforma' }, { value: 'user', label: 'Korisnik' }, { value: 'section', label: 'Sekcija' }, { value: 'agent', label: 'Agent' }];
      const cur = b || { scope: (cfg.defaults && cfg.defaults.scope) || scopes[0].value, scopeId: (cfg.defaults && cfg.defaults.scopeId) || '', period: 'month', limitUsd: 5, warnPct: 80, action: 'block' };
      const fixedScope = !b && cfg.defaults && cfg.defaults.scope && scopes.length <= 1;
      modal({
        title: b ? 'Izmena budžeta' : 'Novi budžet', icon: 'coins',
        body: `
          <div class="aia-form">
            <div class="aia-field"><label>Opseg</label><select class="glass-select" id="aia-bg-scope" ${b || fixedScope ? 'disabled' : ''}>${options(scopes, cur.scope)}</select></div>
            <div class="aia-field" id="aia-bg-target-wrap"><label>Na šta se odnosi</label><select class="glass-select" id="aia-bg-target" ${b || fixedScope ? 'disabled' : ''}></select></div>
            <div class="aia-field"><label>Period</label><select class="glass-select" id="aia-bg-period" ${b ? 'disabled' : ''}>${options([{ value: 'day', label: 'Dnevno' }, { value: 'month', label: 'Mesečno' }], cur.period)}</select></div>
            <div class="aia-field"><label>Limit ($)</label><input class="glass-input" type="number" step="0.01" min="0.01" id="aia-bg-limit" value="${esc(cur.limitUsd)}"></div>
            <div class="aia-field"><label>Upozorenje na (%)</label><input class="glass-input" type="number" min="1" max="100" id="aia-bg-warn" value="${esc(cur.warnPct)}"></div>
            <div class="aia-field"><label>Pri dostizanju limita</label><select class="glass-select" id="aia-bg-action">${options([{ value: 'block', label: 'Odbij nove zahteve' }, { value: 'warn', label: 'Samo upozori' }], cur.action)}</select></div>
          </div>
          <div class="aia-note"><i data-lucide="info"></i><span>Korisnik vidi samo procenat svog ličnog limita, bez iznosa. Dev i prod imaju odvojene baze, pa svaki server broji samo svoju potrošnju.</span></div>`,
        onOpen: (el) => {
          const scopeSel = el.querySelector('#aia-bg-scope');
          const target = el.querySelector('#aia-bg-target');
          const fill = () => {
            const sc = scopeSel.value;
            let list = [];
            if (sc === 'global') list = [{ value: '', label: 'Cela platforma' }];
            else if (sc === 'user') list = [{ value: '*', label: 'Svi korisnici (podrazumevano)' }, ...S.users.map(u => ({ value: u.id, label: `${u.name || u.email} (${u.email})` }))];
            else if (sc === 'section') list = S.sections.filter(s => !cfg.sectionId || s.id === cfg.sectionId).map(s => ({ value: s.id, label: s.name }));
            else list = S.agents.filter(a => !cfg.sectionId || a.section_id === cfg.sectionId).map(a => ({ value: a.id, label: a.name }));
            target.innerHTML = options(list, cur.scopeId);
          };
          scopeSel.addEventListener('change', fill);
          fill();
        },
        onOk: async (el) => {
          await api('/budgets', 'PUT', {
            scope: el.querySelector('#aia-bg-scope').value, scopeId: el.querySelector('#aia-bg-target').value,
            period: el.querySelector('#aia-bg-period').value, limitUsd: Number(el.querySelector('#aia-bg-limit').value),
            warnPct: Number(el.querySelector('#aia-bg-warn').value), action: el.querySelector('#aia-bg-action').value
          });
          notify('Budžet je sačuvan.', 'success');
          load();
        }
      });
    }

    load();
    return { reload: load };
  }

  /* ==========================================================================
     IZVOZ
     ========================================================================== */
  window.AIA = {
    $, esc, notify, icons, api, tryApi, fmtTime, fmtUsd, fmtLimit, fmtNum, fmtMs, badge, statusBadge, options,
    D, loadOverview, effortOptions, modelOptions, EFFORT_LABEL,
    tabs, modal, confirmBox, ruleEditor, agentCard, budgetsPanel, renderTryResult
  };
})();
