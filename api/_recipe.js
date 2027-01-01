// Reading a recipe off a web page. Underscored, so Vercel does not make an
// endpoint of it: api/recipe.js is the door, this is the work behind it.
//
// The address comes from whoever is signed in, and the request leaves from
// our server, so it must only ever reach the public web. Every connection,
// redirects included, is checked at the moment it is made.

import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

export const CATS = ['breakfast', 'entree', 'main', 'dessert', 'chicken', 'fish', 'meat', 'mince'];
const AGENT = 'Mozilla/5.0 (compatible; AthenaRecipeSaver/1.0; +https://theathena.app)';

export function privateIP(ip){
  if (net.isIPv4(ip)){
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19));
  }
  // IPv6: ordinary public addresses only, and none of the ranges that carry an
  // older address inside them.
  const first = parseInt(ip.split(':')[0] || '0', 16);
  return !(first >= 0x2000 && first <= 0x3fff) || first === 0x2002 || /^2001:0{0,4}:/i.test(ip) || /^2001:db8:/i.test(ip);
}

// An address we are prepared to visit, or null.
export function publicURL(v, base){
  let u;
  try { u = new URL(String(v || '').trim(), base); } catch (_){ return null; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.port) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (net.isIP(host)) return privateIP(host) ? null : u;
  if (host.indexOf('.') < 0 || /\.(local|internal|localhost|lan|home\.arpa)$/.test(host)) return null;
  return u;
}

// Apps that do not let anything else open a post.
export function socialName(url){
  const u = publicURL(url);
  const m = u && /(^|\.)(instagram\.com|tiktok\.com|facebook\.com|fb\.watch)$/.exec(u.hostname.toLowerCase());
  return m ? { 'instagram.com': 'Instagram', 'tiktok.com': 'TikTok', 'facebook.com': 'Facebook', 'fb.watch': 'Facebook' }[m[2]] : '';
}

function checkedLookup(host, opts, cb){
  dns.lookup(host, { all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || list.some(a => privateIP(a.address))) return cb(new Error('not a public address'));
    if (opts && opts.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

/* One GET, with a cap on the size and on the time. cut means a long page is
   simply stopped at the cap; without it anything over is refused. */
export function get(url, { max, ms = 8000, accept, cut = false }, hops = 0){
  const u = publicURL(url);
  if (!u) return Promise.reject(new Error('not a public address'));
  return new Promise((resolve, reject) => {
    let done = false, req = null, clock = null;
    const end = (err, val) => { if (done) return; done = true; clearTimeout(clock); if (req) req.destroy(); err ? reject(err) : resolve(val); };
    req = (u.protocol === 'https:' ? https : http).request(u, {
      agent: false, lookup: checkedLookup,
      headers: { 'user-agent': AGENT, accept: accept || '*/*', 'accept-language': 'en-AU,en;q=0.9', 'accept-encoding': 'gzip, deflate, br' }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location){
        const next = publicURL(res.headers.location, u);
        if (!next || hops >= 4) return end(new Error('bad redirect'));
        done = true; clearTimeout(clock); req.destroy();
        return resolve(get(next.href, { max, ms, accept, cut }, hops + 1));
      }
      if (res.statusCode !== 200) return end(new Error('status ' + res.statusCode));
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      const from = enc === 'gzip' ? res.pipe(zlib.createGunzip()) : enc === 'br' ? res.pipe(zlib.createBrotliDecompress()) :
        enc === 'deflate' ? res.pipe(zlib.createInflate()) : res;
      const parts = []; let size = 0;
      const give = () => end(null, { url: u.href, type: String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase(), body: Buffer.concat(parts) });
      from.on('data', c => {
        parts.push(c); size += c.length;
        if (size > max){ if (cut) give(); else end(new Error('too big')); }
      });
      from.on('end', give);
      from.on('error', end);
    });
    req.on('error', end);
    clock = setTimeout(() => end(new Error('too slow')), ms);
    req.end();
  });
}

/* ---- the words ---- */
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', frac12: '\u00bd', frac14: '\u00bc', frac34: '\u00be',
  frac13: '\u2153', frac23: '\u2154', deg: '\u00b0', rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201c', rdquo: '\u201d',
  ndash: '\u2013', mdash: '\u2014', eacute: '\u00e9', egrave: '\u00e8', ntilde: '\u00f1', hellip: '\u2026', times: '\u00d7' };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (all, k) => {
  if (k[0] !== '#') return NAMED[k.toLowerCase()] ?? all;
  const n = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
});
// Some sites escape twice, so it is undone twice, and tags go before and after.
export const clean = s => decode(decode(String(s ?? '')).replace(/<[^>]*>/g, ' ')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').replace(/\(\s*,\s*/g, '(').replace(/\(\(([^()]*)\)\)/g, '($1)').trim();

/* ---- the tidy copy most recipe sites keep for search engines ---- */
function recipeIn(block){
  const raw = String(block).trim().replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '');
  try { return dig(JSON.parse(raw), 0); }
  catch (_){ try { return dig(JSON.parse(raw.replace(/[\u0000-\u001f]+/g, ' ')), 0); } catch (_2){ return null; } }
}
export function findRecipe(html){
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))){ const hit = recipeIn(m[1]); if (hit) return hit; }
  return null;
}
function dig(node, depth){
  if (!node || typeof node !== 'object' || depth > 6) return null;
  if (Array.isArray(node)){ for (const x of node){ const r = dig(x, depth + 1); if (r) return r; } return null; }
  if ([].concat(node['@type'] || []).some(t => /(^|\/)Recipe$/i.test(t))) return node;
  for (const k of ['@graph', 'mainEntity', 'mainEntityOfPage', 'itemListElement', 'item', 'hasPart']){
    const r = dig(node[k], depth + 1); if (r) return r;
  }
  return null;
}

