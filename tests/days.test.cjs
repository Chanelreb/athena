/* A picture on every countdown, and shared dates on your own screens. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

const art = new Function("const AREA_ICONS = [['star', 'Star', '<s/>'], ['heart', 'Heart', '<h/>']], RI = d => d, sceneURL = k => 'url:' + k, SCENES = {};" +
  cut('  const CD_OWN = {', '  // The choosing of one') + 'return { cdArtKey, cdArtHTML, cdIcons, CD_GUESS };')();
ok('a name says what picture it likely wants', ['Mum\u2019s birthday', 'Christmas', 'Beach holiday', 'School goes back', 'Ski week', 'Monkey Mia'].map(title => art.cdArtKey({ title })),
  ['icon:cake', 'icon:tree', 'scene:beach', 'icon:cap', 'scene:snow', 'icon:star']);
ok('a trip wears its own scene', art.cdArtKey({ title: 'Lisbon', scene: 'city' }), 'scene:city');
ok('what they chose beats all of it', art.cdArtKey({ title: 'Christmas', scene: 'city', art: 'scene:beach' }), 'scene:beach');
ok('and they can have none', art.cdArtHTML(art.cdArtKey({ title: 'Christmas', art: 'none' })), '');
ok('something unheard of is left blank rather than broken', art.cdArtHTML('icon:gone'), '');

const world = (inRoom, on) => new Function(`
  const roomIn = () => ${inRoom}, houseOn = () => ${on}, pad = n => String(n).padStart(2, '0'), tint = c => c, sceneFor = () => 'city';
  const houses = [{ id: 'h1', name: 'Our place', rooms: ['countdowns', 'family', 'travel'] }, { id: 'h2', name: 'Meals only', rooms: ['meals'] }];
  const houseHas = (h, r) => h.rooms.indexOf(r) >= 0;
  const houseStore = () => ({ countdowns: [{ id: 'cd_1', title: 'Fair', date: '2027-01-15', pic: 'x' }],
    family: { people: [{ id: 'p1', name: 'Al', color: '#111', bday: { d: 3, m: 4, y: 2015 } }, { id: 'p2', name: 'Bo', color: '#222' }] },
    trips: [{ id: 't1', to: 'Bali', start: '2027-02-01' }] });
  ${cut('  function sharedDays(){', '  function openShared(cid){')}
  return sharedDays();`)();
const got = world(false, true);
ok('a shared house gives its dates, birthdays and trips', got.map(c => [c.id, c.title, c.date]),
  [['hs|h1|cd|cd_1', 'Fair', '2027-01-15'], ['hs|h1|fb|p1', 'Al\u2019s birthday', '2015-04-03'], ['hs|h1|tr|t1', 'Bali', '2027-02-01']]);
ok('each says which house it is from', [...new Set(got.map(c => c.from))], ['Our place']);
ok('inside a house they are not added twice', world(true, true), []);
ok('and there are none without an account', world(false, false), []);
ok('nothing shared is written into My House', /S\.\w+\s*=[^\n;]*sharedDays/.test(app), false);

if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' countdown picture and shared date tests pass');
