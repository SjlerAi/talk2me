(() => {
  'use strict';
  document.querySelectorAll('img[data-tk2m-staff-photo]').forEach(photo => {
    const fallback = photo.nextElementSibling;
    if (!fallback?.hasAttribute('data-tk2m-photo-fallback')) return;
    const unavailable = () => { photo.hidden = true; fallback.hidden = false; };
    photo.addEventListener('error', unavailable);
    if (photo.complete && photo.naturalWidth === 0) unavailable();
  });
})();
