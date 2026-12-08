/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - VIDEO NADZOR: DODAJ KAMERU U DOZVOLU
 * Iz liste kamera: izabrana kamera se dodaje u neku kamernu dozvolu (uživo i/ili snimci).
 * Dugme vide samo korisnici koji upravljaju dozvolama (Super admin ili stavka „Dozvole za pristup kamerama“);
 * server proverava pravo pri svakoj izmeni.
 * ==========================================================================
 */
(function () {
  'use strict';

  const API = '/api/access';
  const S = { camId: '', data: null, picked: new Map(), busy: new Set() };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  const notify = (m, t) => { if (typeof window.showToast === 'function') window.showToast(m, t || 'info'); };
  const icons = () => { if (window.lucide && window.lucide.createIcons) window.lucide.createIcons(); };

  const canManage = () => !!(window.UniAccess && window.UniAccess.canManageCameraRoles);

  async function api(url, method, body) {
    const res = await fetch(url, {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* nije JSON */ }
    if (!res.ok || (data && data.success === false)) throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    return data || {};
  }

  /** Dugme u listi kamera (pored dugmeta za dodavanje u monitoring tab) */
  function buttonHtml(camId) {
    if (!camId || !canManage()) return '';
    return `<button type="button" class="cctv-cam-btn cpa-add-btn" onclick="event.stopPropagation(); CameraPermQuickAdd.open('${esc(camId)}')" title="Dodaj kameru u dozvolu" aria-label="Dodaj kameru u dozvolu"><i data-lucide="shield-plus"></i></button>`;
  }

  function openModal() {
    const m = $('modal-cam-perm-add');
    if (!m) return;
    m.classList.remove('modal-closing');
    m.style.display = 'flex';
    icons();
  }

  const VIA = { all: 'sve kamere', recorder: 'snimač', camera: 'pojedinačno' };

  function chipHtml(permId, kind, have, via, picked) {
    const label = kind === 'live' ? 'Uživo' : (kind === 'download' ? 'Preuzimanje' : 'Snimci');
    const icon = kind === 'live' ? 'radio' : (kind === 'download' ? 'download' : 'history');
    if (have) {
      return `<span class="ar-tog on cpa-have" title="Već ima: ${label.toLowerCase()} (${VIA[via] || via})"><i data-lucide="${icon}"></i>${label}<small>${esc(VIA[via] || '')}</small></span>`;
    }
    const on = picked[kind];
    return `<button type="button" class="ar-tog cpa-pick ${on ? 'on' : ''}" data-cpa-perm="${esc(permId)}" data-cpa-kind="${kind}" title="${on ? 'Biće dodato' : 'Klikom se uključuje'}: ${label.toLowerCase()}"><i data-lucide="${icon}"></i>${label}</button>`;
  }

  function render() {
    const host = $('cpa-list');
    if (!host || !S.data) return;
    const cam = S.data.camera;
    $('cpa-camera-info').textContent = `${cam.position || cam.name} · ${cam.ip}${cam.location ? ' · ' + cam.location : ''}${cam.recorder ? ' · snimač ' + cam.recorder : ''}`;
    const perms = S.data.permissions;
    if (!perms.length) {
      host.innerHTML = '<div class="ar-tree-empty">Još nema nijedne kamerne dozvole. Napravite je u VIDEO NADZOR → Dozvole za pristup.</div>';
      return;
    }
    host.innerHTML = perms.map(p => {
      const picked = S.picked.get(p.id) || { live: !p.viaLive, playback: !p.viaPlayback, download: !p.viaDownload && !p.viaPlayback };
      S.picked.set(p.id, picked);
      const full = !!p.viaLive && !!p.viaPlayback && !!p.viaDownload;
      const anySelected = (!p.viaLive && picked.live) || (!p.viaPlayback && picked.playback) || (!p.viaDownload && picked.download);
      const busy = S.busy.has(p.id);
      return `
        <div class="cpa-row ${full ? 'is-full' : ''}">
          <div class="cpa-row-main">
            <b>${esc(p.name)}</b>
            <span>${esc(p.description || `${p.assignments} dodela`)}</span>
          </div>
          <div class="cpa-row-rights">
            ${chipHtml(p.id, 'live', !!p.viaLive, p.viaLive, picked)}
            ${chipHtml(p.id, 'playback', !!p.viaPlayback, p.viaPlayback, picked)}
            ${chipHtml(p.id, 'download', !!p.viaDownload, p.viaDownload, picked)}
          </div>
          <div class="cpa-row-act">
            ${full
              ? '<span class="cpa-done"><i data-lucide="check"></i>Već ima pristup</span>'
              : `<button type="button" class="btn-yellow-solid-sm" data-cpa-add="${esc(p.id)}" ${anySelected && !busy ? '' : 'disabled'}><i data-lucide="${busy ? 'loader' : 'plus'}"></i><span>${busy ? 'Dodavanje...' : 'Dodaj'}</span></button>`}
          </div>
        </div>`;
    }).join('');
    icons();
  }

  async function load() {
    S.data = await api(`${API}/camera-permissions?cameraId=${encodeURIComponent(S.camId)}`);
    render();
  }

  async function open(camId) {
    S.camId = camId;
    S.data = null;
    S.picked = new Map();
    S.busy = new Set();
    const host = $('cpa-list');
    if (host) host.innerHTML = '<div class="ar-tree-empty">Učitavanje dozvola...</div>';
    $('cpa-camera-info').textContent = '';
    openModal();
    try {
      await load();
    } catch (err) {
      if (host) host.innerHTML = `<div class="ar-tree-empty">${esc(err.message)}</div>`;
    }
  }

  async function add(permId) {
    const picked = S.picked.get(permId);
    if (!picked || S.busy.has(permId)) return;
    const perm = S.data.permissions.find(p => p.id === permId);
    S.busy.add(permId);
    render();
    try {
      await api(`${API}/roles/${encodeURIComponent(permId)}/camera-rule`, 'POST', {
        cameraId: S.camId,
        canLive: !!(picked.live && !perm.viaLive),
        canPlayback: !!((picked.playback && !perm.viaPlayback) || (picked.download && !perm.viaDownload)),
        canDownload: !!(picked.download && !perm.viaDownload)
      });
      notify(`Kamera je dodata u dozvolu „${perm.name}“.`, 'success');
      S.picked.delete(permId);
      await load();
    } catch (err) {
      notify(`Nije dodato: ${err.message}`, 'error');
    } finally {
      S.busy.delete(permId);
      render();
    }
  }

  document.addEventListener('click', (e) => {
    const modal = $('modal-cam-perm-add');
    if (!modal || !modal.contains(e.target)) return;
    const pick = e.target.closest('[data-cpa-perm]');
    if (pick) {
      const id = pick.getAttribute('data-cpa-perm');
      const kind = pick.getAttribute('data-cpa-kind');
      const cur = S.picked.get(id) || { live: false, playback: false, download: false };
      cur[kind] = !cur[kind];
      const perm = (S.data.permissions || []).find(x => x.id === id) || {};
      // Preuzimanje važi samo uz snimke
      if (kind === 'download' && cur.download && !perm.viaPlayback) cur.playback = true;
      if (kind === 'playback' && !cur.playback && !perm.viaPlayback) cur.download = false;
      S.picked.set(id, cur);
      render();
      return;
    }
    const addBtn = e.target.closest('[data-cpa-add]');
    if (addBtn) add(addBtn.getAttribute('data-cpa-add'));
  });

  window.CameraPermQuickAdd = { buttonHtml, open };
})();
