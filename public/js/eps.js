/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - EPS POTROŠNJA: RAČUNI ZA STRUJU
 * Spisak računa sa stanjem obrade, preuzimanje poslednjeg računa od izvora (na dev-u simulirani API),
 * otpremanje PDF-a i detalj sa proverama. Podaci: /api/eps.
 * ==========================================================================
 */
(function () {
  'use strict';

  const API = '/api/eps';
  const TAB = 'eps_invoices';
  const MONTHS = ['januar', 'februar', 'mart', 'april', 'maj', 'jun', 'jul', 'avgust', 'septembar', 'oktobar', 'novembar', 'decembar'];
  const STATUS = {
    primljen: ['Nije pročitan', 'warn'], cita_se: ['Čita se', 'info'], proknjizen: ['Proknjižen', 'ok'], za_proveru: ['Za proveru', 'bad'],
    odbijen: ['Odbijen', 'bad'], duplikat: ['Duplikat', 'warn'], zamenjen: ['Zamenjen', 'warn']
  };
  const SOURCE = { pocetno: 'Početni upis', simulator: 'Simulator (proba)', otpremanje: 'Otpremljen fajl', dms: 'DMS' };
  const S = { items: null, source: null, timer: null, busy: false, openId: null, watching: null, dmsWatch: false };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  const notify = (m, t) => { if (typeof window.showToast === 'function') window.showToast(m, t || 'info'); };
  const icons = () => { if (window.lucide && window.lucide.createIcons) window.lucide.createIcons(); };
  const canLoad = () => !window.UniAccess || window.UniAccess.has('eps.racuni:ucitavanje');
  const isActive = () => { const t = $('tab-' + TAB); return !!t && t.classList.contains('active'); };

  const monthName = (y, m) => (m ? `${MONTHS[m - 1]} ${y}.` : 'Nepoznat mesec');
  const money = (para) => (para === null || para === undefined ? '—' : (para / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const num = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('de-DE'));
  const day = (iso) => (iso ? iso.split('-').reverse().join('.') + '.' : '—');
  const time = (iso) => (iso ? new Date(iso).toLocaleString('sr-RS') : '—');
  const tag = (s) => { const d = STATUS[s] || [s, 'info']; return `<span class="eps-tag eps-${d[1]}">${esc(d[0])}</span>`; };

  async function api(url, opts) {
    const res = await fetch(url, Object.assign({ headers: { Accept: 'application/json' } }, opts));
    let data = null;
    try { data = await res.json(); } catch (e) { /* nije JSON */ }
    if (!res.ok || (data && data.success === false)) throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    return data || {};
  }

  /* ------------------------------ ljuska ------------------------------ */
  function shell() {
    const root = $('eps-root');
    if (!root || root.dataset.ready) return;
    root.dataset.ready = '1';
    root.innerHTML = '<div id="eps-source"></div><div id="eps-cards" class="cu-cards eps-cards"></div><div id="eps-list"><div class="ar-tree-empty">Učitavanje...</div></div>'
      + '<input type="file" id="eps-file" accept="application/pdf,.pdf" hidden>';
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', (e) => {
      const row = e.target.closest('tr[data-eps-open]');
      if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openDetail(Number(row.dataset.epsOpen)); }
    });
    $('eps-file').addEventListener('change', upload);
    $('eps-btn-fetch').addEventListener('click', fetchLatest);
    $('eps-btn-upload').addEventListener('click', () => $('eps-file').click());
  }

  function onClick(e) {
    if (e.target.closest('a')) return;
    const act = e.target.closest('[data-eps-act]');
    if (act) {
      const id = Number(act.dataset.id);
      if (act.dataset.epsAct === 'read') return readAgain(id);
      if (act.dataset.epsAct === 'delete') return remove(id);
      return;
    }
    const row = e.target.closest('tr[data-eps-open]');
    if (row) openDetail(Number(row.dataset.epsOpen));
  }

  /* ------------------------------ prikaz ------------------------------ */
  function render() {
    const reading = S.items.find(i => i.status === 'cita_se');
    const dmsRunning = !!(S.source && S.source.run.running);
    $('eps-btn-fetch').disabled = S.busy || !!reading || !S.source || dmsRunning;
    $('eps-btn-upload').disabled = S.busy || !!reading;
    $('eps-btn-fetch').title = S.source ? 'Preuzima iz DMS-a račun za sledeći mesec koji fali i obrađuje ga' : 'DMS nalog još nije podešen na ovom serveru';
    const src = S.source;
    $('eps-source').innerHTML = src && canLoad() ? dmsSourceHtml(src) : '';

    const booked = S.items.filter(i => i.status === 'proknjizen');
    const waiting = S.items.filter(i => i.status === 'za_proveru' || i.status === 'primljen').length;
    const last = booked[0];
    $('eps-cards').innerHTML = `
      <div class="cu-card"><span>Proknjiženo računa</span><b>${booked.length}</b></div>
      <div class="cu-card"><span>Poslednji proknjižen</span><b>${last ? esc(monthName(last.year, last.month)) : '—'}</b></div>
      <div class="cu-card"><span>Potrošnja, poslednji račun</span><b>${last ? num(last.kwh) + ' kWh' : '—'}</b></div>
      <div class="cu-card ${waiting ? 'eps-card-warn' : ''}"><span>Čeka proveru ili čitanje</span><b>${waiting}</b></div>`;

    if (!S.items.length) {
      $('eps-list').innerHTML = '<div class="ar-tree-empty">Nema računa. Preuzmite sledeći račun ili otpremite PDF.</div>';
      return icons();
    }
    $('eps-list').innerHTML = `<div class="inv-table-wrapper"><table class="inv-camera-table cu-table eps-table"><thead><tr>
      <th>MESEC</th><th>BROJ RAČUNA</th><th>STANJE</th><th class="n">POTROŠNJA (kWh)</th><th class="n">UKUPNO (RSD)</th><th>ROK PLAĆANJA</th><th>PROVERE</th><th>IZVOR</th><th></th>
      </tr></thead><tbody>${S.items.map(rowHtml).join('')}</tbody></table></div>`;
    icons();
  }

  function rowHtml(i) {
    const open = i.status === 'proknjizen' || i.status === 'za_proveru';
    const pending = i.status === 'primljen' || i.status === 'za_proveru';
    const secs = i.started_at ? Math.max(0, Math.round((Date.now() - new Date(i.started_at)) / 1000)) : 0;
    const checks = i.status === 'cita_se' ? `<span class="eps-dim" data-eps-since="${esc(i.started_at)}">${secs} s, obično 1 do 2 min</span>`
      : i.status === 'primljen' ? `<span class="eps-err">${esc(i.error || 'Čeka čitanje')}</span>`
        : i.errors ? `<span class="eps-err">Grešaka: ${i.errors}</span>`
          : i.warnings ? `<span class="eps-warn-text">Ispravno, upozorenja: ${i.warnings}</span>` : `<span class="eps-dim">Sve ispravno</span>`;
    return `<tr ${open ? `data-eps-open="${i.id}" tabindex="0" class="eps-open" title="Prikaži detalje"` : ''}>
      <td><b class="${i.month ? 'eps-month' : 'eps-file'}">${esc(i.month ? monthName(i.year, i.month) : i.file_name)}</b>${i.simulated ? '<div class="cu-sub">simuliran račun</div>' : ''}</td>
      <td>${esc(i.invoice_no || '—')}</td><td>${tag(i.status)}</td><td class="n">${num(i.kwh)}</td><td class="n"><b>${money(i.ukupno)}</b></td><td>${day(i.due_on)}</td><td>${checks}</td>
      <td title="Primljen: ${esc(time(i.received_at))}">${esc(SOURCE[i.source] || i.source)}</td>
      <td class="eps-actions">
        ${pending && canLoad() ? `<button type="button" class="btn-dark-outline-sm" data-eps-act="read" data-id="${i.id}" title="Pročitaj ponovo" aria-label="Pročitaj ponovo"><i data-lucide="rotate-cw"></i></button>
        <button type="button" class="btn-dark-outline-sm" data-eps-act="delete" data-id="${i.id}" title="Obriši račun" aria-label="Obriši račun"><i data-lucide="trash-2"></i></button>` : ''}
        <a class="btn-dark-outline-sm" href="${API}/documents/${i.id}/pdf" target="_blank" rel="noopener" title="Otvori PDF" aria-label="Otvori PDF"><i data-lucide="file-text"></i></a></td></tr>`;
  }

  /** Traka izvora za DMS: koji mesec se traži, tok preuzimanja korak po korak i ishod */
  function dmsSourceHtml(src) {
    const r = src.run, next = monthName(src.next.year, src.next.month);
    const reading = S.items && S.items.find(i => i.status === 'cita_se');
    const active = r.running || !!reading;
    const clock = (iso) => new Date(iso).toLocaleTimeString('sr-Latn-RS', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const when = (iso) => (iso ? new Date(iso).toLocaleString('sr-Latn-RS', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
    // Koraci poslednjeg preuzimanja: dok traje i još 10 minuta posle
    const recent = r.finishedAt && Date.now() - new Date(r.finishedAt).getTime() < 10 * 60 * 1000;
    const steps = (active || recent) ? r.steps.map(s => ({ at: s.at, text: s.text })) : [];
    if (reading && !r.running) steps.push({ at: reading.started_at || reading.received_at, text: 'Čitanje i provera računa, obično 1 do 2 minuta' });
    const stepsHtml = steps.length ? `<ol class="eps-steps">${steps.map((s, k) => {
      const current = active && k === steps.length - 1;
      const failed = !active && !r.ok && k === steps.length - 1;
      return `<li class="${current ? 'is-current' : failed ? 'is-failed' : ''}">${current ? '<span class="eps-spinner" aria-hidden="true"></span>' : `<i data-lucide="${failed ? 'x' : 'check'}"></i>`}<time>${esc(clock(s.at))}</time><span>${esc(s.text)}</span></li>`;
    }).join('')}</ol>` : '';
    const status = r.running ? '<b class="eps-warn-text">Preuzimanje iz DMS-a je u toku</b>'
      : reading ? '<b class="eps-warn-text">Račun se čita</b>'
      : r.finishedAt ? `Poslednje preuzimanje ${esc(when(r.finishedAt))}: <b class="${r.ok ? 'eps-dim' : 'eps-warn-text'}">${esc(r.message || '')}</b>`
      : 'Preuzimanje još nije pokretano od poslednjeg pokretanja servera.';
    return `<div class="eps-source${active ? ' is-active' : ''}"><div class="eps-source-text">${active ? '<span class="eps-spinner is-big" role="status" aria-label="Preuzimanje u toku"></span>' : '<i data-lucide="archive"></i>'}
      <div><b>DMS (Moj-DMS, Arhiva)</b><span>Sledeći račun koji fali: ${esc(next)} · ${status}</span>${stepsHtml}</div></div></div>`;
  }

  async function load() {
    try {
      const d = await api(`${API}/documents`);
      S.items = d.items;
      S.source = d.source;
      render();
      afterLoad();
    } catch (err) {
      $('eps-list').innerHTML = `<div class="ar-tree-empty">Računi nisu učitani: ${esc(err.message)}</div>`;
    }
  }

  /** Dok se račun čita, spisak se osvežava; po završetku se javlja ishod */
  function afterLoad() {
    const reading = S.items.find(i => i.status === 'cita_se');
    if (S.watching && (!reading || reading.id !== S.watching)) {
      const done = S.items.find(i => i.id === S.watching);
      if (done && done.status === 'proknjizen') notify(`Račun za ${monthName(done.year, done.month)} je proknjižen.`, 'success');
      else if (done && done.status === 'za_proveru') notify('Račun nije prošao provere i čeka vašu proveru.', 'error');
      else if (done) notify(done.error || 'Račun nije pročitan.', 'error');
    }
    S.watching = reading ? reading.id : null;
    // Preuzimanje iz DMS-a ide u pozadini: ekran se osvežava dok traje, pa javlja ishod
    const dms = S.source && S.source.kind === 'dms' ? S.source.run : null;
    if (S.dmsWatch && dms && !dms.running) {
      S.dmsWatch = false;
      const doc = S.items.find(i => i.status === 'cita_se');
      if (doc) S.watching = doc.id;
      notify(dms.message || 'Preuzimanje iz DMS-a je završeno.', dms.ok ? (doc ? 'info' : 'success') : 'error');
    }
    if (dms && dms.running) S.dmsWatch = true;
    clearTimeout(S.timer);
    if (reading || (dms && dms.running)) S.timer = setTimeout(() => { if (isActive()) load(); }, 3000);
  }

  /* ------------------------------ radnje ------------------------------ */
  async function run(fn) {
    if (S.busy) return;
    S.busy = true;
    render();
    try { await fn(); } catch (err) { notify(err.message, 'error'); } finally { S.busy = false; await load(); }
  }
  const started = (d) => { if (d.started) S.watching = d.documentId; if (S.source && S.source.kind === 'dms') S.dmsWatch = true; notify(d.message, 'info'); };
  const fetchLatest = () => run(async () => started(await api(`${API}/fetch-latest`, { method: 'POST' })));
  const readAgain = (id) => run(async () => { const d = await api(`${API}/documents/${id}/process`, { method: 'POST' }); S.watching = id; notify(d.message, 'info'); });
  function remove(id) {
    const it = S.items.find(i => i.id === id);
    if (!it || !window.confirm(`Obrisati račun „${it.month ? monthName(it.year, it.month) : it.file_name}“ i njegov PDF? Račun nije proknjižen.`)) return;
    run(async () => { await api(`${API}/documents/${id}`, { method: 'DELETE' }); notify('Račun je obrisan.', 'success'); });
  }
  function upload(e) {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    run(async () => started(await api(`${API}/documents/upload?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/pdf', Accept: 'application/json' }, body: file })));
  }

  /* ------------------------------ detalj ------------------------------ */
  function modal() {
    let m = $('eps-modal');
    if (m) return m;
    m = document.createElement('div');
    m.id = 'eps-modal';
    m.className = 'modal-overlay';
    m.style.display = 'none';
    m.innerHTML = `
      <div class="modal-window modal-glass eq-modal-window" style="max-width: 1180px; width: 96vw;" role="dialog" aria-modal="true" aria-labelledby="eps-modal-title">
        <div class="modal-header">
          <div class="modal-title-wrap"><div class="modal-icon-circle"><i data-lucide="zap"></i></div>
            <div><h3 class="modal-title" id="eps-modal-title"></h3><p class="modal-subtitle" id="eps-modal-sub"></p></div></div>
          <button class="modal-close-icon" type="button" title="Zatvori" aria-label="Zatvori"><i data-lucide="x"></i></button>
        </div>
        <div class="modal-body-content eps-detail" id="eps-modal-body"></div>
        <div class="modal-bottom-actions"><a class="btn-dark-outline-sm" id="eps-modal-pdf" target="_blank" rel="noopener"><i data-lucide="file-text"></i><span>Otvori PDF</span></a>
          <button type="button" class="btn-dark-outline-sm btn-modal-cancel"><span>Zatvori</span></button></div>
      </div>`;
    document.body.appendChild(m);
    const close = () => { m.style.display = 'none'; S.openId = null; };
    m.addEventListener('click', (e) => { if (e.target === m || e.target.closest('.modal-close-icon, .btn-modal-cancel')) close(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && m.style.display !== 'none') close(); });
    return m;
  }

  async function openDetail(id) {
    const m = modal();
    S.openId = id;
    const item = S.items.find(i => i.id === id);
    $('eps-modal-title').textContent = `Račun za ${item ? monthName(item.year, item.month) : ''}`;
    $('eps-modal-sub').textContent = item ? `Broj ${item.invoice_no || '—'}${item.simulated ? ' · simuliran račun' : ''}` : '';
    $('eps-modal-pdf').href = `${API}/documents/${id}/pdf`;
    $('eps-modal-body').innerHTML = '<div class="ar-tree-empty">Učitavanje...</div>';
    m.style.display = 'flex';
    icons();
    try {
      const d = await api(`${API}/documents/${id}`);
      if (S.openId === id) $('eps-modal-body').innerHTML = detailHtml(d);
    } catch (err) {
      if (S.openId === id) $('eps-modal-body').innerHTML = `<div class="ar-tree-empty">Detalji nisu učitani: ${esc(err.message)}</div>`;
    }
    icons();
  }

  function detailHtml(d) {
    const doc = d.document, data = d.data, names = new Map(d.sites.map(s => [s.site_no, s.name]));
    const issues = (d.check && d.check.issues) || [];
    const block = (title, cls, list) => (list.length ? `<div class="cu-panel"><h6>${title}</h6><ul class="eps-issues ${cls}">${list.map(i => `<li>${i.site ? `<b>${esc(names.get(i.site) || i.site)}:</b> ` : ''}${esc(i.message)}</li>`).join('')}</ul></div>` : '');
    const errors = issues.filter(i => i.level === 'greska');
    const r = data.rekapitulacija_racuna, h = data.racun;
    const line = (label, v) => `<div class="eps-line"><span>${label}</span><b>${esc(v || '—')}</b></div>`;
    const item = (b, kind, f) => { const s = b.stavke.find(x => x.vrsta === kind); return s ? s[f] : '—'; };
    const ai = doc.read_by === 'tacni_podaci' ? 'početni upis, bez AI čitanja' : `${doc.read_by || '—'}${doc.duration_ms ? `, ${Math.round(doc.duration_ms / 1000)} s` : ''}${doc.cost_usd ? `, ${doc.cost_usd.toFixed(2)} $` : ', bez troška'}`;
    return `
      <div class="eps-detail-top">${tag(doc.status)}<span class="eps-dim">${errors.length ? `Neslaganja: ${errors.length}` : `Sve provere su prošle (${num(d.check ? d.check.performed : 0)} poređenja)`} · Čitanje: ${esc(ai)}</span></div>
      ${block('Greške: račun nije proknjižen', 'is-bad', errors)}
      ${block('Upozorenja', 'is-warn', issues.filter(i => i.level !== 'greska' && i.code !== 'napomena'))}
      <div class="cu-grid2">
        <div class="cu-panel"><h6>Račun</h6>${line('Period', `${h.period_od} – ${h.period_do}`)}${line('Datum izdavanja', h.datum_izdavanja)}${line('Rok plaćanja', h.datum_dospeca)}${line('Ugovor', h.ugovor)}${line('Poziv na broj', h.poziv_na_broj)}</div>
        <div class="cu-panel"><h6>Iznosi za pogone, bez stanova (RSD)</h6>${line('Isporučena energija', r.energija)}${line('Pristup sistemu (distribucija)', r.distribucija)}${line('Naknade (OIE i efikasnost)', `${r.oie} + ${r.efikasnost}`)}${line('Akciza', r.akciza)}${line('PDV', r.ukupan_pdv)}${line('Taksa za javni medijski servis', r.taksa)}${line('Ukupno', r.ukupno)}</div>
      </div>
      <div class="cu-panel"><h6>Merna mesta</h6><div class="inv-table-wrapper"><table class="inv-camera-table cu-table"><thead><tr><th>MERNO MESTO</th><th>BROJILO</th><th class="n">VT (kWh)</th><th class="n">NT (kWh)</th><th class="n">SNAGA (kW)</th><th class="n">PREKOMERNA REAKTIVNA</th><th class="n">UKUPNO (RSD)</th></tr></thead><tbody>
        ${data.obracuni.map(b => { const kwh = b.stanja.find(s => s.jedinica === 'kWh') || {}; return `<tr><td>${esc(names.get(b.broj_mesta_merenja) || b.naziv)}<div class="cu-sub">${esc(b.broj_mesta_merenja)}</div></td><td>${esc(b.brojilo)}</td><td class="n">${esc(item(b, 'energija_vt', 'kolicina'))}</td><td class="n">${esc(item(b, 'energija_nt', 'kolicina'))}</td>
          <td class="n">${esc(kwh.ostvarena_snaga || '—')} / ${esc(b.odobrena_snaga)}<div class="cu-sub">ostvarena / odobrena</div></td><td class="n">${esc(item(b, 'prekomerna_reaktivna', 'iznos'))}</td><td class="n"><b>${esc(b.rekapitulacija.ukupno)}</b></td></tr>`; }).join('')}
      </tbody></table></div></div>
      ${block('Napomene AI čitača', '', issues.filter(i => i.code === 'napomena'))}`;
  }

  function onTabActivated() { shell(); load(); }

  window.EpsModule = { onTabActivated };
})();
