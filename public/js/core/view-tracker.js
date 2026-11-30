/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - PRAĆENJE GLEDANJA KAMERA (javlja serveru koje tokove korisnik gleda)
 * Prati sve <video-stream data-view-ip="..." data-view-mode="single|tab|list|playback" data-view-source="..."> elemente.
 * Tok se računa kao gledan dok video zaista pušta (i dok je prozor pokriven drugim prozorom; skriveni prozor
 * plejer ionako gasi posle 5 s). Server dobija početak, javljanja na ~30 s i kraj; kraj se šalje sa
 * tačnim trenutkom poslednje aktivnosti, a pri zatvaranju prozora preko sendBeacon.
 * ==========================================================================
 */
(function () {
  'use strict';

  const ENDPOINT = '/api/usage/track';
  const TICK_MS = 3000;
  const BEAT_MS = 30000;
  const GRACE_MS = 8000; // toliko sme tok da zastane (baferovanje, ponovno povezivanje) pre nego što se sesija završi

  const live = new Map(); // element -> { sid, ip, mode, source, quality, lastActive }
  let pendingEnd = [];
  let lastSend = 0;
  let sending = false;

  const uid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

  function isActive(el) {
    if (!el.isConnected) return false;
    const v = el.querySelector('video');
    return !!v && v.readyState >= 2 && !v.paused && !v.ended;
  }

  function descriptor(s) {
    return { sid: s.sid, ip: s.ip, mode: s.mode, source: s.source, quality: s.quality };
  }

  async function send(useBeacon) {
    if (sending && !useBeacon) return;
    const active = [...live.values()].map(descriptor);
    const end = pendingEnd.splice(0, 200);
    if (!active.length && !end.length) return;
    const body = JSON.stringify({ active, end });
    lastSend = Date.now();
    if (useBeacon && navigator.sendBeacon) {
      try { navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' })); } catch (e) { /* server zatvara po isteku javljanja */ }
      return;
    }
    sending = true;
    try {
      const res = await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true });
      if (!res.ok && res.status >= 500) throw new Error('server');
    } catch (e) {
      pendingEnd = end.concat(pendingEnd).slice(0, 400); // ponovo pri sledećem javljanju
    } finally {
      sending = false;
    }
  }

  function tick() {
    const now = Date.now();
    const els = new Set(document.querySelectorAll('video-stream[data-view-ip]'));
    let changed = false;

    els.forEach((el) => {
      if (!isActive(el)) return;
      const d = el.dataset;
      let s = live.get(el);
      // Isti element je dobio drugu kameru ili način: prethodna sesija se završava
      if (s && (s.ip !== d.viewIp || s.mode !== (d.viewMode || 'single'))) {
        pendingEnd.push({ sid: s.sid, ago: Math.round((now - s.lastActive) / 1000) });
        live.delete(el);
        s = null;
        changed = true;
      }
      if (!s) {
        s = { sid: uid(), ip: d.viewIp, mode: d.viewMode || 'single', source: d.viewSource || '', quality: d.viewQuality || 'sub', lastActive: now };
        live.set(el, s);
        changed = true;
      }
      s.source = d.viewSource || s.source;
      s.quality = d.viewQuality || s.quality;
      s.lastActive = now;
    });

    live.forEach((s, el) => {
      if (!els.has(el) || now - s.lastActive > GRACE_MS) {
        pendingEnd.push({ sid: s.sid, ago: Math.round((now - s.lastActive) / 1000) });
        live.delete(el);
        changed = true;
      }
    });

    if (changed || (live.size && now - lastSend >= BEAT_MS)) send(false);
  }

  setInterval(tick, TICK_MS);

  // Zatvaranje prozora / odlazak sa stranice: svi otvoreni tokovi se završavaju
  window.addEventListener('pagehide', () => {
    live.forEach((s) => pendingEnd.push({ sid: s.sid, ago: 0 }));
    live.clear();
    send(true);
  });

  window.UniViewTracker = { tick, count: () => live.size };
})();