// The method comes as one string, a list of them, steps, or sections of steps.
function steps(x, out, depth){
  if (!x || depth > 5) return out;
  if (typeof x === 'string'){ x.split(/\r?\n|<\/li>|<\/p>|<br\s*\/?>/i).forEach(s => { const t = clean(s); if (t) out.push(t); }); return out; }
  if (Array.isArray(x)){ x.forEach(y => steps(y, out, depth + 1)); return out; }
  if (x.itemListElement){
    const head = clean(x.name).replace(/:$/, '');
    if (head && [].concat(x['@type'] || []).includes('HowToSection')) out.push(head + ':');
    return steps(x.itemListElement, out, depth + 1);
  }
  return steps(x.text || x.item || x.name, out, depth + 1);
}

export function minutes(v){
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?$/i.exec(String(v || '').trim());
  return m ? (+m[1] || 0) * 1440 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}

/* Which shelves it goes on. The name and the site's own category decide; the
   ingredients only get a say about the meat, and stock and sauce never do. */
export function guessCats(name, category, ing){
  const head = (name + ' ' + category).toLowerCase(), title = String(name).toLowerCase();
  const meatIn = t => [
    /\b(beef|pork|lamb|chicken|turkey|veal) mince\b|\bground (beef|pork|lamb|chicken|turkey)\b|\bmince(d)? (beef|pork|lamb|chicken|turkey)\b/.test(t) ? 'mince' : '',
    /\bchicken\b/.test(t) ? 'chicken' : '',
    /\b(fish|salmon|tuna|prawns?|shrimp|barramundi|snapper|seafood|cod)\b/.test(t) ? 'fish' : '',
    /\b(beef|lamb|pork|steak|sausages?|veal|venison)\b/.test(t) ? 'meat' : ''
  ].filter(Boolean);
  let meats = meatIn(title);
  if (/\bmince\b(?! pies?)/.test(title) && !meats.includes('mince')) meats.unshift('mince');
  if (!meats.length) meats = meatIn(ing.filter(x => !/stock|broth|sauce|seasoning|powder|gravy/i.test(x)).join(' | ').toLowerCase()).slice(0, 1);
  if (meats.includes('mince')) meats = meats.filter(x => x !== 'meat');
  const out = [];
  const sweet = /dessert|\btreats?\b|afternoon tea|\bsweets\b/.test(head) || (!meats.length && /\b(cakes?|cookies?|biscuits?|brownies?|pudding|cheesecake|ice cream|pavlova|crumble|muffins?)\b/.test(head));
  if (/breakfast|brunch|pancakes?|porridge|granola|omelette|waffles?/.test(head)) out.push('breakfast');
  if (/\bstarters?\b|appeti[sz]er|entr[e\u00e9]e(?!.*\bmain)/.test(head) && !/main|dinner/.test(head)) out.push('entree');
  if (sweet) out.push('dessert');
  if (!out.length && (meats.length || /\bmains?\b|main course|dinner/.test(head))) out.push('main');
  return out.concat(sweet ? [] : meats);
}

