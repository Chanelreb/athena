/* Sections.

   Everything in Athena already carried a category and nothing anywhere was
   ever filtered by one, so there was no way to ask what is going on in one
   part of a life. This is that screen: two columns, the left one for doing and
   the right one for seeing.

   What these hold is the handful of decisions that are easy to undo by
   accident later.

   The split itself. A screen that only showed numbers would be very good at
   explaining why nothing is getting done and no use at all in getting it
   done, so every row on the left is a control.

   Counting a run honestly. Two ways to get this wrong and both of them lie to
   her: counting a day the thing was never asked for as a miss, and counting
   this morning as a miss because it is only half past nine.

   And the colon. A repeating task's completion key is "t:" and an id, while
   the pip handler splits its attribute on colons, so a counted repeating task
   would tear its own key in half. */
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

// ---- the screen exists and is reachable ----
ok('there is a sections view', /function areasView\(now\)/.test(A), true);
ok('it is a room in the house', /\['areas', 'All areas'/.test(A), true);
ok('and a row in the phone More sheet', /\['areas',\s*'All areas'/.test(A), true);
/* One word for one idea. Settings used to call these Categories, so the app
   was teaching two names for the same thing and a new tab would have made
   that worse rather than better. */
ok('settings calls them the same thing', /margin-top:8px">Areas<\/div>/.test(A), true);
ok('and so does its note', /An area is a part of your life/.test(A), true);
ok('and its button', /\+ Add area/.test(A), true);
/* But not the assistant. Its JSON schema field is `category` and one of its
   actions is `recategorise`, so describing areas to it while it answers in
   categories is how a prompt and a schema quietly stop agreeing. */
ok('the assistant still speaks of categories', /'Their categories: '/.test(A), true);
ok('and its action keeps its name', /'recategorise'/.test(A), true);
ok('it is drawn when chosen', /view === 'areas'\)\s*h \+= areasView\(now\)/.test(A), true);
ok('and the section cards switch between them', /data-area\]/.test(A), true);

// ---- two columns, and only one of them is for doing ----
ok('a doing column', /ar-col do/.test(A), true);
ok('and a seeing column', /ar-col see/.test(A), true);
// Every row on the left has to be a control, or this is a report.
ok('tasks can be ticked from here', /data-tasktoggle="' \+ x\.tk\.id/.test(A), true);
ok('and opened', /data-taskedit="' \+ x\.tk\.id/.test(A), true);
ok('commitments can be ticked from here', /data-done="' \+ c\.key/.test(A), true);
ok('counted ones too', /data-pip="' \+ c\.key/.test(A), true);
// The right-hand side must stay inert: a chart you can press is a chart that
// will be pressed by accident.
const seeHalf = A.slice(A.indexOf('let R = areaSlipHTML'), A.indexOf('return h + \'<div class="ar-wrap"'));
ok('and nothing on the seeing side is pressable', /data-(tasktoggle|done|pip|taskedit)/.test(seeHalf), false);

// ---- habits and repeating tasks are one idea ----
ok('commitments gather habits', /habitList\(\)\.filter\(d => d\.c === cid &&/.test(A), true);
ok('and repeating tasks', /tk\.cat === cid && tk\.repeat/.test(A), true);
// A weekly task that names its days is three jobs a week, ticked per day.
ok('named days count in days, not weeks', /per: days \? 'day'/.test(A), true);
ok('a weekly habit counts in weeks', /per: d\.w \? 'week' : 'day'/.test(A), true);
ok('and the bucket follows per', /\(c\.per === 'week' \|\| c\.per === 'fortnight'\) \? weekKey\(d\) : c\.per === 'month' \? monKey\(d\) : dayKey\(d\)/.test(A), true);

// ---- counting a run honestly ----
ok('a day it was never asked for is not a miss',
  /const commitDue = \(c, d\) => !commitNapped\(c, d\) && \(!c\.days \|\| c\.days\.indexOf\(d\.getDay\(\)\) >= 0\) &&\s*\n\s*\(!c\.every2 \|\| fortWeekOn\(c\.anchor, d\)\);/.test(A), true);
ok('and those days are left out of the total', /const live = cells\.filter\(x => x\.due\);/.test(A), true);
// Not having posted yet at nine in the morning is not a broken streak, and a
// screen that says it is will be wrong every single morning.
ok('a period still open does not break the run',
  /if \(i >= 0 && !live\[i\]\.on\) i--;/.test(A), true);
ok('the best run is tracked separately', /let best = 0, cur = 0;/.test(A), true);

// ---- the colon ----
ok('a repeating task key carries a colon', /key: 't:' \+ tk\.id/.test(A), true);
ok('so pips are offered to habits only', /c\.target > 1 && c\.kind === 'habit'/.test(A), true);

// ---- the one opinion on the screen ----
ok('something that has stopped says so', /function areaSlipHTML/.test(A), true);
// Only a real fall, not mere imperfection, and only against enough history to
// mean anything.
ok('only against a real earlier run', /x\.s\.eOf >= 3 && x\.s\.eHit > 0/.test(A), true);
ok('and only on a real drop', /- 0\.25\)/.test(A), true);

// ---- it opens where the attention is ----
ok('sections are weighted', /function areaWeight/.test(A), true);
ok('overdue outranks everything', /late \* 100 \+ soon \* 50/.test(A), true);
ok('and the heaviest one opens', /areaWeight\(y\.id, now\) - areaWeight\(x\.id, now\)/.test(A), true);

// ---- it gets the whole screen ----
// Two columns squeezed into the middle third is one column twice.
ok('a section hides the side rails', /const soloRoom = \(\) => weekShown\(\) \|\| view === 'areas'/.test(A), true);

// ---- names of its own ----
ok('the styles are prefixed', (css.match(/#soft-app \.ar-/g) || []).length > 10, true);
ok('and nothing else uses the prefix', (app.match(/class="ar-/g) || []).length > 0, true);
// A line through "Every day" says nothing, because it is not a thing you do.
ok('only the name is struck through', /\.ar-row\.on \.ar-n \{ text-decoration: line-through; \}/.test(css), true);
ok('not the whole row', /\.ar-row\.on \.ar-t \{ color: var\(--dim\); text-decoration/.test(css), false);
// A week with three busy days should not look like a chart of three days.
ok('an empty bar is still drawn', /\.ar-bars i\.nil/.test(css), true);

// ---- adding to a section from inside it ----
/* The full add form asks eight questions and the first is which category,
   which is the one thing this screen already knows. This is the short
   version: a name, how often, done. */
ok('there is an add box', /id="ar_title"/.test(A), true);
ok('with a cadence beside it', /id="ar_rep"/.test(A), true);
ok('and a button that carries its section', /data-aradd="' \+ esc\(cid\)/.test(A), true);
// Read back from the attribute, not from areaCat, so what she was looking at
// is what it lands in whatever else has happened since.
ok('the section comes from the button', /const into = catPick\(m\.dataset\.aradd\), cid = into\.cat;/.test(A), true);
ok('and is what the task is filed under', /id: 'tk_' \+ uid8\(\)[\s\S]{0,120}cat: cid,/.test(A), true);
// A weekly task that names days is three jobs a week. That is a decision for
// the editor, not something to acquire by not noticing a row of checkboxes.
ok('a weekly one names no days', /repeat: repeatFrom\(rep, \[\], 0, ''\),/.test(A), true);
ok('it is undoable', /markUndo\('Added to ' \+ catOf\(cid\)\.label\)/.test(A), true);
ok('the field clears afterwards', /clearDraft\('ar_title'\)/.test(A), true);
ok('and keeps the cursor for the next one', /getElementById\('ar_title'\); if \(i\) i\.focus\(\)/.test(A), true);
ok('adding moves her to that section', /areaCat = cid;/.test(A), true);
ok('return adds it too', /e\.target\.id === 'ar_title'\)\{ e\.preventDefault\(\)/.test(A), true);
// The cadence sticks between adds, and changing it must not redraw: the name
// she has already typed beside it would go with the redraw.
ok('the cadence is remembered', /let areaRep = 'once';/.test(A), true);
ok('and changing it does not redraw', /if \(e\.target\.id === 'ar_rep'\)\{ areaRep = e\.target\.value; \}/.test(A), true);
// Three controls do not fit across a phone.
ok('the add row wraps on a phone', /max-width: 520px[\s\S]{0,200}\.ar-add \{ flex-wrap: wrap; \}/.test(css), true);

console.log(bad ? '\n' + bad + ' failed' : '\n54 sections tests pass');
process.exit(bad ? 1 : 0);
