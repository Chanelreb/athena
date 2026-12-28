/* Photos from anywhere, removing blocks, and what a shelf keeps. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
let ran = 0, bad = 0;
const ok = (name, got, want = true) => { ran++; if (JSON.stringify(got) !== JSON.stringify(want)){ bad++; console.log('FAIL ' + name + '\n  got  ' + JSON.stringify(got) + '\n  want ' + JSON.stringify(want)); } };
const line = start => { const i = app.indexOf(start); if (i < 0) throw new Error('missing ' + start); return app.slice(i, app.indexOf('\n', i) + 1); };
const lift = name => { const i = app.indexOf('  function ' + name + '('); if (i < 0) throw new Error('missing ' + name); return app.slice(i, app.indexOf('\n  }\n', i) + 5); };

// ---- removing blocks, run for real ----
const world = new Function('S', 'span',
  "const pad = n => String(n).padStart(2,'0');" + line('  const parseDay =') + line('  const daysBetween =') +
  "const dayKey = d => d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());" +
  "const findEvent = id => S.events.find(e => e.id === id);" +
  "let editing = { rm: span }; const said = [], placed = [];" +
  "const RM_MAX = 366, render = () => {}, save = () => {}, markUndo = l => said.push(l), announce = l => said.push(l), removeSync = () => {}," +
  "  placeByCapacity = l => placed.push(...l.map(t => t.id)), outlookDrop = () => {}, clearModalDrafts = () => {}, clearDraft = () => {};" +
  line('  function weekKey(') + lift('occursOn') + lift('removeBlocks') +
  'return { run: (id, dk, how) => { removeBlocks(id, dk, how); return { said, placed, editing }; }, on: (id, dk) => { const e = findEvent(id); return !!e && occursOn(e, parseDay(dk)); } };');
const week = () => ({ events: [
  { id: 'admin', title: 'Life admin', skip: [], rrule: { freq: 'weekly', interval: 1, weekdays: [1, 3], from: '2026-12-07', until: null } },
  { id: 'mail', title: 'Emails', skip: [], rrule: { freq: 'weekly', interval: 1, weekdays: [1], from: '2026-12-07', until: null } },
  { id: 'once', title: 'Dentist', date: '2026-12-29', skip: [], rrule: null }],
  tasks: [{ id: 't1', pin: { b: 'admin', d: '2026-12-28' } }, { id: 't2', pin: { b: 'admin', d: '2027-01-04' } }] });

let S = week(), w = world(S, null); w.run('admin', '2026-12-28', 'one');
ok('just today takes today and nothing else', ['2026-12-28', '2026-12-30', '2027-01-04'].map(d => w.on('admin', d)), [false, true, true]);
ok('its pinned task is found another place, the later one stays', [S.tasks[0].pin, !!S.tasks[1].pin], [null, true]);

S = week(); w = world(S, { from: '2026-12-28', to: '2027-01-08', all: false }); w.run('admin', '2026-12-28', 'span');
ok('a holiday clears every day of it', ['2026-12-28', '2026-12-30', '2027-01-04', '2027-01-06', '2027-01-11'].map(d => w.on('admin', d)), [false, false, false, false, true]);
ok('and leaves the other blocks be', w.on('mail', '2027-01-04'), true);

S = week(); w = world(S, { from: '2026-12-28', to: '2027-01-08', all: true }); w.run('admin', '2026-12-28', 'span');
ok('all repeating blocks, if asked', ['admin', 'mail'].map(id => w.on(id, '2027-01-04')), [false, false]);
ok('but never a one-off', w.on('once', '2026-12-29'), true);

S = week(); w = world(S, { from: '2027-01-08', to: '2027-01-01', all: false });
ok('a backwards stretch is refused', !!w.run('admin', '2026-12-28', 'span').editing.rm.err && w.on('admin', '2027-01-04'), true);

S = week(); w = world(S, null); w.run('admin', '2026-12-28', 'after');
ok('this and after keeps the past', ['2026-12-21', '2026-12-28', '2027-01-04'].map(d => w.on('admin', d)), [true, false, false]);
S = week(); w = world(S, null); w.run('admin', '2026-12-07', 'after');
ok('from its first day, the whole block goes', S.events.map(e => e.id), ['mail', 'once']);
S = week(); w = world(S, null); w.run('once', '2026-12-29', 'one');
ok('a one-off is simply removed', S.events.map(e => e.id), ['admin', 'mail']);

// ---- where the arrows and buttons are ----
ok('a week has its arrows on a laptop too', /if \(weekShown\(\) \|\| \(paned\(\) && inPane\('grid'\)\)\) h \+= dateNav\(vd, now\);/.test(app));
ok('the editor no longer deletes every week at a tap', /class="del" data-delevent="'\+ed\.id/.test(app), false);

// ---- photos ----
const pic = new Function(line('  const ownPic =') + line('  const picOf =').replace('visFind(v)', '({ id: v })') + 'return picOf;')();
ok('a photo of its own, one off the board, or none', [pic('u/person/a.jpg').path, pic('vb_1').id, pic('')], ['u/person/a.jpg', 'vb_1', null]);
ok('binning never touches a board id', /if \(String\(path \|\| ''\)\.indexOf\('\/'\) < 0\) return;/.test(app));
ok('no file picker forces the camera', /capture="environment"/.test(app), false);

// ---- the shelf ----
const link = new Function(line('  const linkOf =') + 'return linkOf;')();
ok('a link is a web address or nothing', ['https://a.com/x', 'a.com/x', 'javascript:alert(1)', 'data:text/html,x', 'some words'].map(link), ['https://a.com/x', 'https://a.com/x', '', '', '']);
ok('saving a change keeps the pictures', /shots: \(was && was\.shots\) \|\| \[\]/.test(app));
ok('the shelf shows no tasks', /const shelfOnly = view === 'grow' && growMode === 'shelf';/.test(app));

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' fix tests pass');
