/* A fortnightly task.

   Events have had fortnightly for a long time, as a weekly rule with interval
   2, and a task's repeat already carried an interval that was always 1. So a
   fortnightly task is the same shape rather than a new kind, and every place
   that asks "is this weekly" keeps working.

   The one thing weekly never needed is an anchor. Every other week is not an
   answer until you say which week. What these hold is that the anchor is set,
   kept across edits, and honoured everywhere a task is asked whether it
   belongs to a day: the floating list, the timed day, and the history an area
   draws, which must walk back from an on-week and never count the off week
   against it. And that all five places a task is made go through one builder,
   because five inline copies of the repeat object is how this would drift. */
const fs = require('fs');
const app = fs.readFileSync('C:/Users/chane/Desktop/athena/app.js', 'utf8');
const ai = fs.readFileSync('C:/Users/chane/Desktop/athena/api/ai.js', 'utf8');

let bad = 0;
const ok = (n, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); }
};
const code = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const A = code(app), I = code(ai);

// ---- one builder ----
ok('there is one place a word becomes a repeat', /function repeatFrom\(rep, days, monthday, dk\)/.test(A), true);
ok('fortnightly is weekly with interval 2', /freq: rep === 'fortnightly' \? 'weekly' : rep,\s*\n\s*interval: rep === 'fortnightly' \? 2 : 1,/.test(A), true);
ok('anchored to the due week or this week', /if \(rep === 'fortnightly'\) r\.anchor = weekKey\(dk \? parseDay\(dk\) : clock\(\)\);/.test(A), true);
ok('and it can be read back for a dropdown', /const repWord = r => !r \? 'once' : \(r\.freq === 'weekly' && \+r\.interval === 2 \? 'fortnightly' : r\.freq\);/.test(A), true);
// The definition plus the five makers: add form, editor, area quick add, and
// the two ways the assistant hands a task over.
ok('every maker goes through it', (A.match(/repeatFrom\(/g) || []).length, 6);
ok('no maker still writes the object by hand', /\{ freq: rep, interval: 1,/.test(A), false);
ok('nor the old whitelist', /\['daily','weekly','monthly'\]\.indexOf\((spec\.repeat|rep)\)/.test(A), false);

// ---- which week ----
ok('the week is counted in whole weeks from the anchor', /const n = Math\.round\(daysBetween\(anchor, weekKey\(d\)\) \/ 7\);/.test(A), true);
ok('with the double modulo for dates before it', /return \(\(n % 2\) \+ 2\) % 2 === 0;/.test(A), true);
ok('a task without an anchor falls back to the week it was made',
  /fortWeekOn\(tk\.repeat\.anchor \|\| weekKey\(tk\.createdAt \? new Date\(tk\.createdAt\) : d\), d\)/.test(A), true);

// ---- honoured in both places a task is asked about a day ----
ok('a floating task keeps to its week', /if \(days && days\.indexOf\(d\.getDay\(\)\) === -1\) return false;\s*\n[\s\S]{0,400}if \(!fortnightOn\(tk, d\)\) return false;/.test(A), true);
ok('and so does a timed one', /if \(tk\.due && dk < tk\.due\) return false;\s*\n\s*if \(!fortnightOn\(tk, D\)\) return false;/.test(A), true);

// ---- editing does not move the week ----
ok('the editor shows what it is', /repeat: repWord\(tk\.repeat\),/.test(A), true);
ok('and offers it', /\['fortnightly','Fortnightly'\]/.test(A), true);
ok('with its days', /if \(e\.repeat === 'weekly' \|\| e\.repeat === 'fortnightly'\)\{/.test(A), true);
ok('and keeps the anchor on save', /if \(isFortnightly\(tk\.repeat\) && isFortnightly\(was\) && was\.anchor\) tk\.repeat\.anchor = was\.anchor;/.test(A), true);

// ---- offered everywhere a task is made by hand ----
ok('the add form offers it', /\['once','daily','weekly','fortnightly','monthly'\]/.test(A), true);
ok('with days', /\(addRep === 'weekly' \|\| addRep === 'fortnightly'/.test(A), true);
ok('and so does an area', /\['fortnightly','Every fortnight'\]/.test(A), true);

// ---- what it is called ----
ok('on its own it says Fortnightly', /if \(!d\.length\) return fort \? 'Fortnightly' : 'Weekly';/.test(A), true);
ok('and with days it says so first', /if \(fort\) return 'Fortnightly, ' \+ base;/.test(A), true);
ok('the brief says it too', /bits\.push\('repeats ' \+ repWord\(tk\.repeat\)\)/.test(A), true);

// ---- an area draws its history honestly ----
ok('a fortnight is its own period', /isFortnightly\(tk\.repeat\) \? 'fortnight'/.test(A), true);
ok('carrying its anchor', /every2: isFortnightly\(tk\.repeat\),\s*\n\s*anchor: tk\.repeat\.anchor \|\|/.test(A), true);
ok('keyed by the on-week', /\(c\.per === 'week' \|\| c\.per === 'fortnight'\) \? weekKey\(d\)/.test(A), true);
ok('the off week is never a miss', /\(!c\.every2 \|\| fortWeekOn\(c\.anchor, d\)\)/.test(A), true);
// Today can fall in the off week, where nothing was ever asked. Walking back
// from today would draw twelve blanks.
ok('the history starts from the last on-week', /if \(c\.per === 'fortnight' && !fortWeekOn\(c\.anchor, from\)\) from\.setDate\(from\.getDate\(\) - 7\);/.test(A), true);
ok('and steps a fortnight at a time', /else if \(c\.per === 'fortnight'\) d\.setDate\(from\.getDate\(\) - i \* 14\);/.test(A), true);
ok('twelve of them', /const n = c\.per === 'day' \? 28 : c\.per === 'month' \? 6 : 12;/.test(A), true);
ok('in the right words', /c\.per === 'fortnight' \? 'fortnights'/.test(A), true);

// ---- the assistant ----
ok('the assistant may say it, both ways', (I.match(/repeat: z\.enum\(\['once', 'daily', 'weekly', 'fortnightly', 'monthly'\]\)/g) || []).length, 2);
ok('and is told what it means', /A task can repeat fortnightly, meaning every other week/.test(I), true);
ok('the browser tells it too', /"repeat": "once\|daily\|weekly\|fortnightly\|monthly"/.test(A), true);
// Goal steps were not asked for and were not widened by accident.
// Three in ai.js: the import step, the plan step, and the weekly sitting.
ok('goal steps are unchanged', (I.match(/freq: z\.enum\(\['daily', 'weekly', 'monthly'\]\)/g) || []).length, 3);

console.log(bad ? '\n' + bad + ' failed' : '\n35 fortnight tests pass');
process.exit(bad ? 1 : 0);
