/* Snoozing, sub areas, and words on the vision board.

   A snooze hides a thing on purpose, which is the most dangerous thing a
   planner can do. So what these hold is mostly the ways it could lose
   something: it always comes back by itself, it can never sleep through a must
   not miss closing time, and somebody else's deadline is not quietly moved.

   Sub areas are held to one promise: a thing filed in one still belongs to its
   area, so nothing that matches on the area had to learn about them, and
   removing one never removes what was in it.

   And the board: anywhere that asks for a picture must never be given words. */
const fs = require('fs');
const app = fs.readFileSync(__dirname + '/../app.js', 'utf8');
const ai = fs.readFileSync(__dirname + '/../api/ai.js', 'utf8');

let bad = 0, n = 0;
const ok = (name, got, want) => {
  n++;
  const g = JSON.stringify(got), w = JSON.stringify(want === undefined ? true : want);
  if (g !== w){ bad++; console.log('FAIL ' + name + '\n  got  ' + g + '\n  want ' + w); }
};
const cut = (from, to) => {
  const a = app.indexOf(from), b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('not found: ' + from);
  return app.slice(a, b);
};
// The real code, with a clock that can be set.
const world = (today, S) => new Function('S', 'today', `
  const pad = n => String(n).padStart(2, '0'), clock = () => new Date(today + 'T09:00');
  const dayKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()), parseDay = k => new Date(k + 'T00:00');
  const weekKey = d => { const m = new Date(d); m.setHours(0,0,0,0); m.setDate(m.getDate() - ((m.getDay()+6)%7)); return dayKey(m); };
  const SD = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'], goalDate = k => k, hardOK = tk => !!(tk && tk.due && !tk.repeat);
  const taskDone = tk => !!tk.doneAt, justDone = null, fortWeekOn = () => true, isDone = () => false;
  const catOf = id => S.categories.find(c => c.id === id) || { label: '?' }, esc = s => String(s);
  let undo = '', areaSub = 'sb_1'; const markUndo = l => { undo = l; }, save = () => {}, render = () => {};
  ${cut('  const asleep = (tk, d) =>', '  function taskAtOn(tk, D){')}
  ${cut('  const openTasks = d =>', '  // The tasks a block should offer')}
  ${cut('  const subsOf = cid =>', '  const findTask = id =>')}
  ${cut('  function commitNapped(c, d){', '  const commitOn = ')}
  ${cut('  function subDrop(cid, sid){', '  // The area that is the family')}
  ${cut('  const visAll = () =>', '  let visEdit = null')}
  ${cut('  const visSort = l =>', '  /* A photo that has already')}
  return { asleep, napCap, napTo, napPut, napWake, openTasks, subsOf, subOf, inSub, catLine, catKey, catOpts, catPick,
    commitNapped, commitDue, subDrop, visPics, visFront, visSort, visAll, D: parseDay, undo: () => undo, areaSub: () => areaSub };
`)(S, today);

const cats = () => [{ id: 'fam', label: 'Family', subs: [{ id: 'sb_1', label: 'Kids' }, { id: 'sb_2', label: 'Recipes' }] }, { id: 'wk', label: 'Work' }];
const T = x => Object.assign({ id: 't', cat: 'fam', due: null, dateType: 'by', repeat: null, pin: null }, x);
const W = (today, S) => world(today, Object.assign({ tasks: [], categories: cats(), habits: [], goals: [], notes: [], vision: [] }, S));

// ---- how long ----
let w = W('2027-01-31');
ok('a day', w.napTo(1, 'd'), '2027-02-01');
ok('several days', w.napTo(5, 'd'), '2027-02-05');
ok('a week', w.napTo(1, 'w'), '2027-02-07');
ok('a month from the 31st lands in the next month', w.napTo(1, 'm'), '2027-02-28');
ok('and over the end of a year', W('2026-12-27').napTo(1, 'm'), '2027-01-27');

// ---- gone, and back by itself ----
const tk = T({ due: '2026-12-23' });
w = W('2026-12-27', { tasks: [tk] });
w.napPut(tk, '2027-01-03', false);
ok('it is not on today', w.openTasks(w.D('2026-12-27')).length, 0);
ok('nor the day before it is due back', w.openTasks(w.D('2027-01-02')).length, 0);
ok('it is back on the day', w.openTasks(w.D('2027-01-03')).length, 1);
ok('and the days before it was snoozed still have it', w.openTasks(w.D('2026-12-26')).length, 1);
ok('a deadline is not quietly moved', tk.due, '2026-12-23');
w.napPut(tk, '2027-01-04', true);
ok('it is when asked', tk.due, '2027-01-04');
w.napWake(tk);
ok('waking leaves nothing behind', [tk.snooze, tk.napFrom], [undefined, undefined].map(() => null));

const on = T({ due: '2026-12-27', dateType: 'on', pin: { b: 'x', d: '2026-12-27' } });
w.napPut(on, '2026-12-29', false);
ok('a day to do it on moves with it', on.due, '2026-12-29');
ok('and its place in a block that has gone is let go', on.pin, null);
const later = T({ due: '2027-02-10' });
w.napPut(later, '2027-01-04', true);
ok('a date still ahead is left alone', later.due, '2027-02-10');

