/* A menu that belongs to whoever is signed in.

   menuItems is lifted out and run. What it must never do is lose something: a
   heading left out of a saved order, because it was made on another device or
   after the order was, has to turn up anyway. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const lift = name => { const at = app.indexOf('  function ' + name + '('); if (at < 0) throw new Error(name);
  return app.slice(at, app.indexOf('\n  }\n', at) + 4); };
const rooms = app.slice(app.indexOf('  const ROOMS = ['), app.indexOf('  const GROW_ROOMS'));
const items = new Function('S', 'nm', rooms + "const famName = () => nm || 'Family', catColor = x => x, areaMark = () => '', esc = x => x, ROOM_ICON = {};" + lift('menuItems') + 'return menuItems();');
const cat = (id, label) => ({ id, label, color: '#E2A9A9' });
const shown = l => l.filter(x => !x.off).map(x => x.id), hidden = l => l.filter(x => x.off).map(x => x.id);
const S = { profile: {}, categories: [cat('p', 'Personal'), cat('w', 'Work'), cat('f', 'Family')] };

ok('an ordinary menu, with their own areas among their people', shown(items(S)),
  ['home', 'day', 'calendar', 'tasks', 'you', 'family', 'area:w', 'vision', 'countdowns', 'travel', 'money', 'notes']);
ok('an area that would repeat a heading waits under More', hidden(items(S)), ['area:p', 'area:f', 'areas']);
ok('and is told apart by name', items(S).find(x => x.id === 'area:f').label, 'Family (your own)');
ok('a room they renamed counts as a heading too', hidden(items({ profile: {}, categories: [cat('c', 'Our crew')] }, 'Our crew')), ['area:c', 'areas']);

const mine = { order: ['home', 'area:w', 'you', 'day', 'gone:x', 'calendar', 'tasks', 'family', 'vision', 'countdowns', 'notes', 'areas', 'area:p', 'area:f'], off: ['notes', 'home', 'area:p'] };
const l = items(Object.assign({}, S, { profile: { menu: mine } }));
ok('their order is kept', l.slice(0, 4).map(x => x.id), ['home', 'area:w', 'you', 'day']);
ok('hidden is hidden, but never Home', hidden(l), ['notes', 'area:p']);
ok('something deleted leaves no hole', l.some(x => /gone/.test(x.id)), false);
const later = items({ profile: { menu: mine }, categories: S.categories.concat(cat('b', 'Business')) });
ok('an area made after the order still turns up, and in view', later.find(x => x.id === 'area:b').off, false);
ok('and nothing is lost or doubled', [later.length, new Set(later.map(x => x.id)).size], [16, 16]);

ok('blocks and the week are one heading', /view === 'blocks' \? 'calendar'/.test(app), true);
ok('goals, habits, routines, commitments and the shelf are one', /\[\['goals','Goals'\],\['habits','Habits'\],\['routines','Routines'\],\['commitments','Commitments'\],\['shelf','Shelf'\]\]/.test(app), true);
ok('the schedule stands beside Today and nothing else', /const hasSched = \(\) => view === 'day';/.test(app) && /L\.hidden = !sched;/.test(app), true);
ok('the foot of every page says which version it is', /<footer>'\+savedLine\+'<span class="ver">Version '\+BUILD\+/.test(app), true);
ok('the version shown is the one released', app.match(/const BUILD = '([^']+)'/)[1],
  JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'version.json'), 'utf8')).build);
ok('old links to them still arrive', /GROW_ROOMS\.indexOf\(id\) >= 0\)\{ view = 'grow'; growMode = id;/.test(lift('goRoom')), true);

const fresh = new Function('S', app.slice(app.indexOf('  const FAM_COLORS'), app.indexOf(';', app.indexOf('  const FAM_COLORS')) + 1) + lift('freshColor') + 'return freshColor();');
const pick = l => fresh({ categories: l.map(color => ({ color })) });
ok('a new heading is not given a colour that looks taken, two golds being one',
  ['#A9A3D4', '#8FC1C1'].includes(pick(['#C4A8CE', '#E2A9A9', '#9CC0A9', '#8DA9C4', '#D9A441'])), true);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' menu tests pass');
process.exit(bad ? 1 : 0);