const meta = (html, name) => {
  const tag = new RegExp('<meta\\b[^>]*(?:property|name)\\s*=\\s*["\']' + name + '["\'][^>]*>', 'i').exec(html);
  const c = tag && /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag[0]);
  return c ? decode(c[1] ?? c[2] ?? '') : '';
};
const picOf = x => !x ? '' : typeof x === 'string' ? x : Array.isArray(x) ? picOf(x[0]) : x.url || x.contentUrl || '';

export const siteName = url => { const u = publicURL(url); return u ? u.hostname.replace(/^www\./, '') : ''; };

export function tidy(r){
  const list = (v, n, len) => (Array.isArray(v) ? v : []).map(x => clean(x).slice(0, len)).filter(Boolean).slice(0, n);
  const how = list(r.how, 60, 1200).join('\n').slice(0, 6000);
  return {
    name: clean(r.name).replace(/\s+recipe$/i, '').slice(0, 80), mins: Math.max(0, Math.min(1440, Math.round(+r.mins || 0))),
    cats: (Array.isArray(r.cats) ? r.cats : []).filter((c, i, a) => CATS.includes(c) && a.indexOf(c) === i),
    ing: list(r.ing, 60, 160), how
  };
}

/* What the page itself can tell us, with no reading needed. null when there is
   no recipe card worth the name. */
export function fromCard(html, url){
  return lay(findRecipe(html), url, meta(html, 'og:image'));
}
// The same, from the card alone: what the Save to Athena button sends.
export function fromCards(blocks, url, spare){
  for (const b of blocks){ const r = recipeIn(b); if (r){ const out = lay(r, url, spare); if (out) return out; } }
  return null;
}
function lay(r, url, spare){
  if (!r) return null;
  const ing = [].concat(r.recipeIngredient || r.ingredients || []).map(x => clean(x)).filter(Boolean);
  if (!ing.length) return null;
  const name = clean(r.name);
  const out = tidy({
    name: name, mins: minutes(r.totalTime) || minutes(r.prepTime) + minutes(r.cookTime),
    cats: guessCats(name, [].concat(r.recipeCategory || []).join(' '), ing),
    ing: ing, how: steps(r.recipeInstructions, [], 0)
  });
  out.pic = picOf(r.image) || spare || '';
  if (out.pic){ const u = publicURL(decode(out.pic), url); out.pic = u ? u.href : ''; }
  return out;
}

// A page with no card, boiled down to its words for the assistant to read.
export function pageText(html){
  const body = html.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|li|h[1-6]|div|tr|ul|ol|section)>|<br\s*\/?>/gi, '\n');
  const lines = body.split('\n').map(clean).filter(Boolean).join('\n');
  // The recipe is usually well down the page, past the story.
  const at = lines.search(/\bingredients\b/i);
  const from = at > 2000 ? at - 1500 : 0;
  return { title: meta(html, 'og:title') || clean((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1]),
    pic: meta(html, 'og:image'), text: lines.slice(from, from + 14000) };
}

// The picture, fetched here because the browser is not allowed to.
export async function picture(url){
  if (!url) return null;
  try {
    const r = await get(url, { max: 3 * 1024 * 1024, ms: 6000, accept: 'image/avif,image/webp,image/jpeg,image/png,image/*;q=0.8' });
    if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(r.type)) return null;
    return { media: r.type, data: r.body.toString('base64') };
  } catch (_){ return null; }
}