// ---- must not miss ----
const hard = T({ due: '2026-12-30', hard: true });
ok('it cannot sleep past the day it closes', w.napCap(hard, '2026-12-27'), '2026-12-30');
ok('one already closed is free', w.napCap(hard, '2027-01-02'), '');
w.napPut(hard, '2026-12-30', true);
ok('and its date never moves', hard.due, '2026-12-30');
ok('the sheet refuses', /if \(cap && until > cap\)\{ napErr/.test(app));
ok('so does Ask Athena', /\(cap && c\.date > cap\)\) return null/.test(app));
ok('and flagging one already asleep wakes it in time', /if \(cap && tk\.snooze > cap\) tk\.snooze = cap;/.test(app));
ok('the chasing never listens to a snooze', /if \(n\.deadlines\) hardTasks\(\)\.forEach/.test(app));

// ---- on repeat ----
const c = { per: 'day', nap: ['2026-12-27', '2027-01-03'] };
ok('days asleep are not missed days', w.commitDue(c, w.D('2026-12-30')), false);
ok('the day it is back counts', w.commitDue(c, w.D('2027-01-03')), true);
ok('and so do the ones before', w.commitDue(c, w.D('2026-12-26')), true);
ok('one night off does not excuse the week', w.commitNapped({ per: 'week', nap: ['2026-12-22', '2026-12-23'] }, w.D('2026-12-22')), false);
ok('a month away does', w.commitNapped({ per: 'week', nap: ['2026-12-22', '2027-01-22'] }, w.D('2026-12-30')), true);

// ---- nothing nags about it ----
ok('overdue counts leave it out', (app.match(/tk\.due < dk && !asleep\(tk/g) || []).length, 2);
ok('a timed one leaves its day', /if \(!tk\.at\) return false;\n    const dk = dayKey\(D\);\n    if \(asleep\(tk, D\)\) return false;/.test(app));
ok('the evening sweep skips it', /taskDone\(tk, today\) \|\| asleep\(tk, today\)/.test(app));
ok('the banner skips it', /hardTasks\(\)\.filter\(tk => !asleep\(tk, now\)\)/.test(app));
ok('but there is a list of what is asleep', /data-togglenaps/.test(app));
ok('and search says so', /'Snoozed until ' \+ goalDate\(tk\.snooze\)/.test(app));
ok('Ask Athena is told', /'snoozed until ' \+ tk\.snooze/.test(app));
ok('and can do it', /'cleartime', 'snooze', 'done'/.test(ai));

// ---- sub areas ----
ok('one picker offers both', (w.catOpts('fam|sb_2').match(/<option/g) || []).length, 4);
ok('with the right one chosen', /value="fam\|sb_2" selected>Family › Recipes/.test(w.catOpts('fam|sb_2')));
ok('an area on its own', w.catPick('wk'), { cat: 'wk', sub: null });
ok('an area and a part', w.catPick('fam|sb_2'), { cat: 'fam', sub: 'sb_2' });
ok('a part that has gone is just the area', w.catPick('fam|sb_9'), { cat: 'fam', sub: null });
ok('nothing chosen keeps what it had', w.catPick('', 'wk'), { cat: 'wk', sub: null });
ok('a part belongs only to its own area', w.subOf({ cat: 'wk', sub: 'sb_1' }), null);
ok('it is named in full', w.catLine({ cat: 'fam', sub: 'sb_1' }), 'Family › Kids');
ok('all of it includes the parts', w.inSub({ cat: 'fam', sub: 'sb_1' }, null), true);
ok('a part leaves the others out', w.inSub({ cat: 'fam', sub: 'sb_1' }, 'sb_2'), false);
const S = { tasks: [T({ sub: 'sb_1' })], categories: cats(), habits: [{ sub: 'sb_1' }], goals: [], notes: [{ sub: 'sb_1' }], vision: [] };
w = world('2026-12-27', S);
w.subDrop('fam', 'sb_1');
ok('removing a part keeps what was in it', [S.tasks.length, S.tasks[0].cat, S.tasks[0].sub, S.notes[0].sub], [1, 'fam', null, null]);
ok('only the part goes', S.categories[0].subs.map(s => s.label), ['Recipes']);
ok('it can be undone', /removed/.test(w.undo()));
ok('nobody is given any to start with', /subs\s*:\s*\[/.test(app.replace(/\/\*[\s\S]*?\*\//g, '')), false);

// ---- the board ----
S.vision = [{ id: 'a', path: 'p', createdAt: '1' }, { id: 'b', kind: 'quote', text: 'x', fav: true, createdAt: '2' }, { id: 'c', path: 'q', createdAt: '3' }];
ok('a picture is only ever a picture', w.visFront(9).map(p => p.id), ['c', 'a']);
ok('the wall has everything, favourites first', w.visSort(w.visAll()).map(p => p.id), ['b', 'c', 'a']);
ok('every picture picker asks for pictures', [/const pics = roomIn\(\) \? \[\] : visPics\(\), own = ownPic/.test(app), (app.match(/ownPicHTML\('[A-Z]/g) || []).length], [true, 3]);
ok('taking words down leaves the photo store alone', /if \(!p\.path\) return;/.test(app));
ok('what is typed is always escaped', /'<span class="vb-t">' \+ esc\(p\.text \|\| ''\)/.test(app) && /<cite>' \+ esc\(p\.by\)/.test(app));

console.log(bad ? bad + ' of ' + n + ' failed' : n + ' snooze, sub area and board tests pass');
process.exit(bad ? 1 : 0);
