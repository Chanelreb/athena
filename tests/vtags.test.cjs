/* Tags on the vision board. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

const S = { categories: [{ label: 'Travel' }, { label: 'Home' }], vision: [{ id: 'a' }, { id: 'b', kind: 'quote', tags: ['summer'] }] };
let typed = '';
const m = new Function('S', 'document', "let visWords = null, visEdit = 'a';" +
  "const esc = x => x, clearDraft = () => {}, visAll = () => S.vision, visFind = id => S.vision.find(p => p.id === id);" +
  cut('  const VTAG_MAX = 8;', '  async function visionAdd') +
  "return { vtFlip, vtWord, vtUsed, vtTyped, vtTarget, vtPickHTML, vtBarHTML, vtLineHTML, show: t => { visTag = t; }, showing: () => visTag };")(
  S, { getElementById: () => ({ get value(){ return typed; }, set value(v){ typed = v; } }) });
const a = S.vision[0];

ok('a room name is spelt like the room', m.vtWord('  travel '), 'Travel');
ok('and one already used like the first time', m.vtWord('SUMMER'), 'summer');
m.vtFlip(a, 'travel'); m.vtFlip(a, 'Beach   days');
ok('tags go on', a.tags, ['Travel', 'Beach days']);
m.vtFlip(a, 'TRAVEL');
ok('the same tap takes one off', a.tags, ['Beach days']);
typed = 'Summer'; m.vtTyped(m.vtTarget());
ok('a word left in the box still counts', a.tags, ['Beach days', 'summer']);
typed = 'summer'; m.vtTyped(a);
ok('adding it twice does not take it off', a.tags, ['Beach days', 'summer']);
ok('the bar has each once', m.vtUsed(), ['Beach days', 'summer']);
for (let i = 0; i < 12; i++) m.vtFlip(a, 'n' + i);
ok('there is an end to it', a.tags.length, 8);
ok('the picker offers the rooms', /data-vtag="Home"/.test(m.vtPickHTML(a)), true);
m.show('summer');
ok('the bar marks what is showing', /class="vb-chip on" data-vfilter="summer"/.test(m.vtBarHTML()), true);
S.vision = [{ id: 'c' }];
ok('with no tags there is no bar, and the board shows everything again', [m.vtBarHTML(), m.showing()], ['', '']);
ok('nothing under a thing with no tags', m.vtLineHTML({}), '');
ok('new photos join the tag being looked at', /tags = visTag \? \[visTag\] : \[\];/.test(app), true);
ok('the board has no task or note boxes under it', /view === 'countdowns' \|\| view === 'money' \? view : ''/.test(app) && !/view === 'vision' \|\| view === 'countdowns'/.test(app), true);

if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' vision tag tests pass');
