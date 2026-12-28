/* The family room: anybody's people, kept by one login.

   Run rather than read wherever it can be. The week logic is lifted out and
   asked about real dates, because a child on the wrong week is the one mistake
   this room must not make. The rest guards two promises: that nothing in it is
   assumed about anybody, and that none of it reaches the assistant. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const lift = name => { const at = app.indexOf('  function ' + name + '('); if (at < 0) throw new Error(name);
  return app.slice(at, app.indexOf('\n  }\n', at) + 4); };
const line = start => { const at = app.indexOf(start); if (at < 0) throw new Error(start); return app.slice(at, app.indexOf('\n', at) + 1); };

const base = "const pad = n => String(n).padStart(2,'0');" + line('  const parseDay =') + line('  const daysBetween =') +
  "const dayKey = d => d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());" + line('  function weekKey(') + lift('occursOn') + lift('famOn');
const on = new Function('pl', 'dk', base + 'return famOn(pl, parseDay(dk));');

const second = { rrule: { freq: 'weekly', interval: 2, weekdays: [1, 5], from: '2026-12-28', until: null, monthday: 1 }, skip: ['2027-01-15'] };
ok('an alternate week, on', on(second, '2026-12-28'), true);
ok('both its days', on(second, '2027-01-01'), true);
ok('off the week between, across new year', [on(second, '2027-01-04'), on(second, '2027-01-08')], [false, false]);
ok('and on again after it', on(second, '2027-01-11'), true);
ok('skipped just the once', [on(second, '2027-01-15'), on(second, '2027-01-29')], [false, true]);
ok('never before it began', on(second, '2026-12-14'), false);
const stay = { date: '2026-12-30', to: '2027-01-02', rrule: null };
ok('a stay covers both ends and nothing past them',
  ['2026-12-29', '2026-12-30', '2027-01-02', '2027-01-03'].map(d => on(stay, d)), [false, true, true, false]);
ok('a one-off is one day', ['2027-01-01', '2027-01-02'].map(d => on({ date: '2027-01-01', to: '', rrule: null }, d)), [true, false]);

// Removing somebody, run on a small family.
const remove = new Function('f', 'famEdit',
  'const fam = () => f, markUndo = () => {}, save = () => {}, famClose = () => {}, picLet = () => {};' + lift('famRemove') + 'famRemove(); return f;');
const after = remove({ people: [{ id: 'a' }, { id: 'b' }], plans: [{ id: 1, who: ['a'] }, { id: 2, who: ['a', 'b'] }, { id: 3, who: [] }] },
  { kind: 'person', id: 'a', name: 'A' });
ok('their own plans go, shared ones stay without them, everyone\'s stay', after.plans, [{ id: 2, who: ['b'] }, { id: 3, who: [] }]);

// ---- nothing assumed ----
const start = app.indexOf('/* ---------- the family room'), room = app.slice(start, app.indexOf('/* ---------- Home ----------', start));
ok('it starts empty', /f\.people = f\.people \|\| \[\]/.test(room), true);
ok('new accounts are given nobody', /family:/.test(app.slice(app.indexOf('const blank = () => ('), app.indexOf('const blank = () => (') + 4000)), false);
ok('Home is silent until somebody is added', /if \(!f\.people\.length\) return '';/.test(lift('hwFamily')), true);
ok('a year of birth is optional', /year is up to you/.test(room), true);

// The tour every new person sees used to name one person's business.
const shown = app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok('nobody in particular is written into the app', shown.match(/Chanel|\bMesh\b|mesh proposal|Fremantle/g), null);

// ---- kept from the assistant ----
const brief = app.slice(app.indexOf('/* Not the family room,'), app.indexOf("L.push('Goals:')"));
ok('the assistant is sent no birthdays, and nothing from a shared house', /filter\(c => !c\.person && !c\.house\)/.test(brief), true);
ok('and nothing else reads the room outside its own screens',
  (app.slice(0, start) + app.slice(start + room.length)).match(/fam\(\)\.(plans|facts)/g), null);

// The switch, run both ways on a family with something to hide.
const house = { people: [{ id: 'a', name: 'Ash', bday: null, facts: [{ k: 'Allergies', v: 'Peanuts' }] }],
  plans: [{ id: 1, title: 'Swimming', who: ['a'], date: '2026-12-29', to: '', start: '16:00', end: '16:45', rrule: null }],
  list: [{ id: 'x', text: 'Milk', doneAt: null }, { id: 'y', text: 'Bread', doneAt: '2026-12-26' }] };
const send = new Function('S', 'house', base +
  "const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'], clockOf = x => x;" +
  "const fam = () => house, famName = () => 'Family', famPerson = id => house.people.find(p => p.id === id);" +
  "const famBirthdays = () => [], cdDays = () => 0, cdYears = () => 0, cdNext = () => '';" +
  app.slice(app.indexOf('  const famPlansOn = '), app.indexOf('  /* A birthday is kept as a day and a month')) +
  line('  const famAskOn =') + lift('famBrief') + "return famBrief(new Date(2026, 11, 27, 12)).join('\\n');");
ok('off unless somebody turned it on', [send({}, house), send({ profile: {} }, house), send({ profile: { famAsk: 'yes' } }, house), send({ profile: { famAsk: false } }, house)], ['', '', '', '']);
const said = send({ profile: { famAsk: true } }, house);
ok('on, it carries who is where', /Tuesday 2026-12-29: Swimming 16:00 to 16:45 \[Ash\]/.test(said), true);
ok('and the open list only', [/Milk/.test(said), /Bread/.test(said)], [true, false]);
ok('but never an allergy or anything else looked up', /Peanut|Allerg/i.test(said), false);
ok('and a full house is cut short', send({ profile: { famAsk: true } }, Object.assign({}, house, { list: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'x'.repeat(100), doneAt: null })) })).length < 3900, true);
ok('switching it off forgets the chat it was used in', /if \(!m\.checked\)\{ askThread = \[\];/.test(app), true);

// ---- what is shown is escaped ----
ok('names, plans and facts are never written in raw', /\+ (p\.name|pl\.title|x\.text|x\.v|x\.k) \+ '</.test(room), false);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' family tests pass');
process.exit(bad ? 1 : 0);
