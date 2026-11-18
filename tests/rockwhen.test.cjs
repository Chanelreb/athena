/* When the rocks are happening.

   Setting three rocks and never saying when is how three rocks become three
   disappointments by six o'clock. Most of the plumbing for this already
   existed and had never been asked for: a rock has carried a `block` field all
   along, and the morning check-in had a dropdown on each row quiet enough that
   nobody would ever notice it. What was missing was the question.

   What these tests hold is the shape of the answer, and three traps that were
   hit building it and would be easy to walk back into.

   First, one pinning path. A rock that is a task turns up inside its block on
   the day because the task gets pinned there, and that now has to happen from
   three places instead of one: the check-in, the standalone modal, and the gap
   offer. Three copies of it would drift.

   Second, openWindows and calGaps answer different questions. calGaps returns
   nothing at all on a day with no meetings, which is right for the offer it
   feeds and would make placing a rock impossible on a clear day.

   Third, class names. .wrow already belonged to the week view, and reusing it
   meant these rows silently inherited a flex layout while leaking a border
   into the week. */
const fs = require('fs');
const app = fs.readFileSync('C:/Users/chane/Desktop/athena/app.js', 'utf8');
const css = fs.readFileSync('C:/Users/chane/Desktop/athena/styles.css', 'utf8');

let bad = 0;
const ok = (n, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); }
};
const code = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const A = code(app);

// ---- the question gets asked ----
ok('the check-in has a third step', /morning\.step === 'when'/.test(A), true);
ok('reached by its own button', /data-mwhen/.test(A), true);
ok('which only appears once there are rocks to place',
  /morning\.picks\.length[\s\S]{0,80}data-mwhen/.test(A), true);
ok('and back from it goes to the rocks, not the day',
  /morning\.step = morning\.step === 'when' \? 'rocks' : 'day';/.test(A), true);
// Asking twice in one check-in is worse than not asking: the quiet dropdown on
// the picking step is what this replaces, not something it sits beside.
ok('the old dropdown is gone', /data-rockblock/.test(A), false);
ok('and so is the thing that filled it', /blockOpts/.test(A), false);

// ---- three answers, all of them real ----
ok('a block she already has', /data-rwblock/.test(A), true);
ok('a slot of its own', /data-rwown/.test(A), true);
ok('or whenever, which is an answer and not an absence',
  /value="-"[\s\S]{0,60}r\.anytime/.test(A), true);
ok('unanswered is not the same as whenever',
  /const rockHomeless = r => !r\.block && !r\.anytime;/.test(A), true);
// Choosing the "When?" placeholder back out of the list would otherwise wipe
// an answer she had already given.
ok('the placeholder cannot be chosen back into', /if \(!w\.r \|\| val === ''\) return;/.test(A), true);

// ---- Athena suggests rather than making her hunt ----
ok('there is a suggestion', /data-rwsug/.test(A), true);
ok('a task-rock goes with its own category', /function rockBlockPick/.test(A), true);
ok('never into a block that has already finished', /mins\(b\.e\) > nowM/.test(A), true);
ok('and a slot is never proposed in an hour that has gone',
  /openWindows\(now, nowM \+ 5\)/.test(A), true);
// A dead button looks broken, and announce() cannot say so: it only relabels
// an undo snapshot that already exists.
ok('a full day says so on the button itself', /Day is full<\/button>/.test(A), true);
ok('drawn disabled rather than failing on the press', /rockSlot\(now, r\)\s*\n?\s*\?/.test(A), true);

// ---- one pinning path, used by all three ----
ok('there is one function for a rock finding a home', /function applyRockHome/.test(A), true);
ok('it lets the pin go when told whenever', /else tk\.pin = null;/.test(A), true);
const pins = (A.match(/applyRockHome\(/g) || []).length;
// Four: the definition, the check-in, setRockHome/rockOwnBlock, and the gap offer.
ok('and everything that moves a rock goes through it', pins >= 4, true);
// Once, inside applyRockHome. A second copy anywhere is the drift this guards.
ok('and nothing else pins a rock by hand',
  (A.match(/tk\.pin = \{ b: r\.block, d: dk \}/g) || []).length, 1);

// ---- rocks added later get asked too ----
ok('the day nudges about rocks with no time', /data-rockplace/.test(A), true);
ok('but not about ones already ticked off', /rockHomeless\(r\) && !rockDone\(r, now\)/.test(A), true);
ok('and there is a screen for them', /function placingHTML/.test(A), true);
ok('drawn when nothing else is', /else if \(placing\) h \+= placingHTML\(now\);/.test(A), true);
ok('the gap offer knows which rocks it is helping', /const pool = morning \?/.test(A), true);

// ---- the two free-time questions stay different ----
ok('calGaps still only counts gaps between meetings',
  /function calGaps[\s\S]{0,140}if \(!ms\.length\) return \[\];/.test(A), true);
ok('openWindows has no such rule',
  /function openWindows[\s\S]{0,200}if \(!ms\.length\)/.test(A), false);
ok('and both read one merged picture of the day', /function solidSpans/.test(A), true);

// ---- one name per thing ----
ok('the rock rows have their own class', /class="rkw/.test(A), true);
ok('and do not borrow the week view\'s', /class="wrow/.test(A), true);
ok('exactly one thing renders a wrow', (app.match(/class="wrow/g) || []).length, 1);
// The week's three: the row itself, and today's day and bar.
ok('the week keeps only its own wrow rules', (css.match(/\.wrow\b/g) || []).length, 3);
ok('and none of them is the rock border',
  /\.wrow \{ padding: 10px 0; border-bottom/.test(css), false);

// ---- "in Ring the dentist" under "Ring the dentist" ----
ok('one place decides where a rock is, in words', /function rockWhere/.test(A), true);
ok('and a block named after its rock reads as a time',
  /if \(b\.t === String\(r\.text \|\| ''\)\.slice\(0, 60\)\) return clockOf/.test(A), true);

console.log(bad ? '\n' + bad + ' failed' : '\n31 rock placing tests pass');
process.exit(bad ? 1 : 0);
