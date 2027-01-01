/* The climb.

   One drawing per goal. Across is time, from the day the goal was set to its
   date. Up is progress. The ridge of the mountain is the schedule, climbing
   through each milestone to the summit, and you are a walker at today at the
   height your progress has actually earned. The gap between you and the ridge
   is the whole picture.

   What these hold is the handful of decisions that are easy to undo without
   noticing. The keys that make a step's history line up with how it is ticked.
   The summit firing once and not every render. The sentence under the
   mountain never naming the deficit, because the drawing already has and a
   screen that says it twice is nagging. And the weather staying off the cards,
   where a walker is a smudge. */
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

// ---- a goal knows when it began ----
ok('a goal typed in records its first day', /milestones:\[\], steps:\[\], since: today \}\);/.test(A), true);
ok('and one Athena planned does too', /log: \[\], milestones: \[\], steps: \[\], since: dayKey\(clock\(\)\)/.test(A), true);
// Older goals never wrote it down. The guess has to be stable: a start that
// moves draws a mountain that slides.
ok('older goals get a stable guess', /function goalSince\(g, now\)/.test(A), true);
ok('from the earliest thing that happened to them', /if \(seen\.length\) return seen\.sort\(\)\[0\];/.test(A), true);
ok('failing that a season before the date', /guess\.setDate\(by\.getDate\(\) - 90\);/.test(A), true);

