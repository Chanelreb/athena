/* Home, in blocks.

   The layout is lifted out and run on layouts nobody would make on purpose: a
   deleted area, the same block twice, a width from a bigger screen. Whatever
   has been saved, Home has to open. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const lift = name => { const at = app.indexOf('  function ' + name + '('); if (at < 0) throw new Error(name);
  return app.slice(at, app.indexOf('\n  }\n', at) + 4); };
const line = name => { const at = app.indexOf('  const ' + name + ' ='); if (at < 0) throw new Error(name); return app.slice(at, app.indexOf('\n', at) + 1); };

const parts = [...lift('homeBlocks').matchAll(/html: (hw\w+)/g)].map(m => m[1]);
const src = "let homePick = null, hwRows = () => shown, hwShow = () => {}, shown = 0, hwDrag = null, rockEdit = null, parkOpen = null, parkEdit = null, saves = 0;" +
  "const famName = () => 'Family', catColor = () => '#abc', visFront = () => pics, fam = () => ({ people }), save = () => saves++, render = () => {}, hwFocus = () => {}, blank = () => ({ profile: {} });" +
  parts.map(p => 'const ' + p + ' = () => "";').join('') +
  line('HW_ROW') + line('hwKey') + line('hwCols') + line('hwMoved') +
  ['homeBlocks', 'homeStart', 'homeLayout', 'hwSized', 'homeSave', 'hwOff', 'hwOn', 'hwNudge', 'hwFits', 'hwSize', 'hwShift'].map(lift).join('\n') +
  "return { homeBlocks, homeStart, homeLayout, hwOff, hwOn, hwNudge, hwMoved, hwFits, hwSize, hwShift, pick: (id, rows) => { homePick = id; shown = rows || 0; } };";
const make = (S, phone, pics, people) => new Function('S', 'paned', 'pics', 'people', src)(S, () => !!phone, pics || [], people || []);
const cats = [{ id: 'w', label: 'Work' }];
const ids = l => l.map(x => x.id), say = l => l.map(x => x.id + ' ' + x.w + 'x' + x.h);

// ---- what everybody starts with ----
[false, true].forEach(phone => {
  const S = { profile: {}, categories: cats }, H = make(S, phone), all = H.homeBlocks(), where = phone ? 'a phone' : 'a laptop';
  ok('every block somebody starts with exists on ' + where, H.homeStart().filter(x => !all[x[0]]).map(x => x[0]), []);
  ok('and opens at the size it was given on ' + where, say(H.homeLayout()), H.homeStart().map(x => x[0] + ' ' + x[1] + 'x' + x[2]));
  ok('nothing is saved until something is moved on ' + where, S.profile.home, undefined);
  const cols = phone ? 2 : 4;
  ok('nothing is wider than ' + where, H.homeStart().some(x => x[1] > cols), false);
});
ok('a phone is not given the two it already has buttons for', Object.keys(make({ profile: {}, categories: [] }, true).homeBlocks()).filter(x => x === 'ask' || x === 'scratch'), []);
ok('no family yet, no gap where one would be', ids(make({ profile: {}, categories: [] }).homeLayout()).includes('family'), false);
ok('and there it is once there is', ids(make({ profile: {}, categories: [] }, false, [], [1]).homeLayout()).includes('family'), true);

ok('an area with the same name as a block is told apart', make({ profile: {}, categories: [{ id: 'f', label: 'Family' }] }).homeBlocks()['area:f'].label, 'Family (your own)');

// ---- layouts nobody would make on purpose ----
const odd = l => make({ profile: { home: { big: l, v: { big: 3 } } }, categories: cats }).homeLayout();
ok('a deleted area leaves no hole', ids(odd([['area:gone', 1, 3], ['area:w', 1, 3]])), ['area:w']);
ok('the same block is not drawn twice', say(odd([['needs', 2, 5], ['needs', 1, 3]])), ['needs 2x5']);
ok('sizes are kept to what makes sense', say(odd([['needs', 9, 99], ['week', 0, 0], ['next', 'x', null]])), ['needs 4x16', 'week 2x2', 'next 1x2']);
ok('rubbish is stepped over', ids(odd([null, 'needs', {}, ['needs', 2, 5]])), ['needs']);
ok('everything put away stays put away', odd([]), []);

// ---- changing it ----
const S = { profile: {}, categories: cats }, big = make(S), small = make(S, true);
big.hwOff('photos');
ok('put away on the laptop', ids(big.homeLayout()).includes('photos'), false);
ok('and still there on the phone', ids(small.homeLayout()).includes('photos'), true);
small.hwOff('week');
ok('and the phone does not undo the laptop', [ids(big.homeLayout()).includes('photos'), ids(big.homeLayout()).includes('week')], [false, true]);
big.hwOn('photos');
ok('brought back at the end, once', ids(big.homeLayout()).filter((x, i, l) => x === 'photos' && i === l.length - 1).length, 1);
big.hwOn('area:w');
ok('an area can be a block', ids(big.homeLayout()).pop(), 'area:w');
const first = ids(big.homeLayout())[0];
big.hwNudge(first, -1, 0, 0);
ok('the first cannot go before the first', ids(big.homeLayout())[0], first);
big.hwNudge('area:w', 0, 1, 1); big.hwNudge('area:w', 0, 9, 0);
ok('resized from the keyboard, no wider than there is', say(big.homeLayout()).pop(), 'area:w 4x5');
ok('moved down the list', big.hwMoved(['a', 'b', 'c', 'd'], 0, 2), ['b', 'c', 'a', 'd']);
ok('moved up it', big.hwMoved(['a', 'b', 'c', 'd'], 3, 1), ['a', 'd', 'b', 'c']);

// ---- Must not miss, for a Home arranged before it was a block ----
// The weather card, added later the same way, is checked on its own below.
const noSky = l => l.filter(x => x.id !== 'weather');
const older = (l, v, phone) => noSky(make({ profile: { home: { [phone ? 'small' : 'big']: l, v } }, categories: cats }, phone).homeLayout());
ok('it goes in just above what needs doing', say(older([['week', 2, 2], ['needs', 2, 6], ['next', 2, 3]], undefined, true)), ['week 2x2', 'hard 2x2', 'needs 2x6', 'next 2x3']);
ok('or at the end', ids(older([['week', 4, 2]])), ['week', 'hard']);
ok('once, and it moves nothing else', ids(older([['hard', 2, 2], ['week', 4, 2]])), ['hard', 'week']);
ok('arranging the phone does not decide for the laptop', ids(older([['week', 4, 2]], { small: 2 })), ['week', 'hard']);
const old = { profile: { home: { small: [['week', 2, 2], ['needs', 2, 6]] } }, categories: cats }, was = make(old, true);
was.hwOff('hard');
ok('put away, it stays put away', ids(noSky(was.homeLayout())), ['week', 'needs']);

// ---- the weather card, for a Home arranged before there was one ----
const sky = { profile: { home: { small: [['hello', 2, 2], ['week', 2, 2]], v: { small: 2 } } }, categories: cats }, sk = make(sky, true);
ok('it arrives under the greeting', say(sk.homeLayout()), ['hello 2x2', 'weather 1x2', 'week 2x2']);
ok('without saving anything', sky.profile.home.small.length, 2);
sk.hwOff('weather');
ok('and once put away it stays away', ids(sk.homeLayout()), ['hello', 'week']);
ok('nobody starts with it at the top', [false, true].map(p => ids(make({ profile: {}, categories: cats }, p).homeLayout()).indexOf('hard') > 3), [true, true]);

// ---- the buttons ----
const P = { profile: {}, categories: cats }, ph = make(P, true), one = id => say(ph.homeLayout()).find(x => x.indexOf(id + ' ') === 0);
ph.pick('needs'); ph.hwSize(1, 0);
ok('half', one('needs'), 'needs 1x6');
ph.hwSize(2, 0);
ok('and full again, wherever it sits', one('needs'), 'needs 2x6');
ph.pick('needs', 6); ph.hwSize(0, 1);
ok('taller', one('needs'), 'needs 2x7');
ph.pick('hello', 4); ph.hwSize(0, 1);
ok('taller than it looks, not than was asked', one('hello'), 'hello 2x5');
ph.pick('week'); ph.hwSize(1, 0);
ok('no narrower than it can be read', one('week').slice(0, 6), 'week 2');
const p0 = ids(ph.homeLayout()).indexOf('week'); ph.hwShift(1);
ok('down one', ids(ph.homeLayout()).indexOf('week'), p0 + 1);
ph.pick(null); const same = say(ph.homeLayout()); ph.hwSize(1, 1); ph.hwShift(1);
ok('nothing picked, nothing changed', say(ph.homeLayout()), same);

// ---- which way it is being carried ----
const way = new Function(lift('hwWay') + 'return hwWay;')(), go = pts => { const d = { x0: 100, sy: 400 }; return pts.map(p => { d.x = p[0]; d.y = p[1]; return d.dir = way(d); }); };
ok('up, and a wobble does not change its mind', go([[100, 380], [102, 383], [101, 360]]), [-1, -1, -1]);
ok('turning round does', go([[100, 380], [100, 395]]), [-1, 1]);
ok('sideways counts when that is the way it went', go([[160, 405], [90, 402]]), [1, -1]);
ok('and it only swaps the way it is going', /\(to - from\) \* d\.dir <= 0\) return;/.test(lift('hwOver')), true);

// ---- carried by the dots, which are in the corner ----
{ const kid = (id, l, tp, w, h) => ({ dataset: { hw: id }, offsetLeft: l, offsetTop: tp, offsetWidth: w, offsetHeight: h, animate(){} });
  const drop = (kids, id, gx, x, y) => { const el = kids.find(k => k.dataset.hw === id);
    el.parentNode = { children: kids, insertBefore(){}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 347 }) };
    const d = { id, gx, x, y, x0: el.offsetLeft + gx, sy: el.offsetTop + 10, list: kids.map(k => ({ id: k.dataset.hw })) };
    new Function('hwDrag', 'hwEl', 'hwStill', 'hwMoved', lift('hwWay') + lift('hwOver') + 'hwOver();')(d, () => el, () => true, big.hwMoved);
    return ids(d.list); };
  const col = () => [kid('a', 0, 0, 347, 200), kid('b', 0, 214, 347, 100), kid('c', 0, 328, 166, 100), kid('d', 180, 328, 167, 100)];
  ok('straight up, a wide one passes a wide one', drop(col(), 'b', 25, 25, 100), ['b', 'a', 'c', 'd']);
  ok('straight down, a wide one passes a pair', drop(col(), 'b', 25, 25, 380), ['a', 'c', 'b', 'd']);
  ok('a narrow one goes up past a wide one', drop(col(), 'c', 25, 25, 260), ['a', 'c', 'b', 'd']);
  ok('and across to its neighbour', drop(col(), 'c', 25, 205, 345), ['a', 'b', 'd', 'c']);
}

// ---- as much as fits ----
const rows = (n, hs) => Array.from({ length: n }, (_, i) => ({ end: (i + 1) * 40, head: (hs || []).includes(i) }));
ok('all of them when there is room', big.hwFits(rows(4), 160), 4);
ok('otherwise room is left to say so', big.hwFits(rows(6), 160), 3);
ok('none is an answer too', big.hwFits(rows(3), 30), 0);
ok('a heading is not left with nothing under it', big.hwFits(rows(6, [2]), 160), 2);
ok('nothing to show is nothing to cut', big.hwFits([], 10), 0);

// ---- the promises ----
const home = lift('homeHTML');
ok('Must not miss is a block like the rest, and only that', [/hardBannerHTML/.test(home), /hard: \{ label: 'Must not miss'/.test(lift('homeBlocks'))], [false, true]);
ok('Today still says it whatever Home is doing', /inPane\('today'\)\) h \+= hardBannerHTML\(now\)/.test(app), true);
ok('the corner being held is never redrawn', /render\(\)/.test(lift('hwPull')), false);
ok('a tap or a click only picks a block while editing', /if \(homeEdit && view === 'home' && \(m = t\('\.hw'\)\)\)\{/.test(app), true);
// A big weather card arranged earlier is made small once, and a size chosen since is kept.
const bigSky = { profile: { home: { small: [['weather', 2, 4], ['week', 2, 2]], v: { small: 3 } } }, categories: cats };
ok('an old big weather card comes in small', say(make(bigSky, true).homeLayout()), ['weather 1x2', 'week 2x2']);
bigSky.profile.home.v.small = 4;
ok('and is left alone once it has been sized', say(make(bigSky, true).homeLayout()), ['weather 2x4', 'week 2x2']);
ok('nothing moves until Edit is pressed', /if \(!homeEdit\)\{\s+if \(e\.pointerType !== 'touch'/.test(lift('hwListen')), true);
ok('another device cannot redraw it mid drag', /\(homeEdit && view === 'home'\)/.test(lift('userBusy')), true);
ok('Ask Athena has a page of its own, whatever is on Home', [/if \(t\('\[data-houseask\]'\)\)\{ freshAsk\(\); return; \}/.test(app), /goRoom\('ask'\)/.test(lift('freshAsk'))], [true, true]);
ok('a clock on Home is redrawn when its button is pressed', /timerPaint = \(\) => \{ if \(twoPanels\(\) && view !== 'home'\) paintPanels\(\); else render\(\); \}/.test(app), true);
ok('putting it back can itself be undone', /data-hwreset\]'\)\)\{\s+markUndo/.test(app), true);
ok('the page and the sums agree on a row', [/HW_ROW = 40, HW_GAP = 14/.test(app), /grid-auto-rows: 40px; grid-auto-flow: row dense; gap: 14px/.test(css)], [true, true]);
ok('a card drawn for its size can always be asked to go shorter', /!el\.hasAttribute\('data-redraws'\) && document\.getElementById\('hp_less'\)/.test(app), true);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' home tests pass');
process.exit(bad ? 1 : 0);
