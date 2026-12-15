# TK2M priority visual identity

Owner-approved 15 December 2026. This scoped standard supersedes the charcoal priority accent, not the entire CRM brand.

- Priority teal: `#38A8AE` (RGB 56,168,174), exact approved swatch. Use on My Priorities header, primary priority actions and morning, afternoon and current-work brief headers.
- Accessible companion ink: `#17656A` for smaller teal text and outlines on light surfaces; `#17202B` for text on the approved teal. White or linen text on this teal does not provide sufficient small-text contrast.
- Primary View My List action: linen `#FAF0E6` surface, deep teal lettering; Refresh remains outlined and secondary.
- Light count surfaces: `#EDF7F7`; white content surfaces. Preserve distinct red urgent alerts/errors, green completed states and amber review states. Do not recolour unrelated CRM features.
- Desktop work brief 85vw, maximum height 95dvh, responsive mobile fit and reachable close footer; live current work refreshed on reopening.

Implementation: `public/css/tk2m-staff-priorities.css` and the work-brief-only selectors in `public/css/tk2m-quick-communications.css`. Regression: `scripts/qa-tk2m-staff-priorities.js` and `scripts/qa-tk2m-action-briefs.js`.
