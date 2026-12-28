/* A room's colour and icon, and Athena's own mark. */
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), app = read('app.js').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };
const m = new Function("const esc = x => x.replace(/</g, '&lt;'), catColor = () => '#111', RI = d => '<svg>' + d + '</svg>';" +
  cut('  const AREA_ICONS = [', '  let roomLook = null;') + 'return { AREA_ICONS, areaIcon, areaMark };')();
const key = c => (m.areaIcon(c) || [null])[0];

ok('a usual name gets a likely icon', ['Work', 'Health', 'Life Admin', 'Marketing', 'Study'].map(label => key({ label })), ['briefcase', 'heart', 'clipboard', 'megaphone', 'cap']);
ok('any other name keeps its letter', [key({ label: 'Zebra' }), m.areaMark({ label: 'Zebra' }).includes('>Z</i>')], [null, true]);
ok('what they chose beats the guess', key({ label: 'Work', icon: 'paw' }), 'paw');
ok('and they can have the letter back', key({ label: 'Work', icon: 'letter' }), null);
ok('a name is never read as markup', m.areaMark({ label: '<b>' }).includes('<b>'), false);
ok('every icon has its own name', new Set(m.AREA_ICONS.map(i => i[0])).size, m.AREA_ICONS.length);
ok('the moon has gone', /moonSVG|const MOON\b|\+ MOON \+/.test(app), false);
for (const f of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'athena-mark.png'])
  ok(f + ' is a picture', fs.readFileSync(path.join(__dirname, '..', 'icons', f)).slice(1, 4).toString(), 'PNG');

if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' look tests pass');
