/* The weekly goal check-in, a Home block. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

const pad = "const pad = n => String(n).padStart(2, '0');" +
  "const dayKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());" +
  "const parseDay = k => new Date(k + 'T00:00');" +
  "function weekKey(d){ const m = new Date(d); m.setHours(0,0,0,0); m.setDate(m.getDate() - ((m.getDay()+6)%7)); return dayKey(m); }";
const make = (S, boxes, said) => new Function('S', 'boxes', 'said', pad +
  "let now = new Date('2027-01-06T09:00');" +
  "const clock = () => now, document = { getElementById: id => id in boxes ? { value: boxes[id] } : null, querySelector: () => ({ focus: () => said.push('focus') }) };" +
  "const goalPct = g => g.pct || 0, save = () => said.push('save'), render = () => {}, buzz = () => {}, maybeSummit = () => said.push('summit'), clearDraft = id => { delete boxes[id]; };" +
  "const goalTask = (g, title, due) => said.push(['task', g.id, title, due]);" +
  cut('  const GC_FEEL = [', '  function hwGoalWeek(now){') +
  "return { goalsDue, goalChecked, goalMark, goalCheckSave, goalCheckMark, feel: (id, f) => { gcFeel[id] = f; }, at: d => { now = new Date(d); }, now: () => now };")(S, boxes, said);

const S = { goals: [{ id: 'gl_b', by: '2027-09-01' }, { id: 'gl_a', by: '2027-03-01' }, { id: 'gl_top', summitAt: 'x', pct: 1 }] };
const boxes = {}, said = [], w = make(S, boxes, said), due = () => w.goalsDue(w.now()).map(g => g.id);
const g = id => S.goals.find(x => x.id === id);

ok('the nearest date is asked about first, and a finished goal is not', due(), ['gl_a', 'gl_b']);
w.goalCheckSave('gl_a');
ok('an empty check-in keeps nothing', [g('gl_a').checks, said], [undefined, ['focus']]);

said.length = 0;
w.feel('gl_a', 2); boxes.gcv_gl_a = '12'; boxes.gct_gl_a = '  Book the physio ';
w.goalCheckSave('gl_a');
ok('the answer is kept against the Monday', g('gl_a').checks, { '2027-01-04': { f: 2 } });
ok('the number goes on the goal, dated today', g('gl_a').log, [{ d: '2027-01-06', v: 12 }]);
ok('the one thing is a task due by Sunday', said.find(x => x[0] === 'task'), ['task', 'gl_a', 'Book the physio', '2027-01-10']);
ok('and the next goal takes its turn', due(), ['gl_b']);

w.goalCheckMark('gl_b', { skip: 1 });
ok('skipping is an answer too', [g('gl_b').checks, due()], [{ '2027-01-04': { skip: 1 } }, []]);
w.goalCheckMark('gl_b', null);
ok('and can be changed', due(), ['gl_b']);

w.at('2027-01-10T23:00');
ok('Sunday night is still the same week', due(), ['gl_b']);
w.at('2027-01-11T07:00');
ok('Monday asks again', due(), ['gl_a', 'gl_b']);

for (let i = 0; i < 40; i++){ const d = new Date('2027-01-11T07:00'); d.setDate(d.getDate() + i * 7); w.goalMark(g('gl_a'), d, { f: 1 }); }
ok('only half a year of answers is carried', Object.keys(g('gl_a').checks).length, 26);
ok('and it is the newest that stay', Object.keys(g('gl_a').checks).sort().pop(), '2027-10-11');

ok('it is a Home block', /goalweek: \{ label: 'Goal check-in'/.test(app), true);
ok('that nobody gets without adding it', /\['goalweek'/.test(app), false);

// A second function of the same name quietly replaces the first.
const names = (app.match(/^  (async )?function [A-Za-z0-9_$]+/gm) || []).map(x => x.split(' ').pop());
ok('no two functions share a name', names.filter((x, i) => names.indexOf(x) !== i), []);

if (bad){ console.log('\n' + bad + ' of ' + ran + ' failed'); process.exit(1); }
console.log(ran + ' goal check-in tests pass');
