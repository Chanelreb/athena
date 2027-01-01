/* Bringing a recipe in from a link, the words or a screenshot. */
const fs = require('fs'), path = require('path'), { pathToFileURL } = require('url');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r/g, '');
const app = read('app.js');
let bad = 0, ran = 0;
const ok = (n, got, want) => { ran++; const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w){ bad++; console.log('FAIL ' + n + '\n  got  ' + g + '\n  want ' + w); } };
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw new Error(a); return app.slice(i, j); };

const c = new Function('const esc = x => String(x).replace(/</g, "&lt;");' +
  cut('  const linkOf = v =>', '  let shelfShow') + cut('  function mealHowHTML', '  function mealOpenHTML') +
  cut('  const MG_SHOTS = 3;', '  function mgOpen') + 'return { recipeAsk, mealHowHTML };')();

// ---- what gets asked for ----
const ask = (w, s) => c.recipeAsk(w, s || []);
ok('a lone link is fetched', ask('https://example.com/pie').body, { url: 'https://example.com/pie' });
ok('without the https too', ask('example.com/pie').body, { url: 'https://example.com/pie' });
ok('a shared page title with its link is still a fetch', ask('Lemon Pie\nhttps://example.com/pie').body, { url: 'https://example.com/pie' });
const long = 'Lemon pie. 3 eggs, 1 cup sugar, 2 lemons. '.repeat(8);
ok('a pasted recipe is read as it stands, link kept', [!!ask(long + 'https://example.com/pie').body.text, ask(long + 'https://example.com/pie').body.url], [true, 'https://example.com/pie']);
ok('a bare Instagram link says what else is needed', /Instagram will not let other apps/.test(ask('https://www.instagram.com/reel/abc/').err || ''), true);
ok('with the caption it is read', Object.keys(ask('https://www.instagram.com/p/abc/\n' + long).body), ['text', 'url']);
ok('with a screenshot it is read', ask('https://www.instagram.com/p/abc/', [{ data: 'x', media: 'image/jpeg' }]).body.url, 'https://www.instagram.com/p/abc/');
ok('nothing at all is asked about', !!ask('').err, true);

// ---- the method on the card ----
ok('steps are numbered and parts named', c.mealHowHTML('Sauce:\n1. Chop <it>\n2) Fry\nPasta:\nBoil'),
  '<h4 class="ml-part">Sauce</h4><ol class="ml-steps"><li>Chop &lt;it></li><li>Fry</li></ol><h4 class="ml-part">Pasta</h4><ol class="ml-steps"><li>Boil</li></ol>');
ok('one line stays a sentence', c.mealHowHTML('Toast it'), '<p class="ml-how">Toast it</p>');

