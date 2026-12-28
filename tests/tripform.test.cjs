/* The trip form has to draw, at home and in a shared house. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, yes) => { ran++; if (!yes){ bad++; console.log('FAIL ' + n); } };
const i = app.indexOf('\'<div class="fld"><span>The picture</span><div class="ml-cats">\'');
const line = app.slice(i, app.indexOf('\n', i)).replace(/\s*\+\s*$/, '');
const draw = new Function('roomIn', 'e', 'sc', 'SCENES', 'picBusy', 'picErr', 'esc', 'return ' + line);
for (const house of [false, true]){
  let html = '';
  try { html = draw(() => house, { pic: '' }, 'beach', { beach: 'Beach', city: 'City' }, '', '', x => x); } catch (e){ console.log(e.message); }
  const where = house ? 'in a house' : 'at home';
  ok('the scenes are offered ' + where, (html.match(/data-trscene=/g) || []).length === 2);
  ok('the photo button ' + (house ? 'is not offered ' : 'is offered ') + where, html.includes('data-pictake="trip"') === !house);
}
if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' trip form tests pass');
