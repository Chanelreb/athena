/* Tasks and notes filed to a room.

   Lifted out and run. What matters: nothing is in two places or in none, and
   Ask Athena is never told what is filed under Money. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want === undefined ? true : want); if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };
const world = (S, off) => new Function('S', 'off', "const clock = () => 0, dayKey = () => '2026-12-28', famName = () => 'Family', famArea = () => S.categories.find(c => c.label === 'Family') || null, esc = x => x;" +
  "const catOf = id => S.categories.find(c => c.id === id) || S.categories[0], subOf = () => null, menuItems = () => (off || []).map(id => ({ id, off: true }));" +
  "const catOpts = on => S.categories.map(c => '<option value=\"' + c.id + '\"' + (c.id === on ? ' selected' : '') + '>' + c.label + '</option>').join('');" +
  "const catPick = (v, els) => ({ cat: v || els || S.categories[0].id, sub: null });" +
  cut('  const PLACES = [', '  /* Which blocks a task goes in.') + cut('  const catKey = ', '  const catOpts = ') + cut('  function roomArea(r){', '  // A list is a room') + cut('  // A list is a room', '  const roomTasks = ') +
  'return { roomArea, inRoom, inList, tripOf, roomChoices, placeOpts, taskFile, catKey, catLine, PLACES };')(S, off);
const cats = l => l.map(x => ({ id: x.toLowerCase(), label: x }));

let m = world({ categories: cats(['Work', 'Personal', 'Family']) });
ok('you and family are their areas', [m.roomArea('you').id, m.roomArea('family').id, m.roomArea('travel')], ['personal', 'family', null]);
ok('so they are not offered twice', m.roomChoices(''), ['countdowns', 'travel', 'money']);
ok('an area task with no room is in that room', [m.inRoom('you', {}, 'personal'), m.inRoom('family', {}, 'family'), m.inRoom('travel', {}, 'personal')], [true, true, false]);
const t = m.taskFile({ cat: 'work', sub: null }, 'room:travel');
ok('filed to a room it borrows the personal area', [t.room, t.cat], ['travel', 'personal']);
ok('and is in that room only', m.PLACES.filter(r => m.inRoom(r, t, t.cat)), ['travel']);
ok('it says the room', [m.catKey(t), m.catLine(t)], ['room:travel', 'Travel']);
t.cat = 'work'; m.taskFile(t, 'room:travel');
ok('saving it again moves nothing', t.cat, 'work');
m.taskFile(t, 'family');
ok('an area takes it out of the room', ['room' in t, t.cat, m.PLACES.filter(r => m.inRoom(r, t, t.cat))], [false, 'family', ['family']]);
ok('a made up room is no room', 'room' in m.taskFile({ cat: 'work' }, 'room:attic'), false);
ok('areas and rooms are offered as one list of rooms', /^<optgroup label="Rooms">(?!.*<optgroup).*value="room:money"/.test(m.placeOpts('')));

m = world({ categories: cats(['Work']) }, ['money']);
ok('with no such areas, all but the vision board are offered', m.roomChoices('').length + 1, 5);
ok('something already filed to the board still says so', m.roomChoices('room:vision').indexOf('vision') >= 0);
ok('one taken off the menu is still shown where it is already chosen', m.roomChoices('room:money').indexOf('money') >= 0);

// ---- one trip's own ----
const trips = [{ id: 'a', to: 'Lisbon', start: '2027-02-04', end: '2027-02-16' }, { id: 'old', to: 'Beach', start: '2026-11-01', end: '2026-11-04' }];
m = world({ categories: cats(['Work', 'Personal']), trips });
const p = m.taskFile({ cat: '' }, 'room:travel|a');
ok('filed to a trip it is in Travel and in that trip', [p.room, p.trip, m.inList('travel', p, p.cat), m.inList('travel|a', p, p.cat), m.inList('travel|old', p, p.cat)], ['travel', 'a', true, true, false]);
ok('and says which', [m.catKey(p), m.catLine(p)], ['room:travel|a', 'Travel \u203a Lisbon']);
ok('trips to come are offered, ones that have been are not', [/value="room:travel\|a"/.test(m.placeOpts('')), /room:travel\|old/.test(m.placeOpts(''))], [true, false]);
ok('unless it is the one already chosen', /value="room:travel\|old" selected/.test(m.placeOpts('room:travel|old')));
trips.shift();
ok('a trip taken off leaves its things with Travel', [m.tripOf(p), m.inList('travel', p, p.cat), m.catLine(p)], ['', true, 'Travel']);
m.taskFile(p, 'room:money');
ok('moving it elsewhere forgets the trip', 'trip' in p, false);

// ---- what goes to Ask Athena ----
const brief = cut('  function weekBrief(){', "\n  /* Turning what came back");
ok('money tasks are left off the list', /filter\(tk => !tk\.doneAt && tk\.room !== 'money'\)/.test(brief));
ok('and not named on a day either', /b\.task && b\.task\.room === 'money'/.test(brief));
ok('and no notes go', /notesAll|S\.notes/.test(brief), false);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' room list tests pass');
process.exit(bad ? 1 : 0);
