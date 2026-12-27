/* Taps going missing on a phone.

   Reported as the app feeling glitchy when selecting things. Reproduced in a
   phone viewport two ways: swipe to another day, then tap a tab and nothing
   happens, tap again and it works. Same after dragging a block to a new time.

   The cause was a latch. A gesture that ends in a change fires one last click
   nobody wants, so the gesture set a flag and the click that followed cleared
   it. But all four of those gestures call render() immediately, which replaces
   the element the finger was on, and a browser does not fire a click on a node
   that has left the document. The flag then sat there and ate the next real
   tap instead.

   Two other things made it invisible rather than obvious, and they are tested
   here too because together they are what "glitchy" actually felt like: the
   stylesheet turns off the browser's tap flash and replaced it with nothing,
   and nothing opted out of text selection, so a press held a moment too long
   pops the iOS magnifier over the control you were aiming at.

   The first of these is the one that matters in a year. A flag that is cleared
   by an event which may never arrive is a bug whatever it is guarding, so what
   is tested is the shape: a time bound, not a latch. */
const fs = require('fs');
const app = fs.readFileSync(__dirname + '/../app.js', 'utf8');
const css = fs.readFileSync(__dirname + '/../styles.css', 'utf8');

let bad = 0;
const ok = (n, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); }
};
const code = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const A = code(app);

// ---- the flag expires on its own ----
ok('the swallow is a timestamp', /let noClickAt = 0;/.test(A), true);
ok('set through one named helper', /const swallowNextClick = \(\) => \{ noClickAt = Date\.now\(\); \};/.test(A), true);
ok('and read through another', /const clickWasOurs = \(\) =>/.test(A), true);
ok('which only counts a fresh one', /Date\.now\(\) - noClickAt < \d+;/.test(A), true);
// The window has to be long enough for the browser's own trailing click, which
// lands within a few milliseconds, and far shorter than a person re-aiming.
const win = (A.match(/Date\.now\(\) - noClickAt < (\d+);/) || [])[1];
ok('inside a window that is tight but not hostile', !!win && +win >= 150 && +win <= 600, true);
ok('and clears it once read', /noClickAt = 0;\s*\n\s*return mine;/.test(A), true);
ok('a new gesture clears a stale one', /addEventListener\('pointerdown', \(\) => \{ noClickAt = 0; \}, true\)/.test(A), true);

// ---- the old latch is gone everywhere, not just where it was found ----
ok('no latch assignment survives', /noClick = true/.test(A), false);
ok('and neither does the old name', /\bnoClick\b(?!At)/.test(A), false);

// ---- every gesture that changes something still swallows its trailing click ----
// Nine places: the day, the week twice, the swipe, the menu being pulled in or
// out, on Home the drop of a block and the long press that starts it, an area
// being dropped into another, and a plate being dropped on a day. Counted in the
// file as it is, because stripping comments trips over accept="image/*".
// Losing one means a swipe or a drop quietly opens whatever was under the finger,
// which is the bug this flag exists to prevent.
ok('all of them go through the helper',
  (app.match(/swallowNextClick\(\)/g) || []).length, 9);
ok('and the click handler asks before doing anything else',
  /addEventListener\('click', e => \{\s*\n\s*if \(clickWasOurs\(\)\)\{ e\.preventDefault\(\); return; \}/.test(A), true);

// ---- a tap has to look like it landed ----
// styles.css kills -webkit-tap-highlight-color globally, so without this there
// is no feedback at all and a swallowed tap is indistinguishable from a slow one.
ok('the tap flash is still turned off', /-webkit-tap-highlight-color: transparent/.test(css), true);
ok('so something replaces it', /:active\s*\{\s*\n?\s*opacity:/.test(css), true);

// ---- and selection must not hijack a press, on phones only ----
const at = css.indexOf('@media (hover: none) and (pointer: coarse)');
ok('there is a touch-only block', at > 0, true);
let depth = 0, end = -1;
for (let p = css.indexOf('{', at); p < css.length && at > 0; p++){
  if (css[p] === '{') depth++;
  else if (css[p] === '}'){ depth--; if (!depth){ end = p; break; } }
}
const inside = i => i > at && i < end;
const offs = [...css.matchAll(/user-select\s*:\s*none/g)].map(m => m.index);
ok('selection is turned off somewhere', offs.length > 0, true);
// The whole point of scoping it: a mouse keeps text selection everywhere.
ok('and never outside a touch screen', offs.every(inside), true);
ok('nor is the callout', [...css.matchAll(/touch-callout\s*:\s*none/g)].map(m => m.index).every(inside), true);
// Typing breaks on iOS if the field itself cannot be selected, and the answer
// Athena gives is worth copying.
const block = at > 0 ? css.slice(at, end + 1) : '';
ok('fields get selection back', /user-select: text/.test(block), true);
ok('including inputs and textareas', /:is\(input, textarea/.test(block), true);
ok('what Athena said', /\.asay/.test(block), true);
ok('and an image, so holding one still saves it', /img\)/.test(block), true);

console.log(bad ? '\n' + bad + ' failed' : '\n20 phone tap tests pass');
process.exit(bad ? 1 : 0);
