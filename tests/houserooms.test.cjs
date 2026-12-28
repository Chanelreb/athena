/* Shared rooms.

   A house's Family, Meals, Countdowns and Travel. What matters most: two
   people never wipe out each other's changes, a removed thing stays removed,
   and nothing leaves My House except what was ticked. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };
const src = cut('  /* ---------- shared rooms ----------', '  const hzBtn');

// A table that behaves like house_items, as far as these need.
function table(){
  const rows = [];
  const from = () => {
    const q = { op: 'select', eq: [] };
    const hit = r => q.eq.every(e => r[e[0]] === e[1]);
    const run = () => {
      if (q.op === 'insert'){ rows.push(JSON.parse(JSON.stringify(Object.assign({ deleted_at: null }, q.row)))); return { data: null }; }
      if (q.op === 'update'){ rows.filter(hit).forEach(r => Object.assign(r, JSON.parse(JSON.stringify(q.row)))); return { data: null }; }
      return { data: JSON.parse(JSON.stringify(rows.filter(hit))) };
    };
    const o = { select: () => o, insert: r => { q.op = 'insert'; q.row = r; return o; }, update: r => { q.op = 'update'; q.row = r; return o; },
      eq: (k, v) => { q.eq.push([k, v]); return o; }, then: (a, b) => Promise.resolve(run()).then(a, b) };
    return o;
  };
  return { rows, sb: { from } };
}

function world(S, items){
  const db = table();
  (items || []).forEach(x => db.rows.push(Object.assign({ deleted_at: null }, JSON.parse(JSON.stringify(x)))));
  const api = new Function('S', 'sb', 'start', `
    let houseItems = start, houseId = 'h1', houseRoom = 'family', undoState = null, houseErr = '', n = 0, waiting = Promise.resolve();
    const roomIn = () => true, houseNow = () => ({ id: 'h1', name: 'Home', rooms: ['family', 'meals', 'countdowns', 'travel'] });
    const copyOf = v => JSON.parse(JSON.stringify(v)), must = r => { if (r.error) throw r.error; return r.data; };
    const houseWrite = work => { waiting = waiting.then(work); };
    const MEAL_SLOTS = [['b'], ['l'], ['d']], MEAL_PER = 3, goalDate = x => x, tripDates = t => t.start, catColor = () => '#111';
    const weekKey = () => '2026-12-28', tripOf = x => x.trip || '', uid8 = () => 'u' + (n++), newItemId = () => 'hi_' + (n++);
    const canBringTasks = () => S.tasks || [], canBringNotes = () => S.notes || [], notesAll = () => S.notes || [];
    const picOf = v => v === 'scene:sea' ? null : { path: 'me/' + v };
    const taskForHouse = x => ({ title: x.title }), noteForHouse = x => ({ title: x.title });
    ${src}
    return { RS, storeFrom, flatten, merge3, rowPut, houseStore, houseSync, houseUndoRooms, roomUnits, roomOffers,
      items: () => houseItems, wait: () => waiting,
      undoFrom: () => { undoState = { house: 'h1', before: flatten(houseStore('h1'), houseStore('h1').sent) }; return () => { const u = undoState; undoState = null; houseUndoRooms(u); }; } };
  `)(S, db.sb, (items || []).map(x => ({ house_id: x.house_id, id: x.id, kind: x.kind, data: JSON.parse(JSON.stringify(x.data)) })));
  return Object.assign(api, { db });
}
const item = (id, kind, data) => ({ house_id: 'h1', id, kind, data });
const trip = () => item('tr_1', 'trip', { id: 'tr_1', to: 'Bali', pack: [{ id: 'a', t: 'Hat', on: false }, { id: 'b', t: 'Book', on: false }], _c: 1 });

(async () => {
  // ---- reading ----
  let w = world({}, [item('fp_1', 'fam', { id: 'fp_1', name: 'Bo', _c: 2 }), item('fp_2', 'fam', { id: 'fp_2', name: 'Al', _c: 1 }),
    item('md_2026-12-30', 'mday', { d: ['mr_1'] }), item('t1', 'task', { title: 'not a room thing' })]);
  ok('people come back in the order they were added', w.RS().family.people.map(p => p.name), ['Al', 'Bo']);
  ok('a day of dinners lands on its day', w.RS().meals.plan['2026-12-30'], { d: ['mr_1'] });
  w.houseSync('h1'); await w.wait();
  ok('looking changes nothing', [w.db.rows.length, w.db.rows.some(r => r.deleted_at)], [4, false]);

  // ---- saving ----
  w = world({}, [trip()]);
  w.RS().trips[0].pack[0].on = true;
  // Somebody else ticks the other one and adds a third before this is written.
  w.db.rows[0].data.pack[1].on = true; w.db.rows[0].data.pack.push({ id: 'c', t: 'Plug', on: false });
  w.houseSync('h1'); await w.wait();
  ok('two people packing one bag both keep their changes', w.db.rows[0].data.pack.map(p => [p.id, p.on]), [['a', true], ['b', true], ['c', false]]);

  w = world({}, [trip()]);
  w.RS().trips[0].pack = w.RS().trips[0].pack.filter(p => p.id !== 'a');
  w.db.rows[0].data.to = 'Lombok';
  w.houseSync('h1'); await w.wait();
  ok('taking one off keeps a new name somebody else gave the trip', [w.db.rows[0].data.to, w.db.rows[0].data.pack.map(p => p.id)], ['Lombok', ['b']]);

  w = world({}, [trip()]);
  w.RS().trips[0].to = 'Lombok';
  w.db.rows[0].deleted_at = 'gone';
  w.houseSync('h1'); await w.wait();
  ok('what somebody removed stays removed', w.db.rows[0].deleted_at, 'gone');

  w = world({}, []);
  w.RS().countdowns.push({ id: 'cd_1', title: 'Fair', date: '2027-01-01' });
  w.houseSync('h1'); await w.wait();
  ok('a new thing is written once', w.db.rows.map(r => [r.id, r.kind]), [['cd_1', 'cd']]);
  w.houseSync('h1'); await w.wait();
  ok('and not again', w.db.rows.length, 1);

  // ---- removing and undo ----
  w = world({}, [trip(), item('fi_1', 'flist', { id: 'fi_1', text: 'Milk', _c: 1 })]);
  const undo = w.undoFrom();
  w.RS().trips = []; w.houseSync('h1'); await w.wait();
  ok('removing marks the row and deletes nothing', [w.db.rows.length, !!w.db.rows[0].deleted_at], [2, true]);
  w.db.rows[1].data.text = 'Oat milk';
  undo(); await w.wait();
  ok('undo brings it back and leaves other changes alone', [w.db.rows[0].deleted_at, w.db.rows[1].data.text], [null, 'Oat milk']);

  // ---- bringing across ----
  const mine = () => ({ family: { people: [{ id: 'p1', name: 'Al' }, { id: 'p2', name: 'Bo' }, { id: 'p3', name: 'Cy', pic: 'x' }],
      plans: [{ id: 'both', who: ['p1', 'p2'] }, { id: 'al', who: ['p1'] }, { id: 'cy', who: ['p2', 'p3'] }], list: [{ id: 'fi_1', text: 'Milk' }, { id: 'fi_2', text: 'Old', doneAt: 'x' }] },
    countdowns: [{ id: 'c1', title: 'Fair', date: 'd', cat: 'work' }, { id: 'c2', title: 'Photo one', date: 'd', pic: 'y' }],
    meals: { recipes: [{ id: 'r1', name: 'Soup' }, { id: 'r2', name: 'Pie' }], plan: { '2026-12-01': { d: ['r1'] }, '2026-12-30': { d: ['r1', 'r2'] } }, cats: [] },
    trips: [{ id: 't1', to: 'Bali', start: 's' }], tasks: [{ id: 'a', title: 'Passports', trip: 't1' }, { id: 'b', title: 'Bins' }] });
  let S = mine();
  w = world(S, []);
  const h = { id: 'h1', rooms: ['family', 'meals', 'countdowns', 'travel'] };
  ok('things with photos are offered too', w.roomOffers(h).map(g => [g.name, g.rows.map(r => r[0])]),
    [['Family', ['p:p1', 'p:p2', 'p:p3', 'f:list']], ['Countdowns', ['c:c1', 'c:c2']], ['Recipes', ['r:r1', 'r:r2']], ['Trips', ['t:t1']]]);
  ok('a house without a room is not offered its things', w.roomOffers({ id: 'h1', rooms: ['meals'] }).map(g => g.name), ['Recipes']);
  ok('nothing ticked, nothing goes', w.roomUnits(h, [], 'me', 'now').length, 0);
  const units = w.roomUnits(h, ['p:p1', 'p:p2', 'f:list', 'c:c1', 'r:r1', 't:t1'], 'me', 'now');
  const sent = units.reduce((all, u) => all.concat(u.rows), []);
  units.forEach(u => u.remove());
  ok('a plan goes with the last of the people in it', sent.filter(r => r.kind === 'fplan').map(r => r.id).sort(), ['al', 'both']);
  ok('and one shared with somebody staying, stays', [S.family.plans.map(p => [p.id, p.who]), S.family.people.map(p => p.id)], [[['cy', ['p3']]], ['p3']]);
  ok('the ticked off list items stay', S.family.list.map(x => x.id), ['fi_2']);
  ok('a countdown keeps its colour, not its area', sent.filter(r => r.kind === 'cd').map(r => [r.data.cat, r.data.col]), [['', '#111']]);
  ok('a recipe takes the days from this week on', sent.filter(r => r.kind === 'mday').map(r => [r.id, r.data.d]), [['md_2026-12-30', ['r1']]]);
  ok('and the dish staying behind stays planned', S.meals.plan['2026-12-30'].d, ['r2']);
  ok('a trip takes its tasks', [sent.filter(r => r.kind === 'task').map(r => [r.data.title, r.data.trip]), S.tasks.map(t => t.id), S.trips.length], [[['Passports', 't1']], ['b'], 0]);

  // ---- photos come too ----
  S = mine(); S.notes = [{ id: 'n1', title: 'Tickets', trip: 't1', images: [{ id: 'i1', path: 'me/n1/i1.jpg', w: 1, h: 2 }] }];
  w = world(S, []);
  const pu = w.roomUnits(h, ['p:p3', 'c:c2', 't:t1'], 'me', 'now');
  const files = pu.reduce((a, u) => a.concat(u.files || []), []), rows = pu.reduce((a, u) => a.concat(u.rows), []);
  ok('each photo is copied from where it is', files.map(f => f[0]), ['me/x', 'me/y', 'me/n1/i1.jpg']);
  ok('into the house folder', files.every(f => f[1].indexOf('house/h1/') === 0), true);
  ok('and the row wears the copy', [rows.find(r => r.kind === 'fam').data.pic, rows.find(r => r.kind === 'cd').data.pic, rows.find(r => r.kind === 'note' ).data.title], [files[0][1], files[1][1], 'Tickets']);
  ok('what is at home is not changed by looking', [S.family.people[2].pic, S.countdowns[1].pic], ['x', 'y']);
  const loose = w.roomUnits(h, [], 'me', 'now').noteFor({ title: 'Loose', images: [{ id: 'i2', path: 'me/n2/i2.jpg' }] });
  ok('a loose note takes its photos', [loose.files[0][0], loose.data.images[0].path === loose.files[0][1]], ['me/n2/i2.jpg', true]);

  // ---- the screens ----
  ok('the offline copy is not part of My House', /S\.\w+\s*=\s*[^\n;]*houseStore/.test(app), false);
  ok('a photo taken in a house goes in its folder', /path = \(roomIn\(\) \? 'house\/' \+ houseId : session\.user\.id/.test(app), true);
  { const src2 = app.replace(/\r/g, ''), a = src2.indexOf('  const picUsed = '), used = new Function('S', 'houseItems', src2.slice(a, src2.indexOf('\n', a)) + ' return picUsed;')({ a: 'me/1.jpg' }, [{ data: { pic: 'house/h1/2.jpg' } }]);
    ok('a file still worn at home or in a house stays', [used('me/1.jpg'), used('house/h1/2.jpg'), used('house/h1/3.jpg')], [true, true, false]); }
  ok('Ask Athena is not offered in a house', /function famAskHTML\(\)\{\s*if \(roomIn\(\)\) return '';/.test(app), true);

  if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
  console.log(ran + ' shared room tests pass');
})().catch(e => { console.log('FAIL ' + e.stack); process.exit(1); });
