/* Goals: numbers that go either way, and building one by hand. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

const m = new Function("const fmtNum = n => String(n), goalMs = g => g.milestones || [], stepDone = () => false, clock = () => new Date(), esc = x => x;" +
  cut('  const measureOf = g => {', '  // The next thing that would actually move it') +
  'return { measureOf, measureSay, measureFrom, goalValue, goalPct };')();
const G = (target, start, log, typed) => ({ measure: { label: 'n', unit: 'kg', target, start, typed }, log: (log || []).map(v => ({ d: '2027-01-01', v })) });

ok('owing more than the target is not done', m.goalPct(G(1000, 0, [4000])), 0);
ok('paying it down moves it on', m.goalPct(G(1000, 0, [4000, 2500])), 0.5);
ok('and getting there finishes it', m.goalPct(G(1000, 0, [4000, 900])), 1);
ok('nought is a real target', m.goalPct(G(0, 0, [4000, 1000])), 0.75);
ok('a typed start counts down from there', m.goalPct(G(72, 80, [76])), 0.5);
ok('going up still works as it did', m.goalPct(G(8000, 0, [900, 3200])), 0.4);
ok('a blank target is no number at all', [m.measureOf(G('', 0)), m.measureOf(G(null, 0))], [null, null]);
ok('going down says where you are and where to', m.measureSay(G(1000, 0, [4000])), '4000 kg now, aiming for 1000 kg');
ok('going up says how much of it', m.measureSay(G(21, 0, [9])), '9 of 21 kg');
ok('nothing logged and no start claims nothing', m.measureSay(G(72, 0)), 'Aiming for 72 kg');
const box = v => k => v[k] || '';
ok('the boxes keep a start', m.measureFrom(box({ gml: 'Weight', gmu: 'kg', gms: '80', gmt: '72' })), { label: 'Weight', unit: 'kg', target: 72, start: 80, typed: true });
ok('a blank start is left to the first reading', m.measureFrom(box({ gmt: '0' })), { label: 'Progress', unit: '', target: 0, start: 0, typed: false });
ok('no target, no number', m.measureFrom(box({ gml: 'Weight', gms: '80' })), null);
ok('a typed nought start stays nought', m.goalPct({ measure: m.measureFrom(box({ gms: '0', gmt: '10' })), log: [{ v: 12 }] }), 1);

ok('a goal that was wrongly flagged comes back to Home', /!g\.summitAt \|\| goalPct\(g, clock\(\)\) < 0\.999/.test(app), true);
ok('a task added from a goal is tied to it', /dateType: 'by', mins: null, repeat: null, at: null, createdAt: new Date\(\)\.toISOString\(\), doneAt: null, goal: g\.id/.test(app), true);
ok('a new goal keeps why and the number', /why:why, measure:measure/.test(app), true);

// ---- the top, once, and again only for a number that went back up ----
let said = 0;
const top = new Function("tally", "let justDone, celebrate, celebrateTimer; const goalMs = g => g.milestones || [], stepDone = () => false, clock = () => new Date(), dayKey = () => 'd', tingPlay = () => tally(), buzz = () => {}, TING_BUZZ = {}, render = () => {}, setTimeout = () => 0, clearTimeout = () => {};" +
  cut('  const measureOf = g => {', '  // "9 of 21 km"') + cut('  const goalValue = g => {', '  // The next thing that would actually move it').replace(/const measureOf[\s\S]*?(?=const goalValue)/, '') +
  cut('  function maybeSummit(g, now){', '  /* A step, read the way') + 'return maybeSummit;')(() => said++);
const up = { title: 'up', milestones: [{ doneAt: 'd' }] };
top(up, 0); up.milestones[0].doneAt = null; top(up, 0); up.milestones[0].doneAt = 'd'; top(up, 0);
ok('a milestone goal celebrates once', said, 1);
said = 0;
const down = Object.assign({ title: 'down' }, G(1000, 0, [4000, 900]));
top(down, 0); down.log.push({ v: 1500 }); top(down, 0); down.log.push({ v: 800 }); top(down, 0);
ok('a number that climbs back and comes down again is cheered again', said, 2);

// A box that is emptied loses its words, so the date is read first.
ok('a finish date typed by hand is kept', /const by = box\('gb'\);\s*\[[^\]]*'gb'[^\]]*\]\.forEach\(clearDraft\);/.test(app) && /by:by,\s*cat:gc\.cat/.test(app), true);

// ---- the photo on a goal, and the board ----
ok('a photo a goal wears is not thrown away', /\(S\.goals \|\| \[\]\)\.some\(g => g\.pic === v\)/.test(app), true);
ok('removing a goal lets its own photo go, once undo has had its chance', /picLet\(\(\(S\.goals \|\| \[\]\)\.find\(x => x\.id === m\.dataset\.delgoal\) \|\| \{\}\)\.pic\)/.test(app), true);
ok('the board says which goal a photo is for', /vtLineHTML\(p\) \+ goalLinksHTML\(p\)/.test(app), true);
ok('a photo can be given to a goal from the board', /goalChipsHTML\(p\) \+ vtPickHTML\(p\)/.test(app), true);

ok('goals has no task or note boxes under it, the other tabs still do', /view === 'grow' \? \(growMode === 'goals' \? '' : 'you'\)/.test(app), true);

if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' goal tests pass');
