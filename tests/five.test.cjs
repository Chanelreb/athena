/* The check-in, the life wheel, Travel, Money and the colours.

   Lifted out and run. The two that matter most: a lighter day never moves
   something that cannot wait, and nothing from Money or the check-in ever goes
   along with a question to Ask Athena. */
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), app = read('app.js'), css = read('styles.css');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want); if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };
const src = cut('  const seedOf = ', '  const FOOD = {') + cut('  const artKept', '  function plateURL') + cut('  const MOODS = ', '  function moodHTML') + cut('  const LW_START', '  const wheelHTML') + cut('  const SCENES = ', '  function tripTicket') + cut('  const EVERY = ', '  function ringHTML');
const make = (S, now) => new Function('S', "const RS = () => S, roomIn = () => false;" + "const pad = n => String(n).padStart(2, '0'), dayKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()), parseDay = k => new Date(k + 'T00:00'), daysBetween = (a, b) => Math.round((parseDay(b) - parseDay(a)) / 864e5);" +
  "const clock = () => new Date('" + (now || '2026-12-30T09:00') + "'), esc = x => x, uid8 = () => 'x', goalDate = x => x, SD = [], DAYS = [], MON = [], undo = [];" +
  "const tomorrowDate = () => { const d = clock(); d.setDate(d.getDate() + 1); return d; }, wrapDayName = k => k, rocksOn = () => S.rocks || [], markUndo = x => undo.push(x), announce = () => {}, save = () => {}, render = () => {};" +
  "const wrapPlan = rows => Object.fromEntries(rows.map((r, i) => [r.key, i ? { v: 'day:2027-01-02', why: 'w' } : { v: 'tomorrow', why: 'w' }])), taskOnto = (tk, k) => { tk.due = k; };" + src +
  'return { moodSet, moodOf, moodLow, moodWaits, moodMoves, moodLighten, wheel, lwSet, lwNow, lwWas, LW_KEEP, SCENES, sceneURL, sceneFor, planeAt, tripAt, tripDays, tripAhead, tripWords, billNext, perMonth, mnSum, moneyIn, cashN, mnSay, undo };')(S);

// ---- how you are ----
const dk = '2026-12-30', T = (id, x) => Object.assign({ id, title: id, due: dk, dateType: 'by', doneAt: null, repeat: null, at: null }, x);
const S = { rocks: [{ ref: 'rock' }], tasks: [T('soft'), T('soft2'), T('hard', { hard: true }), T('fixed', { dateType: 'on' }), T('timed', { at: '10:00' }), T('daily', { repeat: { freq: 'daily' } }), T('done', { doneAt: dk }), T('rock'), T('later', { due: '2027-01-05' })] };
let m = make(S);
ok('only what can wait is offered', m.moodWaits(new Date(dk + 'T09:00')).map(r => r.tk.id), ['soft', 'soft2']);
ok('tired is low, and so is a rough day unless there is plenty in the tank', [[3, 1], [1, 2], [2, 3], [4, 2]].map(x => { m.moodSet(dk, { m: x[0], e: x[1] }); return m.moodLow(dk); }), [true, true, false, false]);
m.moodLighten('');
ok('moved where it said, and nothing else touched', S.tasks.map(t => t.due), ['2026-12-31', '2027-01-02', dk, dk, dk, dk, dk, dk, '2027-01-05']);
ok('with one undo for the lot', m.undo, ['Lighter day']);
S.mood['2025-01-01'] = { m: 3, e: 2 }; m.moodSet(dk, { m: 4 });
ok('it does not keep faces for ever', '2025-01-01' in S.mood, false);
ok('skipping is not an answer', (S.mood[dk] = { skip: 1 }, m.moodOf(dk)), null);
m.moodSet(dk, { m: 2 });
ok('but can still be answered afterwards', S.mood[dk], { m: 2 });

// ---- the wheel ----
const W = {}; m = make(W); m.wheel(); m.lwSet('lw0', 5, '2026-10-01'); m.lwSet('lw1', 3, '2026-10-01');
ok('one sitting is one mark', W.wheel.marks.length, 1);
m.lwSet('lw0', 8, dk);
ok('a later day starts a new one and keeps the old', [W.wheel.marks.length, m.lwWas().v, m.lwNow()], [2, { lw0: 5, lw1: 3 }, { lw0: 8, lw1: 3 }]);
for (let i = 0; i < 60; i++) m.lwSet('lw0', i % 10 + 1, 'd' + i);
ok('and it does not grow without end', W.wheel.marks.length, m.LW_KEEP);

