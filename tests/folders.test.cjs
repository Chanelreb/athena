/* An area inside an area, and the morning briefing.

   Moving an area touches everything filed under it, so what these hold is
   mostly that nothing is left pointing at an area that no longer exists, and
   that taking it back out returns exactly what went in.

   The briefing makes suggestions, so these hold it to sensible ones: never an
   hour that has gone or is taken, never two things in the same hour, and
   never a must not miss offered a snooze. */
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
const fresh = () => ({
  categories: [{ id: 'fam', label: 'Family', subs: [{ id: 'sb_a', label: 'Kids' }] }, { id: 'sch', label: 'School', subs: [{ id: 'sb_b', label: 'Sport' }, { id: 'sb_c', label: 'kids' }] }, { id: 'wk', label: 'Work' }],
  tasks: [{ id: 1, cat: 'sch' }, { id: 2, cat: 'sch', sub: 'sb_b' }, { id: 3, cat: 'sch', sub: 'sb_c' }, { id: 4, cat: 'wk' }, { id: 5, cat: 'fam' }, { id: 6, cat: 'sch', sub: 'sb_gone' }],
  habits: [{ cat: 'sch' }], goals: [{ cat: 'sch' }], routines: [{ cat: 'sch' }], countdowns: [{ cat: 'sch' }], notes: [{ area: 'sch' }, { area: 'wk' }],
  events: [{ id: 'e1', cat: 'sch', rrule: {} }, { id: 'e2', cat: 'wk', rrule: {}, ex: { d: { cat: 'sch' } } }, { id: 'e3', cat: 'fam', rrule: {} }],
  profile: { menu: { order: ['home', 'area:sch', 'area:wk'], off: ['area:sch'] }, home: { big: [['area:sch', 2, 2], ['needs', 4, 2]], small: [['area:sch', 2, 2], ['area:fam', 2, 2]] } }
});
const world = S => new Function('S', `
  let i = 0; const uid8 = () => 'n' + (++i), SUB_MAX = 40, freshColor = () => '#111111', famName = () => 'Family', co = { tracks: { sch: 'life' } }, coach = () => co;
  const clock = () => new Date('2026-12-28T07:10'), dayKey = () => '2026-12-28';
  const subsOf = cid => ((S.categories.find(c => c.id === cid) || {}).subs) || [];
  const subOf = x => x && x.sub ? subsOf(x.cat || x.area).find(s => s.id === x.sub) || null : null;
  ${cut("  const subBlocked = (cid, sid)", "  // One picker for both")}
  ${cut("  function refile(cid, to){", "  /* The question first")}
  return { areaInto, subTo, homeKey, blockKey, co };`)(S);

// ---- in
let S = fresh(), w = world(S), at = w.areaInto('sch', 'fam');
ok('lands in the area it was dropped on', at[0], 'fam');
ok('nothing anywhere still names the old area', /"sch"|area:sch/.test(JSON.stringify(S)), false);
ok('nor does the coach', w.co.tracks, {});
ok('it becomes a part, its own parts beside it, and the same name is not doubled', S.categories[0].subs.map(s => s.label), ['Kids', 'School', 'Sport']);
ok('a thing in the area carries the new part', S.tasks[0], { id: 1, cat: 'fam', sub: at[1] });
ok('a thing in one of its parts keeps that part', S.tasks[1].sub, 'sb_b');
ok('a part with the same name joins the one there', S.tasks[2].sub, 'sb_a');
ok('a part that had been removed falls back to the area', S.tasks[5].sub, at[1]);
ok('other areas are untouched', [S.tasks[3], S.tasks[4]], [{ id: 4, cat: 'wk' }, { id: 5, cat: 'fam' }]);
ok('habits, goals, routines, countdowns and notes come too', [S.habits[0].cat, S.goals[0].cat, S.routines[0].cat, S.countdowns[0].cat, S.notes[0].area, S.notes[1].area], ['fam', 'fam', 'fam', 'fam', 'fam', 'wk']);
ok('a block moved for one day only follows as well', [S.events[1].cat, S.events[1].ex.d], ['wk', { cat: 'fam', sub: at[1] }]);
ok('it leaves the menu', S.profile.menu, { order: ['home', 'area:wk'], off: [] });
ok('its block on Home becomes the new area', S.profile.home.big[0], ['area:fam', 2, 2]);
ok('without a second one of the same', S.profile.home.small, [['area:fam', 2, 2]]);

// ---- blocks
ok('its tasks go in its own blocks', w.homeKey(S.tasks[0]) === w.blockKey({ c: 'fam', sub: S.events[0].sub }));
ok('and not in the blocks of the whole area', w.homeKey(S.tasks[0]) === w.blockKey({ c: 'fam' }), false);
ok('a part with no blocks of its own shares the area blocks', w.homeKey(S.tasks[1]), w.blockKey({ c: 'fam' }));
ok('a block whose part was removed is an ordinary block', w.blockKey({ c: 'fam', sub: 'sb_gone' }), 'fam|');

