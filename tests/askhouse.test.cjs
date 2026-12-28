/* Ask Athena only hears about a shared house that has been switched on, and
   never its notes or photos. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
const api = fs.readFileSync(path.join(__dirname, '..', 'api', 'ai.js'), 'utf8');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const a = app.indexOf('  const askHouseOn = '), src = app.slice(a, app.indexOf('  function houseAskHTML(h){', a));
const brief = S => new Function('S', `
  const houseOn = () => true, meId = () => 'me', repWord = r => r, clock = () => 0;
  const houses = [{ id: 'h1', name: 'Our place' }, { id: 'h2', name: 'Trip club' }];
  const matesOf = () => [{ user_id: 'me', display_name: 'Sam' }, { user_id: 'u2', display_name: 'Jo' }], mateName = m => m.display_name;
  const items = { h1: [{ data: { title: 'Bins', who: 'u2', due: '2027-01-02' } }, { data: { title: 'Mow', who: 'me' } }, { data: { title: 'Old', done: true } }],
    h2: [{ data: { title: 'Secret plan', who: '' } }] };
  const itemsOf = (hid, kind) => { if (kind !== 'task') throw new Error('asked for ' + kind); return items[hid]; };
  const houseDone = d => !!d.done, houseSort = l => l;
  const sharedDays = () => [{ house: 'h1', title: 'Jo\\u2019s birthday', on: '2027-01-05' }, { house: 'h2', title: 'Flight', on: '2027-01-06' }];
  const cdDays = () => 8, cdNext = c => c.on;
  ${src}
  return houseBrief(0);
`)(S).join('\n');
ok('nothing until it is switched on', brief({ profile: {} }), '');
const one = brief({ profile: { askHouses: { h1: true } } });
ok('then its open tasks, who has them, and its dates', [/Bins \[for Jo, due by 2027-01-02\]/.test(one), /Mow \[for them\]/.test(one), /birthday on 2027-01-05/.test(one)], [true, true, true]);
ok('not what is done', /Old/.test(one), false);
ok('and nothing from the house left off', /Secret plan|Trip club|Flight/.test(one), false);
ok('it is added to what Ask Athena is told', /houseBrief\(now\)\.forEach\(x => L\.push\(x\)\);/.test(app), true);
ok('which is told it can only read it', /shared houses, marked read only/.test(api), true);
ok('switching it is each person\'s own choice, kept on their account', /S\.profile\.askHouses = Object\.assign/.test(app), true);
ok('a shared task notice survives the queue being rewritten', /\.neq\('kind', 'timer'\)\.neq\('kind', 'house'\)/.test(app), true);
if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' ask and house notice tests pass');
