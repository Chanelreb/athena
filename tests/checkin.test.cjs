/* How are you is only asked by a block somebody has added to Home. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

ok('neither the greeting nor the briefing asks', [app.split('moodHTML(').length - 1, /const hwCheckin = now => moodHTML\(now\);/.test(app)], [2, true]);
ok('it is a block that can be added', /checkin: \{ label: 'Daily check-in', w: 2, h: 2, start: 2, bare: 1, grow: 1, html: hwCheckin \}/.test(app), true);
ok('and nobody starts with it', /'checkin'/.test(cut('  function homeStart(){', '  function homeLayout(){')), false);

const draw = (got, asking) => new Function('S', 'asking', "const MOODS = ['Rough','Low','Fine','Good','Great'], ENERGY = ['Running low','Steady','Full of it'];" +
  "const moodAll = () => S.mood, moodLow = () => false, moodMoves = () => [], moodFace = () => '', dayKey = () => 'd', esc = x => x, wrapDayName = x => x;" +
  "let moodAsk = asking;" + cut('  function moodHTML(now){', '  const hwCheckin =') + "return moodHTML(new Date('2027-01-01T08:00'));")({ mood: got ? { d: got } : {} }, asking || false);
ok('it asks in the words for the time of day', /How are you <em>this morning\?<\/em>/.test(draw(null)), true);
ok('a day skipped under the old button is asked again, not left blank', /data-mood="3"/.test(draw({ skip: 1 })), true);
ok('there is no Not today, the block itself is what can be taken away', /Not today/.test(draw(null)), false);
ok('once answered it says so', /<b>Good<\/b>, steady/.test(draw({ m: 4, e: 2 })), true);

if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' daily check-in tests pass');