// ---- out
const out = w.subTo('fam', at[1], '+own'), id = out[0];
ok('out again, as an area of its own', [S.categories.length, S.categories[2].label, out[1]], [3, 'School', null]);
ok('with what went in', S.tasks.filter(t => t.cat === id).map(t => [t.id, t.sub]), [[1, null], [6, null]]);
ok('and its blocks', S.events[0].cat, id);
ok('the part is gone from where it was', S.categories[0].subs.map(s => s.label), ['Kids', 'Sport']);
w.subTo('fam', 'sb_b', 'wk');
ok('a part can go straight to another area', [S.tasks[1].cat, S.tasks[1].sub, S.categories[1].subs[0].label], ['wk', 'sb_b', 'Sport']);
ok('into itself is refused', w.areaInto('wk', 'wk'), null);
ok('and into nothing', w.areaInto('wk', 'nope'), null);
S = fresh(); S.categories = S.categories.slice(1); w = world(S);
ok('dropped on Family before there is one, it is made', [w.areaInto('wk', '+family')[1], S.categories.map(c => c.label)], ['sb_n2', ['School', 'Family']]);

// ---- the briefing
const brief = (o) => new Function('o', `
  const mins = s => +s.slice(0, 2) * 60 + +s.slice(3), pad = n => String(n).padStart(2, '0'), fmtM = m => pad(Math.floor(m / 60)) + ':' + pad(m % 60), clockOf = s => s;
  const parseDay = k => new Date(k + 'T00:00'), daysBetween = (a, b) => Math.round((parseDay(b) - parseDay(a)) / 864e5), dayKey = () => '2026-12-28';
  const taskSorter = () => (a, b) => a.due < b.due ? -1 : 1, dueLabel = d => ({ text: d + ' over' }), pinLive = tk => !!tk.pin, hardClose = tk => tk.by || '17:00';
  const openTasks = () => o.tasks.filter(t => !t.doneAt), openWindows = (n, from) => o.free.map(w => ({ s: Math.max(w[0], from), e: w[1] })).filter(w => w.e > w.s);
  const dayBrief = () => ({ closing: o.tasks.filter(t => t.hard && t.due === dayKey()), late: o.tasks.filter(t => t.due && t.due < dayKey()) });
  const meetingsOn = () => o.meets || [], isBanner = () => false, blocksForDate = () => [];
  ${cut("  const briefMins = now =>", "  function briefShape")} ${cut("  function briefClash(now){", "  function briefRocks")}
  const now = new Date('2026-12-28T' + (o.at || '07:10')); return { it: briefItems(now), clash: briefClash(now) };`)(o);
const T = (id, due, x) => Object.assign({ id, title: 't' + id, due, mins: 30 }, x);
let b = brief({ free: [[360, 480], [600, 660]], tasks: [T(1, '2026-12-28', { hard: true, by: '15:00' }), T(2, '2026-12-24'), T(3, '2026-12-01'), T(4, null, { snooze: '2026-12-28' }), T(5, '2026-12-29', { hard: true }), T(6, '2026-12-29'), T(7, '2027-01-20')] }).it;
ok('the must not miss comes first, then what is late', b.show.map(x => x.tk.id), [1, 3, 2, 4, 5]);
ok('five at most, and it says how many it held back', [b.show.length, b.more], [5, 1]);
ok('never an hour already gone', b.show[0].at, '07:15');
ok('nor the same hour twice, nor one that is taken', b.show.map(x => x.at), ['07:15', '10:00', '10:30', '', undefined]);
ok('no snoozing a must not miss that closes today', b.show[0].nap, 0);
ok('only the long overdue are offered letting go', b.show.map(x => !!x.drop), [false, true, false, false, false]);
b = brief({ at: '16:00', free: [], tasks: [T(1, '2026-12-28', { hard: true, by: '15:00' }), T(2, '2026-12-28', { at: '17:00' })] }).it;
ok('one with a time needs no decision, and one that has closed is asked about', b.show.map(x => [x.tk.id, /closed at 15:00/.test(x.why), x.place]), [[1, true, 0]]);
const M = (s, e, t) => ({ sm: s, em: e, ev: { title: t } });
ok('two at once is said', brief({ free: [], tasks: [], meets: [M(630, 690, 'A'), M(660, 720, 'B')] }).clash.map(x => x.t), ['A', 'B']);
ok('back to back is not a clash', brief({ free: [], tasks: [], meets: [M(630, 690, 'A'), M(690, 720, 'B')] }).clash, null);

// ---- how it is wired
ok('the saved calendar is there before the first draw', app.indexOf("calLoad();           // last known") < app.indexOf('consumeShare();      // anything'));
ok('the spoken briefing names the meeting', /meets\[0\]\.t \+/.test(app), false);
ok('the alarm clock, not the moon', /NAP_ICON = RI\('<circle/.test(app));
ok('a finger holds before it picks up', /setTimeout\(\(\) => \{ if \(af && !af\.on\) afStart\(\); \}, 420\)/.test(app));
ok('and moving first is a scroll', /if \(af\.touch\)\{ if \(far > 9\) afEnd\(false\); return; \}/.test(app));
ok('nothing is moved without being asked', /else \{ areaMove = \{ cid: d\.cid, to: d\.over \}; render\(\); \}/.test(app));
console.log(bad ? bad + ' of ' + n + ' failed' : n + ' folder and briefing tests pass'); process.exit(bad ? 1 : 0);
