/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - EPS POTROŠNJA: MAŠINE (SCADA PowerStudio)
 *  - Potrošnja mašina   /api/scada/usage    period, brojilo, grafikoni, mape, tabela, raspored mašina
 *  - Mašine i računi    /api/scada/compare  kWh sa računa prema zbiru mašina, trošak po mašini, snaga
 *  - Mašine uživo       /api/scada/live     trenutna snaga; osvežava se na 60 s samo dok je strana otvorena
 * Sve računa server; ovde se samo crta.
 * ==========================================================================
 */
(function () {
  'use strict';

  const MONTHS = ['januar', 'februar', 'mart', 'april', 'maj', 'jun', 'jul', 'avgust', 'septembar', 'oktobar', 'novembar', 'decembar'];
  // Isti redosled boja kao na „Analizi potrošnje“ (proveren za daltonizam na tamnoj podlozi); siva je „ostalo“
  const C = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'];
  const OTHER = '#3d4659';      // ostali potrošači na brojilu (nisu u SCADA-i): tamna siva
  const REST = '#8d99ad';       // ostale mašine zajedno: svetlija siva
  const SURFACE = '#151a24', INK = '#e2e8f0', MUTED = '#94a3b8', GRID = 'rgba(148,163,184,0.14)';
  const FONT = { family: "'Inter', sans-serif", size: 11 };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  const icons = () => { if (window.lucide && window.lucide.createIcons) window.lucide.createIcons(); };
  const num = (v, d) => Number(v || 0).toLocaleString('de-DE', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 });
  const short = (v) => (Math.abs(v) >= 1e6 ? num(v / 1e6, 1) + ' mil.' : Math.abs(v) >= 1e4 ? num(v / 1e3) + ' hilj.' : num(v, Math.abs(v) < 10 && v % 1 ? 1 : 0));
  const can = (a) => !window.UniAccess || window.UniAccess.has(a);
  const dayLabel = (d) => `${Number(d.slice(8))}.${Number(d.slice(5, 7))}.`;
  const dayFull = (d) => `${Number(d.slice(8))}. ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}.`;
  const monthFull = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}.`;
  const dt = (ts) => (ts ? new Date(ts * 1000).toLocaleString('sr-Latn-RS', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const weekend = (d) => { const w = new Date(d + 'T12:00:00Z').getUTCDay(); return w === 0 || w === 6; };

  async function getJson(url, opt) {
    const res = await fetch(url, Object.assign({ headers: { Accept: 'application/json', 'Content-Type': 'application/json' } }, opt || {}));
    const d = await res.json().catch(() => null);
    if (!res.ok || !d || d.success === false) throw new Error((d && d.error) || `HTTP ${res.status}`);
    return d;
  }

  let chartLib = null;
  function loadChartLib() {
    if (window.Chart) return Promise.resolve();
    if (!chartLib) {
      chartLib = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = '/vendor/chart-4.4.1.umd.js';
        s.onload = resolve;
        s.onerror = () => { chartLib = null; reject(new Error('biblioteka za grafikone nije učitana')); };
        document.head.appendChild(s);
      });
    }
    return chartLib;
  }

  /* ------------------------------ zajednički delovi ------------------------------ */
  const panel = (title, sub, body, tools, cls) => `<div class="cu-panel ea-panel ${cls || ''}"><div class="ea-head"><div><h5>${title}</h5><p>${sub}</p></div>${tools || ''}</div>${body}</div>`;
  const legend = (list) => `<div class="ea-legend">${list.map(([c, l, dash]) => `<span><i class="${dash ? 'em-dash' : ''}" style="${dash ? `border-color:${c}` : `background:${c}`}"></i>${esc(l)}</span>`).join('')}</div>`;
  const card = (label, value, sub, cls) => `<div class="cu-card ${cls || ''}"><span>${label}</span><b>${value}</b><em>${sub || ''}</em></div>`;
  const seg = (state, key, options) => `<div class="ea-seg" role="group">${options.map(([v, l]) => `<button type="button" data-em-set="${key}:${v}" class="${state[key] === v ? 'on' : ''}" aria-pressed="${state[key] === v}">${l}</button>`).join('')}</div>`;
  const tableToggle = (unit, head, rows) => `<details class="ea-table"><summary>Brojke u tabeli (${esc(unit)})</summary><div class="inv-table-wrapper"><table class="inv-camera-table cu-table"><thead><tr>${head.map((h, i) => `<th class="${i ? 'n' : ''}">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td class="${i ? 'n' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`;
  const tooltip = { backgroundColor: '#0b0f17', borderColor: 'rgba(148,163,184,0.3)', borderWidth: 1, titleColor: INK, bodyColor: '#cbd5e1', footerColor: INK, padding: 10, boxPadding: 4 };

  /** Stanje veze sa SCADA računarom, razumljivo */
  function statusHtml(st, extra) {
    if (!st) return '';
    const c = st.connection, d = st.data;
    let cls = 'is-ok', icon = 'plug-zap', text;
    if (!st.configured) { cls = 'is-bad'; icon = 'plug'; text = 'SCADA veza nije podešena na ovom serveru. Prikazani su samo podaci koji su ranije preuzeti.'; }
    else if (c && !c.ok) { cls = 'is-bad'; icon = 'unplug'; text = `${c.text || c.error} Poslednja uspešna veza: ${c.lastOkAt ? new Date(c.lastOkAt).toLocaleString('sr-Latn-RS') : 'nikad'}.`; }
    else text = `SCADA veza radi${c ? ` (provereno ${new Date(c.checkedAt).toLocaleTimeString('sr-Latn-RS', { hour: '2-digit', minute: '2-digit' })})` : ''}.`;
    const hist = st.history && st.history.lastTs ? ` Zapisi na 15 min su preuzeti do ${dt(st.history.lastTs)}.` : '';
    const pull = st.configured && !st.pulling ? ' Ovaj server ne povlači podatke sam.' : st.running ? ` Upravo radi: ${esc(st.running)}.` : '';
    const range = d && d.first ? ` Podaci postoje od ${dayFull(d.first)}` : '';
    return `<div class="em-status ${cls}"><i data-lucide="${icon}"></i><span>${esc(text)}${esc(hist)}${esc(pull)}${esc(range)}</span>${extra || ''}</div>`;
  }

  /* ================================================================== */
  /* POTROŠNJA MAŠINA                                                    */
  /* ================================================================== */
  const U = { d: null, period: '30', from: '', to: '', meter: '', group: 'auto', stack: 'machine', heat: 'hours', hourKind: 'work', charts: [], req: 0, sort: 'kwh', open: {} };

  function usageShell() {
    const root = $('em-root');
    if (!root || root.dataset.ready) return;
    root.dataset.ready = '1';
    root.innerHTML = '<div id="em-status"></div><div id="em-filters" class="ea-filters"></div><div id="em-body"><div class="ar-tree-empty">Učitavanje...</div></div>';
    const tools = $('em-tools');
    if (tools && can('eps.masine:podesavanje')) tools.innerHTML = '<button type="button" class="btn-dark-outline-sm" id="em-btn-setup"><i data-lucide="settings-2"></i><span>Raspored mašina</span></button>';
    if ($('em-btn-setup')) $('em-btn-setup').addEventListener('click', openSetup);
    root.addEventListener('change', (e) => {
      const t = e.target;
      if (t.id === 'em-period') { U.period = t.value; if (U.period !== 'custom') { U.from = ''; U.to = ''; } }
      else if (t.id === 'em-from') U.from = t.value;
      else if (t.id === 'em-to') U.to = t.value;
      else if (t.id === 'em-meter') U.meter = t.value;
      else return;
      if (U.period === 'custom' && (!U.from || !U.to)) return filtersRender();
      loadUsage();
    });
    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-em-set]');
      if (b) {
        const [k, v] = b.dataset.emSet.split(':');
        if (U[k] === v) return;
        U[k] = v;
        b.parentElement.querySelectorAll('button').forEach(x => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
        if (k === 'group' || k === 'stack') drawDaily();
        else if (k === 'heat' || k === 'hourKind') drawHeat();
        return;
      }
      const s = e.target.closest('[data-em-sort]');
      if (s) { U.sort = s.dataset.emSort; $('em-table').innerHTML = machineTableHtml(); return icons(); }
      const l = e.target.closest('[data-em-line]');
      if (l) { const k = l.dataset.emLine; U.open[k] = !U.open[k]; $('em-table').innerHTML = machineTableHtml(); icons(); [...root.querySelectorAll('[data-em-line]')].find(x => x.dataset.emLine === k)?.focus(); return; }
      if (e.target.closest('#em-sync')) syncNow('istorija');
    });
  }

  function periodRange() {
    const now = new Date(), y = now.getFullYear(), m = now.getMonth();
    if (U.period === 'custom') return [U.from, U.to];
    if (U.period === 'month') return [iso(new Date(y, m, 1)), iso(now)];
    if (U.period === 'prev') return [iso(new Date(y, m - 1, 1)), iso(new Date(y, m, 0))];
    if (U.period === 'all') return [(U.d && U.d.options.first) || iso(new Date(y, m - 5, 1)), iso(now)];
    const n = Number(U.period) || 30;
    return [iso(new Date(y, m, now.getDate() - n + 1)), iso(now)];
  }

  async function loadUsage() {
    const req = ++U.req;
    const [from, to] = periodRange();
    const q = new URLSearchParams({ from, to });
    if (U.meter) q.set('meter', U.meter);
    try {
      const [d] = await Promise.all([getJson('/api/scada/usage?' + q), loadChartLib()]);
      if (req !== U.req) return;
      U.d = d;
      if (!d.empty) addUnits(d);
      renderUsage();
    } catch (err) {
      if (req !== U.req) return;
      clear(U);
      $('em-body').innerHTML = `<div class="ar-tree-empty">Podaci nisu učitani: ${esc(err.message)}</div>`;
    }
  }

  /** Jedinice za prikaz: linija (zbir svojih brojila) umesto delova, i sve ostale mašine */
  function addUnits(d) {
    d.lines.forEach(l => { l.partLabels = l.parts.map(n => d.devices.find(x => x.name === n).label); });
    const inLine = new Set(d.lines.flatMap(l => l.parts));
    d.units = [...d.devices.filter(x => !inLine.has(x.name)), ...d.lines].sort((a, b) => b.kwh - a.kwh);
  }

  /** Isto za poređenje sa računom: brojila iste linije u jedan red */
  function joinLines(machines) {
    const out = [];
    machines.forEach(x => {
      const same = x.line ? machines.filter(y => y.line === x.line) : [];
      if (same.length < 2) out.push(x);
      else if (same[0] === x) out.push({ label: x.line, unconfirmed: same.some(y => y.unconfirmed), estimated: same.some(y => y.estimated), kwh: same.reduce((a, y) => a + y.kwh, 0), cost: x.cost === null ? null : same.reduce((a, y) => a + y.cost, 0), partsText: same.map(y => `${y.label} ${num(y.kwh)}`).join(' + ') });
    });
    return out.sort((a, b) => b.kwh - a.kwh);
  }

  function clear(state) { state.charts.forEach(c => c.destroy()); state.charts = []; }

  function filtersRender() {
    const o = U.d ? U.d.options : { meters: [] };
    const opts = [['7', 'Poslednjih 7 dana'], ['30', 'Poslednjih 30 dana'], ['month', 'Ovaj mesec'], ['prev', 'Prošli mesec'], ['all', 'Sve od početka'], ['custom', 'Od – do']];
    const [f, t] = U.period === 'custom' ? [U.from, U.to] : periodRange();
    $('em-filters').innerHTML = `
      <label>Period<select id="em-period">${opts.map(([v, l]) => `<option value="${v}" ${U.period === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      ${U.period === 'custom' ? `<label>Od<input type="date" id="em-from" value="${esc(f)}" min="${esc(o.first || '')}" max="${esc(o.last || '')}"></label><label>Do<input type="date" id="em-to" value="${esc(t)}" min="${esc(o.first || '')}" max="${esc(o.last || '')}"></label>` : ''}
      <label>Brojilo<select id="em-meter"><option value="">Sva brojila</option>${o.meters.map(m => `<option value="${esc(m.meter)}" ${U.meter === m.meter ? 'selected' : ''}>${esc(m.name)} (${esc(m.meter)})</option>`).join('')}</select></label>`;
  }

  function renderUsage() {
    const d = U.d;
    clear(U);
    $('em-status').innerHTML = statusHtml(d.status, can('eps.masine:podesavanje') && d.status.configured ? '<button type="button" class="btn-dark-outline-sm" id="em-sync"><i data-lucide="refresh-cw"></i><span>Preuzmi sada</span></button>' : '');
    filtersRender();
    if (d.empty || !d.devices.some(x => x.records)) {
      $('em-body').innerHTML = `<div class="ar-tree-empty">${d.empty ? 'Nijedna mašina nije raspoređena na izabrano brojilo.' : 'Za izabrani period nema zapisa.'}</div>`;
      return icons();
    }
    const t = d.totals, top = d.units[0], used = d.units.filter(x => x.kwh > 0);
    const peak = [...d.meters].sort((a, b) => (b.peakKw || 0) - (a.peakKw || 0))[0];
    const multi = d.days.length > 1;
    $('em-body').innerHTML = `
      <div class="cu-cards ea-cards">
        ${card('Potrošnja mašina', `${num(t.kwh)} kWh`, multi ? `${dayFull(d.from)} – ${dayFull(d.to)}` : dayFull(d.from))}
        ${card('Prosek na dan', `${num(t.perDay)} kWh`, `${num(t.coveredDays, t.coveredDays % 1 ? 1 : 0)} dana sa zapisima`)}
        ${card('Najveći potrošač', esc(top.label), `${num(top.kwh)} kWh · ${num(top.share * 100)} %`)}
        ${card('Noću i vikendom', `${num(t.offKwh)} kWh`, `${num(t.timedKwh ? t.offKwh / t.timedKwh * 100 : 0)} % potrošnje (noć je 22–06 h)`, t.timedKwh && t.offKwh / t.timedKwh > 0.2 ? 'eps-card-warn' : '')}
        ${card('Najveća istovremena snaga', peak && peak.peakKw ? `${num(peak.peakKw)} kW` : '—', peak && peak.peakKw ? `${esc(peak.name)}, ${dt(peak.peakAt)}` : '')}
      </div>
      ${d.findings.length ? panel('Ključni nalazi', 'Za izabrani period i brojilo', `<div class="ea-findings">${d.findings.map(f => `<div class="ea-finding is-${f.level}"><i data-lucide="${esc(f.icon)}"></i><div><b>${esc(f.title)}</b><p>${esc(f.text)}</p></div></div>`).join('')}</div>`) : ''}
      ${panel('Potrošnja kroz vreme', 'kWh po danu ili mesecu; pet najvećih potrošača posebno, ostale mašine zajedno' + (t.lateKwh >= 1 ? `. Bez ${num(t.lateKwh)} kWh izbrojanih tokom prekida zapisa` : ''), '<div id="em-daily"></div>',
        `<div class="em-tools">${seg(U, 'stack', [['machine', 'Po mašini'], ['meter', 'Po brojilu']])}${seg(U, 'group', [['auto', 'Automatski'], ['day', 'Dan'], ['month', 'Mesec']])}</div>`)}
      <div class="cu-grid2 ea-grid">
        ${panel('Udeo mašina', `Koliko je koja mašina potrošila od ukupno ${num(t.kwh)} kWh`, rankHtml(used))}
        ${panel('Opterećenje brojila', 'Najveći zbir snaga mašina u istoj četvrt sata, po danu, prema odobrenoj snazi', '<div id="em-peak"></div>')}
      </div>
      ${panel('Rad mašina po satima i danima', 'Prosečna snaga po satu dana, ili kWh po danu', '<div id="em-heat"></div>',
        `<div class="em-tools">${seg(U, 'heat', [['hours', 'Po satima'], ['days', 'Po danima']])}<span id="em-hourkind">${seg(U, 'hourKind', [['work', 'Pon–pet'], ['weekend', 'Vikend']])}</span></div>`)}
      ${panel('Uporedni pregled mašina', 'Zbir za izabrani period. Klik na naslov kolone menja redosled.', '<div id="em-table"></div>')}
      <p class="ea-foot">Potrošnja je zbir zapisa na 15 minuta iz PowerStudio-a. Kad brojilo ne šalje zapise, potrošnja se vidi tek iz stanja brojila posle prekida; takvi prekidi su navedeni u delu „Ključni nalazi“. Proseci se računaju samo za vreme za koje zapisi postoje. „Radi“ znači snagu iznad 15 % najveće snage te mašine (a bar 0,3 kW).</p>`;
    $('em-table').innerHTML = machineTableHtml();
    drawDaily(); drawPeak(); drawHeat();
    icons();
  }

  function rankHtml(list) {
    const max = Math.max(...list.map(x => x.kwh), 1);
    return `<div class="em-rank">${list.map((x, i) => `<div class="em-rank-row" title="${esc(x.label)}: ${num(x.kwh)} kWh">
      <span>${esc(x.label)}${x.unconfirmed ? ' <em class="em-q" title="Raspored nije potvrđen">?</em>' : ''}<small>${x.estTo ? 'procena · ' : ''}${esc(x.partLabels ? x.partLabels.join(' + ') : x.line || x.plant)}</small></span>
      <div class="em-rank-bar"><i style="width:${x.kwh / max * 100}%;background:${i < 5 ? C[i] : REST}"></i></div><b>${num(x.kwh)}</b><em>${num(x.share * 100, 1)} %</em></div>`).join('')}</div>`;
  }

  /** Grupisanje dana u mesece kada je period dug */
  function buckets() {
    const days = U.d.days, byMonth = U.group === 'month' || (U.group === 'auto' && days.length > 62);
    const now = iso(new Date());
    if (!byMonth) return { labels: days.map(x => dayLabel(x) + (x === now ? '*' : '')), full: days.map(x => dayFull(x) + (x === now ? ' (dan još traje)' : '')), idx: days.map((_, i) => i), n: days.length, weekend: days.map(weekend) };
    const months = [...new Set(days.map(x => x.slice(0, 7)))];
    return { labels: months.map(m => MONTHS[Number(m.slice(5)) - 1].slice(0, 3) + ' ' + m.slice(2, 4)), full: months.map(monthFull), idx: days.map(x => months.indexOf(x.slice(0, 7))), n: months.length, weekend: months.map(() => false) };
  }

  function drawDaily() {
    const box = $('em-daily');
    if (!box) return;
    const b = buckets(), d = U.d;
    const sum = (arr) => { const out = Array(b.n).fill(0); arr.forEach((v, i) => { out[b.idx[i]] += v; }); return out; };
    let series;
    if (U.stack === 'meter') {
      series = d.meters.map((m, i) => ({ label: m.name, color: C[i % C.length], data: sum(d.devices.filter(x => x.meter === m.meter).reduce((a, x) => a.map((v, j) => v + x.byDay[j]), Array(d.days.length).fill(0))) }));
      const none = d.devices.filter(x => !x.meter);
      if (none.length) series.push({ label: 'Nije raspoređeno', color: OTHER, data: sum(none.reduce((a, x) => a.map((v, j) => v + x.byDay[j]), Array(d.days.length).fill(0))) });
    } else {
      const used = d.units.filter(x => x.kwh > 0), main = used.slice(0, 5), rest = used.slice(5);
      series = main.map((x, i) => ({ label: x.label, color: C[i], data: sum(x.byDay) }));
      if (rest.length) series.push({ label: `Ostale mašine (${rest.length})`, color: REST, data: sum(rest.reduce((a, x) => a.map((v, j) => v + x.byDay[j]), Array(d.days.length).fill(0))) });
    }
    series = series.filter(s => s.data.some(v => v > 0));
    bars(U, 'em-daily', b, series.reverse(), 'kWh');
  }

  /** Naslagani stubići sa zbirom iznad stubca i tabelom */
  function bars(state, id, b, series, unit) {
    const box = $(id);
    const old = state.charts.findIndex(c => c.emId === id);
    if (old >= 0) state.charts.splice(old, 1)[0].destroy();
    const shown = [...series].reverse();
    box.innerHTML = `${legend(shown.map(s => [s.color, s.label]))}<div class="ea-canvas"><canvas role="img" aria-label="Grafikon; iste vrednosti su u tabeli ispod"></canvas></div>
      ${tableToggle(unit, ['Period', ...shown.map(s => s.label), 'Ukupno'], b.full.map((l, i) => [esc(l), ...shown.map(s => num(s.data[i])), `<b>${num(series.reduce((a, s) => a + s.data[i], 0))}</b>`]))}`;
    const totals = {
      id: 'emTotals',
      afterDatasetsDraw(chart) {
        const { ctx } = chart, n = chart.data.labels.length;
        if (chart.chartArea.width / n < 34) return;
        ctx.save(); ctx.font = "600 10px 'Inter', sans-serif"; ctx.fillStyle = INK; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        for (let i = 0; i < n; i++) { const s = chart.data.datasets.reduce((a, x) => a + (x.data[i] || 0), 0); if (s > 0) ctx.fillText(short(s), chart.scales.x.getPixelForValue(i), chart.scales.y.getPixelForValue(s) - 4); }
        ctx.restore();
      }
    };
    const chart = new window.Chart(box.querySelector('canvas'), {
      type: 'bar',
      data: { labels: b.labels, datasets: series.map((s, i) => ({ label: s.label, data: s.data, backgroundColor: s.color, hoverBackgroundColor: s.color, maxBarThickness: 26, borderColor: SURFACE, borderWidth: { top: i === series.length - 1 ? 0 : 2 }, borderSkipped: false, borderRadius: i === series.length - 1 ? { topLeft: 4, topRight: 4 } : 0 })) },
      plugins: [totals],
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: 300 }, layout: { padding: { top: 18 } }, interaction: { mode: 'index', intersect: false },
        scales: {
          x: { stacked: true, grid: { display: false }, border: { color: GRID }, ticks: { font: FONT, autoSkip: true, maxRotation: 0, color: (c) => (b.weekend[c.index] ? '#64748b' : MUTED) } },
          y: { stacked: true, beginAtZero: true, grid: { color: GRID }, border: { display: false }, ticks: { color: MUTED, font: FONT, maxTicksLimit: 6, callback: short } }
        },
        plugins: {
          legend: { display: false },
          tooltip: Object.assign({}, tooltip, {
            filter: (i) => !!i.raw, itemSort: (a, z) => z.datasetIndex - a.datasetIndex,
            callbacks: {
              title: (i) => (i.length ? b.full[i[0].dataIndex] + (b.weekend[i[0].dataIndex] ? ' (vikend)' : '') : ''),
              label: (i) => ` ${i.dataset.label}: ${num(i.raw)} ${unit}`,
              footer: (i) => (i.length > 1 ? `Ukupno: ${num(i.reduce((a, x) => a + x.raw, 0))} ${unit}` : '')
            }
          })
        }
      }
    });
    chart.emId = id;
    state.charts.push(chart);
  }

  function drawPeak() {
    const box = $('em-peak'), d = U.d;
    const list = d.meters.filter(m => m.peakKw);
    if (!list.length) { box.innerHTML = '<div class="ar-tree-empty">Nema podataka o snazi.</div>'; return; }
    const old = U.charts.findIndex(c => c.emId === 'em-peak');
    if (old >= 0) U.charts.splice(old, 1)[0].destroy();
    const labels = d.days.map(dayLabel);
    const sets = [];
    list.forEach((m, i) => {
      sets.push({ label: m.name, data: m.dailyPeak.map(v => v || null), borderColor: C[i], backgroundColor: C[i], borderWidth: 2, pointRadius: d.days.length > 45 ? 0 : 3, pointHoverRadius: 5, spanGaps: false, tension: 0.2 });
      if (m.approvedKw) sets.push({ label: `${m.name}: odobreno`, data: d.days.map(() => m.approvedKw), borderColor: C[i], borderDash: [6, 5], borderWidth: 1.5, pointRadius: 0, pointHoverRadius: 0, approved: true });
    });
    box.innerHTML = `${legend(list.flatMap((m, i) => [[C[i], m.name], ...(m.approvedKw ? [[C[i], `odobreno ${num(m.approvedKw)} kW`, true]] : [])]))}
      <div class="ea-canvas"><canvas role="img" aria-label="Najveća istovremena snaga mašina po danu, po brojilu"></canvas></div>
      <div class="em-peaks">${list.map((m, i) => `<div><i style="background:${C[i]}"></i><span><b>${esc(m.name)}:</b> najviše ${num(m.peakKw)} kW${m.approvedKw ? ` (${num(m.peakKw / m.approvedKw * 100)} % odobrene)` : ''}, ${dt(m.peakAt)}. Tada su radile: ${esc(m.peakParts.map(p => `${p.label} ${num(p.kw, 1)}`).join(', '))} kW.</span></div>`).join('')}</div>
      <p class="ea-foot">Brojilo meri i potrošače koji nisu u SCADA sistemu (rasveta, kompresori, mašine bez brojila), pa je stvarno opterećenje veće. Najveća snaga sa računa je na stranici „Mašine i računi“.</p>`;
    const chart = new window.Chart(box.querySelector('canvas'), {
      type: 'line', data: { labels, datasets: sets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: 300 }, interaction: { mode: 'index', intersect: false },
        scales: { x: { grid: { display: false }, border: { color: GRID }, ticks: { color: MUTED, font: FONT, maxRotation: 0, autoSkip: true } }, y: { beginAtZero: true, grid: { color: GRID }, border: { display: false }, ticks: { color: MUTED, font: FONT, maxTicksLimit: 6, callback: (v) => num(v) + ' kW' } } },
        plugins: { legend: { display: false }, tooltip: Object.assign({}, tooltip, { filter: (i) => !i.dataset.approved && i.raw !== null, callbacks: { title: (i) => (i.length ? dayFull(d.days[i[0].dataIndex]) : ''), label: (i) => ` ${i.dataset.label}: ${num(i.raw, 1)} kW` } }) }
      }
    });
    chart.emId = 'em-peak';
    U.charts.push(chart);
  }

  /* ---------- mape: po satima i po danima ---------- */
  const mix = (a, b, t) => `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * t)).join(',')})`;
  const LOW = [14, 61, 126], HIGH = [157, 200, 247];
  function heatCell(v, max, tip) {
    if (!v || v < 0.05) return `<td class="none" title="${esc(tip)}"></td>`;
    const t = Math.min(1, Math.sqrt(v / max));
    return `<td style="background:${mix(LOW, HIGH, t)};color:${t > 0.55 ? '#0b0f17' : '#e2e8f0'}" title="${esc(tip)}">${v >= 10 ? num(v) : num(v, 1)}</td>`;
  }
  function drawHeat() {
    const box = $('em-heat'), d = U.d, used = d.devices.filter(x => x.kwh > 0);
    if ($('em-hourkind')) $('em-hourkind').style.display = U.heat === 'hours' ? '' : 'none';
    if (U.heat === 'hours') {
      const key = U.hourKind === 'weekend' ? 'weekend' : 'work';
      if (key === 'weekend' && !d.totals.weekendDays) { box.innerHTML = '<div class="ar-tree-empty">U izabranom periodu nema vikenda.</div>'; return; }
      const max = Math.max(...used.flatMap(x => x.hours[key]), 0.01);
      box.innerHTML = `<div class="ea-map-wrap"><table class="ea-map em-heat"><thead><tr><th></th>${Array.from({ length: 24 }, (_, h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>
        ${used.map(x => `<tr><th scope="row">${esc(x.label)}</th>${x.hours[key].map((v, h) => heatCell(v, max, `${x.label}, ${h}–${h + 1} h: prosečno ${num(v, 1)} kW`)).join('')}</tr>`).join('')}</tbody></table></div>
        <p class="ea-foot">Broj u polju je prosečna snaga u kW u tom satu (${key === 'work' ? 'ponedeljak–petak, sa praznicima' : 'subota i nedelja'}). Svetlije je više. Prazno polje: ispod 0,05 kW ili bez zapisa.</p>`;
      return;
    }
    const days = d.days.length > 62 ? d.days.slice(-62) : d.days;
    const off = d.days.length - days.length;
    const max = Math.max(...used.flatMap(x => x.byDay.slice(off)), 0.01);
    box.innerHTML = `<div class="ea-map-wrap"><table class="ea-map em-heat"><thead><tr><th></th>${days.map(x => `<th class="${weekend(x) ? 'em-we' : ''}">${dayLabel(x)}</th>`).join('')}</tr></thead><tbody>
      ${used.map(x => `<tr><th scope="row">${esc(x.label)}</th>${x.byDay.slice(off).map((v, i) => heatCell(v, max, `${x.label}, ${dayFull(days[i])}: ${num(v)} kWh`)).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="ea-foot">kWh po danu${off ? ` (poslednja 62 dana perioda)` : ''}. Vikendi su zatamnjeni u zaglavlju.</p>`;
  }

  function machineTableHtml() {
    const cols = [['label', 'MAŠINA', false], ['meter', 'BROJILO', false], ['kwh', 'kWh', true], ['share', 'UDEO', true], ['runHours', 'SATI RADA', true], ['avgRunKw', 'SNAGA U RADU', true], ['peakKw', 'NAJVEĆA SNAGA', true], ['cos', 'COS φ', true], ['offShare', 'NOĆU I VIKENDOM', true], ['lastTs', 'POSLEDNJI ZAPIS', true]];
    const byKey = (a, b) => (typeof a[U.sort] === 'string' ? String(a[U.sort]).localeCompare(String(b[U.sort])) : (b[U.sort] ?? -1) - (a[U.sort] ?? -1));
    const list = [...U.d.units].sort(byKey);
    const meterName = (m) => (U.d.meters.find(x => x.meter === m) || {}).name || (m ? m : 'nije raspoređena');
    const SILENT = { kvar: 'kvar brojila', prekid: 'brojilo je stalo', dugo: '' };
    const rc = (x) => (x.workCenter ? `<div class="cu-sub" title="Radni centar u NAV-u: ${esc(x.workCenterName)}">${esc([x.workCenter, x.workCenterName === x.label ? '' : x.workCenterName].filter(Boolean).join(' · '))}${x.workCenterUnconfirmed ? ' <em class="em-q" title="Šifra radnog centra nije potvrđena">?</em>' : ''}</div>` : '');
    const row = (x, part) => {
      const parts = x.parts, open = parts && U.open[x.label];
      const name = parts
        ? `<button type="button" class="em-line-btn" data-em-line="${esc(x.label)}" aria-expanded="${!!open}"><i data-lucide="${open ? 'chevron-down' : 'chevron-right'}"></i><b>${esc(x.label)}</b></button><div class="cu-sub">${esc(x.plant)} · zbir: ${esc(x.partLabels.join(' + '))}</div>`
        : `<b>${esc(x.label)}</b>${x.unconfirmed ? ` <span class="eps-tag eps-warn" title="${esc(x.note)}">nepotvrđeno</span>` : ''}${x.estTo ? ' <span class="eps-tag eps-warn" title="Merač je do popravke 28.12.2026. bio pogrešno povezan; potrošnja je procenjena">procena</span>' : ''}<div class="cu-sub">${esc([x.plant, part ? '' : x.line].filter(Boolean).join(' · '))}</div>`;
      const lost = x.silence === 'kvar';
      return `<tr class="${part ? 'em-part' : ''} ${x.kwh || lost ? '' : 'em-dim'}"><td>${name}${rc(x)}</td>
        <td>${esc(meterName(x.meter))}<div class="cu-sub">${esc(x.meter || '')}</div></td>
        <td class="n">${lost && !x.kwh ? '<span class="em-low">nema podataka</span>' : `<b>${num(x.kwh)}</b>${lost ? '<div class="cu-sub em-low">nepotpuno</div>' : ''}`}</td>
        <td class="n"><div class="ea-share"><div><i style="width:${x.share * 100}%"></i></div><span>${num(x.share * 100, 1)} %</span></div></td>
        <td class="n">${lost && !x.kwh ? '—' : num(x.runHours)}</td><td class="n">${x.avgRunKw ? num(x.avgRunKw, 1) + ' kW' : '—'}</td><td class="n">${x.peakKw ? num(x.peakKw, 1) + ' kW' : '—'}${x.powerMismatch ? '<div class="cu-sub em-low">nepouzdano</div>' : ''}</td>
        <td class="n ${x.cos !== null && x.cos < 0.9 && x.kwh >= 100 ? 'em-low' : ''}">${x.cos !== null ? num(x.cos, 2) + (x.capacitive && x.cos < 0.995 ? '<div class="cu-sub">kapacitivno</div>' : '') : '—'}</td>
        <td class="n">${x.kwh ? `${num(x.offShare * 100)} %<div class="cu-sub">${num(x.offKwh)} kWh</div>` : '—'}</td>
        <td class="n ${x.silence === 'kvar' || x.silence === 'prekid' ? 'em-low' : ''}">${dt(x.lastTs)}${SILENT[x.silence] ? `<div class="cu-sub em-low" title="${esc(x.fault || '')}">${SILENT[x.silence]}</div>` : ''}${x.lateKwh >= 1 ? `<div class="cu-sub em-low">${num(x.lateKwh)} kWh tokom prekida</div>` : ''}${x.gapKwh >= 1 ? `<div class="cu-sub em-low">${num(x.gapKwh)} kWh van zbira</div>` : ''}</td></tr>`
        + (open ? U.d.devices.filter(m => parts.includes(m.name)).sort(byKey).map(m => row(m, true)).join('') : '');
    };
    return `<div class="inv-table-wrapper"><table class="inv-camera-table cu-table em-table"><thead><tr>${cols.map(([k, l, n]) => `<th class="${n ? 'n' : ''}"><button type="button" class="em-sort ${U.sort === k ? 'on' : ''}" data-em-sort="${k}">${l}</button></th>`).join('')}</tr></thead><tbody>
      ${list.map(x => row(x, false)).join('')}</tbody></table></div>
      ${U.d.lines.length ? '<p class="ea-foot">Linija je zbir brojila koja mere istu mašinu. Njeni sati rada su vreme kad radi bar jedan deo, a najveća snaga je najveći zbir delova u istoj četvrt sata.</p>' : ''}
      <p class="ea-foot">Cos φ je izračunat iz aktivne i ukupne reaktivne energije (induktivne i kapacitivne) u periodu. Ispod 0,90 je označen.</p>`;
  }

  async function syncNow(what) {
    const b = $('em-sync');
    if (b) { b.disabled = true; b.querySelector('span').textContent = 'Preuzimanje...'; }
    try { await getJson('/api/scada/sync', { method: 'POST', body: JSON.stringify({ what }) }); }
    catch (err) { alert('Preuzimanje nije uspelo: ' + err.message); }
    loadUsage();
  }

  /* ---------- raspored mašina po brojilima ---------- */
  function setupModal() {
    let m = $('em-modal');
    if (m) return m;
    m = document.createElement('div');
    m.id = 'em-modal';
    m.className = 'modal-overlay';
    m.style.display = 'none';
    m.innerHTML = `
      <div class="modal-window modal-glass eq-modal-window" style="max-width: 1400px; width: 96vw;" role="dialog" aria-modal="true" aria-labelledby="em-modal-title">
        <div class="modal-header">
          <div class="modal-title-wrap"><div class="modal-icon-circle"><i data-lucide="settings-2"></i></div>
            <div><h3 class="modal-title" id="em-modal-title">Raspored mašina po brojilima</h3><p class="modal-subtitle">Uređaji iz PowerStudio-a: naziv, pogon, linija, EPS brojilo i radni centar u NAV-u</p></div></div>
          <button class="modal-close-icon" type="button" title="Zatvori" aria-label="Zatvori"><i data-lucide="x"></i></button>
        </div>
        <div class="modal-body-content eps-detail" id="em-modal-body"></div>
        <div class="modal-bottom-actions"><button type="button" class="btn-dark-outline-sm" id="em-refresh-devices"><i data-lucide="list-restart"></i><span>Proveri spisak uređaja u PowerStudio-u</span></button>
          <button type="button" class="btn-dark-outline-sm btn-modal-cancel"><span>Zatvori</span></button></div>
      </div>`;
    document.body.appendChild(m);
    const close = () => { m.style.display = 'none'; if (m.dataset.changed) { delete m.dataset.changed; loadUsage(); } };
    m.addEventListener('click', (e) => {
      if (e.target === m || e.target.closest('.modal-close-icon, .btn-modal-cancel')) return close();
      const save = e.target.closest('[data-em-save]');
      if (save) saveDevice(save);
      if (e.target.closest('#em-refresh-devices')) refreshDevices();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && m.style.display !== 'none') close(); });
    return m;
  }

  async function openSetup() {
    const m = setupModal();
    m.style.display = 'flex';
    icons();
    $('em-modal-body').innerHTML = '<div class="ar-tree-empty">Učitavanje...</div>';
    try {
      const d = await getJson('/api/scada/devices');
      const meters = d.meters;
      const inp = (f, v, max, hint, label) => `<input class="em-in" data-f="${f}" value="${esc(v)}" maxlength="${max}" placeholder="${esc(hint)}" title="${esc(v || label)}" aria-label="${esc(label)}">`;
      const chk = (f, on, label, tip) => `<label class="em-chk" title="${esc(tip || '')}"><input type="checkbox" data-f="${f}" ${on ? 'checked' : ''}>${label}</label>`;
      $('em-modal-body').innerHTML = `<div class="inv-table-wrapper"><table class="inv-camera-table cu-table em-setup"><thead><tr><th>UREĐAJ U POWERSTUDIO-U</th><th>NAZIV I POGON</th><th>LINIJA</th><th>EPS BROJILO</th><th>RADNI CENTAR U NAV-U</th><th>PRAĆENJE</th><th>NAPOMENA I KVAR BROJILA</th><th></th></tr></thead><tbody>
        ${d.devices.map(x => `<tr data-name="${esc(x.name)}"><td><code>${esc(x.name)}</code>${x.in_source ? '' : '<div class="cu-sub em-low">nema ga više u PowerStudio-u</div>'}${x.updated_by ? `<div class="cu-sub">izmenio ${esc(x.updated_by)}</div>` : ''}</td>
          <td>${inp('label', x.label, 60, 'naziv', 'Naziv')}${inp('plant', x.plant, 40, 'pogon', 'Pogon')}</td>
          <td>${inp('line', x.line, 60, '—', 'Linija')}</td>
          <td><select class="em-in" data-f="meter_no" aria-label="Brojilo"><option value="">nije raspoređena</option>${meters.map(mm => `<option value="${esc(mm.meter)}" ${mm.meter === x.meter_no ? 'selected' : ''}>${esc(mm.name)} (${esc(mm.meter)})</option>`).join('')}</select>${chk('unconfirmed', x.unconfirmed, 'nepotvrđeno')}</td>
          <td>${inp('work_center', x.work_center, 20, 'RC…', 'Šifra radnog centra')}${inp('work_center_name', x.work_center_name, 80, 'naziv u NAV-u', 'Naziv radnog centra')}${chk('wc_unconfirmed', x.wc_unconfirmed, 'nepotvrđeno')}</td>
          <td>${chk('active', x.active, 'aktivna')}${chk('continuous', x.continuous, 'stalno šalje', 'Brojilo šalje zapise i kad mašina stoji')}</td>
          <td>${inp('note', x.note, 300, 'napomena', 'Napomena')}${inp('fault', x.fault, 300, 'kvar brojila (prazno: nema)', 'Kvar brojila')}</td>
          <td><button type="button" class="btn-dark-outline-sm" data-em-save><i data-lucide="save"></i><span>Sačuvaj</span></button></td></tr>`).join('')}</tbody></table></div>
        <p class="ea-foot">Mašina pripada brojilu (trafostanici) iz koga se napaja. Razlika između računa i zbira mašina na brojilu prikazuje se kao „nije mereno u SCADA-i“. Neaktivna mašina se ne prikazuje u zbirovima. Mašine sa istom linijom imaju zajednički zbir. „Stalno šalje“: brojilo šalje zapise i kad mašina stoji, pa se upozorenje javlja već posle 3 h bez zapisa; za ostala posle 7 dana. Kad se kvar brojila otkloni, obrišite tekst kvara.</p>`;
      icons();
    } catch (err) { $('em-modal-body').innerHTML = `<div class="ar-tree-empty">Spisak nije učitan: ${esc(err.message)}</div>`; }
  }

  async function saveDevice(btn) {
    const tr = btn.closest('tr'), f = (k) => tr.querySelector(`[data-f="${k}"]`);
    const body = { label: f('label').value, plant: f('plant').value, line: f('line').value, meter_no: f('meter_no').value, unconfirmed: f('unconfirmed').checked, active: f('active').checked, note: f('note').value,
      work_center: f('work_center').value, work_center_name: f('work_center_name').value, wc_unconfirmed: f('wc_unconfirmed').checked, continuous: f('continuous').checked, fault: f('fault').value };
    btn.disabled = true;
    try {
      await getJson('/api/scada/devices/' + encodeURIComponent(tr.dataset.name), { method: 'PUT', body: JSON.stringify(body) });
      btn.querySelector('span').textContent = 'Sačuvano';
      $('em-modal').dataset.changed = '1';
      setTimeout(() => { btn.querySelector('span').textContent = 'Sačuvaj'; btn.disabled = false; }, 1500);
    } catch (err) { btn.disabled = false; alert('Nije sačuvano: ' + err.message); }
  }

  async function refreshDevices() {
    const b = $('em-refresh-devices');
    b.disabled = true;
    try { await getJson('/api/scada/sync', { method: 'POST', body: JSON.stringify({ what: 'uredjaji' }) }); await openSetup(); $('em-modal').dataset.changed = '1'; }
    catch (err) { alert('Provera nije uspela: ' + err.message); }
    b.disabled = false;
  }

  /* ================================================================== */
  /* MAŠINE I RAČUNI                                                     */
  /* ================================================================== */
  const P = { d: null, ym: '', meter: '', charts: [] };

  function compareShell() {
    const root = $('emc-root');
    if (!root || root.dataset.ready) return;
    root.dataset.ready = '1';
    root.innerHTML = '<div id="emc-status"></div><div id="emc-filters" class="ea-filters"></div><div id="emc-body"><div class="ar-tree-empty">Učitavanje...</div></div>';
    root.addEventListener('change', (e) => {
      if (e.target.id === 'emc-month') { P.ym = e.target.value; renderCompare(); }
      if (e.target.id === 'emc-meter') { P.meter = e.target.value; renderCompare(); }
    });
  }

  async function loadCompare() {
    try {
      const [d] = await Promise.all([getJson('/api/scada/compare'), loadChartLib()]);
      P.d = d;
      d.months.forEach(x => x.meters.forEach(m => { m.machines = joinLines(m.machines); }));
      if (!d.months.some(m => m.ym === P.ym)) P.ym = d.months.length ? d.months[d.months.length - 1].ym : '';
      renderCompare();
    } catch (err) { $('emc-body').innerHTML = `<div class="ar-tree-empty">Podaci nisu učitani: ${esc(err.message)}</div>`; }
  }

  function renderCompare() {
    const d = P.d;
    clear(P);
    $('emc-status').innerHTML = statusHtml(d.status);
    if (!d.months.length) {
      $('emc-filters').innerHTML = '';
      $('emc-body').innerHTML = `<div class="ar-tree-empty">Još nema računa za mesece za koje postoje SCADA podaci${d.status.data.first ? ` (od ${dayFull(d.status.data.first)})` : ''}. Učitajte račune za te mesece na strani „Računi za struju“.</div>`;
      return icons();
    }
    const month = d.months.find(m => m.ym === P.ym);
    const meters = month.meters;
    if (!meters.some(m => m.meter === P.meter)) P.meter = meters[0].meter;
    $('emc-filters').innerHTML = `<label>Račun za mesec<select id="emc-month">${d.months.map(m => `<option value="${m.ym}" ${m.ym === P.ym ? 'selected' : ''}>${monthFull(m.ym)}</option>`).join('')}</select></label>
      <label>Brojilo<select id="emc-meter">${meters.map(m => `<option value="${esc(m.meter)}" ${m.meter === P.meter ? 'selected' : ''}>${esc(m.name)} (${esc(m.meter)})</option>`).join('')}</select></label>`;
    const m = meters.find(x => x.meter === P.meter);
    const partial = month.coveredDays < month.days;
    const share = m.invoiceKwh ? m.machinesKwh / m.invoiceKwh : 0;
    const machineCost = m.machines.reduce((a, x) => a + (x.cost || 0), 0);
    $('emc-body').innerHTML = `
      ${partial ? `<div class="ea-note is-warn"><i data-lucide="triangle-alert"></i><span>SCADA podaci u celosti pokrivaju ${month.coveredDays} od ${month.days} dana obračunskog perioda${month.scadaFrom ? ` (zapisi postoje od ${dayFull(month.scadaFrom)})` : ''}. Zbir mašina je zato manji od stvarnog, a razlika do računa veća.</span></div>` : ''}
      ${m.machines.some(x => x.estimated) ? `<div class="ea-note"><i data-lucide="calculator"></i><span>Potrošnja je procenjena: ${esc(m.machines.filter(x => x.estimated).map(x => x.label).join(', '))}. Merači su do popravke 28.12.2026. bili pogrešno povezani, pa je potrošnja izračunata iz faze koja je merila ispravno.</span></div>` : ''}
      ${m.missing.length ? `<div class="ea-note is-warn"><i data-lucide="unplug"></i><span>Potrošnja nedostaje zbog kvara brojila: ${esc(m.missing.map(x => `${x.label} (poslednji zapis ${dt(x.lastTs)})`).join(', '))}. Potrošnja tih mašina bez zapisa je u delu „Nije mereno u SCADA-i“.</span></div>` : ''}
      ${m.unplaced.length ? `<div class="ea-note is-warn"><i data-lucide="unlink"></i><span>Nije u zbiru: ${esc(m.unplaced.map(l => `${l.label} ${num(l.kwh)} kWh`).join(', '))}. Prekid zapisa (${esc(m.unplaced.map(l => `${dt(l.from)} – ${dt(l.to)}`).join('; '))}) prelazi granicu obračuna, pa se ne zna koliki deo pripada ovom računu.</span></div>` : ''}
      <div class="cu-cards ea-cards">
        ${card('Potrošnja na računu', `${num(m.invoiceKwh)} kWh`, `${dayFull(month.from)} – ${dayFull(month.to)}`)}
        ${card('Mašine iz SCADA-e', `${num(m.machinesKwh)} kWh`, `${num(share * 100)} % računa`)}
        ${card('Nije mereno u SCADA-i', `${num(m.otherKwh)} kWh`, partial ? 'razlika do računa; uključuje i dane bez zapisa' : 'razlika do računa: rasveta, kompresori i drugo bez SCADA brojila', m.otherKwh < 0 ? 'ea-card-bad' : '')}
        ${card('Cena kWh', m.price ? `${num(m.price, 2)} RSD` : '—', 'energija, mrežarina po kWh i naknade, sa akcizom, bez PDV-a')}
        ${card('Trošak mašina', `${num(machineCost)} RSD`, 'procena: kWh mašine × cena kWh, bez PDV-a')}
      </div>
      <div class="cu-grid2 ea-grid">
        ${panel('Raspodela potrošnje na brojilu', 'kWh sa računa: mašine iz SCADA-e i razlika koja nije merena u SCADA-i', splitHtml(m))}
        ${panel('Trošak po mašini', `Procena za ${monthFull(month.ym)}, bez PDV-a`, costHtml(m))}
      </div>
      ${panel('Kroz mesece', `${esc(m.name)}: kWh sa računa podeljeni na mašine i razliku koja nije merena u SCADA-i. Zvezdica (*): SCADA ne pokriva ceo period`, '<div id="emc-months"></div>')}
      <div class="cu-grid2 ea-grid">
        ${panel('Snaga', 'Najveća snaga sa računa prema snazi mašina', powerCompareHtml(m))}
        ${panel('Reaktivna energija', 'Sa računa prema zbiru mašina', reactiveHtml(m))}
      </div>
      <p class="ea-foot">Obračunski period računa (npr. 2. jun – 1. jul) poredi se sa SCADA zapisima za iste dane. Cena kWh obuhvata samo delove računa koji rastu sa potrošnjom; stalni troškovi (zakupljena snaga, taksa) nisu raspodeljeni na mašine.</p>`;
    drawMonths();
    icons();
  }

  function splitHtml(m) {
    const total = Math.max(m.invoiceKwh, m.machinesKwh, 1), used = m.machines.filter(x => x.kwh > 0);
    const parts = used.slice(0, 5).map((x, i) => ({ l: x.label, v: x.kwh, c: C[i] }));
    const rest = used.slice(5).reduce((a, x) => a + x.kwh, 0);
    if (rest) parts.push({ l: `Ostale mašine (${used.length - 5})`, v: rest, c: REST });
    if (m.otherKwh > 0) parts.push({ l: 'Nije mereno u SCADA-i', v: m.otherKwh, c: OTHER, hatch: true });
    return `<div class="ea-hundred em-split" role="img" aria-label="${esc(parts.map(p => `${p.l} ${num(p.v)} kWh`).join(', '))}">${parts.map(p => `<div class="${p.hatch ? 'em-hatch' : ''}" style="flex:${p.v / total * 100} 1 0;background-color:${p.c}" title="${esc(p.l)}: ${num(p.v)} kWh (${num(p.v / total * 100, 1)} %)">${p.v / total >= 0.08 ? num(p.v / total * 100) + ' %' : ''}</div>`).join('')}</div>
      <div class="ea-hundred-list">${parts.map(p => `<div><i class="${p.hatch ? 'em-hatch' : ''}" style="background-color:${p.c}"></i><span>${esc(p.l)}</span><b>${num(p.v)} kWh</b><em>${num(p.v / total * 100, 1)} %</em></div>`).join('')}</div>
      ${m.otherKwh < 0 ? '<p class="ea-foot em-low">Mašine su izbrojale više nego račun: proverite raspored mašina po brojilima.</p>' : ''}`;
  }

  function costHtml(m) {
    const list = m.machines.filter(x => x.kwh > 0), max = Math.max(...list.map(x => x.cost || 0), 1);
    if (!list.length) return '<div class="ar-tree-empty">Mašine na ovom brojilu nisu trošile u periodu računa.</div>';
    return `<div class="em-rank">${list.map((x, i) => `<div class="em-rank-row"><span>${esc(x.label)}${x.unconfirmed ? ' <em class="em-q" title="Raspored nije potvrđen">?</em>' : ''}<small title="${esc(x.partsText || '')}">${num(x.kwh)} kWh${x.estimated ? ' · procena' : ''}${x.partsText ? ` (${esc(x.partsText)})` : ''}</small></span>
      <div class="em-rank-bar"><i style="width:${(x.cost || 0) / max * 100}%;background:${i < 5 ? C[i] : REST}"></i></div><b>${x.cost !== null ? num(x.cost) : '—'}</b><em>RSD</em></div>`).join('')}</div>`;
  }

  function powerCompareHtml(m) {
    const rows = [['Odobrena (zakupljena)', m.approvedKw, ''], ['Najveća na računu', m.achievedKw, 'ceo pogon, merena na brojilu'], ['Najveći zbir mašina u istoj četvrt sata', m.machinesPeakKw, m.machinesPeakAt ? dt(m.machinesPeakAt) : '']];
    const max = Math.max(...rows.map(r => r[1] || 0), 1);
    return `<div class="ea-power">${rows.map(([l, v, s], i) => `<div class="ea-power-row"><div><span>${l}</span><b>${v ? num(v, 1) + ' kW' : '—'}</b></div><div class="ea-meter"><i style="width:${(v || 0) / max * 100}%;background:${C[i]}"></i></div><em>${esc(s)}</em></div>`).join('')}</div>
      <p class="ea-foot">${m.achievedKw && m.machinesPeakKw ? `Najveći zbir mašina je ${num(m.machinesPeakKw / m.achievedKw * 100)} % najveće snage sa računa; račun ne kaže kada je ta snaga dostignuta, pa to ne mora biti isti trenutak. ` : ''}Ako je najveća snaga na računu daleko ispod odobrene, zakupljena snaga može da se smanji (vidi „Analiza potrošnje“).</p>`;
  }

  function reactiveHtml(m) {
    if (!m.invoiceKvarh && !m.machinesIe) return '<div class="ar-tree-empty">Reaktivna energija se na ovom brojilu ne meri.</div>';
    const rows = [['Na računu', m.invoiceKvarh], ['Od toga prekomerna (plaća se više)', m.invoiceKvarhExcess], ['Mašine iz SCADA-e (induktivna)', m.machinesIe]];
    const max = Math.max(...rows.map(r => r[1] || 0), 1);
    return `<div class="ea-power">${rows.map(([l, v], i) => `<div class="ea-power-row"><div><span>${l}</span><b>${num(v)} kVArh</b></div><div class="ea-meter"><i style="width:${(v || 0) / max * 100}%;background:${C[i]}"></i></div></div>`).join('')}</div>
      <p class="ea-foot">${m.machinesIe > m.invoiceKvarh ? 'Zbir mašina je veći od reaktivne energije na računu. Uzrok se iz ovih podataka ne vidi. ' : ''}Faktor snage po mašini je u tabeli na strani „Potrošnja mašina“.</p>`;
  }

  function drawMonths() {
    const box = $('emc-months'), list = P.d.months.filter(x => x.meters.some(m => m.meter === P.meter));
    const pick = (x) => x.meters.find(m => m.meter === P.meter);
    const names = [];
    list.forEach(x => pick(x).machines.forEach(mm => { if (mm.kwh > 0 && !names.includes(mm.label)) names.push(mm.label); }));
    const totalBy = (l) => list.reduce((a, x) => a + ((pick(x).machines.find(mm => mm.label === l) || {}).kwh || 0), 0);
    // Isti redosled, pa i iste boje, kao u podeli i trošku za izabrani mesec
    const now = pick(list.find(x => x.ym === P.ym) || list[list.length - 1]).machines.filter(mm => mm.kwh > 0).map(mm => mm.label);
    const rank = (l) => (now.includes(l) ? now.indexOf(l) : 1000);
    names.sort((a, b) => rank(a) - rank(b) || totalBy(b) - totalBy(a));
    const main = names.slice(0, 5), rest = names.slice(5);
    const series = main.map((l, i) => ({ label: l, color: C[i], data: list.map(x => (pick(x).machines.find(mm => mm.label === l) || {}).kwh || 0) }));
    if (rest.length) series.push({ label: `Ostale mašine (${rest.length})`, color: REST, data: list.map(x => pick(x).machines.filter(mm => rest.includes(mm.label)).reduce((a, mm) => a + mm.kwh, 0)) });
    series.push({ label: 'Nije mereno u SCADA-i', color: OTHER, data: list.map(x => Math.max(0, pick(x).otherKwh)) });
    const b = { labels: list.map(x => MONTHS[Number(x.ym.slice(5)) - 1].slice(0, 3) + (x.coveredDays < x.days ? '*' : '')), full: list.map(x => monthFull(x.ym) + (x.coveredDays < x.days ? ` (SCADA ${x.coveredDays}/${x.days} dana)` : '')), weekend: list.map(() => false) };
    bars(P, 'emc-months', b, series.reverse(), 'kWh');
  }

  /* ================================================================== */
  /* MAŠINE UŽIVO                                                        */
  /* ================================================================== */
  const L = { d: null, timer: null, busy: false };
  const STATE = {
    radi: ['Radi', 'eps-ok'], miruje: ['Miruje', 'eps-info'], ugasena: ['Bez veze', 'eps-info'], ne_javlja: ['Brojilo ne javlja', 'eps-bad'], zastarelo: ['Stari podatak', 'eps-warn'], nepoznato: ['Nepoznato', 'eps-warn']
  };

  function liveShell() {
    const root = $('eml-root');
    if (!root || root.dataset.ready) return;
    root.dataset.ready = '1';
    root.innerHTML = '<div id="eml-status"></div><div id="eml-body"><div class="ar-tree-empty">Učitavanje...</div></div>';
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && liveVisible()) loadLive(); });
  }
  const liveVisible = () => { const s = $('tab-eps_live'); return !!s && s.classList.contains('active') && document.visibilityState === 'visible'; };

  function startLive() {
    if (L.timer) clearInterval(L.timer);
    loadLive();
    // Samo dok je strana otvorena i vidljiva: server ionako pita SCADA računar najviše jednom u 50 s
    L.timer = setInterval(() => { if (!liveVisible()) { clearInterval(L.timer); L.timer = null; return; } loadLive(); }, 60_000);
  }

  async function loadLive() {
    if (L.busy) return;
    L.busy = true;
    try { L.d = await getJson('/api/scada/live'); renderLive(); }
    catch (err) { $('eml-body').innerHTML = `<div class="ar-tree-empty">Podaci nisu učitani: ${esc(err.message)}</div>`; }
    finally { L.busy = false; }
  }

  function spark(values, max, lastSlot) {
    const w = 192, h = 34, parts = [];
    let open = null;
    values.forEach((v, i) => {
      if (i > lastSlot || v === null) { open = null; return; }
      if (!open) parts.push(open = []);
      open.push([(i / 95 * w).toFixed(1), (h - Math.min(1, Math.max(0, v) / max) * (h - 2) - 1).toFixed(1)]);
    });
    if (!parts.length) return '';
    const line = (p) => p.map(x => x.join(',')).join(' ');
    return `<svg class="eml-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${parts.map(p => `<polygon points="${p[0][0]},${h} ${line(p)} ${p[p.length - 1][0]},${h}" fill="rgba(51,140,237,0.22)"/><polyline points="${line(p)}" fill="none" stroke="#338ced" stroke-width="1.5" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`).join('')}</svg>`;
  }

  function renderLive() {
    const d = L.d;
    const at = d.at ? new Date(d.at).toLocaleTimeString('sr-Latn-RS', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null;
    $('eml-status').innerHTML = statusHtml(d.status, `<span class="em-live-at">${at ? `Očitano u ${at} · osvežava se svakog minuta` : ''}</span>`);
    if (!d.devices.length) { $('eml-body').innerHTML = '<div class="ar-tree-empty">Nema aktivnih mašina.</div>'; return icons(); }
    const count = (s) => d.devices.filter(x => x.state === s).length;
    const live = (x) => (x.state === 'radi' || x.state === 'miruje') && x.kw > 0 ? x.kw : 0;
    const totalKw = d.devices.reduce((a, x) => a + live(x), 0);
    const todayKwh = d.devices.reduce((a, x) => a + x.todayKwh, 0);
    $('eml-body').innerHTML = `
      ${d.error ? `<div class="ea-note is-warn"><i data-lucide="triangle-alert"></i><span>Trenutne vrednosti nisu dostupne: ${esc(d.error)} Prikazani su zapisi do ${d.lastSlot >= 0 ? `${Math.floor(d.lastSlot / 4)}:${String(d.lastSlot % 4 * 15).padStart(2, '0')}` : 'danas nema zapisa'}.</span></div>` : ''}
      <div class="cu-cards ea-cards">
        ${card('Mašine sada', `${num(totalKw, 1)} kW`, 'zbir trenutnih snaga')}
        ${card('Radi', `${count('radi')} od ${d.devices.length}`, `${count('miruje')} miruje`)}
        ${card('Danas potrošeno', `${num(todayKwh)} kWh`, d.lastSlot >= 0 ? `do ${Math.floor((d.lastSlot + 1) / 4)}:${String((d.lastSlot + 1) % 4 * 15).padStart(2, '0')} h` : '')}
        ${card('Brojila koja ne javljaju', String(count('ne_javlja') + count('zastarelo')), count('ugasena') ? `još ${count('ugasena')} bez veze, verovatno ugašeno sa mašinom` : 'brojilo bez veze ili sa starim podatkom', count('ne_javlja') + count('zastarelo') ? 'eps-card-warn' : '')}
      </div>
      ${d.meters.map(m => meterLiveHtml(m, d.devices.filter(x => (x.meter || null) === m.meter), d.lastSlot)).join('')}
      <p class="ea-foot">Snaga je poslednja vrednost koju je brojilo poslalo. Linija na kartici je prosečna snaga danas po četvrt sata, od ponoći; prekid linije znači da zapisa nema. „Miruje“ znači snagu ispod 15 % najveće snage te mašine u poslednjih 30 dana. „Bez veze“: brojilo se verovatno gasi sa mašinom, pa to samo po sebi nije kvar.</p>`;
    icons();
  }

  function meterLiveHtml(m, list, lastSlot) {
    if (!list.length) return '';
    const kw = list.reduce((a, x) => a + ((x.state === 'radi' || x.state === 'miruje') && x.kw > 0 ? x.kw : 0), 0);
    const order = { radi: 0, miruje: 1, zastarelo: 2, ne_javlja: 3, ugasena: 4, nepoznato: 5 };
    list = [...list].sort((a, b) => order[a.state] - order[b.state] || (b.kw || 0) - (a.kw || 0));
    return `<div class="cu-panel ea-panel"><div class="ea-head"><div><h5>${esc(m.name)}${m.meter ? ` <span class="eps-dim">brojilo ${esc(m.meter)}</span>` : ''}</h5>
        <p>Mašine sada: ${num(kw, 1)} kW${m.approvedKw ? ` od ${num(m.approvedKw)} kW odobrene snage brojila (${num(kw / m.approvedKw * 100)} %)` : ''}</p></div></div>
      ${m.approvedKw ? `<div class="ea-meter em-meter-big"><i style="width:${Math.min(100, kw / m.approvedKw * 100)}%"></i></div>` : ''}
      <div class="eml-grid">${list.map(x => {
        const [label, cls] = STATE[x.state] || STATE.nepoznato;
        const max = Math.max(x.max30 || 0, ...x.spark.map(v => v || 0), 0.5);
        const fresh = x.state === 'radi' || x.state === 'miruje';
        const kw = fresh && x.kw !== null ? Math.max(0, x.kw) : null;
        return `<div class="eml-card is-${x.state}">
          <div class="eml-top"><b>${esc(x.label)}</b><span class="eps-tag ${cls}">${label}</span></div>
          <div class="eml-kw"><strong>${kw !== null ? num(kw, kw < 10 ? 1 : 0) : '—'}</strong><span>kW</span><em>${!fresh ? (x.readAt ? `očitano ${dt(x.readAt)}` : '') : x.pf !== null && kw > 0.3 ? `faktor snage ${num(Math.abs(x.pf), 2)}` : ''}</em></div>
          <div class="ea-meter" title="Trenutna snaga prema najvećoj u poslednjih 30 dana (${num(x.max30 || 0, 1)} kW)"><i style="width:${Math.min(100, (kw || 0) / max * 100)}%"></i></div>
          ${spark(x.spark, max, lastSlot)}
          ${x.state === 'ne_javlja' && x.fault ? `<div class="eml-fault">${esc(x.fault)}</div>` : ''}
          <div class="eml-foot"><span>Danas ${num(x.todayKwh)} kWh</span><span>${esc(x.line || x.plant)}</span></div>
        </div>`;
      }).join('')}</div></div>`;
  }

  /* ------------------------------ ulaz ------------------------------ */
  window.EpsMachines = {
    onTab(tabId) {
      if (tabId === 'eps_machines') { usageShell(); loadUsage(); }
      else if (tabId === 'eps_compare') { compareShell(); loadCompare(); }
      else if (tabId === 'eps_live') { liveShell(); startLive(); }
      else if (L.timer) { clearInterval(L.timer); L.timer = null; }
    }
  };
})();
