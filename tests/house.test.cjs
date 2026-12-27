/* The house: one list of rooms, Home, countdowns and the vision board.

   Where a thing can be run it is run. cdNext is lifted out of the app and asked
   about real dates, because a birthday that lands on the wrong day is wrong in
   a way no pattern match would notice. The rest hold the few decisions that
   would be easy to undo without meaning to. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');

let bad = 0, ran = 0;
const ok = (n, got, want) => {
  ran++;
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); }
};
const lift = name => {
  const at = app.indexOf('  function ' + name + '(');
  return app.slice(at, app.indexOf('\n  }\n', at) + 4);
};

// ---- the day a countdown lands on ----
const next = new Function('c', 'now',
  "const pad = n => String(n).padStart(2, '0');" +
  "const dayKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());" +
  lift('cdNext') + ' return cdNext(c, now);');
const on = (date, yearly, y, m, d) => next({ date, yearly }, new Date(y, m - 1, d, 23, 30));
ok('a one-off is its own date', on('2027-04-18', false, 2026, 12, 27), '2027-04-18');
ok('even once it has gone', on('2026-12-25', false, 2026, 12, 27), '2026-12-25');
ok('a birthday still to come this year', on('1988-12-30', true, 2026, 12, 27), '2026-12-30');
ok('one that has been rolls to next year', on('1988-03-02', true, 2026, 12, 27), '2027-03-02');
ok('on the day itself it is today, not a year away', on('1988-12-27', true, 2026, 12, 27), '2026-12-27');
ok('a leap day lands on the 28th in a plain year', on('2020-02-29', true, 2026, 12, 27), '2027-02-28');
ok('and on the 29th when there is one', on('2020-02-29', true, 2027, 6, 1), '2028-02-29');
ok('a birth still in the future does not go backwards', on('2027-05-05', true, 2026, 12, 27), '2027-05-05');

// ---- one list of rooms ----
const rooms = [...app.slice(app.indexOf('const ROOMS = ['), app.indexOf('const GROW_ROOMS')).matchAll(/\['([a-z]+)', '/g)].map(m => m[1]);
ok('twelve headings everybody has', rooms.length, 12);
const icons = app.slice(app.indexOf('const ROOM_ICON = {'), app.indexOf('// Whose house it is'));
ok('every room has an icon', rooms.filter(r => !new RegExp('\\b' + r + ': RI').test(icons)), []);
ok('the rail and the phone menu are one drawing of it', (app.match(/items = menuItems\(\)/g) || []).length, 1);
ok('the app opens at home', /let view = 'home';/.test(app), true);
ok('the rail is built in script, so an old cached page still gets it', /el\.id = 'ath-house'/.test(app), true);
ok('Today means today, not the last day looked at', /view = 'day'; dayShift = 0;/.test(lift('goRoom')), true);

// ---- photos ----
const adder = app.slice(app.indexOf('async function visionAdd'), app.indexOf('function visDelete'));
// The first folder is what the storage rules check. Anything else is refused,
// or worse, is not.
ok('photos go under the account they belong to', /session\.user\.id \+ '\/vision\/'/.test(adder), true);
ok('and never without one', /if \(!cloud \|\| !session\)/.test(adder), true);
ok('the board is read again after the wait', /await sb\.storage[\s\S]*visAll\(\)\.push/.test(adder), true);
ok('no link is ever saved, only the path', /signedUrl|imgUrls/.test(adder), false);
const del = lift('visDelete');
ok('undo is offered before the file goes', del.indexOf('markUndo') < del.indexOf('.remove('), true);
ok('one clean-up clock per photo', /clearTimeout\(visSweep\[id\]\);\s*visSweep\[id\] = setTimeout/.test(del), true);
ok('which checks it was not put back', /if \(visFind\(id\)\) return;/.test(del), true);
ok('chosen files are copied before the input is emptied',
  /slice\.call\(e\.target\.files \|\| \[\]\);\s*e\.target\.value = '';\s*visionAdd/.test(app), true);
ok('a photo already shown is not looked up again', /imgShown\[p\.path\] \? ' data-loaded="1" src=/.test(app), true);

// ---- Home ----
ok('a plain weekly task does not sit there looking late',
  /tk\.repeat\.freq === 'daily' \|\| !!repDays\(tk\) \|\| !!repMonthday\(tk\)/.test(lift('homeNeeds')), true);
ok('words over a photo get a scrim', /\.cdn\.haspic::after \{[^}]*linear-gradient/.test(css), true);
ok('both themes have the card tints', [/:root \{ --blush: #/, /html\[data-theme="light"\] \{ --blush: #/].map(r => r.test(css)), [true, true]);

console.log(bad ? '\n' + bad + ' failed' : '\n' + ran + ' house tests pass');
process.exit(bad ? 1 : 0);