// ---- the shape of the mountain ----
ok('the layout is worked out once, with no DOM in it', /function climbModel\(g, now\)/.test(A), true);
ok('camps climb evenly to the summit', /y: yOf\(\(i \+ 1\) \/ \(n \+ 1\)\)/.test(A), true);
ok('a dated camp sits at its date', /if \(m\.by\) x = xOf\(m\.by\);/.test(A), true);
ok('an undated one is spread, not piled', /x = lastX \+ \(nextX - lastX\) \/ \(left \+ 1\);/.test(A), true);
ok('the ridge runs start, camps, summit', /const ridge = \[\{ x: xOf\(since\), y: yOf\(0\) \}\]\.concat\(camps\.map/.test(A), true);
ok('you stand at today', /const youX = xOf\(today\)/.test(A), true);
ok('at the height your progress earned', /const p = goalPct\(g, now\);\s*\n\s*const youX = xOf\(today\), youY = yOf\(p\);/.test(A), true);
ok('and the ridge height at today is read off for the words', /pace = \(\(H - PB\) - \(a0\.y \+ \(a1\.y - a0\.y\) \* t\)\) \/ \(H - PT - PB\);/.test(A), true);

// ---- the drawing ----
ok('terrain, ridge and trail', /clm-terrain[\s\S]{0,400}clm-ridge[\s\S]{0,400}clm-trail/.test(A), true);
ok('a flag only where a milestone is done', /if \(c\.done\)\{[\s\S]{0,120}clm-flag/.test(A), true);
ok('the next camp is marked', /clm-camp' \+ \(isNext \? ' next' : ''\)/.test(A), true);
ok('a snow cap until the top, a flag after', /clm-flag summit[\s\S]{0,600}clm-peak/.test(A), true);
// The walker is on the page. The card keeps a dot: at a hundred pixels wide a
// person is a smudge.
ok('a walker on the page', /clm-hiker/.test(A), true);
ok('and a dot on a card', /if \(thumb\)\{\s*\n\s*h \+= '<circle class="clm-you"/.test(A), true);
ok('weather only on the page', /if \(!thumb\)\{\s*\n\s*const seed = String\(g\.id/.test(A), true);
ok('fixed by the goal id so it sits still', /const rnd = i => \(\(\(seed \+ i \* 97\) \* 2654435761\) >>> 0\) \/ 4294967296;/.test(A), true);
ok('the sun only comes out at the summit', /clm-sun' \+ \(m\.summit \? ' out' : ''\)/.test(A), true);
ok('and the words stay off the thumbnail', /if \(!thumb\)\{\s*\n\s*h \+= '<text class="clm-txt"/.test(A), true);

// ---- the sentence under it ----
ok('it names the next camp', /'Next camp: <b>' \+ esc\(m\.next\.label\)/.test(A), true);
ok('falls back to the open step', /Nothing between you and the top but the steps/.test(A), true);
ok('says ahead, when ahead', /gap > 0\.08 \? ' You are ahead of the path\.' : ''/.test(A), true);
// The drawing has already shown the gap. Saying it again is nagging.
ok('and never says behind', /behind the path|You are behind/.test(A), false);

// ---- the top, once ----
ok('reaching the summit is a function', /function maybeSummit\(g, now\)/.test(A), true);
ok('that fires once per goal', /if \(g\.summitAt\) return;/.test(A), true);
ok('through the celebration the day already has', /celebrate = 'Summit\. ' \+ g\.title \+ ', done\.';/.test(A), true);
ok('with its own sound', /kind === 'summit'/.test(A), true);
ok('a milestone plants a flag', /markJustDone\(mid, 'flag'\); maybeSummit\(g, now\);/.test(A), true);
ok('with its own sound too', /kind === 'flag'/.test(A), true);
ok('and both can be felt', /flag: \[10, 30, 14\], summit: \[14, 60, 24\]/.test(A), true);
ok('a reading can reach the top as well', /buzz\(10\); maybeSummit\(g, now\); save\(\);/.test(A), true);

// ---- the steps show whether they are happening ----
// The keys have to match stepDone exactly or the history draws blank.
ok('a daily step is keyed by its id', /key: st\.freq === 'daily' \? st\.id/.test(A), true);
ok('a weekly one under w:', /st\.freq === 'weekly' \? 'w:' \+ st\.id/.test(A), true);
ok('a monthly one under m:', /: 'm:' \+ st\.id/.test(A), true);
ok('read through the same history Areas uses', /const c = stepCommit\(st\), s = commitStats\(c, now\);/.test(A), true);
ok('drawn with the same cells', /clm-hist[\s\S]{0,800}class="ar-cells"/.test(A), true);
ok('and the heading stopped lying', /<h2>Every week<\/h2>/.test(A), false);

// ---- the number as a line ----
ok('readings draw a line', /function measureSparkHTML/.test(A), true);
ok('only once there are two', /if \(!m \|\| log\.length < 2\) return '';/.test(A), true);
ok('with the target drawn across', /clm-spark-t/.test(A), true);

// ---- the cards ----
ok('a card carries its mountain, unless it has a photo', /pic \? picHTML\(pic\) : climbHTML\(g, now, true\)/.test(A), true);
ok('and the percentage in words', /'<span class="gc-meas"><span>' \+ pct \+ '%<\/span>'/.test(A), true);
ok('the rings are gone from both', /ringHTML\(pct, col, (46|58)\)/.test(A), false);

// ---- how it looks ----
ok('the ridge is faint and dashed', /\.clm-ridge \{[^}]*stroke-dasharray/.test(css), true);
ok('the terrain is a wash, not a block', /\.clm-terrain \{ fill: var\(--gc\); fill-opacity: \.10; \}/.test(css), true);
ok('the cap is white', /\.clm-peak \{ fill: var\(--bg\)/.test(css), true);
// A filled shape in a drawing made of lines looks pasted on. A cloud is an
// outline, with the card colour inside so it sits in front of the sky.
ok('a cloud is drawn, not filled', /\.clm-cloud \{ fill: var\(--bg\); stroke: var\(--ghost\)/.test(css), true);
ok('as one path, not a pile of discs', /class="clm-cloud" transform=[^>]*d="' \+ CLOUD/.test(A), true);
ok('reduced motion is respected', /prefers-reduced-motion: reduce\) \{ #soft-app \.clm-flag\.just \{ animation: none; \} \}/.test(css), true);
ok('a thumbnail is given a size', /\.gc-art \.clm\.thumb \{[^}]*width: calc\(100% - 40px\); height: 84px/.test(css), true);
ok('and nothing unused is left behind', /clm-plant/.test(css), false);

console.log(bad ? '\n' + bad + ' failed' : '\n55 climb tests pass');
process.exit(bad ? 1 : 0);
