/* The evening wrap-up.

   It gives an opinion about every leftover, so these hold the opinion honest:
   no half hour promised twice, no guess about a deadline that has shut, nothing
   called left over that could still happen tonight, and nothing moved, dropped
   or re-dated beyond what was actually answered. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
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
// Sunday 27 December 2026, a quarter past eight at night.
const world = S => new Function('S', `
  const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'], pad = n => String(n).padStart(2, '0'), DS = 360, DE = 1320;
  let at = '2026-12-27T20:15', i = 0, said = '', undone = 0; const clock = () => new Date(at);
  const dayKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()), parseDay = k => new Date(k + 'T00:00');
  const mins = t => +t.slice(0, 2) * 60 + +t.slice(3, 5), clockOf = t => t, daysBetween = (a, b) => Math.round((parseDay(b) - parseDay(a)) / 864e5);
  const done = S.completions, isDone = (id, dk) => !!(done[dk] || {})[id], taskDone = tk => !!tk.doneAt, asleep = tk => !!tk.snooze, taskSorter = () => () => 0;
  const taskAtOn = (tk, d) => !!tk.at && tk.due === dayKey(d), hardOK = tk => !!tk.due, hardClose = tk => tk.by || '17:00';
  const findEvent = id => S.events.find(e => e.id === id), findTask = id => S.tasks.find(t => t.id === id), uid8 = () => 'n' + (++i);
  const blocksForDate = d => S.events.filter(e => e.rrule ? e.rrule.indexOf(d.getDay()) >= 0 : e.date === dayKey(d)).map(e => ({ id: e.id, t: e.title, c: e.cat, s: e.start, e: e.end }));
  const homeKey = tk => tk.cat + '|', blockKey = b => b.c + '|', trackOf = c => c === 'work' ? 'work' : 'life', dueLabel = () => ({ text: 'Overdue' });
  const openWindows = d => { const out = []; let t = DS; blocksForDate(d).sort((a, b) => mins(a.s) - mins(b.s)).forEach(b => { if (mins(b.s) > t) out.push({ s: t, e: mins(b.s) }); t = Math.max(t, mins(b.e)); }); if (t < DE) out.push({ s: t, e: DE }); return out; };
  const markUndo = () => undone++, announce = s => { said = s; }, save = () => {}, render = () => {}, clearDraft = () => {}, briefMins = d => d.getHours() * 60 + d.getMinutes();
  ${cut("  let tomorrowOpen = false;", "  // The ones already answered")}
  ${cut("  let wrapStep = 'day';", "  function wrapPromptHTML(now){")}
  ${cut("  function tomorrowApply(){", "  /* ---------- habits ---------- */")}
  return { loose: () => { const l = looseEnds(); return l.tasks.concat(l.blocks).map(x => x.id); }, plan: () => wrapPlan(wrapRows()), due: () => wrapDue(clock()), undone: () => undone, said: () => said,
    apply(o){ tmrw = o; tomorrowApply(); return said; }, time(t){ at = t; } };
