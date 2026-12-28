/* Meals and the shelf.

   The planner is lifted out and run. What matters most is that nothing is
   quietly lost: a plate with nowhere to go, a dinner already chosen, or a note
   written in a book. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };
const src = cut('  const seedOf = ', '  /* ---- plates in the air') + cut('  const SHELF_STATES', '  const coverHTML');
const make = S => new Function('S', "const RS = () => S, roomIn = () => false;" + "const pad = n => String(n).padStart(2, '0'), dayKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()), parseDay = k => new Date(k + 'T00:00');" +
  "const clock = () => new Date('2026-12-30T09:00'), weekKey = () => '2026-12-28', DAYS = [], esc = x => x, picHTML = () => '', uid8 = () => 'x', fam = () => S.family;" + src +
  'return { FOOD, MEAL_START, MEAL_CATS, MEAL_MAX, plateURL, coverURL, artFor, mealAdd, mealSet, mealsOn, mealPicks, mealShop, mealCats, mealWeek, meals, shelfOrder, spineOf };')(S);
const rec = (id, cats, ing) => ({ id, name: id, cats: cats.split(','), ing: ing || [] });
const box = (recipes, plan, list) => { const S = { meals: { recipes, plan: plan || {}, cats: [] }, family: { list: list || [] } }; return Object.assign(make(S), { S }); };
const week = ['28', '29', '30', '31'].map(d => '2026-12-' + d).concat(['2027-01-01', '2027-01-02', '2027-01-03']);

// ---- the pictures ----
const m = make({ family: { list: [] } }), kinds = Object.keys(m.FOOD);
const bare = u => decodeURIComponent(u.slice(u.indexOf(',') + 1));
ok('every plate is a whole picture', kinds.filter(k => { const s = bare(m.plateURL(k)); return /NaN|undefined/.test(s) || (s.match(/<g[ >]/g) || []).length !== (s.match(/<\/g>/g) || []).length; }), []);
ok('a plate nobody drew is still a plate', m.plateURL('gone'), m.plateURL('salad'));
ok('the starting dishes all have a drawing', m.MEAL_START.filter(r => !m.FOOD[r[3]]), []);
ok('and sit in real categories', m.MEAL_START.filter(r => r[1].split(',').some(c => !m.MEAL_CATS.some(x => x[0] === c))), []);
ok('every category has something in it on the first day', m.MEAL_CATS.filter(c => !m.MEAL_START.some(r => r[1].split(',').includes(c[0]))), []);
ok('the ones that were asked for are there', ['Entrees', 'Mains', 'Desserts', 'Chicken', 'Fish', 'Meat', 'Mince'].filter(n => !m.MEAL_CATS.some(c => c[1] === n)), []);
ok('a new recipe gets a likely plate from its name', ['Nan\'s lasagne', 'Butter chicken', 'Fish pie', 'Thai green curry'].map(n => m.artFor(n, [])), ['bolognese', 'curry', 'tart', 'curry']);
ok('or from what it is filed under', [m.artFor('Tuesday special', ['main', 'fish']), m.artFor('Something', [])], ['fish', 'pasta']);
ok('a book wears the same jacket every time', m.coverURL({ title: 'Lanterns', kind: 'book' }), make({}).coverURL({ title: 'Lanterns', kind: 'book' }));

// ---- putting plates on days ----
let b = box([rec('a', 'main,chicken'), rec('b', 'main,fish'), rec('c', 'main,meat'), rec('d', 'dessert')]);
ok('three to a meal, and no more', ['a', 'b', 'c', 'd'].map(id => b.mealAdd(id, week[2], 'd')), [0, 1, 2, -1]);
ok('the same thing twice in one meal is once', [b.mealAdd('a', week[3], 'd'), b.mealAdd('a', week[3], 'd')], [0, -1]);
ok('a recipe that has gone cannot be put on', b.mealAdd('zz', week[3], 'l'), -1);
b.mealSet(week[3], 'd', []);
ok('an empty day leaves nothing behind', Object.keys(b.S.meals.plan), [week[2]]);
b = box([rec('a', 'main')], { '2026-01-01': { d: ['a'] }, '2026-12-28': { d: ['gone'] } });
ok('a meal whose recipe was deleted reads as free', b.mealsOn('2026-12-28', 'd'), []);
b.mealAdd('a', week[4], 'd');
ok('last summer is let go of', '2026-01-01' in b.S.meals.plan, false);
ok('a week starts on Monday and crosses the year', b.mealWeek().length + ' ' + b.mealWeek()[0].getDate() + ' ' + b.mealWeek()[6].getFullYear(), '7 28 2027');

// ---- plan the empty dinners ----
b = box([rec('a', 'main,chicken'), rec('b', 'main,fish'), rec('c', 'main,mince'), rec('s', 'dessert'), rec('o', 'breakfast')], { [week[3]]: { d: ['b'] } });
let p = b.mealPicks(week, '2026-12-30');
ok('days gone by and dinners already chosen are left alone', p.map(x => x[1]), [week[2], week[4], week[5], week[6]]);
ok('nobody is given dessert or porridge for dinner', p.some(x => 'so'.includes(x[0])), false);
ok('and not fish the night before or after fish', [p[0][0], p[1][0]].includes('b'), false);
b = box([rec('a', 'main,chicken')]);
ok('one recipe fills the week rather than failing', b.mealPicks(week, week[0]).length, 7);
ok('only puddings, so nothing is offered', box([rec('s', 'dessert')]).mealPicks(week, week[0]), []);
b = box([rec('a', 'main,chicken'), rec('b', 'main,fish')], { '2026-12-26': { d: ['a'] }, '2026-12-20': { d: ['b'] } });
ok('what has not been had for longest goes first', b.mealPicks(week, week[0])[0][0], 'b');

// ---- the shopping ----
b = box([rec('a', 'main', ['Rice', 'Lemons']), rec('c', 'main', ['rice ', 'Milk', 'Eggs'])], { [week[0]]: { d: ['c'] }, [week[3]]: { d: ['a'], l: ['c'] } },
  [{ text: 'milk', doneAt: null }, { text: 'Eggs', doneAt: '2026-12-20' }]);
ok('each thing once, skipping what is on the list, but not what was ticked off', b.mealShop(week, '2026-12-30'), ['rice', 'Eggs', 'Lemons']);
ok('nothing for a day that has gone', b.mealShop([week[0]], '2026-12-30'), []);

// ---- the shelf ----
ok('what is being read comes first, then next, then finished', m.shelfOrder([{ id: 1, state: 'done', doneAt: '2026-01-01' }, { id: 2, state: 'want' }, { id: 3, state: 'done', doneAt: '2026-05-01' }, { id: 4, state: 'now' }]).map(x => x.id), [4, 2, 3, 1]);
ok('a spine always fits on a phone', [0, 180, 9000].every(n => { const s = m.spineOf({ title: 'x', by: '', pages: n }); return s.w >= 30 && s.w <= 56 && s.h < 184; }), true);
ok('opening the cover keeps the words in the box', /function shelfFlip\(\)\{\s*shelfNote\(true\);/.test(app) && /if \(!stay\) clearDraft\('sh_note'\);/.test(app), true);

// ---- fitting in with the rest ----
const busy = app.slice(app.indexOf('  function userBusy(){'), app.indexOf('  function applyUpdate('));
ok('nothing reloads or syncs over a plate in the air or a half written recipe', ['md', 'mealEdit', 'shelfEdit', 'shelfOpen'].filter(x => !busy.includes(' ' + x + ' ||')), []);
const ids = app.slice(app.indexOf('  const MODAL_IDS'), app.indexOf('];', app.indexOf('  const MODAL_IDS')));
ok('every box in the editors is forgotten when they close', [...src.concat(app.slice(app.indexOf('  function mealEditHTML'), app.indexOf('  function shelfEditClose'))).matchAll(/id="((?:mr|sh)_[a-z]+)"/g)].map(x => x[1]).filter(x => !ids.includes("'" + x + "'")), []);
ok('things only move on the way in, and not at all for anybody who asked for less',
  /if \(at !== lastRoom\)\{ lastRoom = at; arriving = true; \}/.test(app) && /arriving = false;\s*if \(hwStill\(\)\) return;/.test(app), true);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' meal and shelf tests pass');
process.exit(bad ? 1 : 0);