// ---- travel ----
m = make({ trips: [{ id: 'a', to: 'Lisbon', start: '2027-01-29', end: '2027-02-10', addedAt: '2026-11-30' }, { id: 'b', to: 'Bali', start: '2026-12-28', end: '2027-01-02', addedAt: '2026-12-01' }, { id: 'c', to: 'Old', start: '2026-01-01', end: '2026-01-05' }] });
ok('a trip you are on still counts as ahead', m.tripAhead(dk).map(t => t.id), ['b', 'a']);
ok('the plane is as far along as the wait is', m.tripAt({ addedAt: '2026-11-30', start: '2027-01-29' }, dk), .5);
ok('and has landed by the day', [m.tripAt({ addedAt: dk, start: dk }, dk), m.planeAt(1).slice(0, 27)], [1, 'translate(286.0px,44.0px) r']);
ok('said in sleeps, then days', [m.tripWords({ start: '2027-01-29' }, dk), m.tripWords({ start: '2026-12-28', end: '2027-01-02' }, dk)], ['30 sleeps', 'Day 3']);
ok('trips count down with everything else', m.tripDays()[0].id, 'trip:a');
ok('every scene is a whole picture', Object.keys(m.SCENES).filter(k => /NaN|undefined/.test(decodeURIComponent(m.sceneURL(k, 'x')))), []);
ok('a likely picture from the name', ['Bali', 'Niseko', 'Lisbon'].map(m.sceneFor), ['beach', 'snow', 'city']);

// ---- money ----
const M = { money: { lines: [{ id: 1, kind: 'in', t: 'Pay', n: 1200, every: 'fortnight' }, { id: 2, kind: 'out', t: 'Rent', n: 300, every: 'week' }, { id: 3, kind: 'out', t: 'Rates', n: 1200, every: 'year' }], slips: [{ id: 's', d: '2026-12-02', n: 40.5, k: 'food' }, { id: 'o', d: '2026-11-30', n: 99, k: 'food' }], pots: [] } };
m = make(M); const s = m.mnSum('2026-12');
ok('evened out to a month', [s.inn, s.out, s.spent, Math.round(s.left * 100) / 100], [2600, 1400, 40.5, 1159.5]);
const nx = (next, every, on) => m.billNext({ next, every }, on);
ok('a bill on the 31st goes back to the 31st', [nx('2027-01-31', 'month', '2027-02-01'), nx('2027-01-31', 'month', '2027-03-01')], ['2027-02-28', '2027-03-31']);
ok('weeks, quarters and years come round too', [nx('2026-12-01', 'fortnight', dk), nx('2026-11-15', 'quarter', dk), nx('2024-02-29', 'year', dk)], ['2027-01-12', '2027-02-15', '2027-02-28']);
ok('due today is today', nx('2026-12-02', 'week', dk), dk);
ok('no date is no date', nx('', 'month', dk), '');
ok('nonsense is nothing, and never below it', ['abc', '-4', '12.345'].map(m.moneyIn), [0, 0, 12.35]);
M.money.hide = true; ok('hidden means hidden', /\d/.test(m.mnSay(1234)), false);
const view = cut('  function moneyView(now){', '  function mnOpen(');
ok('no amount in the room gets round it', /[^.\w]cashN\(/.test(view), false);
ok('nor by way of the numbers that run up', /m\.hide \? '' : up\(/.test(view) && (view.match(/up\(/g) || []).length === 1, true);

// ---- what goes to the AI ----
const body = n => { const i = app.search(new RegExp('\\n  (?:async )?function ' + n + '\\(')); return i < 0 ? '' : app.slice(i, app.indexOf('\n  }\n', i)); };
// Every function that posts to the AI, plus the summary of the week they send.
const fns = app.split(/\n(?=  (?:async )?function )/), posts = fns.filter(b => /fetch\(api\('ai'\)/.test(b));
const callers = fns.filter(b => /(goalAICall|coachCall|weekBrief)\(/.test(b));
ok('every way out to the AI was looked at', [posts.length, (app.match(/api\('ai'\)/g) || []).length, body('weekBrief').length > 500], [5, 5, true]);
ok('money and moods never go with a question', posts.concat(callers).filter(b => /S\.(money|mood|wheel)\b|money\(\)|mnSum|mnSay|moodAll|moodOf|moodLow|wheel\(\)|lwNow/.test(b)).length, 0);

// ---- colours ----
const lum = x => { const c = [1, 3, 5].map(i => parseInt(x.substr(i, 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; };
const con = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
const looks = [...cut('  const LOOKS = [', '];').matchAll(/\['(\w+)', '\w+', '(#\w+)', '(#\w+)'/g)].map(x => x.slice(1));
const rule = (sel, v) => { const i = css.indexOf(sel); return i < 0 ? '' : (css.slice(i, css.indexOf('}', i)).match(new RegExp(v + ': (#\\w{6})')) || [])[1]; };
ok('twelve to choose from', looks.length, 12);
ok('every one can be read, in light and in dark', looks.filter(l => l[0] !== 'rose').filter(l => { const d = ':root[data-look="' + l[0] + '"]', t = 'html[data-theme="light"][data-look="' + l[0] + '"]';
  return rule(t, '--acc') !== l[1] || rule(d, '--acc') !== l[2] || con(rule(t, '--acc'), '#FFFFFF') < 4.5 || con(rule(t, '--acc-deep'), rule(t, '--blush')) < 4.5 || con(rule(d, '--acc'), rule(d, '--n-bg')) < 4.5 || con(rule(d, '--acc'), rule(d, '--on-live')) < 4.5 || con('#A9A1A8', rule(d, '--n-raise')) < 4.5; }), []);
ok('a sync never lands on a half written trip or bill', ['tripEdit', 'mnEdit', 'lwEdit'].filter(x => !cut('  function userBusy(){', '  function applyUpdate(').includes(x + ' ||')), []);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' check-in, wheel, travel, money and colour tests pass');
process.exit(bad ? 1 : 0);
