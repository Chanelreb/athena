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
  "  outlookDrop = () => {}, clearModalDrafts = () => {}, clearDraft = () => {};" +
  // Enough of the rest of the app for the real moving to run: an autofilled
  // task turns up in the block of its kind, a pinned one in its own.
  "const clock = () => new Date(2026, 11, 28, 9), DAYS = 'Sun Mon Tue Wed Thu Fri Sat'.split(' '), SHORT = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');" +
  "const mins = t => +t.slice(0, 2) * 60 + +t.slice(3), upcomingHomes = () => ({}), taskIsSoon = () => true, blockKey = b => b.c, homeKey = tk => tk.cat;" +
  "const blocksForDate = d => S.events.filter(e => occursOn(e, d)).map(e => ({ id: e.id, c: e.cat || e.id, s: e.start || '09:00', e: e.end || '10:00' }));" +
  "const pinnedTo = (tk, b, d) => !!(tk.pin && tk.pin.b === b.id && tk.pin.d === dayKey(d));" +
  "const tasksForBlock = (b, d) => (S.tasks || []).filter(tk => !tk.doneAt && (pinnedTo(tk, b, d) || (!tk.pin && tk.cat === b.c)));" +
  line('  const longDay =') +
  line('  function weekKey(') + lift('occursOn') + lift('carriedFrom') + lift('nextBlockFor') + lift('moveOn') + lift('removeBlocks') +
  'return { run: (id, dk, how) => { removeBlocks(id, dk, how); return { said, placed, editing }; }, on: (id, dk) => { const e = findEvent(id); return !!e && occursOn(e, parseDay(dk)); } };');
const week = () => ({ events: [
  { id: 'admin', title: 'Life admin', skip: [], rrule: { freq: 'weekly', interval: 1, weekdays: [1, 3], from: '2026-12-07', until: null } },
  { id: 'mail', title: 'Emails', skip: [], rrule: { freq: 'weekly', interval: 1, weekdays: [1], from: '2026-12-07', until: null } },
  { id: 'once', title: 'Dentist', date: '2026-12-29', skip: [], rrule: null }],
  tasks: [{ id: 't1', pin: { b: 'admin', d: '2026-12-28' } }, { id: 't2', pin: { b: 'admin', d: '2027-01-04' } }] });

let S = week(), w = world(S, null); w.run('admin', '2026-12-28', 'one');
ok('just today takes today and nothing else', ['2026-12-28', '2026-12-30', '2027-01-04'].map(d => w.on('admin', d)), [false, true, true]);
ok('its task goes to the next time the block happens, the later one stays put', [S.tasks[0].pin, S.tasks[1].pin], [{ b: 'admin', d: '2026-12-30' }, { b: 'admin', d: '2027-01-04' }]);
ok('and it says where', /Life admin removed from Mon 28 Dec, 1 task moved to Wed 30 Dec/.test(w.run('mail', '2027-01-04', 'one').said.join('|')));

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

const autos = () => { const x = week(); x.tasks = [{ id: 'free', cat: 'admin', pin: null }, { id: 'soon', cat: 'admin', pin: null, due: '2026-12-29' },
  { id: 'today', cat: 'admin', pin: null, due: '2026-12-28' }, { id: 'every', cat: 'admin', pin: { b: 'admin', d: '2026-12-28' }, repeat: {} }]; return x; };
S = autos(); w = world(S, null); w.run('admin', '2026-12-28', 'one');
ok('a task that only flowed into the block moves too', S.tasks[0].pin, { b: 'admin', d: '2026-12-30' });
ok('one due before then is not hidden past its date', [S.tasks[1].pin, S.tasks[2].pin], [null, null]);
ok('a repeating one is left to come round', S.tasks[3].pin, null);
S = autos(); S.tasks = [S.tasks[0]]; w = world(S, { from: '2026-12-28', to: '2027-01-08', all: false }); w.run('admin', '2026-12-28', 'span');
ok('over a holiday it waits for the first one back', S.tasks[0].pin, { b: 'admin', d: '2027-01-11' });
S = autos(); S.tasks = [S.tasks[0]]; S.events.push({ id: 'admin2', cat: 'admin', title: 'More admin', date: '2026-12-31', skip: [], rrule: null });
w = world(S, null); w.run('admin', '2026-12-28', 'after');
ok('if the block stops, the next one like it takes them', S.tasks[0].pin, { b: 'admin2', d: '2026-12-31' });

// ---- the x on a block, and the menu's tab ----
ok('the x is on the day, the week and the list', ["bxHTML(b, dk, '')", "bxHTML(b, dk, ' bx-cb'", "' bx-wl')", "' bx-ad')"].every(x => app.includes(x)));
ok('a tap on it is read before the block under it', app.indexOf("t('[data-bx]')") > 0 && app.indexOf("t('[data-bx]')") < app.indexOf("t('[data-editinst]')"));
ok('the menu tab says what it is', /class="tug" data-moreopen[^>]*><i><b><\/b><span>Menu<\/span>/.test(app));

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
