'use strict';
// A screen opened inside a My Day window must not offer its own Log out.
// Signing out from inside a window leaves a login page in that window on top
// of My Day. Only the workspace shell, the shared layout outside panel mode
// and the stand-alone Gerda agent may post to /logout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const viewsDir = path.join(root, 'views');
const allowed = new Set(['os-shell.ejs', 'agent.ejs', 'layout.ejs']);
const logoutForm = /<form[^>]*action="<%= basePath %>\/logout[^"]*"/g;

const walk = dir => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)])
  .filter(file => file.endsWith('.ejs'));

let guarded = 0;
for (const file of walk(viewsDir)) {
  const name = path.relative(viewsDir, file);
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(logoutForm)) {
    if (allowed.has(name)) continue;
    const lineStart = source.lastIndexOf('\n', match.index) + 1;
    const line = source.slice(lineStart, source.indexOf('\n', match.index));
    assert.match(line, /<% if \(!\(typeof panelMode !== "undefined" && panelMode\)\) \{ %>/, `${name}: Log out must be hidden inside a My Day window`);
    guarded += 1;
  }
}
assert.ok(guarded >= 1, 'Data Review keeps its Log out for stand-alone use, guarded for windows');

const layout = fs.readFileSync(path.join(viewsDir, 'layout.ejs'), 'utf8');
const chromeStart = layout.indexOf('<% if(currentUser && !panelMode');
assert.ok(chromeStart > 0, 'the shared layout must omit its top bar and Log out in panel mode');
assert.ok(chromeStart < layout.search(logoutForm), 'the shared layout Log out must sit inside the !panelMode block');

console.log(`TK2M_PANEL_LOGOUT_PASS: ${guarded} window screen(s) hide Log out in panel mode; shared layout omits its top bar in windows`);
