/* Soft and Sharp: two styles over one app. */
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r/g, '');
const app = read('app.js'), css = read('styles.css');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

const m = new Function('S', 'const esc = x => x, blank = () => ({ profile: {} }), applyTheme = () => {}, save = () => {}, render = () => {};' +
  cut('  const LOOKS = [', '  function applyTheme(){') + 'return { styleChoice, lookChoice, stylePickHTML, setStyle };');
const pick = p => { const x = m({ profile: p }); return [x.styleChoice(), x.lookChoice()]; };
ok('anybody who has not chosen stays as they were', pick({}), ['soft', 'rose']);
ok('Sharp with no colour chosen is not handed the rose', pick({ style: 'sharp' }), ['sharp', 'navy']);
ok('a colour they chose is kept, whatever the style', [pick({ style: 'sharp', look: 'rose' }), pick({ style: 'soft', look: 'navy' })], [['sharp', 'rose'], ['soft', 'navy']]);
const S = { profile: {} }, x = m(S); x.setStyle('sharp');
ok('choosing is remembered on the profile', S.profile.style, 'sharp');
ok('the two are offered, with the one in use marked', [(x.stylePickHTML('data-setstyle').match(/data-setstyle="/g) || []).length, /class="on" data-setstyle="sharp"/.test(x.stylePickHTML('data-setstyle'))], [2, true]);
ok('neither is named for who it might be for', /mascul|femin|for him|for her|girl|\bmen\b|women|professional/i.test(cut('  const STYLES = [', 'const styleChoice')), false);

// A corner added later has to go on the dial too, or Sharp has one round thing in it.
const loose = (css.match(/border[a-z-]*radius: [^;}]+/g) || []).filter(r => !r.includes('(') && (r.match(/(?<![\w.])\d+(?:\.\d+)?px/g) || []).some(v => parseFloat(v) >= 5));
const ownDrawing = css.slice(css.indexOf('#soft-app .styles .sp-soft'));
ok('every corner is on the dial, bar the two little previews', loose.filter(r => !ownDrawing.includes(r)), []);
ok('the dial is only turned for Sharp', (css.match(/--r: [\d.]+/g) || []), ['--r: .3']);
ok('Sharp takes the italic out of headings', /data-style="sharp"\][^{]*:is\(h1, h2, h3, h4, b\) em \{ font-style: normal/.test(css), true);
ok('setup asks, and a rerun does not', [/OB_ORDER = \[0, 7, 6,/.test(app), /s !== 6 && s !== 7/.test(app)], [true, true]);
ok('the style is painted before anything loads', /lsGet\('athena:style'\)/.test(app), true);

if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' style tests pass');
