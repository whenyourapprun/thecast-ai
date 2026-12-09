(function () {
  function fix() {
    document.querySelectorAll('span.wSkVaW_tabLabel').forEach(function (s) {
      if (s.textContent === 'Chat') s.textContent = '보고';
      else if (s.textContent === 'Trajectory') s.textContent = '작업';
    });
    document.querySelectorAll('span.hHd-Xa_panelTitle').forEach(function (s) {
      var t = s.textContent.trim();
      if (t === 'Plugins' || t === 'Automation tasks' || t === 'More') {
        var row = s.closest('button.hHd-Xa_panelRow');
        if (row) {
          row.style.display = 'none';
          var entry = row.closest('.hHd-Xa_panelEntry'); if (entry) entry.style.display = 'none';
          var anchor = row.closest('.hHd-Xa_moreAnchor'); if (anchor) anchor.style.display = 'none';
        }
      }
    });
    document.querySelectorAll('div.wSkVaW_headerActions').forEach(function (el) {
      if ((el.textContent || '').trim() === 'PTC mode') el.style.display = 'none';
    });
    document.querySelectorAll('[data-slot="conversation.view"] *').forEach(function (el) {
      if (!/column/i.test(String(el.className))) return;
      var mw = parseInt(getComputedStyle(el).maxWidth, 10);
      if (mw >= 600 && mw <= 1000) { el.style.maxWidth = 'none'; el.style.width = '100%'; }
    });
    document.querySelectorAll('[data-slot="conversation.composer.bar"] span, [data-slot="conversation.composer.bar"] div').forEach(function (el) {
      if (el.children.length > 0) return;
      var t = (el.textContent || '').trim();
      if (!/^\d+%$/.test(t)) return;
      var wrap = el.parentElement;
      if (wrap && (wrap.textContent || '').trim() === t) wrap.style.display = 'none';
      else el.style.display = 'none';
    });
  }
  fix();
  if (!window.__thecastHarnessObserver) {
    window.__thecastHarnessObserver = new MutationObserver(fix);
    window.__thecastHarnessObserver.observe(document.body, { childList: true, subtree: true });
  }
})();
