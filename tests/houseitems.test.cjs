/* Shared tasks and notes. */
const fs = require('fs');
const app = fs.readFileSync(__dirname + '/../app.js', 'utf8').replace(/\r/g, '');
const cut = (from, to) => { const a = app.indexOf(from), b = app.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return app.slice(a, b); };
let passed = 0, failed = 0;
const ok = (what, yes) => { if (yes) passed++; else { failed++; console.log('FAIL ' + what); } };

// A pretend database, holding one row, that can be changed behind our back.
const world = () => {
  const w = { rows: [], sent: [], fail: false };
  const table = () => {
    const q = { op: 'select', eq: [] };
    const o = {
      select: () => o, insert: r => { q.op = 'insert'; q.row = r; return o; }, update: r => { q.op = 'update'; q.row = r; return o; },
      eq: (k, v) => { q.eq.push([k, v]); return o; },
      then: (a, b) => Promise.resolve().then(() => {
        w.sent.push(q.op);
        if (w.fail) return { data: null, error: { message: 'offline' } };
        const hit = w.rows.filter(r => q.eq.every(e => r[e[0]] === e[1]));
        if (q.op === 'insert'){ w.rows.push(JSON.parse(JSON.stringify(q.row))); return { data: null, error: null }; }
        if (q.op === 'update'){ hit.forEach(r => Object.assign(r, JSON.parse(JSON.stringify(q.row)))); return { data: null, error: null }; }
        return { data: JSON.parse(JSON.stringify(hit)), error: null };
      }).then(a, b)
    };
    return o;
  };
  w.sb = { from: table };
  return w;
};
const code = cut('  /* ---------- shared tasks and notes ----------', '  /* ---- the sheets for one task and one note ---- */');
const make = w => new Function('sb', `
  const session = { user: { id: 'me' } }, houses = [{ id: 'h', name: 'Our Home' }], drafts = {};
  let houseErr = '', clockNow = new Date(2026, 11, 28, 9);
  const must = r => { if (r.error) throw r.error; return r.data; }, uid8 = () => Math.random().toString(36).slice(2, 10);
  const render = () => {}, housesLoad = async () => {}, houseSays = e => e.message, clock = () => clockNow, houseOn = () => true;
  const tingPlay = () => {}, buzz = () => {};
  const dayKey = d => d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  const taskPeriod = (t, d) => t.repeat.freq === 'daily' ? dayKey(d) : 'w' + Math.floor(d.getDate() / 7);
  const taskAvailableOn = () => true, taskSorter = () => () => 0;
  ` + code + `
  return { put: l => { houseItems = l; }, get: () => houseItems, add: houseAdd, change: houseChange, bin: houseBin, unbin: houseUnbin, tick: houseTick,
    mine: () => houseMine(clockNow), done: d => houseDone(d, clockNow), later: days => { clockNow = new Date(2026, 11, 28 + days, 9); },
    settle: () => houseQueue, err: () => houseErr, drafts: drafts, undo: () => houseUndo };`)(w.sb);
const start = (w, data) => { const h = make(w); w.rows = [{ house_id: 'h', id: 'a', kind: 'task', data: data, deleted_at: null }]; h.put([{ house_id: 'h', id: 'a', kind: 'task', data: JSON.parse(JSON.stringify(data)) }]); return h; };

(async () => {
  let w = world(), h = start(w, { title: 'Bins', who: '', doneAt: null });
  w.rows[0].data.who = 'jo';                       // somebody else picks it up first
  h.tick('h', 'a');
  ok('a tick shows at once', h.done(h.get()[0].data));
  await h.settle();
  ok('and keeps what the other person just did', w.rows[0].data.who === 'jo' && w.rows[0].data.doneBy === 'me' && !!w.rows[0].data.doneAt);
  h.tick('h', 'a'); await h.settle();
  ok('ticking again takes it back', !w.rows[0].data.doneAt && !w.rows[0].data.doneBy);

  w = world(); h = start(w, { title: 'Water plants', repeat: { freq: 'daily' }, ticks: {} });
  h.tick('h', 'a'); await h.settle();
  ok('a repeat is ticked for the day, by name', w.rows[0].data.ticks[Object.keys(w.rows[0].data.ticks)[0]] === 'me' && !w.rows[0].data.doneAt);
  h.put([{ house_id: 'h', id: 'a', kind: 'task', data: w.rows[0].data }]);
  h.later(1);
  ok('and is waiting again tomorrow', !h.done(h.get()[0].data));

  w = world(); h = make(w);
  h.put([{ house_id: 'h', id: '1', kind: 'task', data: { title: 'x', who: 'me' } }, { house_id: 'h', id: '2', kind: 'task', data: { title: 'y', who: 'jo' } },
    { house_id: 'h', id: '3', kind: 'task', data: { title: 'z', who: '' } }, { house_id: 'gone', id: '4', kind: 'task', data: { title: 'g', who: 'me' } },
    { house_id: 'h', id: '5', kind: 'task', data: { title: 'd', who: 'me', doneAt: '2026-12-27' } }]);
  ok('Today shows only what is mine, open, in a house I am in', h.mine().map(x => x.id).join() === '1');

  h.add('h', 'task', { title: 'Milk' }); await h.settle();
  ok('adding writes one row', w.rows.length === 1 && w.rows[0].data.title === 'Milk' && w.rows[0].id.length <= 40);
  w.fail = true; h.add('h', 'task', { title: 'Lost' }, 'hz_task'); await h.settle();
  ok('a failed add says so and gives the words back', /Not saved/.test(h.err()) && h.drafts.hz_task === 'Lost' && !h.get().some(x => x.data.title === 'Lost'));

  w = world(); h = start(w, { title: 'Old' });
  h.bin('h', 'a', 'Task removed'); await h.settle();
  ok('removing marks it rather than destroying it', !!w.rows[0].deleted_at && w.rows.length === 1 && !h.get().length);
  h.unbin(); await h.settle();
  ok('and Undo brings it back', w.rows[0].deleted_at === null && h.get().length === 1);

  // ---- bringing things across ----
  const bring = cut('  function bringGo(){', '  /* ---- what the taps do ---- */');
  ok('nothing leaves My House until the house is seen to have it', /insert\([\s\S]*select\('id'\)[\s\S]*moved\.push\(p\)[\s\S]*S\.tasks = /.test(bring) && /filter\(x => t\.indexOf\(x\.id\) < 0\)/.test(bring));
  ok('nothing is ticked to begin with', /kind: 'bring', tasks: \[\], notes: \[\]/.test(app));

  ok('the house is never saved into My House', !/S\.\w+ = [^\n]*houseItems|houseItems[^\n]*save\(\)/.test(app));
  ok('the words come off a note sheet once saved', /delete set\[k\]; \}\);\s*clearDraft\('hz_n_title'\); clearDraft\('hz_n_body'\);/.test(app));

  if (failed){ console.log(failed + ' FAILED'); process.exit(1); }
  console.log(passed + ' shared task and note tests pass');
})().catch(e => { console.log('FAIL ' + e.stack); process.exit(1); });
