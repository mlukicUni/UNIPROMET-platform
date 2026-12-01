/**
 * Naziv kamere kao veza ka pregledu te kamere (/kamera/<id>) u novom tabu.
 * Isti link koji se nalazi u Excel izvozima. Klik na vezu ne otvara/zatvara red u kome se nalazi.
 */
(function () {
  'use strict';
  const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  /** labelHtml mora biti već escape-ovan; bez id-a vraća običan tekst */
  window.camLinkHtml = function (id, labelHtml, title) {
    if (!id) return labelHtml;
    return `<a class="cam-link" href="/kamera/${encodeURIComponent(id)}" target="_blank" rel="noopener" title="${escAttr(title || 'Otvori pregled kamere u novom tabu')}">${labelHtml}</a>`;
  };

  // Hvata klik pre nego što stigne do rukovaoca reda (otvaranje detalja, izbor stavke...)
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a.cam-link');
    if (a) e.stopPropagation();
  }, true);
})();
