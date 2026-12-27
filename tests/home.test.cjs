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
const src = "let hwDrag = null, rockEdit = null, parkOpen = null, parkEdit = null, saves = 0;" +
  "const famName = () => 'Family', catColor = () => '#abc', visFront = () => pics, fam = () => ({ people }), save = () => saves++, render = () => {}, hwFocus = () => {}, blank = () => ({ profile: {} });" +
  parts.map(p => 'const ' + p + ' = () => "";').join('') +
  line('HW_ROW') + line('hwKey') + line('hwCols') + line('hwMoved') +
  ['homeBlocks', 'homeStart', 'homeLayout', 'hwSized', 'homeSave', 'hwOff', 'hwOn', 'hwNudge', 'hwFits'].map(lift).join('\n') +
  "return { homeBlocks, homeStart, homeLayout, hwOff, hwOn, hwNudge, hwMoved, hwFits };";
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

ok('an area with the same name as a block is told apart', make({ profile: {}, categories: [{ id: 'f', label: 'Family' }] }).homeBlocks()['area:f'].label, 'Family area');

// ---- layouts nobody would make on purpose ----
const odd = l => make({ profile: { home: { big: l } }, categories: cats }).homeLayout();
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

// ---- as much as fits ----
const rows = (n, hs) => Array.from({ length: n }, (_, i) => ({ end: (i + 1) * 40, head: (hs || []).includes(i) }));
ok('all of them when there is room', big.hwFits(rows(4), 160), 4);
ok('otherwise room is left to say so', big.hwFits(rows(6), 160), 3);
ok('none is an answer too', big.hwFits(rows(3), 30), 0);
ok('a heading is not left with nothing under it', big.hwFits(rows(6, [2]), 160), 2);
ok('nothing to show is nothing to cut', big.hwFits([], 10), 0);

// ---- the promises ----
const home = lift('homeHTML');
ok('a deadline cannot be put away', /hardBannerHTML\(now\)/.test(home) && !/hardBannerHTML/.test(lift('homeBlocks')), true);
ok('nothing moves until Edit is pressed', /if \(!homeEdit\)\{\s+if \(e\.pointerType !== 'touch'/.test(lift('hwListen')), true);
ok('another device cannot redraw it mid drag', /\(homeEdit && view === 'home'\)/.test(lift('userBusy')), true);
ok('Ask Athena still goes somewhere with its block put away', /getElementById\('ask_q'\)\) goRoom\('home'\);[\s\S]{0,120}getElementById\('ask_q'\)\) goRoom\('day'\)/.test(app), true);
ok('a clock on Home is redrawn when its button is pressed', /timerPaint = \(\) => \{ if \(twoPanels\(\) && view !== 'home'\) paintPanels\(\); else render\(\); \}/.test(app), true);
ok('putting it back can itself be undone', /data-hwreset\]'\)\)\{\s+markUndo/.test(app), true);
ok('the page and the sums agree on a row', [/HW_ROW = 40, HW_GAP = 14/.test(app), /grid-auto-rows: 40px; grid-auto-flow: row dense; gap: 14px/.test(css)], [true, true]);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' home tests pass');
process.exit(bad ? 1 : 0);
