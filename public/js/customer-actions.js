(() => {
  'use strict';

  const params = new URLSearchParams(location.search);
  const panelMode = params.get('panel') === '1' && window.parent !== window;

  function refreshOpenCustomerWindows(customerId) {
    if (!panelMode || !customerId) return;
    try {
      const frames = window.parent.document.querySelectorAll('.t2m-os-window iframe');
      for (const frame of frames) {
        if (frame.contentWindow === window) continue;
        let frameUrl;
        try { frameUrl = new URL(frame.src, window.parent.location.href); } catch (_) { continue; }
        if (frameUrl.origin !== location.origin) continue;
        if (new RegExp(`/customers/${customerId}/360/?$`).test(frameUrl.pathname)) {
          frame.contentWindow?.location.reload();
        }
      }
    } catch (_) {}
  }

  if (panelMode) {
    document.addEventListener('click', event => {
      const link = event.target.closest('a[href]');
      if (!link || link.hasAttribute('download') || link.hasAttribute('data-panel-self')) return;

      let url;
      try { url = new URL(link.href, location.href); } catch (_) { return; }
      if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      url.searchParams.delete('panel');
      const title = String(link.dataset.routeTitle || link.textContent || document.title || 'Talk2Me').trim().replace(/\s+/g, ' ').slice(0, 90) || 'Talk2Me';
      const icon = String(link.dataset.routeIcon || 'C').trim().slice(0, 4) || 'C';
      window.parent.postMessage({
        type: 'talk2me:open-route',
        url: url.href,
        title,
        icon
      }, location.origin);
    }, true);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const match = location.pathname.match(/\/customers\/(\d+)\/360\/?$/);
    if (!match) return;
    const customerId = Number(match[1]);

    if (panelMode && params.get('details_saved') === '1') {
      // The TK2M OS reopens the exact saved record and retires only its
      // completed edit window. Older shells retain their refresh behavior.
      let managed = false;
      try { managed = typeof window.parent.Talk2MeOS?.completeCustomerDetails === 'function'; } catch (_) {}
      if (!managed) refreshOpenCustomerWindows(customerId);
      window.parent.postMessage({
        type: 'talk2me:customer-saved',
        customerId
      }, location.origin);
    }

    const actions = document.querySelector('.customer-head .hero-actions');
    if (!actions) return;

    const labels = [...actions.querySelectorAll('a,button')].map(x => x.textContent.trim().toLowerCase());
    const primary = actions.querySelector('a');
    let mobile = null;
    const panelSuffix = params.get('panel') === '1' ? '?panel=1' : '';

    document.querySelectorAll(`a[href*="/customers/${match[1]}/notes/new"]`).forEach(link => {
      if (!panelMode) {
        link.target = '_blank';
        link.rel = 'noopener';
      } else {
        link.removeAttribute('target');
        link.removeAttribute('rel');
      }
    });

    if (!labels.includes('add mobile line')) {
      mobile = document.createElement('a');
      mobile.className = 'btn opportunity';
      mobile.href = `${location.pathname.replace(/\/360\/?$/, '')}/add-mobile${panelSuffix}`;
      mobile.textContent = 'Add Mobile Line';
      actions.insertBefore(mobile, primary?.nextSibling || actions.firstChild);
    }

    if (!labels.includes('add fixed service')) {
      const fixed = document.createElement('a');
      fixed.className = 'btn opportunity';
      fixed.href = `${location.pathname.replace(/\/360\/?$/, '')}/add-fixed${panelSuffix}`;
      fixed.textContent = 'Add Fixed Service';
      actions.insertBefore(fixed, mobile?.nextSibling || primary?.nextSibling || actions.firstChild);
    }
  });
})();
