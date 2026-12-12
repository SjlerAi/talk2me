(() => {
  'use strict';

  const configNode = document.getElementById('talk2me-os-config');
  if (!configNode) return;

  const config = JSON.parse(configNode.textContent || '{}');
  const basePath = String(config.basePath || '');
  const layer = document.getElementById('os-window-layer');
  const searchInput = document.getElementById('os-global-search');
  const searchResults = document.getElementById('os-search-results');
  const toastRegion = document.getElementById('os-toast-region');
  const taskbarItems = document.getElementById('os-taskbar-items');
  const shell = document.getElementById('talk2me-os');
  const sidebarToggle = document.getElementById('os-sidebar-toggle');
  const windowGeometry = window.Talk2MeWindowGeometry;
  const windowInset = windowGeometry.DEFAULT_INSET;
  const supplierKey = 'talk2me-os-v6-suppliers';
  const notesKey = `talk2me-os-v6-notes-${config.user?.id || 'user'}`;
  function auditWindow(eventType, options, outcome='success') {
    if (!window.Talk2MeUsage?.track) return;
    const key = String(options?.appKey || options?.id || 'window')
      .replace(/[^a-z0-9:_-]/gi,'').slice(0,80) || 'window';
    const kind = key.startsWith('managed-launcher:') ? 'external_embedded'
      : key.startsWith('supplier:') ? 'external_supplier'
      : key === 'customer' ? 'crm_customer'
      : options?.url ? 'crm' : 'native';
    let routePath=location.pathname;
    if(options?.url) {
      try {const url=new URL(options.url,location.href);
        if(url.origin===location.origin)routePath=url.pathname;
      }catch (_) {}
    }
    window.Talk2MeUsage.track({
      event_type:eventType,screen_key:key,module_name:kind.startsWith('external')?'external_portal':'crm_window',
      route_path:routePath,window_key:key,window_kind:kind,outcome
    });
  }
  const sidebarPreferenceKey = `talk2me-os-sidebar-collapsed-${config.user?.id || 'user'}`;

  function renderSidebar(state) {
    shell.classList.toggle('is-sidebar-collapsed', state.collapsed);
    shell.classList.toggle('has-work-windows', state.hasOpenWindows);
    shell.classList.toggle('has-maximized-window', state.maximized);
    sidebarToggle.setAttribute('aria-expanded', String(!state.collapsed));
    sidebarToggle.setAttribute('aria-label', state.collapsed ? 'Expand application sidebar' : 'Collapse application sidebar');
    sidebarToggle.title = state.collapsed ? 'Expand application sidebar' : 'Collapse application sidebar';
    sidebarToggle.querySelector('span').textContent = state.collapsed ? '»' : '«';
    sidebarToggle.querySelector('strong').textContent = state.collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  }

  const sidebarState = new window.Talk2MeSidebarState.SidebarState({
    storage: window.localStorage,
    preferenceKey: sidebarPreferenceKey,
    onChange: renderSidebar
  });

  const suppliersDefault = {
    vodacom: { name: 'Vodacom', icon: 'V', url: '' },
    mtn: { name: 'MTN', icon: 'MTN', url: '' },
    telkom: { name: 'Telkom', icon: 'T', url: '' },
    sage: { name: 'Sage', icon: 'S', url: '' }
  };

  const esc = value => String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#039;');

  function toast(title, message) {
    const node = document.createElement('div');
    node.className = 't2m-os-toast';
    node.innerHTML = `<strong>${esc(title)}</strong><span>${esc(message)}</span>`;
    toastRegion.appendChild(node);
    setTimeout(() => node.remove(), 3500);
  }

  function readSuppliers() {
    try {
      const saved = JSON.parse(localStorage.getItem(supplierKey) || '{}');
      return Object.fromEntries(Object.entries(suppliersDefault).map(([key, value]) => [key, { ...value, ...(saved[key] || {}) }]));
    } catch (_) {
      return JSON.parse(JSON.stringify(suppliersDefault));
    }
  }

  const tk2mProductionHost = location.hostname.toLowerCase() === 'crm.tk2m.co.za';
  function panelUrl(url) {
    const parsed = new URL(url, location.href);
    // Links saved before the TK2M migration can still carry the UENT origin
    // or the old /talk2me prefix. Never load those customer pages externally.
    if (tk2mProductionHost) {
      const oldPrefix = new RegExp('^/talk2me(?=/|$)', 'i');
      const oldCrmHost = ['uent.co.za', 'www.uent.co.za'].includes(parsed.hostname.toLowerCase());
      if ((parsed.origin === location.origin || oldCrmHost) && oldPrefix.test(parsed.pathname)) {
        parsed.protocol = location.protocol;
        parsed.host = location.host;
        parsed.pathname = parsed.pathname.replace(oldPrefix, '') || '/';
      }
    }
    if (parsed.origin === location.origin) parsed.searchParams.set('panel', '1');
    return parsed.href;
  }

  // Production-only repair for pages already loaded with the historical UAT
  // stylesheet. An iframe is a separate document: parent CSS cannot override
  // its body::before pseudo-element. Check every frame navigation on the live
  // hostname and only touch a same-origin document showing the old warning.
  function removeLegacyUatBannerFromFrame(frame) {
    if (!tk2mProductionHost) return false;
    try {
      const child = frame.contentDocument;
      if (!child?.body || new URL(child.URL).origin !== location.origin) return false;
      const warningStyleLinks = [...child.querySelectorAll('link[rel~="stylesheet"]')].filter(link => {
        try {
          const url = new URL(link.href, child.baseURI);
          return url.origin === location.origin && url.pathname === '/public/uat-safety.css';
        } catch (_) { return false; }
      });
      let pseudoContent = '';
      try { pseudoContent = String(frame.contentWindow.getComputedStyle(child.body, '::before').content || ''); }
      catch (_) {}
      if (!warningStyleLinks.length && !pseudoContent.toUpperCase().includes('TALK2ME UAT / TEST')) return false;
      for (const link of warningStyleLinks) link.remove();
      if (!child.getElementById('tk2m-live-remove-stale-uat-banner')) {
        const style = child.createElement('style');
        style.id = 'tk2m-live-remove-stale-uat-banner';
        style.textContent = 'body::before{content:none!important;display:none!important}body{padding-top:0!important}';
        (child.head || child.documentElement).appendChild(style);
      }
      return true;
    } catch (_) { return false; }
  }

  class WindowManager {
    constructor() {
      this.windows = new Map();
      this.z = 100;
      this.cascade = 0;
      this.fitFrame = 0;
      this.onViewportResize = () => this.scheduleFit();
      window.addEventListener('resize', this.onViewportResize);
    }

    syncSidebar() {
      sidebarState.updateWindowCounts({
        internal: this.windows.size,
        maximized: [...this.windows.values()].filter(record => record.maximized).length
      });
    }

    readLayer() {
      return windowGeometry.layerSize(layer.getBoundingClientRect());
    }

    readRect(record) {
      return {
        left: record.node.offsetLeft,
        top: record.node.offsetTop,
        width: record.node.offsetWidth,
        height: record.node.offsetHeight
      };
    }

    applyRect(record, rect) {
      Object.assign(record.node.style, {
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        '--t2m-window-left': `${rect.left}px`,
        '--t2m-window-top': `${rect.top}px`,
        '--t2m-window-width': `${rect.width}px`,
        '--t2m-window-height': `${rect.height}px`
      });
    }

    fitRecord(record, area = this.readLayer()) {
      if (record.minimized) return;
      if (record.maximized) {
        if (record.restore) record.restore = windowGeometry.clampFloatingRect(record.restore, area, windowInset);
        this.applyRect(record, windowGeometry.maximizedRect(area));
        return;
      }
      const target = record.largeRouteWindow && !record.userAdjusted
        ? windowGeometry.defaultFloatingRect(area, windowInset)
        : windowGeometry.clampFloatingRect(this.readRect(record), area, windowInset);
      this.applyRect(record, target);
    }

    fitToArea() {
      const area = this.readLayer();
      for (const record of this.windows.values()) this.fitRecord(record, area);
    }

    scheduleFit() {
      if (this.fitFrame) return;
      this.fitFrame = window.requestAnimationFrame(() => {
        this.fitFrame = 0;
        this.fitToArea();
      });
    }

    open(options) {
      const existing = this.windows.get(options.id);
      if (existing) {
        // Reusing an already-open customer window must not preserve a stale
        // UENT iframe after the new TK2M route has been resolved.
        const existingFrame = existing.node.querySelector('iframe');
        const resolvedUrl = options.url ? panelUrl(options.url) : '';
        let currentUrl = existingFrame?.src;
        if (options.canonicalRoute && existingFrame) {
          try {
            const actual = new URL(existingFrame.contentWindow.location.href);
            if (actual.origin === location.origin) currentUrl = actual.href;
          } catch (_) { /* Pending or cross-origin frame: retain the assigned URL. */ }
        }
        let urlChanged = !existingFrame || (options.canonicalRoute ? currentUrl !== resolvedUrl : existingFrame.src !== resolvedUrl);
        // A plain return to the currently displayed record must retain its
        // existing document, scroll position and record-specific title.
        if (options.canonicalRecord && existingFrame && resolvedUrl && currentUrl) {
          try {
            const actual = new URL(currentUrl), requested = new URL(resolvedUrl);
            const requestedKeys = [...requested.searchParams.keys()].filter(key => key !== 'panel');
            if (actual.origin === requested.origin && actual.pathname === requested.pathname && !requestedKeys.length && !requested.hash) urlChanged = false;
          } catch (_) {}
        }
        // One existing-record editor per customer. Reopening it normally
        // retains the exact current form/draft, including a duplicate review.
        if (options.canonicalEdit && existingFrame) {
          const oldMode = existing.options.editContinuation || '';
          const newMode = options.editContinuation || '';
          if (!newMode || oldMode === newMode) urlChanged = false;
          else if (!window.confirm('Change the edit workflow? Unsaved customer changes in this window will be lost.')) {
            this.restore(options.id); this.focus(options.id); return existing;
          }
        }
        // Tabs share a window, but do not silently lose unsubmitted account selections.
        if (urlChanged && existingFrame && options.id === `route:${basePath}/clients/assignment-centre`) {
          try {
            if (existingFrame.contentDocument?.querySelector('[data-bulk-claim-checkbox]:checked') &&
                !window.confirm('Change the account view and clear the current unsubmitted selection?')) {
              this.restore(options.id);
              return existing;
            }
          } catch (_) {}
        }
        // Customers filters are one business window, but row-level drafts
        // must not be silently discarded when that window changes its view.
        if (urlChanged && existingFrame && options.canonicalRoute && options.id === `route:${basePath}/backoffice/clients`) {
          try {
            const doc = existingFrame.contentDocument;
            const assignmentDirty = [...(doc?.querySelectorAll('[data-assignment-form] select[data-original-value]') || [])]
              .some(select => select.value !== select.dataset.originalValue);
            const archiveDirty = [...(doc?.querySelectorAll('.prospect-archive-form textarea[name="reason"]') || [])]
              .some(input => input.value !== input.defaultValue);
            if ((assignmentDirty || archiveDirty) &&
                !window.confirm('Change the Customers view and discard unsubmitted assignment or archive changes?')) {
              this.restore(options.id); this.focus(options.id); return existing;
            }
          } catch (_) {}
        }
        if (resolvedUrl && urlChanged) {
          existing.options = { ...existing.options, ...options };
          existing.node.setAttribute('aria-label', options.title);
          existing.node.querySelector('.t2m-os-window-title strong').textContent = options.title;
          existing.node.querySelector('.t2m-os-window-title small').textContent = options.subtitle || 'Talk2Me OS';
          this.render(existing);
        }
        auditWindow('window_reopen', existing.options);
        this.restore(options.id);
        this.focus(options.id);
        return existing;
      }

      const area = this.readLayer();
      const offset = (this.cascade++ % 7) * 24;
      const node = document.createElement('section');
      node.className = 't2m-os-window';
      node.dataset.windowId = options.id;
      node.setAttribute('role', 'dialog');
      node.setAttribute('aria-label', options.title);
      node.innerHTML = `<header class="t2m-os-window-titlebar" data-drag>
        <span class="t2m-os-window-app-icon">${esc(options.icon || '▣')}</span>
        <span class="t2m-os-window-title"><strong>${esc(options.title)}</strong><small>${esc(options.subtitle || 'Talk2Me OS')}</small></span>
        <span class="t2m-os-window-controls">
          <button type="button" data-action="minimize" aria-label="Minimize" title="Minimize">—</button>
          <button type="button" data-action="maximize" aria-label="Maximize" title="Maximize">□</button>
          <button type="button" data-action="close" aria-label="Close" title="Close">×</button>
        </span></header><div class="t2m-os-window-body"></div><span class="t2m-os-window-resize" data-resize></span>`;
      layer.appendChild(node);
      const initialRect = options.url
        ? windowGeometry.defaultFloatingRect(area, windowInset)
        : windowGeometry.clampFloatingRect({
          left: 36 + offset,
          top: 22 + offset,
          width: options.width || 900,
          height: options.height || 620
        }, area, windowInset);
      const record = {
        options,
        node,
        minimized: false,
        maximized: false,
        restore: null,
        largeRouteWindow: Boolean(options.url),
        userAdjusted: false
      };
      this.applyRect(record, initialRect);
      this.windows.set(options.id, record);
      auditWindow('window_open', options);
      record.lastFocusAuditAt = Date.now();
      this.syncSidebar();
      this.install(record);
      this.render(record);
      this.focus(options.id);
      this.sync(options.appKey || options.id);
      this.renderTaskbar();
      return record;
    }

    render(record) {
      const body = record.node.querySelector('.t2m-os-window-body');
      if (record.options.url) {
        body.innerHTML = '<div class="t2m-os-window-loader">Loading application…</div>';
        const frame = document.createElement('iframe');
        frame.title = record.options.title;
        frame.loading = 'eager';
        frame.src = panelUrl(record.options.url);
        // iframe.load waits for every image and script. For same-origin CRM
        // pages, reveal the already parsed document while remaining assets
        // finish in the background. The regular load handler remains a fallback.
        let earlyReadyTimer;
        frame.addEventListener('load', () => {
          window.clearInterval(earlyReadyTimer);
          body.querySelector('.t2m-os-window-loader')?.remove();
          // Run on every navigation, not only the first load: an old Customer
          // 360 or another work screen can navigate inside this same iframe.
          removeLegacyUatBannerFromFrame(frame);
          if (record.options.canonicalRecord) {
            try {
              const doc = frame.contentDocument;
              const actual = new URL(frame.contentWindow.location.href);
              if (actual.origin !== location.origin || actual.pathname.replace(/\/$/, '') !== record.options.recordPath) return;
              // The authenticated record page is the authority for its name.
              // Do not turn generic link text or an error page into its title.
              const heading = doc?.querySelector('[data-tk2m-record-kind]');
              if (heading?.dataset.tk2mRecordKind !== record.options.id.split(':')[0]) return;
              const clean = (value, max) => String(value || '').trim().replace(/\s+/g, ' ').slice(0, max);
              const name = clean(heading.dataset.tk2mRecordName || heading.textContent, 140);
              const detail = clean(heading.dataset.tk2mRecordDetail, 90);
              const short = clean(heading.dataset.tk2mRecordShort || detail, 32);
              if (name) {
                const title = detail ? name + ' · ' + detail : name;
                Object.assign(record.options, {title, taskbarName: name, taskbarDetail: short});
                record.node.setAttribute('aria-label', title);
                record.node.querySelector('.t2m-os-window-title strong').textContent = title;
                frame.title = title;
                this.renderTaskbar(record.node.classList.contains('is-focused') ? record.options.id : undefined);
              }
            } catch (_) {}
          }
        });
        body.appendChild(frame);
        const earlyReadyStarted = Date.now();
        earlyReadyTimer = window.setInterval(() => {
          if (!frame.isConnected || Date.now() - earlyReadyStarted > 5000) {
            window.clearInterval(earlyReadyTimer);
            return;
          }
          try {
            const doc = frame.contentDocument;
            if (!doc || doc.URL === 'about:blank' || doc.readyState === 'loading' || !doc.body?.firstElementChild) return;
            if (new URL(doc.URL).origin !== window.location.origin) return;
            body.querySelector('.t2m-os-window-loader')?.remove();
            window.clearInterval(earlyReadyTimer);
          } catch (_) { /* Cross-origin frames retain the normal load fallback. */ }
        }, 60);
      } else if (record.options.render) {
        record.options.render(body, record);
      }
    }

    install(record) {
      const { node, options } = record;
      node.addEventListener('pointerdown', () => this.focus(options.id));
      node.querySelector('[data-action="close"]').onclick = () => this.close(options.id);
      node.querySelector('[data-action="minimize"]').onclick = () => this.minimize(options.id);
      node.querySelector('[data-action="maximize"]').onclick = () => this.maximize(options.id);
      node.querySelector('[data-drag]').ondblclick = event => {
        if (!event.target.closest('.t2m-os-window-controls')) this.maximize(options.id);
      };
      this.drag(record);
      this.resize(record);
    }

    drag(record) {
      const handle = record.node.querySelector('[data-drag]');
      handle.addEventListener('pointerdown', event => {
        if (event.button !== 0 || record.maximized || event.target.closest('.t2m-os-window-controls')) return;
        event.preventDefault();
        this.focus(record.options.id);
        const x = event.clientX, y = event.clientY, left = record.node.offsetLeft, top = record.node.offsetTop;
        handle.setPointerCapture(event.pointerId);
        const move = e => {
          record.userAdjusted = true;
          const target = windowGeometry.clampFloatingRect({
            ...this.readRect(record),
            left: left + e.clientX - x,
            top: top + e.clientY - y
          }, this.readLayer(), windowInset);
          this.applyRect(record, target);
        };
        const done = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', done);
          handle.removeEventListener('pointercancel', done);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', done);
        handle.addEventListener('pointercancel', done);
      });
    }

    resize(record) {
      const handle = record.node.querySelector('[data-resize]');
      handle.addEventListener('pointerdown', event => {
        if (event.button !== 0 || record.maximized) return;
        event.preventDefault(); event.stopPropagation();
        const x = event.clientX, y = event.clientY, width = record.node.offsetWidth, height = record.node.offsetHeight;
        handle.setPointerCapture(event.pointerId);
        const move = e => {
          record.userAdjusted = true;
          const target = windowGeometry.clampFloatingRect({
            ...this.readRect(record),
            width: width + e.clientX - x,
            height: height + e.clientY - y
          }, this.readLayer(), windowInset);
          this.applyRect(record, target);
        };
        const done = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', done);
          handle.removeEventListener('pointercancel', done);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', done);
        handle.addEventListener('pointercancel', done);
      });
    }

    focus(id) {
      const record = this.windows.get(id); if (!record) return;
      const wasFocused = record.node.classList.contains('is-focused');
      const now = Date.now();
      // Only log a new focus after switching windows; prevent noisy mouse-down
      // events and drag operations from writing repeated audit rows.
      if (!wasFocused && (!record.lastFocusAuditAt || now-record.lastFocusAuditAt>=60000)) {
        record.lastFocusAuditAt=now;
        auditWindow('window_focus',record.options);
      }
      this.windows.forEach(item => item.node.classList.remove('is-focused'));
      record.node.classList.add('is-focused');
      record.node.style.zIndex = String(++this.z);
      this.renderTaskbar(id);
    }

    minimize(id) {
      const record = this.windows.get(id); if (!record) return;
      if (!record.minimized) auditWindow('window_minimize',record.options);
      record.minimized = true; record.node.classList.add('is-minimized');
      this.sync(record.options.appKey || id);
      this.renderTaskbar();
    }

    restore(id) {
      const record = this.windows.get(id); if (!record) return;
      if(record.minimized) auditWindow('window_restore',record.options);
      record.minimized = false; record.node.classList.remove('is-minimized');
      this.fitRecord(record);
      this.sync(record.options.appKey || id);
      this.focus(id);
    }

    maximize(id) {
      const record = this.windows.get(id); if (!record) return;
      auditWindow(record.maximized?'window_unmaximize':'window_maximize',record.options);
      const button = record.node.querySelector('[data-action="maximize"]');
      if (!record.maximized) {
        const area = this.readLayer();
        record.restore = windowGeometry.clampFloatingRect(this.readRect(record), area, windowInset);
        this.applyRect(record, windowGeometry.maximizedRect(area));
        record.node.classList.add('is-maximized'); record.maximized = true;
        button.setAttribute('aria-label', 'Restore');
        button.title = 'Restore';
        button.textContent = '❐';
      } else {
        record.node.classList.remove('is-maximized'); record.maximized = false;
        this.applyRect(record, windowGeometry.clampFloatingRect(record.restore || this.readRect(record), this.readLayer(), windowInset));
        button.setAttribute('aria-label', 'Maximize');
        button.title = 'Maximize';
        button.textContent = '□';
      }
      this.syncSidebar();
      this.focus(id);
    }

    close(id) {
      const record = this.windows.get(id); if (!record) return;
      auditWindow('window_close',record.options);
      const appKey = record.options.appKey || id;
      record.node.remove(); this.windows.delete(id); this.sync(appKey);
      this.syncSidebar();
      this.renderTaskbar();
    }

    sync(appKey) {
      const related = [...this.windows.values()].filter(item => (item.options.appKey || item.options.id) === appKey);
      document.querySelectorAll(`[data-os-app="${CSS.escape(appKey)}"]`).forEach(button => {
        button.classList.toggle('is-open', related.length > 0);
        button.classList.toggle('is-minimized', related.length > 0 && related.every(item => item.minimized));
      });
    }

    renderTaskbar(activeId) {
      if (!taskbarItems) return;
      taskbarItems.innerHTML = [...this.windows.entries()].map(([id, record]) => `<button type="button" class="t2m-os-taskbar-item ${record.minimized ? 'is-minimized' : ''} ${activeId === id ? 'is-active' : ''}" data-taskbar-window="${esc(id)}" title="${esc(record.options.title)}"><b>${esc(record.options.icon || '▣')}</b><span class="t2m-taskbar-name">${esc(record.options.taskbarName || record.options.title)}</span>${record.options.taskbarDetail ? `<small class="t2m-taskbar-detail">${esc(record.options.taskbarDetail)}</small>` : ''}</button>`).join('');
    }
  }

  const windows = new WindowManager();
  const apps = {
    queue: { id: 'queue', appKey: 'queue', title: 'Queue', icon: '▤', subtitle: 'Open customer work', url: `${basePath}/work-centre?view=all`, width: 1080, height: 670 },
    tasks: { id: 'tasks', appKey: 'tasks', title: 'Tasks', icon: '✓', subtitle: 'My active work', url: `${basePath}/tasks`, width: 1000, height: 650 },
    messages: { id: 'messages', appKey: 'messages', title: 'Messages', icon: '●', subtitle: 'Staff communication', url: `${basePath}/tasks?view=active`, width: 960, height: 640 },
    notifications: { id: 'notifications', appKey: 'notifications', title: 'Notifications', icon: '🔔', subtitle: 'New and overdue work', url: `${basePath}/tasks?view=active`, width: 900, height: 610 },
    reports: { id: 'reports', appKey: 'reports', title: 'Reports', icon: '▦', subtitle: 'Management information', url: config.isManagement ? `${basePath}/reports?type=birthdays` : `${basePath}/tasks`, width: 1100, height: 690 }
  };

  function settings() {
    windows.open({ id: 'settings', appKey: 'settings', title: 'Settings', icon: '⚙', width: 760, height: 570, render(body) {
      const suppliers = readSuppliers();
      body.innerHTML = `<div class="t2m-os-native"><h2>Talk2Me OS Settings</h2><p>Configure secure supplier portal links for this workstation.</p><form class="t2m-os-settings-form" id="supplier-settings">${Object.entries(suppliers).map(([key, item]) => `<div class="t2m-os-settings-row"><label for="supplier-${key}">${esc(item.name)}</label><input id="supplier-${key}" name="${key}" type="url" placeholder="https://..." value="${esc(item.url)}"></div>`).join('')}<button class="t2m-os-primary-button" type="submit">Save supplier links</button></form></div>`;
      body.querySelector('form').onsubmit = event => {
        event.preventDefault(); const data = new FormData(event.currentTarget); const next = readSuppliers();
        for (const key of Object.keys(next)) {
          const url = String(data.get(key) || '').trim();
          if (url && !/^https:\/\//i.test(url)) return toast('Link not saved', `${next[key].name} must start with https://`);
          next[key].url = url;
        }
        localStorage.setItem(supplierKey, JSON.stringify(next)); toast('Settings saved', 'Supplier links were saved on this workstation.');
      };
    }});
  }

  function native(app) {
    if (app === 'settings') return settings();
    if (app === 'help') return windows.open({ id: 'help', appKey: 'help', title: 'Help Centre', icon: '?', width: 760, height: 590, render(body) {
      body.innerHTML = `<div class="t2m-os-native"><h2>Talk2Me Help Centre</h2><p>Use this area for the operating manual and role-specific guidance.</p><ul class="t2m-os-help-list"><li><strong>Customer search</strong><br>Find mobile and fixed customers from the universal search bar.</li><li><strong>Supplier systems</strong><br>Open Vodacom, MTN, Telkom or Sage from the top launcher.</li><li><strong>Tasks and messages</strong><br>${config.isLive || config.isStaging ? 'Use My Day for communications, assigned work and your upgrade queue.' : 'Use the left menu to manage assigned work and staff communication.'}</li><li><strong>Windows</strong><br>Move, resize, minimise, restore or maximise any application window.</li><li><strong>Usage history</strong><br>The CRM records screens, saved actions and top-bar window interactions for weekly management review. It does not read external supplier websites or record what you type into them.</li></ul></div>`;
    }});
    if (app === 'notes') return windows.open({ id: 'notes', appKey: 'notes', title: 'Notes', icon: '✎', width: 680, height: 540, render(body) {
      body.innerHTML = '<div class="t2m-os-native t2m-os-notes"><div><h2>My Notes</h2><p>Private notes saved in this browser.</p></div><textarea aria-label="My notes" placeholder="Write a note…"></textarea><small>Saved locally</small></div>';
      const area = body.querySelector('textarea'); area.value = localStorage.getItem(notesKey) || '';
      area.oninput = () => localStorage.setItem(notesKey, area.value);
    }});
    if (app === 'calendar') return windows.open({ id: 'calendar', appKey: 'calendar', title: 'Calendar', icon: '□', width: 780, height: 560, render(body) { body.innerHTML = '<div class="t2m-os-native t2m-os-placeholder"><span>□</span><h2>Calendar</h2><p>The calendar module will be connected in a later phase.</p></div>'; }});
    if (app === 'calculator') return windows.open({ id: 'calculator', appKey: 'calculator', title: 'Calculator', icon: '#', width: 430, height: 570, render(body) {
      const keys = ['C','(',')','÷','7','8','9','×','4','5','6','−','1','2','3','+','0','.','⌫','='];
      body.innerHTML = `<div class="t2m-os-native"><div class="t2m-os-calculator"><input class="t2m-os-calculator-display" aria-label="Calculator display"><div class="t2m-os-calculator-grid">${keys.map(key => `<button type="button" data-key="${key}">${key}</button>`).join('')}</div></div></div>`;
      const display = body.querySelector('input'); body.onclick = event => { const button = event.target.closest('[data-key]'); if (!button) return; const key = button.dataset.key;
        if (key === 'C') display.value = ''; else if (key === '⌫') display.value = display.value.slice(0, -1); else if (key === '=') {
          const expression = display.value.replaceAll('×','*').replaceAll('÷','/').replaceAll('−','-');
          if (!/^[0-9+\-*/().%\s]+$/.test(expression)) return toast('Calculator', 'Unsupported expression.');
          try { const answer = Function(`"use strict";return (${expression})`)(); display.value = Number.isFinite(answer) ? String(answer) : 'Error'; } catch (_) { display.value = 'Error'; }
        } else display.value += key;
      };
    }});
  }

  function openApp(app) { apps[app] ? windows.open(apps[app]) : native(app); }
  // Only known TK2M destinations share a canonical window. Preserve independent
  // record/edit windows, external portals and legacy non-TK2M navigation.
  function canonicalRouteOptions(url) {
    if (!config.isLive && !config.isStaging) return null;
    let destination;
    try { destination = new URL(panelUrl(url)); } catch (_) { return null; }
    if (destination.origin !== location.origin) return null;
    const path = destination.pathname.replace(/\/$/, '');
    const routes = {
      '/approvals': ['Approval Centre', '◆'],
      '/backoffice/clients': ['Customers', 'C'],
      '/clients/assignment-centre': ['Account Assignments', '◇'],
      '/master-register': ['Master Register', 'C'],
      '/grouped-upgrade-accounts': ['Grouped Upgrade Accounts', '↗'],
      '/backoffice/legacy-client-claim-reconciliation': ['Historical Claim Review', '✓'],
      '/backoffice/monthly-import-management': ['Monthly Import Management', '▦'],
      '/data-review': ['Data Review', '✓'],
      '/command-centre': ['Command Centre', '◆'],
      '/upgrade-centre': ['Upgrade Centre', '↗'],
      '/upgrade-worklists': ['Upgrade Work Management', '↗'],
      '/my-responsibilities': ['My Responsibilities', '◆'],
      '/backoffice': ['Administration', '⚙'],
      '/library': ['Library', 'L'],
      '/backoffice/daily-reminders': ['Daily Reminders', '!'],
      '/backoffice/reports/new-contacts': ['New Walk-in Contacts', '▦'],
      '/office-intelligence': ['Office Intelligence', '▦'],
      '/backoffice/staff-usage/daily': ['Daily Screen Usage', '▦'],
      '/backoffice/staff-usage': ['Weekly Detailed Staff Audit', '▦'],
      '/backoffice/staff': ['Staff Management', '⚙'],
      '/backoffice/staff/new': ['Add Staff Member', '⚙']
    };
    if (basePath && !path.startsWith(basePath + '/')) return null;
    const relative = path.slice(basePath.length);
    destination.searchParams.delete('panel');
    destination.pathname = path;
    // The old management-only editor URL is a compatibility entry, not a
    // distinct work window. The server continues to guard that old endpoint.
    const editMatch = relative.match(/^\/customers\/([1-9]\d*)\/details$/) ||
      (['owner','manager'].includes(config.user?.role) ? relative.match(/^\/backoffice\/clients\/([1-9]\d*)\/edit$/) : null);
    if (editMatch && config.isLive) {
      const editPath = basePath + '/customers/' + editMatch[1] + '/details';
      destination.pathname = editPath;
      const requested = destination.searchParams.get('account_required');
      const editContinuation = ['mobile','fixed'].includes(requested) ? requested : '';
      const saved = destination.searchParams.get('saved') === '1';
      destination.search = '';
      if (editContinuation) destination.searchParams.set('account_required',editContinuation);
      if (saved) destination.searchParams.set('saved','1');
      return {id:'route:'+editPath,appKey:'route',title:'Edit Customer Details · #'+editMatch[1],icon:'C',subtitle:'Customer 360',
        url:destination.href,width:1100,height:690,canonicalRoute:true,canonicalEdit:true,editContinuation};
    }
    // Use the same identity for a record opened by search, an account list,
    // a linked line or a return link. Separate record TYPES never collide.
    const recordRoutes = [
      [/^\/customers\/([1-9]\d*)\/360$/, 'customer', 'Customer 360', 'C'],
      [/^\/fixed\/accounts\/([1-9]\d*)$/, 'fixed', 'Fixed Customer 360', 'T'],
      [/^\/mobile-base\/([1-9]\d*)$/, 'mobile-source', 'Mobile Source Record', 'C'],
      [/^\/master-register\/customer\/([^/]+)$/, 'master-account', 'Master Account', 'C'],
      [/^\/master-register\/service\/([^/]+)$/, 'master-service', 'Master Service', 'C'],
      [/^\/backoffice\/staff\/([1-9]\d*)$/, 'staff-profile', 'Staff Profile', '⚙']
    ];
    for (const [pattern, kind, label, icon] of recordRoutes) {
      const match = relative.match(pattern);
      if (!match) continue;
      let recordKey;
      try { recordKey = decodeURIComponent(match[1]); } catch (_) { return null; }
      if (!recordKey || recordKey.length > 180 || /[\/\\\u0000-\u001f]/.test(recordKey)) return null;
      return { id: kind + ':' + recordKey, appKey: kind === 'staff-profile' ? 'route' : 'customer', title: label + ' · ' + recordKey,
        icon, subtitle: label, url: destination.href, width: 1120, height: 700,
        canonicalRoute: true, canonicalRecord: true, recordPath: path };
    }
    if (!Object.prototype.hasOwnProperty.call(routes, relative)) return null;
    const [title, icon] = routes[relative];
    // Assignment and approval views are tabs within the same business function.
    // Preserve the actual query for navigation, but never duplicate their window.
    const singleWindow = ['/approvals','/backoffice/clients','/clients/assignment-centre','/backoffice/staff-usage/daily','/backoffice/staff-usage','/backoffice/staff','/my-responsibilities','/backoffice/daily-reminders','/backoffice/reports/new-contacts','/office-intelligence'].includes(relative);
    const key = singleWindow ? path : path + destination.search + destination.hash;
    return { id: `route:${key}`, appKey: 'route', title, icon, subtitle: 'Talk2Me application',
      url: destination.href, width: 1100, height: 690, canonicalRoute: true };
  }

  // My Day is the existing parent workspace, never a child CRM window.
  // Minimize instead of closing so users can resume unfinished work.
  function returnToWorkspace(url) {
    if (!config.isLive && !config.isStaging) return false;
    let destination;
    try { destination = new URL(panelUrl(url)); } catch (_) { return false; }
    if (destination.origin !== location.origin || destination.pathname.replace(/\/$/, '') !== basePath + '/workspace') return false;
    for (const [id, record] of windows.windows) {
      if (!record.minimized) windows.minimize(id);
    }
    document.querySelector('.t2m-simple-nav [data-home-today]')?.focus();
    return true;
  }

  // Only the verified, successfully saved Details form may retire its own
  // completed edit window. Other open edits, records and drafts are untouched.
  function completeCustomerDetails(source) {
    if (!config.isLive && !config.isStaging) return false;
    const completed = [...windows.windows.values()].find(record => record.node.querySelector('iframe')?.contentWindow === source);
    if (!completed?.options.url) return false;
    let original, actual;
    try {
      original = new URL(panelUrl(completed.options.url));
      actual = new URL(source.location.href);
    } catch (_) { return false; }
    if (original.origin !== location.origin || actual.origin !== location.origin) return false;
    const match = original.pathname.match(/\/customers\/([1-9]\d*)\/details\/?$/);
    if (!match || original.pathname !== basePath + '/customers/' + match[1] + '/details' ||
        actual.pathname.replace(/\/$/, '') !== basePath + '/customers/' + match[1] + '/360' ||
        actual.searchParams.get('details_saved') !== '1') return false;
    const options = canonicalRouteOptions(actual.href);
    if (!options?.canonicalRecord) return false;
    const target = windows.open(options);
    if (!target || target === completed) return false;
    windows.close(completed.options.id);
    return true;
  }

  // A deliberately cancelled editor may close only its own exact customer
  // window, after the child confirms any unsaved draft. Other work is retained.
  function cancelCustomerDetails(source, targetUrl) {
    if (!config.isLive) return false;
    const editor = [...windows.windows.values()].find(record => record.node.querySelector('iframe')?.contentWindow === source);
    if (!editor?.options.canonicalEdit || !editor.options.url) return false;
    let original, actual, target;
    try { original = new URL(editor.options.url); actual = new URL(source.location.href); target = new URL(targetUrl,location.href); } catch (_) { return false; }
    if ([original,actual,target].some(u=>u.origin!==location.origin)) return false;
    const match=original.pathname.match(/\/customers\/([1-9]\d*)\/details\/?$/);
    if(!match||original.pathname!==basePath+'/customers/'+match[1]+'/details'||actual.pathname.replace(/\/$/,'')!==original.pathname||target.pathname.replace(/\/$/,'')!==basePath+'/customers/'+match[1]+'/360') return false;
    const options=canonicalRouteOptions(target.href);
    if(!options?.canonicalRecord)return false;
    const record=windows.open(options);
    if(!record||record===editor)return false;
    windows.close(editor.options.id);
    return true;
  }

  function openRoute(url, title, icon = '▣') {
    if (returnToWorkspace(url)) return;
    return windows.open(canonicalRouteOptions(url) || { id: `route:${url}`, appKey: 'route', title, icon, subtitle: 'Talk2Me application', url, width: 1100, height: 690 });
  }
  function openCustomers() {
    openRoute(`${basePath}/backoffice/clients`, 'Customer Centre', 'C');
  }

  function openSupplier(key) {
    const supplier = readSuppliers()[key];
    function logSupplier(action,outcome='success'){
      window.Talk2MeUsage?.track?.({event_type:action,screen_key:'supplier:'+key,
        module_name:'external_portal',route_path:location.pathname,
        window_key:'supplier:'+key,window_kind:'external_supplier',outcome});
    }
    if (!supplier?.url) {
      logSupplier('external_unconfigured','unconfigured');
      settings();
      return toast(`${supplier?.name || 'Supplier'} not configured`, 'Add the secure portal URL in Settings.');
    }
    windows.open({ id: `supplier:${key}`, appKey: `supplier:${key}`, title: supplier.name, icon: supplier.icon, subtitle: 'External supplier system', width: 1120, height: 690, render(body) {
      body.innerHTML = `<div style="height:100%;display:grid;grid-template-rows:48px 1fr"><div class="t2m-os-supplier-toolbar"><span>${esc(supplier.url)}</span><button class="t2m-os-secondary-button" type="button">Open separately ↗</button></div><iframe title="${esc(supplier.name)}" src="${esc(supplier.url)}"></iframe></div>`;
      body.querySelector('button').onclick = () => {
        window.open(supplier.url, `talk2me-${key}`, 'noopener,noreferrer');
        // With noopener, browsers can return null even when a new window opens.
        // Record a request, not a falsely verified successful or blocked pop-up.
        logSupplier('external_open','requested');
      };
    }});
  }

  document.addEventListener('click', event => {
    if (event.target.closest('#os-sidebar-toggle')) sidebarState.toggleManually();
    const app = event.target.closest('[data-os-app]'); if (app) openApp(app.dataset.osApp);
    const supplier = event.target.closest('[data-os-supplier]'); if (supplier) openSupplier(supplier.dataset.osSupplier);
    if (event.target.closest('[data-os-launch="customers"]')) openCustomers();
    const route = event.target.closest('[data-os-route]'); if (route) openRoute(route.dataset.osRoute, route.dataset.routeTitle || 'Talk2Me', route.dataset.routeIcon || '▣');
    const taskbar = event.target.closest('[data-taskbar-window]'); if (taskbar) {
      const id = taskbar.dataset.taskbarWindow; const record = windows.windows.get(id);
      if (record?.minimized) windows.restore(id); else windows.focus(id);
    }
    const collapse = event.target.closest('[data-widget-collapse]'); if (collapse) {
      const widget = collapse.closest('.t2m-os-desk-widget'); widget.classList.toggle('is-collapsed'); collapse.textContent = widget.classList.contains('is-collapsed') ? '+' : '−';
    }
    if (!event.target.closest('.t2m-os-search')) closeSearch();
  });

  let results = [], timer, controller;
  function closeSearch() { controller?.abort(); results = []; searchResults.hidden = true; searchResults.innerHTML = ''; searchInput.setAttribute('aria-expanded', 'false'); }
  function openCustomer(row) {
    if (!row) return; const fixed = row.record_type === 'fixed';
    let destination;
    try {
      destination = panelUrl(row.url);
      if (tk2mProductionHost && new URL(destination).origin !== location.origin) {
        throw new Error('Customer link points outside the live CRM');
      }
    } catch (_) {
      return toast('Customer link unavailable', 'This customer must open on crm.tk2m.co.za. Refresh the page and search again.');
    }
    const canonical = canonicalRouteOptions(destination);
    const title = row.client_name || canonical?.title || 'Customer';
    const subtitle = [row.account_number, row.cell_number].filter(Boolean).join(' · ') || canonical?.subtitle || 'Customer record';
    windows.open(canonical?.canonicalRecord
      ? { ...canonical, title, subtitle }
      : { id: `${fixed ? 'fixed' : 'customer'}:${row.id}`, appKey: 'customer', title, icon: fixed ? 'T' : 'C', subtitle, url: destination, width: 1120, height: 700 });
    searchInput.value = ''; closeSearch();
  }
  async function search(query) {
    controller?.abort(); controller = new AbortController(); searchResults.hidden = false; searchResults.innerHTML = '<div class="t2m-os-search-message">Searching…</div>';
    try {
      const response = await fetch(`${basePath}/search/all?q=${encodeURIComponent(query)}`, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('Search failed'); results = await response.json(); searchInput.setAttribute('aria-expanded', 'true');
      searchResults.innerHTML = results.length ? results.map((row, index) => `<button type="button" class="t2m-os-search-result" data-result="${index}"><span>${row.service_type === 'voip' ? 'V' : row.service_type === 'fixed' ? 'T' : 'C'}</span><span class="t2m-os-search-result-copy"><strong>${esc(row.client_name || 'Unnamed customer')}</strong><span>${esc([row.cell_number || row.branch_name, row.account_number, row.solution_id || row.handset].filter(Boolean).join(' · '))}</span></span><small>${row.service_type === 'voip' ? 'VOIP' : row.service_type === 'fixed' ? 'FIXED' : row.verification_status === 'needs_conflict_review' || row.verification_status === 'crm_unmapped' ? 'REVIEW' : row.record_type === 'crm' ? 'CRM' : 'MOBILE'}</small></button>`).join('') : `<div class="t2m-os-search-message"><strong>No customer found in your permitted records</strong><br>${esc(query)}</div>`;
      if (results.length === 1 && query.replace(/\D/g, '').length >= 10) openCustomer(results[0]);
    } catch (error) { if (error.name !== 'AbortError') searchResults.innerHTML = '<div class="t2m-os-search-message">Search temporarily unavailable.</div>'; }
  }
  searchInput.oninput = () => { clearTimeout(timer); closeSearch(); const value = searchInput.value.trim(); if (value.length < 2) return; timer = setTimeout(() => search(value), 160); };
  searchInput.onkeydown = event => { if (event.key === 'Escape') closeSearch(); if (event.key === 'Enter' && results.length) { event.preventDefault(); openCustomer(results[0]); } };
  searchResults.onclick = event => { const node = event.target.closest('[data-result]'); if (node) openCustomer(results[Number(node.dataset.result)]); };
  document.addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); searchInput.focus(); } });

  function badge(name, value) { document.querySelectorAll(`[data-badge="${CSS.escape(name)}"]`).forEach(node => { node.textContent = String(value || 0); node.hidden = !value; }); }
  function statusValue(name, value) { document.querySelectorAll(`[data-status="${CSS.escape(name)}"]`).forEach(node => { node.textContent = String(value || 0); }); }
  async function refresh() {
    try {
      const response = await fetch(`${basePath}/api/os/status`, { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!response.ok) return; const status = (await response.json()).status || {};
      badge('queue', status.queueCount); badge('tasks', status.taskCount); badge('messages', status.unreadMessageCount); badge('notifications', status.unreadMessageCount);
      ['overdueTaskCount','dueTodayTaskCount','followUpTodayCount','unreadMessageCount','birthdaysTodayCount','upgradesDueCount','callbacksTodayCount','newProspectsCount'].forEach(name => statusValue(name, status[name]));
    } catch (_) {}
  }
  setInterval(refresh, 15000);
  window.Talk2MeOS = {
    windows, openApp, openSupplier, openRoute, canonicalRouteOptions, returnToWorkspace, completeCustomerDetails, cancelCustomerDetails, refresh, sidebarState,
    setExternalWindowCount(count) { sidebarState.updateWindowCounts({ external: count }); }
  };
  // Approved old bookmarks and new-tab links return to the official OS,
  // not to a second standalone CRM layout. Only audited destinations open.
  if (config.isLive && location.pathname === basePath + '/workspace') {
    const entry = new URL(location.href);
    const target = entry.searchParams.get('open');
    if (target) {
      entry.searchParams.delete('open');
      history.replaceState(history.state, '', entry.pathname + entry.search + entry.hash);
      const options = canonicalRouteOptions(target);
      if (options) windows.open(options);
    }
  }
})();
