(() => {
  'use strict';

  const configNode = document.getElementById('talk2me-os-config');
  if (!configNode || !window.Talk2MeOS?.windows) return;

  const config = JSON.parse(configNode.textContent || '{}');
  const launchers = Array.isArray(config.launchers) ? config.launchers : [];
  const byKey = Object.fromEntries(launchers.map(item => [item.slot_key, item]));
  const windows = window.Talk2MeOS.windows;
  const taskbarItems = document.getElementById('os-taskbar-items');
  const companionWindows = new Map();
  let activeExternalKey = null;
  function auditCompanion(eventType, item, key, outcome='success') {
    // Record only the owner-configured launcher SLOT, never the portal URL or
    // anything typed on Vodacom / MTN / Telkom / Sage websites.
    const slot=String(key||'').replace(/[^a-z0-9_-]/gi,'').slice(0,60);
    if(!slot)return;
    window.Talk2MeUsage?.track?.({
      event_type:eventType,screen_key:'managed-launcher:'+slot,
      module_name:'external_portal',route_path:location.pathname,
      window_key:'managed-launcher:'+slot,window_kind:'external_companion',
      outcome
    });
  }

  function syncSidebar() {
    const openCount = [...companionWindows.values()].filter(record => record.child && !record.child.closed).length;
    window.Talk2MeOS.setExternalWindowCount?.(openCount);
  }

  function esc(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function applyLaunchers(items) {
    const enabled = (Array.isArray(items) ? items : [])
      .filter(item => Number(item.is_enabled) === 1 &&
        !['communications','communication','library','deals','manuals'].includes(String(item.display_name||'').trim().toLowerCase()))
      .sort((left, right) => Number(left.sort_order) - Number(right.sort_order));
    for (const key of Object.keys(byKey)) delete byKey[key];
    for (const item of enabled) byKey[item.slot_key] = item;

    const strip = document.querySelector('.t2m-os-launcher-scroll');
    if (!strip) return;
    strip.querySelectorAll('[data-os-managed-launcher]').forEach(node => node.remove());
    for (const item of enabled) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.osManagedLauncher = item.slot_key;
      const rawLabel = String(item.display_name || '').trim();
      const shortLabel = rawLabel.toLowerCase().includes('knowledge')
        ? 'Know B'
        : (rawLabel.length > 7 ? rawLabel.slice(0, 6) + '…' : rawLabel);
      button.title = rawLabel;
      button.setAttribute('aria-label', rawLabel);
      button.innerHTML = `<strong>${esc(shortLabel)}</strong>`;
      strip.appendChild(button);
    }
    // This is NOT one of the ten owner-configured portal slots. Adding or
    // rearranging external systems can never push Manuals out of last place.
    if (config.isLive) {
      const manuals = document.createElement('button');
      manuals.type = 'button';
      manuals.dataset.osManagedLauncher = 'manuals';
      manuals.className = 't2m-manuals-launcher';
      manuals.title = 'Manuals';
      manuals.setAttribute('aria-label', 'Manuals');
      manuals.innerHTML = '<span class="t2m-brand-mark customer" aria-hidden="true">▤</span><strong>Manuals</strong>';
      strip.appendChild(manuals);
    }
  }

  async function refreshManagedLaunchers() {
    try {
      const response = await fetch(`${config.basePath || ''}/api/os/launchers`, {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) return false;
      const data = await response.json();
      if (!data?.ok || !Array.isArray(data.launchers)) return false;
      applyLaunchers(data.launchers);
      return true;
    } catch (_) {
      return false;
    }
  }

  window.Talk2MeOS.refreshManagedLaunchers = refreshManagedLaunchers;

  function toast(title, message) {
    const region = document.getElementById('os-toast-region');
    if (!region) return;
    const node = document.createElement('div');
    node.className = 't2m-os-toast';
    node.innerHTML = `<strong>${esc(title)}</strong><span>${esc(message)}</span>`;
    region.appendChild(node);
    setTimeout(() => node.remove(), 4200);
  }

  function openInternalRoute(payload) {
    let url;
    try { url = new URL(payload?.url || '', window.location.href); } catch (_) { return; }
    if (url.origin !== window.location.origin) return;
    url.searchParams.delete('panel');

    const title = String(payload?.title || 'Talk2Me').trim().replace(/\s+/g, ' ').slice(0, 90) || 'Talk2Me';
    const icon = String(payload?.icon || 'C').trim().slice(0, 4) || 'C';
    if (window.Talk2MeOS.returnToWorkspace?.(url.href)) return;
    const canonical = window.Talk2MeOS.canonicalRouteOptions?.(url.href);
    if (canonical) return windows.open(canonical);
    const routeKey = `${url.pathname}${url.search}`;

    windows.open({
      id: `route:${routeKey}`,
      appKey: 'route',
      title,
      icon,
      subtitle: 'Talk2Me application',
      url: url.href,
      width: 1100,
      height: 690
    });
  }

  function windowName(key) {
    return `talk2me-companion-${String(key).replace(/[^a-z0-9_-]/gi, '-')}`;
  }

  function companionGeometry() {
    const availableWidth = Number(window.screen?.availWidth || window.outerWidth || 1366);
    const availableHeight = Number(window.screen?.availHeight || window.outerHeight || 768);
    const width = Math.max(820, Math.min(1280, Math.round(availableWidth * 0.82)));
    const height = Math.max(600, Math.min(860, Math.round(availableHeight * 0.84)));
    const browserLeft = Number(window.screenX ?? window.screenLeft ?? 0);
    const browserTop = Number(window.screenY ?? window.screenTop ?? 0);
    const browserWidth = Number(window.outerWidth || availableWidth);
    const browserHeight = Number(window.outerHeight || availableHeight);
    const left = Math.max(0, Math.round(browserLeft + (browserWidth - width) / 2));
    const top = Math.max(0, Math.round(browserTop + Math.max(36, (browserHeight - height) / 2)));
    return { width, height, left, top };
  }

  function companionFeatures(size) {
    return [
      'popup=yes',
      `width=${size.width}`,
      `height=${size.height}`,
      `left=${size.left}`,
      `top=${size.top}`,
      'resizable=yes',
      'scrollbars=yes',
      'status=yes',
      'toolbar=yes',
      'location=yes'
    ].join(',');
  }

  function renderExternalTaskbar() {
    if (!taskbarItems) return;
    taskbarItems.querySelectorAll('[data-external-task]').forEach(node => node.remove());

    for (const [key, record] of companionWindows.entries()) {
      if (!record.child || record.child.closed) continue;
      const wrapper = document.createElement('span');
      wrapper.dataset.externalTask = key;
      wrapper.style.cssText = 'height:34px;display:flex;align-items:center;border:1px solid rgba(0,114,188,.42);border-radius:8px;background:#fff;overflow:hidden;box-shadow:0 2px 8px rgba(32,40,50,.08)';
      wrapper.innerHTML = `<button type="button" data-external-focus="${esc(key)}" title="Bring ${esc(record.item.display_name)} to the front" aria-label="Bring ${esc(record.item.display_name)} to the front" style="cursor:pointer;height:32px;display:flex;align-items:center;gap:7px;padding:0 10px;border:0;background:${activeExternalKey === key ? '#dff1fc' : '#fff'};color:#263746;font-weight:800"><b>${esc(record.item.icon_text || record.item.display_name.slice(0, 1))}</b><span>${esc(record.item.display_name)}</span><small style="color:#0072bc;font-weight:800">open</small></button><button type="button" data-external-close="${esc(key)}" title="Close ${esc(record.item.display_name)}" aria-label="Close ${esc(record.item.display_name)}" style="cursor:pointer;width:32px;height:32px;border:0;border-left:1px solid #d7e0e8;background:#fff;color:#697684;font-size:18px">×</button>`;
      taskbarItems.appendChild(wrapper);
    }
  }

  const originalRenderTaskbar = windows.renderTaskbar.bind(windows);
  windows.renderTaskbar = function renderTaskbarWithExternal(activeId) {
    originalRenderTaskbar(activeId);
    renderExternalTaskbar();
  };

  function rememberCompanion(item, key, child) {
    companionWindows.set(key, {
      item,
      child,
      name: windowName(key)
    });
    activeExternalKey = key;
    syncSidebar();
    renderExternalTaskbar();
  }

  function focusCompanion(key) {
    const record = companionWindows.get(key);
    if (!record || !record.child || record.child.closed) {
      companionWindows.delete(key);
      syncSidebar();
      renderExternalTaskbar();
      const item = byKey[key];
      if (item) openCompanion(item, key);
      return;
    }

    activeExternalKey = key;
    renderExternalTaskbar();
    auditCompanion('external_focus',record.item,key);

    try { record.child.focus(); } catch (_) {}
    setTimeout(() => {
      try { record.child.focus(); } catch (_) {}
    }, 90);
  }

  function closeCompanion(key) {
    const record = companionWindows.get(key);
    if (!record) return;

    const confirmed = window.confirm(`Are you sure you want to close ${record.item.display_name} and return to the Talk2Me workspace?`);
    if (!confirmed) return;

    try {
      if (record.child && !record.child.closed) record.child.close();
    } catch (_) {}
    auditCompanion('external_close',record.item,key,record.child?.closed?'success':'requested');

    companionWindows.delete(key);
    if (activeExternalKey === key) activeExternalKey = null;
    syncSidebar();
    renderExternalTaskbar();
    try { window.focus(); } catch (_) {}
  }

  function openCompanion(item, key) {
    const existing = companionWindows.get(key);
    if (existing?.child && !existing.child.closed) {
      focusCompanion(key);
      return;
    }

    const size = companionGeometry();
    const name = windowName(key);
    const child = window.open('about:blank', name, companionFeatures(size));

    if (!child) {
      auditCompanion('external_blocked',item,key,'blocked');
      toast(`${item.display_name} could not open`, 'Allow pop-ups for this Talk2Me site and try again.');
      return;
    }

    rememberCompanion(item, key, child);
    auditCompanion('external_open',item,key);
    try { child.location.replace(item.portal_url); } catch (_) { child.location.href = item.portal_url; }
    try { child.focus(); } catch (_) {}
  }

  function openManagedLauncher(key) {
    if(key==='manuals' && config.isLive){
      window.open(`${config.basePath || ''}/manuals`,'_blank','noopener');
      return;
    }
    const item = byKey[key];
    if (!item) return;

    if (!item.portal_url) {
      auditCompanion('external_unconfigured',item,key,'unconfigured');
      toast(`${item.display_name} is not configured`, 'The owner must add its secure URL in Administration > Workstation Launchers.');
      return;
    }

    if (item.open_mode !== 'embedded') {
      openCompanion(item, key);
      return;
    }

    windows.open({
      id: `managed-launcher:${key}`,
      appKey: `managed-launcher:${key}`,
      title: item.display_name,
      icon: item.icon_text || item.display_name.slice(0, 1),
      subtitle: 'External business system',
      width: 1120,
      height: 690,
      render(body) {
        body.innerHTML = `<div style="height:100%;display:grid;grid-template-rows:auto 1fr"><div class="t2m-os-supplier-toolbar"><div><strong>${esc(item.display_name)}</strong><small style="display:block">This site may block embedded access. Open the controlled companion window when it does.</small></div><button class="t2m-os-secondary-button" type="button">Open companion window ↗</button></div><iframe title="${esc(item.display_name)}" src="${esc(item.portal_url)}"></iframe></div>`;
        body.querySelector('button').onclick = () => openCompanion(item, key);
      }
    });
  }

  document.addEventListener('click', event => {
    const focusButton = event.target.closest('[data-external-focus]');
    if (focusButton) {
      event.preventDefault();
      event.stopImmediatePropagation();
      focusCompanion(focusButton.dataset.externalFocus);
      return;
    }

    const closeButton = event.target.closest('[data-external-close]');
    if (closeButton) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeCompanion(closeButton.dataset.externalClose);
      return;
    }

    const button = event.target.closest('[data-os-managed-launcher]');
    if (!button) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openManagedLauncher(button.dataset.osManagedLauncher);
  }, true);

  window.addEventListener('message', event => {
    if (event.origin !== window.location.origin) return;
    if (event.data?.type === 'talk2me:open-route') {
      openInternalRoute(event.data);
      return;
    }
    if (event.data?.type === 'talk2me:customer-saved') {
      window.Talk2MeOS.completeCustomerDetails?.(event.source);
      return;
    }
    if (event.data?.type === 'talk2me:launcher-settings-saved') refreshManagedLaunchers();
  });

  setInterval(() => {
    let changed = false;
    for (const [key, record] of companionWindows.entries()) {
      if (!record.child || record.child.closed) {
        auditCompanion('external_close_detected',record.item,key,'observed');
        companionWindows.delete(key);
        if (activeExternalKey === key) activeExternalKey = null;
        changed = true;
      }
    }
    if (changed) { syncSidebar(); renderExternalTaskbar(); }
  }, 1000);

  // Evidence that a companion was *still observable as open*, sampled at most
  // once every five minutes. Not a claim of productive time spent in it.
  setInterval(() => {
    for(const [key,record] of companionWindows.entries()) {
      if(record.child && !record.child.closed)
        auditCompanion('external_still_open',record.item,key,'observed');
    }
  }, 300000);

  window.addEventListener('focus', () => {
    activeExternalKey = null;
    renderExternalTaskbar();
  });

  renderExternalTaskbar();
  syncSidebar();
})();
