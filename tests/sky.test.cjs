/* The weather card, the clean Ask Athena page, and the arrows over the calendar. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r/g, '');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

const card = (opts) => {
  const asked = [];
  const run = new Function('o', 'asked', "const esc = s => String(s), wxOn = () => o.on, wxPrefs = () => ({ place: 'Sydney' }), WX_STALE = 1800000, SD = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']," +
    " dayKey = () => '2027-01-01', parseDay = k => new Date(k + 'T12:00'), wxWords = c => ({ t: c <= 1 ? 'Clear' : 'Rain' }), setTimeout = f => asked.push(f), wxFetch = () => {};" +
    "let wx = o.wx, wxFinding = '', wxHits = [];" + cut('  let wxSetting = false, wxAsked = 0;', '  /* id: [name, least wide') +
    "return { draw: () => hwWeather(new Date()), wxSky };")(opts, asked);
  return { asked, draw: run.draw, sky: run.wxSky };
};
const day = { code: 0, hi: 31.4, lo: 18, wet: 10 };
const fresh = card({ on: true, wx: { at: Date.now(), days: { '2027-01-01': day, '2027-01-02': day }, now: { temp: 27.6, feels: 29, code: 0, day: 1 }, busy: false, err: '' } });
const html = fresh.draw();
ok('it says the temperature now, the high and the low', [/<b>28\u00b0<\/b>/.test(html), /High 31\u00b0 \u00b7 Low 18\u00b0 \u00b7 Rain 10%/.test(html)], [true, true]);
ok('a sunny day is dressed as one', /wx wx-clear/.test(html), true);
ok('with the town and the days after', [/Sydney/.test(html), /Sat/.test(html)], [true, true]);
ok('a fresh forecast is not asked for again', fresh.asked.length, 0);
const night = card({ on: true, wx: { at: Date.now(), days: { '2027-01-01': day }, now: { temp: 20, code: 0, day: 0 }, busy: false, err: '' } }).draw();
ok('at night it is a moon and "Clear"', [/wx wx-night/.test(night), />Clear</.test(night)], [true, true]);
const empty = card({ on: true, wx: { at: 0, days: {}, now: null, busy: false, err: '' } });
empty.draw(); empty.draw(); empty.draw();
ok('with nothing yet it asks once, however often the page is drawn', empty.asked.length, 1);
ok('and says it is looking', /Looking outside/.test(empty.draw()), true);
const off = card({ on: false, wx: { at: 0, days: {}, now: null, busy: false, err: '' } });
ok('with no town it asks for one and sends nothing', [/id="wx_home"/.test(off.draw()), off.asked.length], [true, 0]);
ok('the codes make sense', [0, 2, 3, 45, 61, 73, 80, 95].map(fresh.sky), ['clear', 'part', 'cloud', 'fog', 'rain', 'snow', 'rain', 'storm']);

// ---- the clean page ----
const freshAsk = cut('  function freshAsk(){', '  function goRoom(where){');
ok('it starts with nothing said', /askThread = \[\]/.test(freshAsk) && /clearDraft\('ask_q'\)/.test(freshAsk), true);
ok('no side panels beside it', /const solo = soloRoom\(\) \|\| view === 'ask';/.test(app), true);

// ---- the arrows ----
const render = app.slice(app.indexOf('    // The date and its arrows go directly on top'), app.indexOf("else if (view === 'home') h += homeHTML(now);"));
ok('the date sits between the ask box and the calendar', [render.indexOf('dateNav(vd, now)') < render.indexOf('weekView(vd, now)'), app.indexOf("h += '<div class=\"askbig\">' + askBarHTML()") < app.indexOf('    // The date and its arrows go directly on top')], [true, true]);
ok('and is drawn once', app.split('h += dateNav(vd, now);').length - 1, 1);

if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
console.log(ran + ' weather, ask page and calendar tests pass');
