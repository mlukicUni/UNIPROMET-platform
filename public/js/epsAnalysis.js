/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - EPS POTROŠNJA: ANALIZA POTROŠNJE
 * Nalazi, grafikoni i računica „šta ako“ iz svih proknjiženih računa. Sve računa server
 * (/api/eps/analysis); ovde se samo crta, a klizači množe iznose koje je server pripremio.
 * ==========================================================================
 */
(function () {
  'use strict';

  const MONTHS = ['januar', 'februar', 'mart', 'april', 'maj', 'jun', 'jul', 'avgust', 'septembar', 'oktobar', 'novembar', 'decembar'];
  // Redosled boja je proveren za daltonizam na tamnoj podlozi; boja uvek prati isti pojam
  const C = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'];
  const SURFACE = '#151a24', INK = '#e2e8f0', MUTED = '#94a3b8', GRID = 'rgba(148,163,184,0.14)';
  const PARTS = [['energija', 'Energija'], ['distribucija', 'Distribucija'], ['reaktivna', 'Prekomerna reaktivna i snaga'], ['naknade', 'Naknade (OIE i efikasnost)'], ['akciza', 'Akciza'], ['pdv', 'PDV i taksa']];
  const METRICS = {
    perDay: { label: 'kWh na dan', f: v => num(v, v < 10 ? 1 : 0), note: 'Boja poredi mesec sa prosekom istog mernog mesta: plavo je ispod proseka, crveno iznad.' },
    price: { label: 'Cena po kWh', f: v => num(v, 2), note: 'Ukupan račun podeljen sa potrošenim kWh (RSD). Svetlije je skuplje. Kod vrlo male potrošnje stalni troškovi dižu cenu.' },
    cos: { label: 'Faktor snage', f: v => num(v, 2), note: 'Ispod 0,95 plaća se prekomerna reaktivna energija (oznaka !).' },
    power: { label: 'Iskorišćena snaga', f: v => num(v * 100) + ' %', note: 'Najveća izmerena snaga u mesecu u odnosu na odobrenu. Iznad 90 % stoji oznaka !.' }
  };
  const S = { d: null, from: '', to: '', site: '', real: false, use: 'kwh', cost: 'rsd', why: 'causes', pair: null, metric: 'perDay', charts: [], req: 0, sc: { reactive: 100, shift: 0, power: false, reserve: 20, idle: false } };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  const icons = () => { if (window.lucide && window.lucide.createIcons) window.lucide.createIcons(); };
  const num = (v, d) => Number(v).toLocaleString('de-DE', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 });
  const rsd = (para) => num(para / 100);
  const short = (v) => (Math.abs(v) >= 1e6 ? num(v / 1e6, 1) + ' mil.' : Math.abs(v) >= 1e4 ? num(v / 1e3) + ' hilj.' : num(v, Math.abs(v) < 100 && v % 1 ? 1 : 0));
  const signed = (v, f) => (v > 0 ? '+' : v < 0 ? '−' : '') + f(Math.abs(v));
  const full = (ym) => `${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}.`;
  const monthLabel = (m) => MONTHS[Number(m.ym.slice(5)) - 1].slice(0, 3) + (new Set(S.d.months.map(x => x.ym.slice(0, 4))).size > 1 ? ` ${m.ym.slice(2, 4)}` : '') + (m.simulated ? '*' : '');

  /* ------------------------------ ljuska i učitavanje ------------------------------ */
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

  function shell() {
    const root = $('eps-an-root');
    if (!root || root.dataset.ready) return;
    root.dataset.ready = '1';
    root.innerHTML = '<div id="eps-an-filters" class="ea-filters"></div><div id="eps-an-body"><div class="ar-tree-empty">Učitavanje...</div></div>';
    root.addEventListener('change', onChange);
    root.addEventListener('input', onInput);
    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-ea-set]');
      if (!b) return;
      const [key, value] = b.dataset.eaSet.split(':');
      if (S[key] === value) return;
      S[key] = value;
      b.parentElement.querySelectorAll('button').forEach(x => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); });
      ({ use: drawUse, cost: drawCost, why: drawWhy, metric: drawMap })[key]();
    });
  }

  function onChange(e) {
    const t = e.target;
    if (t.id === 'ea-pair') { S.pair = t.value; return drawWhy(); }
    if (t.dataset.eaSc) return onInput(e);
    if (t.id === 'ea-from') { S.from = t.value; if (S.to && S.to < S.from) S.to = ''; }
    else if (t.id === 'ea-to') { S.to = t.value; if (S.from && S.from > S.to) S.from = ''; }
    else if (t.id === 'ea-site') S.site = t.value;
    else if (t.id === 'ea-real') S.real = t.checked;
    else return;
    load();
  }
  function onInput(e) {
    const k = e.target.dataset.eaSc;
    if (!k) return;
    S.sc[k] = e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value);
    drawScenario();
  }

  async function load() {
    const req = ++S.req;
    const q = new URLSearchParams();
    if (S.from) q.set('from', S.from);
    if (S.to) q.set('to', S.to);
    if (S.site) q.set('site', S.site);
    if (S.real) q.set('real', '1');
    try {
      const [res] = await Promise.all([fetch('/api/eps/analysis?' + q, { headers: { Accept: 'application/json' } }), loadChartLib()]);
      const d = await res.json().catch(() => null);
      if (!res.ok || !d || d.success === false) throw new Error((d && d.error) || `HTTP ${res.status}`);
      if (req !== S.req) return;
      S.d = d;
      render();
    } catch (err) {
      if (req !== S.req) return;
      clearCharts();
      $('eps-an-body').innerHTML = `<div class="ar-tree-empty">Analiza nije učitana: ${esc(err.message)}</div>`;
    }
  }

  function clearCharts() { S.charts.forEach(c => c.destroy()); S.charts = []; }

  /* ------------------------------ okvir strane ------------------------------ */
  const seg = (key, options) => `<div class="ea-seg" role="group">${options.map(([v, l]) => `<button type="button" data-ea-set="${key}:${v}" class="${S[key] === v ? 'on' : ''}" aria-pressed="${S[key] === v}">${l}</button>`).join('')}</div>`;
  const panel = (title, sub, body, tools) => `<div class="cu-panel ea-panel"><div class="ea-head"><div><h5>${title}</h5><p>${sub}</p></div>${tools || ''}</div>${body}</div>`;
  const legend = (list) => `<div class="ea-legend">${list.map(([c, l]) => `<span><i style="background:${c}"></i>${esc(l)}</span>`).join('')}</div>`;

  function filters() {
    const o = S.d.options;
    const months = (sel, all) => `<option value="">${all}</option>` + o.months.map(m => `<option value="${m.ym}" ${m.ym === sel ? 'selected' : ''}>${full(m.ym)}${m.simulated ? ' *' : ''}</option>`).join('');
    const groups = [...new Set(o.sites.map(s => s.group))];
    $('eps-an-filters').innerHTML = `
      <label>Od<select id="ea-from">${months(S.from, 'prvog računa')}</select></label>
      <label>Do<select id="ea-to">${months(S.to, 'poslednjeg računa')}</select></label>
      <label>Merno mesto<select id="ea-site"><option value="">Sva merna mesta</option>${groups.map(g => `<optgroup label="${esc(g)}">${o.sites.filter(s => s.group === g).map(s => `<option value="${s.id}" ${s.id === S.site ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</optgroup>`).join('')}</select></label>
      ${o.months.some(m => m.simulated) ? `<label class="ea-check"><input type="checkbox" id="ea-real" ${S.real ? 'checked' : ''}>Samo pravi računi</label>` : ''}`;
  }

  function render() {
    const d = S.d;
    clearCharts();
    filters();
    if (d.empty) {
      $('eps-an-body').innerHTML = `<div class="ar-tree-empty">${d.options.months.length ? 'Nema računa za izabrani filter.' : 'Još nema proknjiženih računa.'}</div>`;
      return;
    }
    if (!d.changes.some(c => c.to === S.pair)) S.pair = d.changes.length ? d.changes[d.changes.length - 1].to : null;
    const t = d.totals, sim = d.months.filter(m => m.simulated), gaps = d.months.filter(m => m.missing && !m.hidden);
    const first = d.months[0], last = d.months[d.months.length - 1];
    const trend = t.lastPerDay;
    const card = (label, value, sub, cls) => `<div class="cu-card ${cls || ''}"><span>${label}</span><b>${value}</b><em>${sub}</em></div>`;
    $('eps-an-body').innerHTML = `
      ${sim.length ? `<div class="ea-note"><i data-lucide="flask-conical"></i><span>Zvezdica (*) označava simulirane račune: ${sim.map(m => full(m.ym)).join(', ')} Nalazi i iznosi koji ih uključuju služe za probu.</span></div>` : ''}
      ${gaps.length ? `<div class="ea-note is-warn"><i data-lucide="triangle-alert"></i><span>Nedostaju računi za: ${gaps.map(m => full(m.ym)).join(', ')} Zbirovi ih ne sadrže.</span></div>` : ''}
      <div class="cu-cards ea-cards">
        ${card('Potrošnja', `${num(t.kwh)} kWh`, first === last ? full(first.ym) : `${full(first.ym)} – ${full(last.ym)}`)}
        ${card('Ukupno za plaćanje', `${rsd(t.ukupno)} RSD`, 'sa akcizom i PDV-om')}
        ${card('Prosečna cena', t.price ? `${num(t.price, 2)} RSD/kWh` : '—', 'sa svim troškovima')}
        ${card('Prosek na dan', `${num(t.perDay)} kWh`, trend ? `${full(trend.to)} ${signed(trend.change * 100, v => num(v))} % prema prethodnom` : `${t.days} dana`)}
        ${card('Prekomerna reaktivna i snaga', `${rsd(t.avoidable)} RSD`, `${t.avoidable ? `reaktivna ${rsd(t.reactive)}, snaga ${rsd(t.overPower)}; ` : ''}sa akcizom, bez PDV-a`, t.avoidable ? 'ea-card-bad' : '')}
      </div>
      ${d.findings.length ? panel('Ključni nalazi iz računa', 'Iznosi su za izabrani period, bez PDV-a, sa akcizom', `<div class="ea-findings">${d.findings.map(findingHtml).join('')}</div>`) : ''}
      ${panel('Struktura računa', 'Udeo pojedinih stavki u ukupnom iznosu računa za izabrani period', hundredHtml(t))}
      <div class="cu-grid2 ea-grid">
        ${panel('Potrošnja po mesecima', 'Viša i niža tarifa', '<div id="ea-use"></div>', seg('use', [['kwh', 'kWh'], ['day', 'kWh na dan']]))}
        ${panel('Trošak po mesecima', 'Od čega se sastoji račun', '<div id="ea-cost"></div>', seg('cost', [['rsd', 'RSD'], ['unit', 'RSD po kWh']]))}
        ${panel('Uzroci promene iznosa računa', 'Razlika u odnosu na prethodni mesec', '<div id="ea-why"></div>', d.changes.length ? seg('why', [['causes', 'Po uzroku'], ['sites', 'Po mestu']]) : '')}
        ${panel('Prekomerna reaktivna energija', 'RSD mesečno, bez PDV-a, sa akcizom', '<div id="ea-reactive"></div>')}
      </div>
      ${panel('Mapa mernih mesta', 'Svako merno mesto kroz mesece', '<div id="ea-map"></div>', seg('metric', Object.entries(METRICS).map(([k, m]) => [k, m.label])))}
      <div class="cu-grid2 ea-grid">
        ${panel('Odobrena i iskorišćena snaga', 'Najveća izmerena snaga u periodu prema snazi koja se plaća', powerHtml())}
        ${panel('Simulacija uštede', 'Koliko bi izabrani period bio jeftiniji, bez PDV-a', scenarioHtml())}
      </div>
      ${panel('Merna mesta uporedo', 'Zbir za izabrani period. Ukupno je sa PDV-om, a prekomerne stavke bez PDV-a, sa akcizom.', sitesHtml())}`;
    drawUse(); drawCost(); drawWhy(); drawReactive(); drawMap(); drawScenario();
    icons();
  }

  const findingHtml = (f) => `<div class="ea-finding is-${f.level}"><i data-lucide="${esc(f.icon)}"></i><div><b>${esc(f.title)}</b><p>${esc(f.text)}</p></div>${f.amount ? `<strong>${rsd(f.amount)} RSD</strong>` : ''}</div>`;

  function hundredHtml(t) {
    const list = PARTS.map(([k, l], i) => ({ l, v: t.parts[k], c: C[i], share: t.parts[k] / t.ukupno * 100 })).filter(p => p.v > 0);
    return `<div class="ea-hundred" role="img" aria-label="${esc(list.map(p => `${p.l} ${num(p.share, 1)} %`).join(', '))}">${list.map(p => `<div style="flex:${p.share} 1 0;background:${p.c}" title="${esc(p.l)}: ${num(p.share, 1)} % (${rsd(p.v)} RSD)">${p.share >= 5 ? num(p.share) + ' %' : ''}</div>`).join('')}</div>
      <div class="ea-hundred-list">${list.map(p => `<div><i style="background:${p.c}"></i><span>${p.l}</span><b>${num(p.share, 1)} %</b><em>${rsd(p.v)} RSD</em></div>`).join('')}</div>`;
  }

  /* ------------------------------ grafikoni ------------------------------ */
  /** Zbir iznad stubca */
  const totals = {
    id: 'eaTotals',
    afterDatasetsDraw(chart, _a, opt) {
      if (!opt.format) return;
      const { ctx } = chart, n = chart.data.labels.length;
      if (chart.chartArea.width / n < 44) return;
      ctx.save();
      ctx.font = "600 11px 'Inter', sans-serif"; ctx.fillStyle = INK; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      for (let i = 0; i < n; i++) {
        const sum = chart.data.datasets.reduce((a, s) => a + (s.data[i] || 0), 0);
        if (sum > 0) ctx.fillText(opt.format(sum), chart.scales.x.getPixelForValue(i), chart.scales.y.getPixelForValue(sum) - 5);
      }
      ctx.restore();
    }
  };

  /** Naslagani stubići po mesecima, sa legendom i istim brojkama u tabeli */
  function stacked(id, series, format, unit) {
    const box = $(id), months = S.d.months;
    const old = S.charts.findIndex(c => c.eaId === id);
    if (old >= 0) S.charts.splice(old, 1)[0].destroy();
    const labels = months.map(monthLabel);
    const cell = (v) => (v === null || v === undefined ? '—' : format(v));
    box.innerHTML = `${series.length > 1 ? legend(series.map(s => [s.color, s.label])) : ''}
      <div class="ea-canvas"><canvas role="img" aria-label="Grafikon; iste vrednosti su u tabeli ispod"></canvas></div>
      <details class="ea-table"><summary>Brojke u tabeli (${esc(unit)})</summary><div class="inv-table-wrapper"><table class="inv-camera-table cu-table"><thead><tr><th>MESEC</th>${series.map(s => `<th class="n">${esc(s.label)}</th>`).join('')}<th class="n">Ukupno</th></tr></thead><tbody>
      ${months.map((m, i) => `<tr><td>${esc(full(m.ym))}${m.simulated ? ' *' : ''}</td>${series.map(s => `<td class="n">${cell(s.data[i])}</td>`).join('')}<td class="n"><b>${m.missing ? '—' : format(series.reduce((a, s) => a + (s.data[i] || 0), 0))}</b></td></tr>`).join('')}</tbody></table></div></details>`;
    const font = { family: "'Inter', sans-serif", size: 11 };
    const chart = new window.Chart(box.querySelector('canvas'), {
      type: 'bar',
      data: { labels, datasets: series.map((s, i) => ({ label: s.label, data: s.data, backgroundColor: s.color, hoverBackgroundColor: s.color, maxBarThickness: 24, borderColor: SURFACE, borderWidth: { top: i === series.length - 1 ? 0 : 2 }, borderSkipped: false, borderRadius: i === series.length - 1 ? { topLeft: 4, topRight: 4 } : 0 })) },
      plugins: [totals],
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: 350 }, layout: { padding: { top: 20 } },
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { stacked: true, grid: { display: false }, border: { color: GRID }, ticks: { color: MUTED, font } },
          y: { stacked: true, beginAtZero: true, grid: { color: GRID }, border: { display: false }, ticks: { color: MUTED, font, maxTicksLimit: 6, callback: short } }
        },
        plugins: {
          legend: { display: false }, eaTotals: { format: short },
          tooltip: {
            backgroundColor: '#0b0f17', borderColor: 'rgba(148,163,184,0.3)', borderWidth: 1, titleColor: INK, bodyColor: '#cbd5e1', footerColor: INK, padding: 10, boxPadding: 4,
            filter: (i) => !!i.raw, itemSort: (a, b) => b.datasetIndex - a.datasetIndex,
            callbacks: {
              title: (i) => (i.length ? full(months[i[0].dataIndex].ym) + (months[i[0].dataIndex].simulated ? ' (simuliran)' : '') : ''),
              label: (i) => ` ${i.dataset.label}: ${format(i.raw)}`,
              footer: (i) => (i.length > 1 ? `Ukupno: ${format(i.reduce((a, x) => a + x.raw, 0))} ${unit}` : '')
            }
          }
        }
      }
    });
    chart.eaId = id;
    S.charts.push(chart);
  }

  function drawUse() {
    const day = S.use === 'day', v = (k) => S.d.months.map(m => (m.missing ? null : day ? m[k] / m.days : m[k]));
    stacked('ea-use', [{ label: 'Niža tarifa', color: C[0], data: v('nt') }, { label: 'Viša tarifa', color: C[1], data: v('vt') }], x => num(x), day ? 'kWh na dan' : 'kWh');
  }

  function drawCost() {
    const unit = S.cost === 'unit';
    if (unit && !S.d.totals.kwh) { $('ea-cost').innerHTML = '<div class="ar-tree-empty">Nema potrošnje, pa nema ni cene po kWh.</div>'; return; }
    const series = PARTS.map(([k, label], i) => ({ label, color: C[i], data: S.d.months.map(m => (m.missing || (unit && !(m.vt + m.nt)) ? null : m.parts[k] / 100 / (unit ? m.vt + m.nt : 1))) })).filter(s => s.data.some(Boolean));
    stacked('ea-cost', series, x => num(x, unit ? 2 : 0), unit ? 'RSD po kWh' : 'RSD');
  }

  function drawReactive() {
    const list = S.d.excessSites.map((s, i) => ({ label: s.name, color: C[i % C.length], data: S.d.months.map(m => (m.missing ? null : m.excess[s.id] / 100)) })).filter(s => s.data.some(Boolean));
    if (!list.length) { $('ea-reactive').innerHTML = '<div class="ar-tree-empty">U izabranom periodu nije plaćena prekomerna reaktivna energija.</div>'; return; }
    stacked('ea-reactive', list, x => num(x), 'RSD');
  }

  function drawWhy() {
    const box = $('ea-why'), c = S.d.changes.find(x => x.to === S.pair);
    if (!c) { box.innerHTML = '<div class="ar-tree-empty">Za poređenje su potrebna dva uzastopna meseca.</div>'; return; }
    const list = c[S.why].filter(x => x.value), max = Math.max(...list.map(x => Math.abs(x.value)), 1), diff = c.end - c.start;
    box.innerHTML = `<div class="ea-why-top"><select id="ea-pair" aria-label="Mesec za poređenje">${S.d.changes.map(x => `<option value="${x.to}" ${x.to === S.pair ? 'selected' : ''}>${full(x.from)} → ${full(x.to)}</option>`).join('')}</select>
        <div><b>${signed(diff, rsd)} RSD</b><span>${rsd(c.start)} → ${rsd(c.end)}</span></div></div>
      <div class="ea-div">${list.map(x => `<div class="ea-div-row" title="${esc(x.label)}: ${signed(x.value, rsd)} RSD"><span>${esc(x.label)}</span>
        <div class="ea-div-track"><i class="${x.value > 0 ? 'up' : 'down'}" style="width:${Math.abs(x.value) / max * 50}%"></i></div><b>${signed(x.value, rsd)}</b></div>`).join('')}</div>
      ${legend([['#338ced', 'manji trošak'], ['#eb6263', 'veći trošak']])}
      <p class="ea-foot">${S.why === 'causes' ? 'Potrošeni kWh su obračunati po ceni iz prethodnog meseca; ostatak promene energije su cena i kurs. ' : ''}Zbir stavki je tačno jednak razlici dva računa.</p>`;
  }

  /* ------------------------------ mapa ------------------------------ */
  const mix = (a, b, t) => `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * t)).join(',')})`;
  const LOW = [14, 61, 126], HIGH = [157, 200, 247], MID = [56, 56, 56], RED = [235, 98, 99], BLUE = [51, 140, 237];
  function drawMap() {
    const k = S.metric, M = METRICS[k], d = S.d;
    const rows = d.sites.filter(s => s.cells.some(c => c && c[k] !== null && (k !== 'perDay' || s.kwh > 0)));
    const values = rows.flatMap(s => s.cells.map(c => c && c[k])).filter(v => v !== null && v !== undefined);
    // Mesta sa malom potrošnjom imaju višestruko veću cenu i pojela bi celu skalu
    const sorted = [...values].sort((a, b) => a - b), lo = sorted[0], hi = k === 'price' ? Math.min(sorted[sorted.length - 1], sorted[Math.floor(sorted.length / 2)] * 1.6) : sorted[sorted.length - 1];
    const paint = (v, s) => {
      if (k === 'perDay') {
        const own = s.cells.filter(Boolean).map(c => c.perDay), avg = own.reduce((a, b) => a + b, 0) / own.length, t = Math.max(-1, Math.min(1, (v / avg - 1) / 0.6));
        return { bg: mix(MID, t > 0 ? RED : BLUE, Math.abs(t)), fg: '#fff', tip: `${signed((v / avg - 1) * 100, x => num(x))} % prema proseku mesta` };
      }
      const t = hi > lo ? Math.max(0, Math.min(1, (v - lo) / (hi - lo))) : 0.5;
      return { bg: mix(LOW, HIGH, t), fg: t > 0.5 ? '#0b0f17' : '#fff', tip: M.label };
    };
    const alarm = (v) => (k === 'cos' && v < 0.95) || (k === 'power' && v >= 0.9);
    $('ea-map').innerHTML = rows.length ? `<div class="ea-map-wrap"><table class="ea-map"><thead><tr><th></th>${d.months.map(m => `<th>${esc(monthLabel(m))}</th>`).join('')}</tr></thead><tbody>
      ${rows.map(s => `<tr><th scope="row">${esc(s.name)}</th>${s.cells.map((c, i) => {
        const v = c && c[k];
        if (v === null || v === undefined) return '<td class="none">—</td>';
        const p = paint(v, s);
        return `<td style="background:${p.bg};color:${p.fg}" title="${esc(s.name)}, ${esc(full(d.months[i].ym))}: ${M.f(v)} (${esc(p.tip)})">${M.f(v)}${alarm(v) ? ' <b>!</b>' : ''}</td>`;
      }).join('')}</tr>`).join('')}</tbody></table></div><p class="ea-foot">${M.note}</p>` : '<div class="ar-tree-empty">Za izabrano merno mesto ovaj podatak ne postoji.</div>';
  }

  /* ------------------------------ snaga, šta ako, tabela ------------------------------ */
  function powerHtml() {
    const list = S.d.sites.filter(s => s.peak !== null && s.approved);
    if (!list.length) return '<div class="ar-tree-empty">Za izabrano merno mesto snaga se ne meri.</div>';
    return `<div class="ea-power">${list.map(s => {
      const p = s.peak / s.approved, cls = p >= 1 ? 'is-bad' : p >= 0.9 ? 'is-warn' : '';
      return `<div class="ea-power-row ${cls}" title="${esc(s.name)}: ${num(s.peak, 1)} od ${num(s.approved, 1)} kW"><div><span>${esc(s.name)}</span><b>${num(p * 100)} %${p >= 1 ? ' · prekoračeno' : p >= 0.9 ? ' · blizu granice' : ''}</b></div>
        <div class="ea-meter"><i style="width:${Math.min(100, p * 100)}%"></i></div><em>${num(s.peak, 1)} od ${num(s.approved, 1)} kW</em></div>`;
    }).join('')}</div><p class="ea-foot">Zakupljena snaga se plaća svakog meseca, bez obzira na to koliko se koristi. Prekoračenje se naplaćuje posebno i skuplje.</p>`;
  }

  function scenarioHtml() {
    const c = S.sc, sc = S.d.scenario, range = (k, label, max, off) => `<label class="ea-range ${off ? 'is-off' : ''}"><span>${label}</span><b id="ea-sc-${k}"></b><input type="range" min="0" max="${max}" step="5" value="${c[k]}" data-ea-sc="${k}" ${off ? 'disabled' : ''}></label>`;
    const check = (k, label, off) => `<label class="ea-check ${off ? 'is-off' : ''}"><input type="checkbox" data-ea-sc="${k}" ${c[k] && !off ? 'checked' : ''} ${off ? 'disabled' : ''}><span>${label}</span><b id="ea-sc-${k}"></b></label>`;
    return `<div class="ea-sc-total"><b id="ea-sc-sum"></b><span id="ea-sc-sub"></span></div>
      ${range('reactive', 'Ukloniti prekomernu reaktivnu energiju', 100, !sc.reactive)}
      ${range('shift', 'Prebaciti potrošnju iz više u nižu tarifu', 50, !sc.shiftAll)}
      ${check('power', 'Smanjiti zakupljenu snagu na najveću izmerenu', !sc.power.length)}
      ${range('reserve', 'Rezerva iznad izmerene snage', 50, !sc.power.length)}
      ${check('idle', `Odjaviti mesta bez potrošnje${sc.idle.length ? ` (${esc(sc.idle.map(i => i.name).join('; '))})` : ''}`, !sc.idle.length)}
      <p class="ea-foot">Računa se po cenama sa računa iz perioda. Trošak kompenzacije, promene snage ili rada noću nije uračunat.</p>`;
  }

  function drawScenario() {
    const c = S.sc, sc = S.d.scenario;
    const v = {
      reactive: sc.reactive * c.reactive / 100, shift: sc.shiftAll * c.shift / 100,
      power: c.power ? sc.power.reduce((a, p) => a + Math.max(0, p.approved - p.peak * (1 + c.reserve / 100)) * p.perKw, 0) : 0,
      idle: c.idle ? sc.idle.reduce((a, i) => a + i.amount, 0) : 0
    };
    const sum = v.reactive + v.shift + v.power + v.idle, net = S.d.totals.ukupno - S.d.totals.parts.pdv;
    $('ea-sc-sum').textContent = `${rsd(sum)} RSD manje`;
    $('ea-sc-sub').textContent = `prosečno ${rsd(sum / sc.months)} RSD mesečno, ${num(net ? sum / net * 100 : 0, 1)} % troška bez PDV-a`;
    $('ea-sc-reactive').textContent = `${c.reactive} % · ${rsd(v.reactive)} RSD`;
    $('ea-sc-shift').textContent = `${c.shift} % · ${rsd(v.shift)} RSD`;
    $('ea-sc-reserve').textContent = `${c.reserve} %`;
    $('ea-sc-power').textContent = c.power ? `${rsd(v.power)} RSD` : '';
    $('ea-sc-idle').textContent = c.idle ? `${rsd(v.idle)} RSD` : '';
  }

  function sitesHtml() {
    const list = [...S.d.sites].sort((a, b) => b.ukupno - a.ukupno);
    return `<div class="inv-table-wrapper"><table class="inv-camera-table cu-table ea-sites"><thead><tr><th>MERNO MESTO</th><th class="n">UKUPNO (RSD)</th><th>UDEO U TROŠKU</th><th class="n">kWh</th><th class="n">RSD/kWh</th><th class="n">NIŽA TARIFA</th><th class="n">FAKTOR SNAGE</th><th class="n">PREKOMERNA REAKTIVNA</th><th class="n">PREKOMERNA SNAGA</th></tr></thead><tbody>
      ${list.map(s => `<tr><td><b>${esc(s.name)}</b><div class="cu-sub">${esc(s.group)}</div></td><td class="n"><b>${rsd(s.ukupno)}</b></td><td><div class="ea-share"><div><i style="width:${s.share * 100}%"></i></div><span>${num(s.share * 100, 1)} %</span></div></td>
        <td class="n">${num(s.kwh)}</td><td class="n">${s.price ? num(s.price, 2) : '—'}</td><td class="n">${s.kwh ? num(s.nt / s.kwh * 100) + ' %' : '—'}</td><td class="n">${s.cos ? num(s.cos, 2) : '—'}</td><td class="n">${s.reactive ? rsd(s.reactive) : '—'}</td><td class="n">${s.overPower ? rsd(s.overPower) : '—'}</td></tr>`).join('')}</tbody></table></div>`;
  }

  window.EpsAnalysis = { onTabActivated() { shell(); load(); } };
})();
