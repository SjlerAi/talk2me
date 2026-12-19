'use strict';
// TK2M draws its My Day navigation on the server. The older OS sidebar
// (Queue, Work, Calendar, Notes, Calculator, Information, Management) is
// rendered only for the retired UENT layout, and the browser no longer has to
// delete it and rebuild the navigation on every My Day load.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const root = path.resolve(__dirname, '..');
const shell = fs.readFileSync(path.join(root, 'views/os-shell.ejs'), 'utf8');
const calendar = fs.readFileSync(path.join(root, 'public/js/calendar-home-uat.js'), 'utf8');

const base = {
  basePath: '', appVersion: '6.0.0-alpha.21.26', assetVersion: 'test-release', appBuild: 'test',
  isUat: true, cudoDisabled: true, panelMode: false, returnTo: null, error: null, title: 'My Day',
  status: { queueCount: 2, taskCount: 1, dueTodayTaskCount: 0, overdueTaskCount: 0 },
  osLaunchers: [{ slot_key: 'tobi', display_name: 'Tobi', icon_text: 'T', is_enabled: 1 }]
};
const owner = { id: 1, full_name: 'Test Owner', role: 'owner', username: 'qa' };
const staff = { id: 3, full_name: 'Test Staff', role: 'staff', username: 'qs' };
const tools = [
  { key: 'staff.usage.daily', label: 'Daily Usage', icon: 'U', path: '/backoffice/staff-usage/daily' },
  { key: 'bad.path', label: 'Outside link', icon: 'X', path: 'https://example.invalid/' }
];
const render = (extra) => ejs.render(shell, { ...base, ...extra }, { filename: path.join(root, 'views/os-shell.ejs') });
const navOf = html => {
  const start = html.indexOf('t2m-simple-nav');
  assert.ok(start > 0, 'server navigation missing');
  return html.slice(start, html.indexOf('</div>', start));
};
const sidebarOf = html => html.slice(html.indexOf('<aside class="t2m-os-sidebar"'), html.indexOf('</aside>'));

// TK2M owner: new navigation only, with management items.
const tk2mOwner = render({ isLive: true, isStaging: true, isManagement: true, currentUser: owner, approvalCentreCount: 4 });
const ownerSidebar = sidebarOf(tk2mOwner);
assert.match(ownerSidebar, /class="t2m-os-sidebar-section t2m-simple-nav" data-server-rendered="1"/);
for (const old of ['data-os-app="queue"', 'data-os-app="work"', 'data-os-app="calendar"', 'data-os-app="notes"', 'data-os-app="calculator"', 'Unassigned Clients', '>Information<', '>Management<']) {
  assert.ok(!ownerSidebar.includes(old), 'old OS sidebar item still rendered on TK2M: ' + old);
}
const ownerNav = navOf(tk2mOwner);
for (const label of ['My Day', 'Customers', 'Library', 'Data Review', 'Cellbase', 'Repairs', 'Approvals', 'Upgrades', 'Reports', 'Administration', 'Help']) {
  assert.ok(ownerNav.includes(`<strong>${label}</strong>`), 'owner navigation missing ' + label);
}
assert.match(ownerNav, /<b data-approval-count >4<\/b>/, 'approval count shown when above zero');
assert.ok(!ownerNav.includes('My Responsibilities'), 'owners do not get My Responsibilities');
assert.equal((ownerSidebar.match(/class="t2m-os-sidebar-section/g) || []).length, 1, 'TK2M renders exactly one sidebar section');

// TK2M staff: no management items, My Responsibilities, only safe delegated paths.
const tk2mStaff = render({ isLive: true, isStaging: true, isManagement: false, currentUser: staff, approvalCentreCount: 0, delegatedTools: tools });
const staffNav = navOf(tk2mStaff);
for (const label of ['Approvals', 'Upgrades', 'Reports', 'Administration']) {
  assert.ok(!staffNav.includes(`<strong>${label}</strong>`), 'staff navigation must not show ' + label);
}
assert.ok(staffNav.includes('<strong>My Responsibilities</strong>'));
// Cellbase lookup opens as an OS window (panel mode) for every signed-in role.
assert.match(staffNav, /data-os-route="\/cellbase" data-route-title="Cellbase"/, 'staff navigation missing Cellbase window route');
assert.match(ownerNav, /data-os-route="\/cellbase" data-route-title="Cellbase"/, 'owner navigation missing Cellbase window route');
assert.ok(ownerNav.indexOf('<strong>Data Review</strong>') < ownerNav.indexOf('<strong>Cellbase</strong>'), 'Cellbase sits after Data Review');
// Repairs opens as an OS window for every signed-in role, right after Cellbase.
assert.match(staffNav, /data-os-route="\/repairs" data-route-title="Repairs"/, 'staff navigation missing Repairs window route');
assert.match(ownerNav, /data-os-route="\/repairs" data-route-title="Repairs"/, 'owner navigation missing Repairs window route');
assert.ok(ownerNav.indexOf('<strong>Cellbase</strong>') < ownerNav.indexOf('<strong>Repairs</strong>'), 'Repairs sits after Cellbase');
assert.match(staffNav, /data-delegated-capability="staff\.usage\.daily"/);
assert.ok(!staffNav.includes('bad.path') && !staffNav.includes('example.invalid'), 'unsafe delegated path must be filtered out');

// Retired UENT layout keeps its older sidebar unchanged.
const uent = render({ isLive: false, isStaging: false, isManagement: true, currentUser: owner, approvalCentreCount: 0 });
const uentSidebar = sidebarOf(uent);
assert.match(uentSidebar, /data-os-app="queue"/);
assert.ok(!uentSidebar.includes('data-server-rendered'));

// The browser keeps a server-rendered navigation instead of rebuilding it.
assert.match(calendar, /if \(!sidebar\.querySelector\(':scope > \.t2m-simple-nav\[data-server-rendered\]'\)\) \{/);
assert.ok(calendar.indexOf("data-server-rendered]')) {") < calendar.indexOf("section => section.remove()"), 'the remove step must sit inside the guard');

// The old Command Centre injector must not add a button to the server-rendered
// TK2M sidebar (staff would see an item that leads to Access denied).
{
  const vm = require('node:vm');
  const code = fs.readFileSync(path.join(root, 'public/js/uat-command-centre-sidebar.js'), 'utf8');
  const run = serverRendered => {
    let created = 0;
    const nav = { hasAttribute: name => serverRendered && name === 'data-server-rendered', querySelector: () => null,
      appendChild() {}, insertBefore() {} };
    const document = {
      getElementById: () => ({ textContent: '{"basePath":""}' }),
      querySelector: sel => sel === '.t2m-os-sidebar .t2m-simple-nav' ? nav : null,
      createElement: () => { created++; return { dataset: {}, setAttribute() {} }; },
      body: {}
    };
    vm.runInNewContext(code, { document, MutationObserver: class { observe() {} disconnect() {} }, setTimeout: () => 0 });
    return created;
  };
  assert.equal(run(true), 0, 'Command Centre must not be injected into the server-rendered TK2M sidebar');
  assert.equal(run(false), 1, 'retired client-built sidebar behaviour is unchanged');
}

console.log('TK2M_SERVER_NAV_PASS: TK2M sidebar rendered once on the server, old OS sections only on UENT, roles and delegated paths unchanged');