// ---- the server's reading ----
(async () => {
  const r = await import(pathToFileURL(path.join(__dirname, '..', 'api', '_recipe.js')));
  const page = '<html><head><meta property="og:image" content="/big.jpg"></head><body><script type="application/ld+json">' +
    JSON.stringify({ '@graph': [{ '@type': 'WebPage' }, { '@type': ['Recipe'], name: 'Chicken &amp; Leek Pie recipe', totalTime: 'PT1H15M', recipeCategory: 'Dinner',
      recipeIngredient: ['500g chicken thigh', '1 cup beef stock', '2 tbsp oil (, olive)'],
      recipeInstructions: [{ '@type': 'HowToSection', name: 'Filling', itemListElement: [{ '@type': 'HowToStep', text: '<p>Fry the chicken.</p>' }] }, { '@type': 'HowToStep', text: 'Bake.' }] }] }) +
    '</script></body></html>';
  const got = r.fromCard(page, 'https://example.com/pie');
  ok('the card gives the name, time and shelves', [got.name, got.mins, got.cats], ['Chicken & Leek Pie', 75, ['main', 'chicken']]);
  ok('the ingredients are tidied', got.ing, ['500g chicken thigh', '1 cup beef stock', '2 tbsp oil (olive)']);
  ok('the method keeps its parts', got.how, 'Filling:\nFry the chicken.\nBake.');
  ok('the picture falls back to the page\'s own', got.pic, 'https://example.com/big.jpg');
  ok('a page with no card says so', r.fromCard('<p>hello</p>', 'https://example.com/'), null);
  ok('a cake is a dessert and a bolognese is mince', [r.guessCats('Carrot cake', '', ['3 eggs']), r.guessCats('Bolognese', 'Dinner', ['500g beef mince', '1 cup beef stock'])], [['dessert'], ['main', 'mince']]);
  ok('private and odd addresses are refused', ['http://127.0.0.1/', 'http://10.0.0.8/', 'http://192.168.1.1/', 'http://169.254.169.254/', 'http://[::1]/', 'http://[fd00::1]/', 'http://localhost/', 'http://printer.local/', 'http://2130706433/', 'file:///etc/passwd', 'https://a:b@example.com/', 'https://example.com:8080/'].filter(u => r.publicURL(u)), []);
  ok('ordinary ones are not', !!r.publicURL('https://www.example.com/recipes/1'), true);
  ok('social apps are known, look-alikes are not', [r.socialName('https://www.instagram.com/p/x'), r.socialName('https://notinstagram.com/p/x')], ['Instagram', '']);

  const api = read('api/recipe.js');
  ok('nobody unsigned can use it', api.indexOf('signedInUser(req)') > 0 && api.indexOf('signedInUser(req)') < api.indexOf('await get('), true);
  ok('every reading counts against the day', (api.match(/await read\(/g) || []).length, (api.match(/await allowed\(/g) || []).length);

  ok('a whole copied page gets through to the reader', [/mg_words', mealGet\.words\)\)\.slice\(0, 40000\)/.test(app), /body\.text \|\| ''\)\.trim\(\)\.slice\(0, 40000\)/.test(api)], [true, true]);
  ok('a refusal says what to do instead', /status \(401\|403/.test(api) && /copy the whole page/.test(api), true);

  // ---- the Save to Athena button ----
  const b = new Function(cut('  const linkOf = v =>', '  let shelfShow') + cut('  function grabRecipe', '  // Held in this tab') + cut('  function savedPage', '  function consumeSave') + 'return { grabRecipe, saveMark, savedPage };')();
  const mark = b.saveMark('https://theathena.app/');
  ok('the bookmark is one address that runs', [mark.startsWith('javascript:'), /\s/.test(mark), !!new Function(decodeURIComponent(mark.slice(11)))], [true, false, true]);

  // Run it on a pretend recipe page and see what it sends.
  let sent = '';
  const tab = { location: {} };
  const img = (src, w, h) => ({ src, currentSrc: src, complete: true, naturalWidth: w, naturalHeight: h });
  const card = JSON.stringify({ '@type': 'Recipe', name: 'Rice', image: 'https://x.com/up/rice.jpg', recipeIngredient: ['rice'], recipeInstructions: 'Cook.' });
  let drew = '';
  const doc = { querySelector: () => ({ content: 'https://x.com/up/rice.jpg' }), querySelectorAll: () => [{ textContent: card }, { textContent: '{"@type":"Organization"}' }],
    images: [img('https://x.com/up/advert.jpg', 1600, 900), img('https://x.com/up/rice-500x375.jpg', 500, 375)], body: { innerText: 'Rice page' },
    createElement: () => ({ getContext: () => ({ drawImage: i => { drew = i.src; } }), toDataURL: () => 'data:image/jpeg;base64,AAAA' }) };
  new Function('document', 'location', 'window', decodeURIComponent(mark.slice(11)))(doc, { href: 'https://x.com/rice/#top' }, { open: () => tab });
  sent = decodeURIComponent(String(tab.location.href).split('#save=')[1]);
  const sentPage = b.savedPage(sent);
  ok('it carries the address, the card and the words', [sentPage.url, sentPage.cards.length, sentPage.text], ['https://x.com/rice/', 1, 'Rice page']);
  ok('it takes the food photo, not the biggest picture', [drew, sentPage.shot], ['https://x.com/up/rice-500x375.jpg', 'data:image/jpeg;base64,AAAA']);
  ok('the new tab cannot be steered by the page it came from', tab.opener, null);
  ok('a made up link is turned away', [b.savedPage('nonsense'), b.savedPage('{"u":"javascript:alert(1)"}'), b.savedPage('{"u":"https://x.com/","i":"https://evil/x.png"}').shot], [null, null, '']);
  const carded = r.fromCards(sentPage.cards, sentPage.url, sentPage.image);
  ok('the server lays the card out without visiting', [carded.name, carded.ing, carded.how, carded.pic], ['Rice', ['rice'], 'Cook.', 'https://x.com/up/rice.jpg']);

  ok('a redraw does not lose the photo being chosen', /const pickers = [^\n]+input\[type="file"\]\[id\][\s\S]{0,200}now\.replaceWith\(old\)/.test(app), true);
  ok('the picture can be changed from the card', [/data-mrswap="' \+ r\.id/.test(app), /\[data-mrswap\][^\n]+mealEditOpen[^\n]+f\.click\(\)/.test(app)], [true, true]);

  if (bad){ console.log(bad + ' FAILED'); process.exit(1); }
  console.log(ran + ' recipe import tests pass');
})();
