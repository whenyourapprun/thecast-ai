(function () {
  function fix() {
    /* 세션 헤더(Sessions 라벨·검색·정렬·새 워크스페이스)와 계정 메뉴(More)는 쓰지 않는다 */
    document.querySelectorAll('[class*="sectionHeader"], [class*="searchButton"]').forEach(function (el) { el.style.display = 'none'; });
    document.querySelectorAll('button[aria-label="Search sessions"], button[aria-label="Add workspace"], button[aria-label="Account menu"]').forEach(function (el) { el.style.display = 'none'; });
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
    if (!hasSessionMenu) applyHidden();
  }

  // Newer servers own the rename/delete menu and filter hidden sessions.
  var hasSessionMenu = !!document.getElementById('sessionMenu');
  var hiddenKey = 'thecast.hiddenSessions';
  function readHidden() {
    try { return JSON.parse(localStorage.getItem(hiddenKey) || '[]'); } catch (e) { return []; }
  }
  function writeHidden(list) {
    try { localStorage.setItem(hiddenKey, JSON.stringify(list)); } catch (e) {}
  }
  function sessionIdOf(row) {
    var k = row && row.getAttribute ? (row.getAttribute('data-row-key') || '') : '';
    return k.indexOf('session:') === 0 ? k.slice(8) : null;
  }
  function applyHidden() {
    var list = readHidden();
    document.querySelectorAll('[role="treeitem"]').forEach(function (row) {
      var id = sessionIdOf(row);
      if (id && list.indexOf(id) >= 0) row.style.display = 'none';
    });
  }
  function closeMenu() {
    var m = document.getElementById('thecast-session-menu');
    if (m) m.remove();
  }
  function showMenu(x, y, row, id) {
    closeMenu();
    var m = document.createElement('div');
    m.id = 'thecast-session-menu';
    m.style.cssText = 'position:fixed;z-index:2147483000;min-width:120px;padding:6px;border-radius:8px;background:#21222c;border:1px solid #44475a;box-shadow:0 8px 24px rgba(0,0,0,.45);font:13px/1.4 system-ui,sans-serif;color:#f8f8f2;';
    var item = document.createElement('div');
    item.textContent = '삭제';
    item.style.cssText = 'padding:6px 10px;border-radius:6px;cursor:pointer;color:#ff5555;';
    item.onmouseenter = function () { item.style.background = '#44475a'; };
    item.onmouseleave = function () { item.style.background = 'transparent'; };
    item.onclick = function () {
      var list = readHidden();
      if (list.indexOf(id) < 0) list.push(id);
      writeHidden(list);
      row.style.display = 'none';
      closeMenu();
    };
    m.appendChild(item);
    document.body.appendChild(m);
    var rect = m.getBoundingClientRect();
    m.style.left = Math.min(x, window.innerWidth - rect.width - 8) + 'px';
    m.style.top = Math.min(y, window.innerHeight - rect.height - 8) + 'px';
  }
  function openLegacyMenu(e) {
    var row = e.target && e.target.closest ? e.target.closest('[role="treeitem"]') : null;
    if (!row) return;
    var id = sessionIdOf(row);
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    showMenu(e.clientX, e.clientY, row, id);
  }
  if (!hasSessionMenu) {
    document.addEventListener('contextmenu', openLegacyMenu, true);
    document.addEventListener('click', closeMenu, true);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenu(); });
  }
  fix();
  if (!window.__thecastHarnessObserver) {
    window.__thecastHarnessObserver = new MutationObserver(fix);
    window.__thecastHarnessObserver.observe(document.body, { childList: true, subtree: true });
  }
})();