`)(S);
const T = (id, o) => Object.assign({ id, title: id, cat: 'life', due: '2026-12-27', dateType: 'by', mins: 30 }, o);
const E = (id, cat, start, end, o) => Object.assign({ id, title: id, cat, start, end, rrule: null, date: '2026-12-27' }, o);
const make = o => { const S = Object.assign({ tasks: [], events: [], completions: {}, profile: {} }, o); return [S, world(S)]; };
let S, w;

// ---- what counts as left over
[S, w] = make({ tasks: [T('a'), T('later', { at: '21:00' }), T('gone', { at: '09:00' }), T('shut', { hard: true, by: '17:00' }), T('open', { hard: true, by: '23:00' }), T('done', { doneAt: 'x' }), T('nap', { snooze: 'x' }), T('next', { due: '2026-12-29' }), T('rep', { repeat: { freq: 'daily' } })],
  events: [E('been', 'life', '09:00', '10:00'), E('kept', 'life', '10:00', '11:00'), E('tonight', 'life', '20:00', '21:00')], completions: { '2026-12-27': { kept: true } } });
ok('only what has had its moment', w.loose(), ['a', 'gone', 'shut', 'been']);

// ---- where it would put things
[S, w] = make({ tasks: [T('a', { cat: 'work' }), T('b', { cat: 'work' }), T('c', { cat: 'work' })], events: [E('desk', 'work', '09:00', '10:00', { rrule: [1, 3] })] });
let p = w.plan();
ok('its own block first', [p['task:a'].v, p['task:a'].why], ['tomorrow', 'There is room in desk tomorrow.']);
ok('a block is not promised past its length', [p['task:b'].v, p['task:c'].v, p['task:c'].label], ['tomorrow', 'day:2026-12-30', 'Wednesday']);

[S, w] = make({ tasks: [T('a'), T('old', { due: '2026-12-01' }), T('shut', { hard: true })], events: [E('full', 'fam', '06:00', '22:00', { date: '2026-12-28' })] });
p = w.plan();
ok('a full day is passed over and said', [p['task:a'].v, p['task:a'].why], ['day:2026-12-29', 'Tomorrow is full. Tuesday has room.']);
ok('two weeks late is a question, not a date', [p['task:old'].v, /still worth doing/.test(p['task:old'].why)], [null, true]);
ok('a shut deadline is never guessed at', [p['task:shut'].v, /Did it happen/.test(p['task:shut'].why)], [null, true]);

[S, w] = make({ tasks: [T('a')], events: [0, 1, 2, 3, 4, 5, 6].map(d => E('d' + d, 'fam', '08:00', d === 4 ? '16:00' : '18:00', { rrule: [d] })) });
S.completions['2026-12-27'] = { d0: true };
p = w.plan();
ok('in a full week, the lightest day', [p['task:a'].label, /lightest/.test(p['task:a'].why)], ['Thursday', true]);
[S, w] = make({ tasks: Array.from({ length: 15 }, (_, i) => T('m' + i)) });
p = w.plan();
ok('a pile is spread, not dumped on one day', [p['task:m13'].v, p['task:m14'].v], ['tomorrow', 'day:2026-12-29']);

[S, w] = make({ tasks: [T('w', { cat: 'work' }), T('l')] }); w.time('2027-01-01T20:15'); S.tasks.forEach(t => t.due = '2027-01-01');
p = w.plan();
ok('work with no block waits for a weekday', [p['task:w'].label, p['task:l'].v], ['Monday', 'tomorrow']);

[S, w] = make({ tasks: [T('call', { at: '10:00' })], events: [E('rep', 'life', '08:00', '09:00', { rrule: [0, 1] }), E('once', 'life', '10:00', '11:00'), E('mon', 'life', '10:00', '11:00', { date: '2026-12-28' })] });
p = w.plan();
ok('a repeating block comes round by itself', [p['block:rep'].v, p['block:rep'].why], ['letgo', 'It comes round again tomorrow.']);
ok('a one-off goes where its hour is free', p['block:once'].v, 'day:2026-12-29');
ok('and so does a task with a time', p['task:call'].v, 'day:2026-12-29');

// ---- doing it
[S, w] = make({ tasks: [T('a', { cat: 'work', pin: { b: 'x', d: '2026-12-27' } }), T('b'), T('c'), T('later', { due: '2026-12-31', pin: { b: 'x', d: '2026-12-27' } }), T('pick')],
  events: [E('desk', 'work', '09:00', '10:00', { rrule: [1] }), E('rep', 'life', '08:00', '09:00', { rrule: [0] })] });
w.apply({ 'task:a': 'tomorrow', 'task:b': 'drop', 'task:later': 'tomorrow', 'task:pick': 'move', 'block:rep': 'day:2026-12-29' });
const t = id => S.tasks.find(x => x.id === id);
ok('it goes in the block that was named', [t('a').due, t('a').pin], ['2026-12-28', { b: 'desk', d: '2026-12-28' }]);
ok('let go is gone', !t('b'));
ok('untouched is untouched', t('c').due, '2026-12-27');
ok('another day with no day chosen changes nothing', t('pick').due, '2026-12-27');
ok('a later deadline is not pulled forward', [t('later').due, t('later').pin], ['2026-12-31', null]);
ok('a repeating block leaves its repeat alone', [S.events.length, S.events[2].date, S.events[2].rrule, S.events[1].rrule], [3, '2026-12-29', null, [0]]);
ok('one undo, and it says what happened', [w.undone(), w.said()], [1, '3 moved on, 1 let go']);
w.apply({ 'block:rep': 'letgo' });
ok('letting a block go needs no undo', w.undone(), 1);

// ---- when it asks
[S, w] = make({});
ok('in the evening', w.due(), true);
w.time('2026-12-27T19:59'); ok('not before it', w.due(), false);
w.time('2026-12-27T20:15'); S.profile.wrapSkip = '2026-12-27'; ok('not once waved away tonight', w.due(), false);
S.profile.wrapSkip = '2026-12-26'; ok('but again the next night', w.due(), true);
S.profile.sortedFor = '2026-12-28'; ok('and not once done', w.due(), false);
ok('what is typed is always escaped', /'<li>' \+ esc\(p\.t\)/.test(app) && /wrapChip = [\s\S]{0,260}esc\(label\)/.test(app));

console.log(bad ? bad + ' of ' + n + ' failed' : n + ' wrap-up tests pass');
process.exit(bad ? 1 : 0);
