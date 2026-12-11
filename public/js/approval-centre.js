(() => {
  'use strict';

  const root = document.getElementById('approval-centre');
  if (!root) return;

  const basePath = String(root.dataset.basePath || '');
  const errorBox = document.getElementById('approval-action-error');
  let busy = false;

  function showError(message) {
    if (!errorBox) return;
    errorBox.textContent = message;
    errorBox.hidden = false;
    errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function notifyParent() {
    try {
      window.parent.postMessage({ type: 'talk2me:approval-updated' }, window.location.origin);
    } catch (_) {}
  }

  async function responseError(response) {
    const fallback = `The request could not be completed (HTTP ${response.status}).`;
    try {
      const type = String(response.headers.get('content-type') || '');
      if (type.includes('application/json')) {
        const payload = await response.json();
        return payload.message || payload.error || fallback;
      }
      const html = await response.text();
      const documentNode = new DOMParser().parseFromString(html, 'text/html');
      const message = documentNode.querySelector('.error-box, .alert, main p, .page p')?.textContent?.trim();
      return message || fallback;
    } catch (_) {
      return fallback;
    }
  }

  document.addEventListener('submit', async event => {
    const form = event.target.closest('form[data-approval-action]');
    if (!form) return;
    event.preventDefault();
    if (busy) return;

    const submitter = event.submitter;
    const params = new URLSearchParams();
    new FormData(form).forEach((value, key) => params.append(key, String(value)));
    if (submitter?.name) params.append(submitter.name, submitter.value);
    if (new URLSearchParams(window.location.search).get('panel') === '1' && !params.has('panel')) params.set('panel', '1');

    busy = true;
    if (errorBox) errorBox.hidden = true;
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach(button => { button.disabled = true; });
    if (submitter) submitter.textContent = 'Updating...';

    try {
      const response = await fetch(form.action, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'follow',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: params.toString()
      });

      if (!response.ok) throw new Error(await responseError(response));
      const type=String(response.headers.get('content-type')||'');
      if (type.includes('application/json')) {
        const data=await response.json();
        if (data.ok===false || data.result?.status==='conflict') throw new Error(data.result?.message||data.message||'The request is still awaiting owner resolution.');
      }
      if (response.redirected && new URL(response.url).pathname.split('/').includes('login')) throw new Error('Your session expired. Sign in and try again.');

      notifyParent();
      const next = new URL(`${basePath}/approvals`, window.location.origin);
      next.searchParams.set('tab', form.dataset.returnTab || 'all');
      next.searchParams.set('updated', '1');
      const current = new URLSearchParams(window.location.search);
      if (current.get('panel') === '1') next.searchParams.set('panel', '1');
      if (current.get('q')) next.searchParams.set('q', current.get('q'));
      if (current.get('responsibility')) next.searchParams.set('responsibility',current.get('responsibility'));
      window.location.assign(next.href);
    } catch (error) {
      busy = false;
      buttons.forEach(button => { button.disabled = false; });
      if (submitter) submitter.textContent = submitter.dataset.originalLabel || 'Try Again';
      showError(error.message || 'The approval could not be updated. Please refresh and try again.');
    }
  });

  document.querySelectorAll('form[data-approval-action] button').forEach(button => {
    button.dataset.originalLabel = button.textContent;
  });
})();
