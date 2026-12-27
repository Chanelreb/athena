/* The menu on a phone, pulled in from the left.

   The gesture is lifted out and driven with made up fingers, because what has
   to hold is what it leaves alone: scrolling, turning a page of the calendar,
   carrying a block, typing. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const lift = name => { const at = app.indexOf('  function ' + name + '('); if (at < 0) throw new Error(name);
  return app.slice(at, app.indexOf('\n  }\n', at) + 4); };

// w: the world the finger lands in. path: [x, y, ms] points. Returns what happened.
function swipe(w, path){
  const on = {}, log = [];
  const shell = { addEventListener: (k, f) => { on[k] = f; } };
  const tab = {}, find = s => s === '.tug' ? (w.noBar ? null : tab) : s.indexOf('.modal') === 0 ? (w.modal ? {} : null) : null;
  const el = { classList: { add(){} }, offsetWidth: 300 };
  const target = { closest: s => (w.on && s.indexOf(w.on) >= 0) ? {} : null, scrollLeft: w.scrolled || 0, scrollWidth: 900, clientWidth: 300, parentElement: shell };
  const api = new Function('shell', 'app', 'paned', 'view', 'inPane', 'homeEdit', 'drag', 'ddrag', 'hwDrag', 'hwHeld', 'houseEl', 'paintHouse', 'houseSlide', 'swallowNextClick', 'open0',
    'let tugging = null, moreOpen = open0;' + ['canTug', 'tugListen', 'tugEnd'].map(lift).join('\n') + 'tugListen(); return { open: () => moreOpen };')(
    shell, { querySelector: find }, () => !w.wide, w.view || 'home', () => !!w.grid, !!w.edit, null, w.carrying || null, null, !!w.held,
    () => el, () => log.push('draw'), (p, live) => { if (live) log.push(p); }, () => log.push('swallow'), !!w.open);
  const ev = (p, n) => ({ target, timeStamp: p[2], cancelable: !w.scrolling, touches: Array(n).fill({ clientX: p[0], clientY: p[1] }), preventDefault(){ log.push('held'); } });
  on.touchstart(ev(path[0], 1));
  path.slice(1).forEach(p => on.touchmove(ev(p, w.fingers || 1)));
  if (w.cancel) on.touchcancel({}); else on.touchend({ timeStamp: path[path.length - 1][2] + (w.pause || 5) });
  return { open: api.open(), took: log.includes('held'), log };
}
const line = (x0, y0, x1, y1, ms) => Array.from({ length: 11 }, (_, i) => [x0 + (x1 - x0) * i / 10, y0 + (y1 - y0) * i / 10, ms * i / 10]);
const did = r => [r.open, r.took];
const right = line(100, 400, 300, 405, 200), left = line(250, 400, 50, 405, 200);

ok('a swipe to the right brings it out', did(swipe({}, right)), [true, true]);
ok('a swipe to the left puts it away', did(swipe({ open: true }, left)), [false, true]);
ok('to the left does nothing when it is away', did(swipe({}, left)), [false, false]);
ok('to the right does nothing when it is out', did(swipe({ open: true }, right)), [true, false]);
ok('scrolling down is scrolling', did(swipe({}, line(100, 600, 130, 300, 200))), [false, false]);
ok('so is a slant', did(swipe({}, line(100, 300, 200, 400, 200))), [false, false]);
ok('a short flick is enough', did(swipe({}, line(40, 400, 110, 402, 90))), [true, true]);
ok('a third of the way and stopping is not', did(swipe({ pause: 200 }, line(40, 400, 140, 402, 900))), [false, true]);
ok('most of the way and stopping is', did(swipe({ pause: 200 }, line(40, 400, 280, 402, 900))), [true, true]);
ok('it follows the finger', swipe({}, right).log.filter(x => typeof x === 'number').every((x, i, l) => !i || x >= l[i - 1]), true);
ok('and never past its own edge', Math.max(...swipe({}, line(20, 400, 900, 400, 300)).log.filter(x => typeof x === 'number')), 1);
ok('a call coming in leaves it as it was', [swipe({ cancel: true }, right).open, swipe({ cancel: true, open: true }, left).open], [false, true]);
ok('two fingers are not a swipe', did(swipe({ fingers: 2 }, right)), [false, false]);
ok('the tap at the end of it opens nothing', swipe({}, right).log.includes('swallow'), true);
ok('and a finger it did not take still taps', swipe({}, line(100, 600, 130, 300, 200)).log.includes('swallow'), false);

// ---- what it leaves alone ----
ok('typing', did(swipe({ on: 'input' }, right)), [false, false]);
ok('something open on top', did(swipe({ modal: true }, right)), [false, false]);
ok('Home while it is being rearranged', did(swipe({ edit: true }, right)), [false, false]);
ok('a block being carried', did(swipe({ carrying: {} }, right)), [false, false]);
ok('a long press', did(swipe({ held: true }, right)), [false, false]);
ok('a page already scrolling', did(swipe({ scrolling: true }, right)), [false, false]);
ok('a strip that is part way along', did(swipe({ scrolled: 80 }, right)), [false, false]);
ok('the calendar turns its own pages', did(swipe({ view: 'day', grid: true }, right)), [false, false]);
ok('except from its edge', did(swipe({ view: 'day', grid: true }, line(30, 400, 230, 402, 200))), [true, true]);
ok('Today has no pages to turn', did(swipe({ view: 'day' }, right)), [true, true]);
ok('a login page has no menu', did(swipe({ noBar: true }, right)), [false, false]);
ok('nor a laptop', did(swipe({ wide: true }, right)), [false, false]);

// ---- the rest of it ----
const bar = lift('bottomBarHTML'), house = lift('paintHouse');
ok('More is gone from the bottom row', /More/.test(bar), false);
ok('a tab is left showing, and it has a name', /class="tug" data-moreopen aria-label="Open the menu"/.test(bar), true);
ok('a page turn does not also happen', /if \(tugging && tugging\.on\) swX = null;/.test(app), true);
ok('choosing something puts it away', /if \(moreOpen && e\.target\.closest\('#ath-house button'\)\)\{ moreOpen = false; houseSlide\(0\); \}/.test(app), true);
ok('what is behind it is out of reach only while it is out', /app\.inert = !!p;/.test(lift('houseSlide')), true);
ok('and a wide screen can never be left that way', /if \(!show \|\| !out\)\{[^}]*app\.inert = false; \}/.test(house), true);
ok('a sideways finger on it is ours, not the browser\'s', /#ath-house\.drawer:not\(\[hidden\]\) \{[^}]*touch-action: pan-y;/.test(css), true);
ok('someone who asked for less movement gets it', /prefers-reduced-motion: reduce\) \{ #ath-house\.drawer/.test(css), true);

if (bad){ console.log(bad + ' failed'); process.exit(1); }
console.log('\n' + ran + ' drawer tests pass');
