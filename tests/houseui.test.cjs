/* Shared houses on screen, and two people on one device. */
const fs = require('fs');
const app = fs.readFileSync(__dirname + '/../app.js', 'utf8').replace(/\r/g, '');
const cut = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));
let passed = 0, failed = 0;
const ok = (what, yes) => { if (yes) passed++; else { failed++; console.log('FAIL ' + what); } };

// ---- whose copy is on this device ----
const run = (store, me) => {
  const ls = Object.assign({}, store);
  const localStorage = { getItem: k => k in ls ? ls[k] : null, setItem: (k, v) => { ls[k] = String(v); }, removeItem: k => { delete ls[k]; } };
  const fn = new Function('localStorage', 'me', "const cloud = true, session = { user: { id: me } }, KEY = 'k', CAL_KEY = 'cal', TIMER_KEY = 't', SNAP_KEY = 's', PLOG_KEY = 'p';" +
    "const lsGet = k => localStorage.getItem(k), lsSet = (k, v) => localStorage.setItem(k, v);" + cut("  const OWNER = 'athena:owner';", '  // Signing out stops') +
    'return { reload: claimDevice(), mine: () => deviceMine };');
  const r = fn(localStorage, me);
  return { ls, reload: r.reload, mine: r.mine() };
};
let r = run({ k: 'A-planner', cal: 'A-meetings', 'athena:owner': 'a' }, 'b');
ok('somebody else does not get the copy', !('k' in r.ls) && !('cal' in r.ls) && r.reload && !r.mine);
ok('and it is set aside, not lost', r.ls['k:a'] === 'A-planner');
r = run(Object.assign({}, r.ls, { k: 'B-planner' }), 'a');
ok('the owner gets theirs back', r.ls.k === 'A-planner' && r.ls['k:b'] === 'B-planner' && r.reload);
ok('and after the fresh start it is known to be theirs', run(r.ls, 'a').mine);
r = run({ k: 'mine', 'athena:owner': 'a' }, 'a');
ok('the same person carries on as before', r.ls.k === 'mine' && !r.reload && r.mine);
r = run({ k: 'unlabelled' }, 'a');
ok('an unlabelled copy is kept but not known to be theirs', r.ls.k === 'unlabelled' && !r.reload && !r.mine);
ok('only a copy known to be theirs fills an empty account', /else if \(localRaw && \(!cloud \|\| deviceMine\)\)/.test(app));
ok('the check comes before anything is loaded', app.indexOf('if (claimDevice())') > 0 && app.indexOf('if (claimDevice())') < app.indexOf('load().catch(e =>'));

// ---- a shared house draws itself and nothing of My House ----
const draw = cut('  function drawEverything(){', "    const now = clock();");
ok('the house screen returns before My House is drawn', /if \(knock \|\| inHouse\(\)\)\{[\s\S]*paint\(knock \|\| houseViewHTML\(\)\);\s*return;/.test(draw));
const view = cut('  function houseViewHTML(){', '  function houseSheetHTML(){') + cut('  function houseSheetHTML(){', '  function drawEverything(){') + cut('  function knockHTML(){', '  function houseViewHTML(){');
const used = [...new Set([...view.matchAll(/\bS\.(\w+)/g)].map(m => m[1]))];
ok('it reads nothing of theirs', used.length === 0);
ok('no side panels beside it', /\|\| inHouse\(\) \|\| !!\(houseKnock && knockHTML\(\)\);/.test(app));
ok('anything final asks twice', ['remove', 'hand', 'leave', 'shut'].every(w => new RegExp("what === '" + w + "'\\)\\{[\\s\\S]{0,20}if \\(sure\\(\\)\\)").test(app)));
ok('an update never reloads over an open sheet or invitation', /return !!\(houseSheet \|\| houseKnock \|\|/.test(app));

if (failed){ console.log(failed + ' FAILED'); process.exit(1); }
console.log(passed + ' house screen and shared device tests pass');
