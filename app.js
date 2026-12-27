(function () {
  'use strict';

  /* ==========================================================================
     Athena — personal life planner
     Data model v2: date-based events with recurrence, per-user (one JSON blob).
     Storage goes through the single `store` object below — swap it for Supabase
     in Phase B. See SPEC.md.
     ========================================================================== */

  const KEY = 'athena:v2';   // also the local offline-cache key

  // Shown in Settings. A device serving an old cached copy of the app reports an
  // old stamp, which is the quickest way to tell "it is broken" from "it is not
  // the version you think it is". Bump this on anything worth identifying.
  //
  // KEEP IN STEP WITH version.json. The running copy compares itself against
  // that file on the server, so if the two drift the check either never fires
  // or fires forever. Both change together, every release.
  const BUILD = '2026-12-27.12';

  // --- Supabase client & auth ---------------------------------------------
  // The publishable key is public by design; row-level security is what keeps
  // each account's data private. Falls back to local-only if config/lib absent.
  const CFG = (typeof window !== 'undefined' && window.ATHENA_SUPABASE) || null;

  /* Where the serverless functions live. Empty on the web, which leaves the
     paths exactly as they were: same origin, same behaviour. A native shell
     serves the app from capacitor://localhost or a file, where a root
     relative /api/ai is not the assistant and not even an error, just the
     wrong thing with a 200 on it. One constant rather than six fetches. */
  const API_BASE = ((typeof window !== 'undefined' && window.ATHENA_API_BASE) || '')
    .replace(/\/+$/, '');
  const api = path => API_BASE + '/api/' + path;

  /* Where a sign-in link should land. The email takes you out of the app and
     has to bring you back, and on the web back means this address. In a
     native shell it means a registered scheme, athena://auth or similar,
     which also has to be added to the allowed redirects in Supabase. */
  const authReturn = () => (typeof window !== 'undefined' && window.ATHENA_AUTH_RETURN) ||
    (typeof window !== 'undefined' ? window.location.origin : '');

  /* Leaving for somebody else's sign-in page and coming back. A browser just
     goes; a native shell has to open a system browser and listen for the
     return, so the going is behind a door rather than written inline. */
  function leaveTo(url){
    if (typeof window !== 'undefined' && typeof window.ATHENA_OPEN_EXTERNAL === 'function'){
      window.ATHENA_OPEN_EXTERNAL(url); return;
    }
    location.href = url;
  }
  const sb = (CFG && window.supabase && window.supabase.createClient)
    ? window.supabase.createClient(CFG.url, CFG.publishableKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
      })
    : null;
  const cloud = !!sb;          // true once we have a Supabase client
  // Settings present but no client means the sign-in library did not load or
  // would not run. That is a broken copy of the app, not a local-only one, and
  // it must not pass silently: silence is what let a phone spend days saving to
  // itself while looking perfectly healthy.
  const bootBroken = !!(CFG && !sb);
  let session = null;          // current auth session (set in boot)

  const lsGet = (k) => { try { return localStorage.getItem(k); } catch(_){ return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch(_){} };

  // Storage adapter — the only I/O boundary. When signed in, reads/writes the
  // user's single row in `dashboards`; always write-through to a local cache so
  // the app still opens offline (and to keep working when Supabase is absent).
  // updated_at of the cloud copy we last read or wrote — lets us tell whether
  // another device has changed things since (see syncFromCloud).
  let lastRemoteAt = null;
  // True only once we have genuinely read this account's cloud copy (an empty
  // row counts). Until then we must not save over it, and must not offer setup.
  let cloudLoaded = false;
  let loadFailed = false;
  // Why the last read failed, in the user's own words where possible. A failure
  // screen that cannot say what went wrong is a failure screen nobody can act on.
  let loadError = '';
  // Set when someone chooses to carry on with the copy on this device after a
  // failed read. Safe, because a failed read leaves cloudLoaded false, so saves
  // stay local and can never land on top of a cloud copy we have not seen.
  let workLocal = false;

  const store = {
    get: async () => {
      if (cloud){
        // Never quietly answer with local data when this account has a cloud
        // copy. Pretending the read succeeded is how good data gets overwritten.
        if (!session) throw new Error('not signed in');
        const { data, error } = await sb.from('dashboards')
          .select('data, updated_at').eq('user_id', session.user.id).maybeSingle();
        if (error) throw error;
        return data
          ? { value: JSON.stringify(data.data), updatedAt: data.updated_at, remote: true }
          : { value: null, updatedAt: null, remote: true };
      }
      const v = lsGet(KEY);
      return { value: v, updatedAt: null, remote: false };
    },
    /* One row per account holds everything, so a write is a wholesale
       replacement. That makes the question of what it is replacing the whole
       ballgame: a device sitting on an older copy used to be able to put it
       straight over newer work from another device, and the newer work was
       simply gone. No warning, nothing to restore.

       So the row may only be replaced by a device still holding the copy it
       read. If anything has written since, the update matches no row and
       comes back empty, and the caller is told rather than obeyed. */
    set: async (blob, force) => {
      lsSet(KEY, blob);                       // write-through offline cache
      if (cloud){
        if (!session) throw new Error('not signed in');
        // Refuse to push over a cloud copy we never managed to read this
        // session: we would be writing on top of who knows what.
        if (!cloudLoaded) throw new Error('cloud not loaded');
        const stamp = new Date().toISOString();
        const row = { user_id: session.user.id, data: JSON.parse(blob), updated_at: stamp };
        let got;
        if (lastRemoteAt && !force){
          const q = await sb.from('dashboards').update(row)
            .eq('user_id', session.user.id)
            .eq('updated_at', lastRemoteAt)
            .select('updated_at');
          if (q.error) throw q.error;
          if (!q.data || !q.data.length){
            const e = new Error('another device has written since this one last looked');
            e.code = 'stale';
            throw e;
          }
          got = q.data[0];
        } else {
          // Either there is no row yet, or the person has looked at the
          // clash and said to keep what is on their screen.
          const q = await sb.from('dashboards').upsert(row).select('updated_at');
          if (q.error) throw q.error;
          got = (q.data || [])[0];
        }
        // Take the stamp back from the database rather than trusting the one
        // we sent. Postgres renders a timestamp its own way, and comparing
        // our spelling of it against theirs reads as a change that never
        // happened.
        lastRemoteAt = (got && got.updated_at) || stamp;
      }
      return { ok: true };
    }
  };

  const app = document.getElementById('soft-app');
  // Delegated listeners hang off the shell, not the app, because the desktop
  // panels are siblings of #soft-app rather than inside it. Anything attached
  // to the app alone simply would not hear a click in the scratchpad panel.
  const shell = document.getElementById('ath-shell') || app;

  /* ---------- time & date helpers ---------- */
  const DAYS  = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const SD    = { 0:'Sun', 1:'Mon', 2:'Tue', 3:'Wed', 4:'Thu', 5:'Fri', 6:'Sat' };
  const MON   = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const SHORT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  const pad = n => String(n).padStart(2, '0');
  const dayKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const monKey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1);
  function weekKey(d){ const m = new Date(d); m.setHours(0,0,0,0); m.setDate(m.getDate() - ((m.getDay()+6)%7)); return dayKey(m); }
  const parseDay = k => new Date(k + 'T00:00');
  const mins = s => (+s.slice(0,2))*60 + (+s.slice(3));
  const fmtM = m => pad(Math.floor(m/60)) + ':' + pad(m%60);
  function clockOf(s){ let h=+s.slice(0,2); const m=s.slice(3); const ap=h<12?'am':'pm'; h=h%12||12; return h+(m==='00'?'':':'+m)+ap; }
  function dur(m){ const h=Math.floor(m/60), r=m%60; return h?(h+'h'+(r?' '+r+'m':'')):(r+' min'); }
  const daysBetween = (a,b) => Math.round((parseDay(b) - parseDay(a)) / 86400000);
  const uid8 = () => Math.random().toString(36).slice(2,8);
  const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

  const TICK = '<svg viewBox="0 0 10 10" fill="none"><path d="M1.6 5.2 3.9 7.4 8.4 2.6" stroke="#2C2932" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const SVG0 = '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">';

  /* ---------- decorative line drawings (generic, rotate daily) ---------- */
  const MOTIFS = [
    /* sun */    SVG0 + '<circle cx="32" cy="32" r="12"/><path d="M49 32h6M44 44l4.3 4.3M32 49v6M20 44l-4.3 4.3M15 32H9M20 20l-4.3-4.3M32 15V9M44 20l4.3-4.3"/></svg>',
    /* tree */   SVG0 + '<path d="M32 57V33"/><path d="M32 35c-6-3-9-8-8-13M32 33c6-4 9-9 8-14"/><circle cx="22" cy="19" r="7"/><circle cx="42" cy="18" r="8"/><circle cx="32" cy="12" r="7"/><path d="M25 57h14"/></svg>',
    /* leaf */   SVG0 + '<path d="M20 48C20 30 32 16 48 14 46 30 36 46 20 48Z"/><path d="M44 20 24 44"/></svg>',
    /* wave */   SVG0 + '<path d="M7 34c5-4 11-4 16 0s11 4 16 0 11-4 16 0"/><path d="M7 43c5-4 11-4 16 0s11 4 16 0 11-4 16 0"/><path d="M14 22c2-3 4-3 6 0M37 16c1.6-2.4 3.2-2.4 4.8 0"/></svg>',
    /* mountain */ SVG0 + '<path d="M8 48 26 20l10 15 6-8 14 21Z"/><path d="M22 27l4 4 4-6"/></svg>',
    /* cup */    SVG0 + '<path d="M16 26h28v12a10 10 0 0 1-10 10H26a10 10 0 0 1-10-10Z"/><path d="M44 30h5a5 5 0 0 1 0 10h-5"/><path d="M24 14c-2 3 2 5 0 8M32 12c-2 3 2 5 0 8"/></svg>'
  ];
  const MOON = SVG0 + '<path d="M44 38A14 14 0 1 1 30 24A11 11 0 1 0 44 38Z"/><path d="M13 17v6M10 20h6M50 12v5M47.5 14.5h5M17 47v5M14.5 49.5h5"/></svg>';
  /* The phase from the mean synodic month against a known new moon. A few
     hours out at worst, and nobody is navigating by this. */
  const SYNODIC = 29.530588853;
  function moonPhase(d){
    const ref = Date.UTC(2000, 0, 6, 18, 14);
    let age = ((d.getTime() - ref) / 86400000) % SYNODIC;
    if (age < 0) age += SYNODIC;
    return age / SYNODIC;            // 0 new, .25 first quarter, .5 full
  }
  const MOON_NAMES = ['New moon','Waxing crescent','First quarter','Waxing gibbous',
                      'Full moon','Waning gibbous','Last quarter','Waning crescent'];
  const moonName = p => MOON_NAMES[Math.round(p * 8) % 8];
  // Full and new are worth showing in daylight. About two days a month each,
  // which is rare enough to still feel like something.
  const moonNotable = p => p < 0.02 || p > 0.98 || Math.abs(p - 0.5) < 0.02;
  const SOUTH_TZ = /^(Australia\/|Antarctica\/|Indian\/|Pacific\/(Auckland|Chatham|Fiji|Norfolk|Noumea|Port_Moresby|Tongatapu|Apia|Guadalcanal|Efate)|America\/(Argentina\/|Sao_Paulo|Santiago|Montevideo|Asuncion|La_Paz|Lima|Punta_Arenas|Recife|Bahia|Fortaleza|Campo_Grande|Cuiaba)|Africa\/(Johannesburg|Windhoek|Harare|Maputo|Lusaka|Gaborone|Luanda|Dar_es_Salaam|Antananarivo|Blantyre|Mbabane|Maseru))/;
  function southernSky(){
    try { return SOUTH_TZ.test(Intl.DateTimeFormat().resolvedOptions().timeZone || ''); }
    catch(_){ return false; }
  }
  function moonSVG(p){
    const r = 19, cx = 32, cy = 32;
    const limb = p < 0.5 ? 1 : 0;                      // waxing lights the right
    const cres = p < 0.25 || p >= 0.75;
    const term = cres ? 1 - limb : limb;
    const rx = Math.max(0.01, Math.abs(Math.cos(2 * Math.PI * p)) * r);
    const lit = 'M' + cx + ' ' + (cy - r) +
      'A' + r + ' ' + r + ' 0 0 ' + limb + ' ' + cx + ' ' + (cy + r) +
      'A' + rx.toFixed(2) + ' ' + r + ' 0 0 ' + term + ' ' + cx + ' ' + (cy - r) + 'Z';
    const said = moonName(p);
    // Mirrored about the centre of the disc below the equator, which is the
    // whole difference between the two skies.
    const flip = southernSky() ? ' transform="translate(64,0) scale(-1,1)"' : '';
    return '<svg class="moonph" viewBox="0 0 64 64" fill="none" role="img" aria-label="' +
      esc(said) + '"><title>' + esc(said) + '</title>' +
      '<circle class="mdisc" cx="' + cx + '" cy="' + cy + '" r="' + r + '"/>' +
      '<path class="mlit" d="' + lit + '"' + flip + '/>' +
      '<circle class="mring" cx="' + cx + '" cy="' + cy + '" r="' + r + '"/></svg>';
  }

  const NOTE_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/>' +
    '<circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>';
  const NOTE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round" opacity=".55"><path d="M9 18V6l10-2v12"/>' +
    '<circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>' +
    '<path d="M4 4l16 16"/></svg>';
  // A span rather than an svg: the shape is a mask over the current colour,
  // so it follows the theme the same way a glyph would.
  const HELM = '<i class="amark" aria-hidden="true"></i>';
  const CLIP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M19 11.5l-7.6 7.6a4.5 4.5 0 0 1-6.4-6.4' +
    'l8-8a3 3 0 0 1 4.3 4.3l-8 8a1.5 1.5 0 0 1-2.2-2.1l7.3-7.3"/></svg>';
  const MIC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/>' +
    '<path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/></svg>';
  const SPKR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3.5L12 5.5v13L7.5 14.5H4Z"/>' +
    '<path d="M15.5 9.2a4 4 0 0 1 0 5.6"/><path d="M18.2 6.5a8 8 0 0 1 0 11"/></svg>';
  const SPKR_STOP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';
  const PIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'+
    '<path d="M12 17v5"/><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Z"/></svg>';
  // A settings control should look like a settings control. The daily drawing is
  // lovely and told you nothing about what tapping it would do.
  const MAG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">'+
    '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.4 15.4 21 21"/></svg>';
  const COG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'+
    '<circle cx="12" cy="12" r="3.2"/>'+
    '<path d="M19.4 14.5a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.04 1.56V21a2 2 0 1 1-4 0v-.11a1.7 1.7 0 0 0-1.1-1.56 1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.05H3a2 2 0 1 1 0-4h.11a1.7 1.7 0 0 0 1.56-1.1 1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1.05-1.56V3a2 2 0 1 1 4 0v.11a1.7 1.7 0 0 0 1.04 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.56 1.05H21a2 2 0 1 1 0 4h-.11a1.7 1.7 0 0 0-1.56 1.04Z"/></svg>';

  /* ---------- daily lines (generic) ---------- */
  /* The line at the top of the day. The unattributed ones are the house's
     own; the rest are Chanel's, from the books she has actually read, which
     is the difference between a quote and a reminder.

     Shaped as objects rather than strings so the name can be set apart from
     the words instead of trailing after them in the same breath. */
  const LINES = [
    { t: 'You are the architect. The calendar is only the drawing.' },
    { t: 'One percent better today. That is the whole strategy.' },
    { t: 'A system you trust beats ten mornings of willpower.' },
    { t: 'Big years are small weeks that kept their promises.' },
    { t: 'Nobody drifts into the life they wanted. They draw it first.' },
    { t: 'Make today the day yesterday was preparing for.' },
    { t: 'Kindness compounds faster than any interest rate.' },
    { t: 'Organised is not tidy. Organised is knowing what comes next.' },
    { t: 'Success is a hundred ordinary days pointed the same way.' },
    { t: 'Design the week you want, then go and live inside it.' },
    { t: 'Yesterday set the floor. Today is where you raise it.' },
    { t: 'Write it down and your mind is free to think again.' },
    { t: 'You do not need a bigger week. You need a kept one.' },
    { t: 'Blueprints before bricks. Draw the week before you live it.' },
    { t: 'Beat yesterday. It is the only scoreboard worth reading.' },
    { t: 'Every block you keep makes the next one easier to keep.' },
    { t: 'The winning is not loud. It is Tuesday, done properly.' },
    { t: 'You are not reacting to your life. You are designing it.' },
    { t: 'Today gets one improvement. Tomorrow gets another.' },
    { t: 'Structure is what freedom looks like once it grows up.' },
    { t: 'Quiet consistency is the most underrated form of ambition.' },
    { t: 'Leave today a little better than you found it.' },
    { t: 'Order is not restriction. It is room to breathe.' },
    { t: 'A life by design starts with one hour placed on purpose.' },
    { t: 'Build the week on purpose and the year builds itself.' },
    { t: "Habits are the compound interest of self-improvement.", by: 'James Clear' },
    { t: "Every action you take is a vote for the type of person you wish to become.", by: 'James Clear' },
    { t: "You do not rise to the level of your goals. You fall to the level of your systems.", by: 'James Clear' },
    { t: "Success is the sum of small efforts, repeated day in and day out.", by: 'Robert Collier' },
    { t: "Strive not to be a success, but rather to be of value.", by: 'Albert Einstein' },
    { t: "You miss 100% of the shots you don\u2019t take.", by: 'Wayne Gretzky' },
    { t: "Life isn\u2019t about getting and having, it\u2019s about giving and being.", by: 'Kevin Kruse' },
    { t: "You will either step forward into growth or you will step back into safety.", by: 'Abraham Maslow' },
    { t: "Go confidently in the direction of your dreams. Live the life you have imagined.", by: 'Henry David Thoreau' }
  ];

  /* ---------- defaults & starter seed ---------- */
  const DEFAULT_CATS = [
    { id:'personal', label:'Personal', color:'#C4A8CE' },
    { id:'work',     label:'Work',     color:'#8DA9C4' },
    { id:'health',   label:'Health',   color:'#9CC0A9' }
  ];

  // A light, generic starter week for a fresh install (Phase B replaces this
  // with a guided setup). Everything here is ordinary and editable/deletable.
  function seedEvents(){
    const from = weekKey(clock());
    const wd = [1,2,3,4,5];
    const every = [0,1,2,3,4,5,6];
    const ev = (o) => Object.assign({ id:'ev_'+uid8(), note:'', allDay:false, ex:{}, skip:[] }, o);
    const wk = (weekdays, interval) => ({ freq:'weekly', interval:interval||1, weekdays, monthday:1, from, until:null });
    return [
      // Just "Morning". A routine is now a real thing in Athena, and a block
      // called "Morning routine" sitting beside an actual morning routine is
      // precisely the confusion worth designing out.
      ev({ title:'Morning',         cat:'health',   start:'07:00', end:'07:30', rrule:wk(every) }),
      ev({ title:'Focus block',     cat:'work',     start:'09:00', end:'11:00', rrule:wk(wd) }),
      ev({ title:'Lunch',           cat:'personal', start:'12:30', end:'13:00', rrule:wk(every) }),
      ev({ title:'Movement',        cat:'health',   start:'17:30', end:'18:00', rrule:wk([1,3,5]) }),
      ev({ title:'Dinner',          cat:'personal', start:'18:30', end:'19:30', rrule:wk(every) }),
      ev({ title:'Wind down',       cat:'personal', start:'21:00', end:'21:30', rrule:wk(every) })
    ];
  }
  function seedHabits(){
    return [
      { id:'hb_'+uid8(), label:'Water', cat:'health', target:4 },
      { id:'hb_'+uid8(), label:'Move your body', cat:'health', target:1 }
    ];
  }

  /* ---------- state ---------- */
  const blank = () => ({
    schemaVersion: 2,
    profile: { name:'', timezone:(Intl.DateTimeFormat().resolvedOptions().timeZone || ''), onboarded:false, theme:'dark' },
    categories: DEFAULT_CATS.map(c => Object.assign({}, c)),
    events: [],
    habits: [],
    goals: [],
    // Things to do. A task has no time of its own — it surfaces inside whichever
    // block shares its category. { id, title, note, cat, priority, due, repeat, doneAt }
    tasks: [],
    parked: [],
    // Notes are for keeping, Park is for today's scratch. A note is
    // { id, kind:'text'|'list', title, body, items:[{id,text,done}],
    //   color, folder, tags:[string], pinned, archived, createdAt, updatedAt }
    // area and sub are the one place a note lives, the same ones a task has;
    // tags cut across all of them. folder is from before that, see the tidy.
    notes: [],
    folders: [],       // { id, name }, only until they have been sorted into areas

    // A routine is to habits what a block is to tasks: a container that happens
    // at a time and holds an ordered set of small things.
    // { id, name, time:'HH:MM', weekdays:[0-6], cat, habits:[habitId] }
    routines: [],
    // Minutes actually spent, by day and by what they were spent on.
    // { 'YYYY-MM-DD': { 'ev_abc': 50, 'tk_def': 25 } }
    // Athena leans on estimates everywhere. This is how it finds out whether
    // they were ever any good.
    spent: {},
    completions: {},  // { 'YYYY-MM-DD': { <itemId>: true | <number> } }
    // The coach. tracks says which side of your life each category sits on;
    // commitments are the things you said out loud that you would do.
    coach: { tracks: {}, commitments: [] }
  });

  let S = blank();

  const deviceTZ = () => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
    catch(_){ return 'UTC'; }
  };
  const tzValid = tz => {
    if (!tz) return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; }
    catch(_){ return false; }
  };
  // Empty unless it has been pinned to something this browser actually knows.
  // A zone that was valid on the phone it was set on and is not recognised
  // here should fall back to this device rather than throwing all day.
  const pinnedTZ = () => {
    const p = (S && S.profile && S.profile.tzPin) || '';
    return tzValid(p) ? p : '';
  };
  const appTZ = () => pinnedTZ() || deviceTZ();

  /* The wall clock in a zone, as a Date whose LOCAL getters read that zone.
     It is not a real instant and must never be treated as one: only
     getFullYear, getMonth, getDate, getDay, getHours and getMinutes on it
     mean anything. instantOfWall is how you go back the other way. */
  const tzFmts = {};
  function tzFmt(tz){
    return tzFmts[tz] || (tzFmts[tz] = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }));
  }
  function wallIn(instant, tz){
    const p = {};
    tzFmt(tz).formatToParts(instant).forEach(x => { p[x.type] = x.value; });
    // Some engines render midnight as hour 24 rather than 00.
    const d = new Date(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second, 0);
    // Years under 100 are shifted into the 1900s by the Date constructor.
    if (+p.year < 100) d.setFullYear(+p.year);
    return d;
  }

  // How far ahead of UTC a zone is at a given instant, in milliseconds.
  function tzOffsetMs(instant, tz){
    const w = wallIn(new Date(instant), tz);
    return Date.UTC(w.getFullYear(), w.getMonth(), w.getDate(),
                    w.getHours(), w.getMinutes(), w.getSeconds()) - instant;
  }

  /* The real moment a wall clock reading in a zone lands on. Two passes,
     because the offset depends on the instant and the instant is the thing
     being worked out: guess with the offset at the naive point, then correct
     with the offset at the guess. That settles every case except the hour
     that happens twice when the clocks go back, where it picks one of them. */
  function instantOfWall(wall, tz){
    if (!tz) return new Date(wall.getTime());
    const naive = Date.UTC(wall.getFullYear(), wall.getMonth(), wall.getDate(),
                           wall.getHours(), wall.getMinutes(), wall.getSeconds());
    let t = naive - tzOffsetMs(naive, tz);
    t = naive - tzOffsetMs(t, tz);
    return new Date(t);
  }

  /* What time is it. Every bit of day logic in here goes through this, so
     pinning a zone moves all of it together. Unpinned it is new Date(),
     exactly as before. */
  function clock(){
    const tz = pinnedTZ();
    return tz ? wallIn(new Date(), tz) : new Date();
  }
  let ok = true;
  let view = 'home';

  /* ---------- the phone's own navigation ---------- */
  let pane = 'today';                  // today | grid | ask | capture
  let moreOpen = false;                // the menu, pulled out from the left of a phone
  const paned = () => !panelsOn();     // is the bottom bar in charge
  /* True for everything on a laptop, and on a phone only for the part that is
     showing. Every use of it reads as "draw this where it belongs", and on a
     wide screen that is the layout that was already there. */
  const inPane = p => !paned() || (view === 'day' && pane === p);
  let openDay = null;                 // week strips: which day is expanded
  let openGoal = null;
  let openBlockTasks = null;          // which block has its task list expanded
  let openBlockLater = null;          // ...and which has its "later" pile open
  let parkOpen = null;                // which parked thought is showing its choices
  // Today and the whole week are the same calendar at two zoom levels, so they
  // share the Day tab. Blocks got the slot that Week used to hold.
  let dayMode = 'today';              // 'today' | 'week'
  let growMode = 'goals';             // Grow tab: 'habits' | 'goals'
  let expanded = (typeof window !== 'undefined' && window.innerWidth >= 900);
  let editing = null;                 // event-editor state, or null
  // Which day/week you're looking at, as an offset in days from today. Day view
  // steps by 1, Week view by 7 (so the weekday stays put when you change week).
  let dayShift = 0;
  const viewDate = () => { const d = clock(); d.setHours(0,0,0,0); d.setDate(d.getDate() + dayShift); return d; };
  // The full 7-column grid needs real width; below this we always show strips.
  const canGrid = () => (typeof window !== 'undefined' && window.innerWidth >= 700);
  const gridShown = () => expanded && canGrid();
  // On a phone the week is shown as three readable days by default; the strips
  // (whole-week shape) are still one tap away.
  let weekMode = 'days';              // 'days' | 'strips'
  const phoneGrid = () => !canGrid() && weekMode === 'days';
  const weekShown = () => view === 'day' && dayMode === 'week';

  function firstRun(){
    // The "skip setup" default — a light generic starter. Marks onboarded.
    S.events = seedEvents();
    S.habits = seedHabits();
    S.profile.onboarded = true;
  }

  async function load(){
    let remote = null, reachedRemote = false;
    try {
      const r = await store.get();
      remote = r ? r.value : null;
      lastRemoteAt = r ? r.updatedAt : null;
      reachedRemote = true;
    }
    catch(e){                                        // offline, signed out, or a failed read
      reachedRemote = false;
      loadError = [e && e.message, e && e.hint, e && e.code, e && e.details]
        .filter(Boolean).join(' | ') || String(e);
      if (typeof console !== 'undefined') console.error('Athena load failed:', e);
    }
    cloudLoaded = cloud ? reachedRemote : true;
    const localRaw = lsGet(KEY);

    // If this account lives in the cloud and we could not read it, stop. Do not
    // fall back to a blank slate: that used to show setup again and then save a
    // fresh starter week straight over the real data.
    if (cloud && !reachedRemote){
      loadFailed = true;
      if (localRaw){ try { S = Object.assign(blank(), JSON.parse(localRaw)); } catch(_){} }
      return;
    }
    loadFailed = false;
    loadError = '';
    workLocal = false;      // back on the account; the local-only banner can go

    if (remote){
      // Cloud is the source of truth.
      S = Object.assign(blank(), JSON.parse(remote));
      lsSet(KEY, remote);                            // refresh offline cache
    } else if (localRaw){
      // No cloud copy yet — adopt what's on this device...
      S = Object.assign(blank(), JSON.parse(localRaw));
      if (cloud) save();                             // ...and migrate it up to the account
    }
    // else: genuinely a brand-new account, confirmed against the cloud. Leave it
    // empty and not onboarded so setup runs. Nothing is saved until setup ends.
    if (!S.profile) S.profile = blank().profile;
    if (!S.categories || !S.categories.length) S.categories = DEFAULT_CATS.map(c => Object.assign({}, c));
    migrateNoteTags();
    healOrphanNotes();
  }
  let tm = null;
  let savePending = false;
  // Set when the cloud refused a write because another device got there
  // first. Neither copy is thrown away while this is true: the screen says so
  // and the choice is the person's.
  let clash = false;
  function save(force){
    clearTimeout(tm);
    savePending = true;
    // What is queued to be said about this week is part of the week. Its own
    // debounce is longer, and it does nothing at all when nothing moved.
    pushQueueSync(false);
    tm = setTimeout(async () => {
      try {
        await store.set(JSON.stringify(S), force);
        ok = true;
        if (clash){ clash = false; savePending = false; render(); return; }
      }
      catch(e){
        ok = false;
        // A refusal is not a failure to be swallowed. It means this screen
        // and the cloud disagree, and somebody has to say which one wins.
        if (e && e.code === 'stale' && !clash){ clash = true; savePending = false; render(); return; }
      }
      finally { savePending = false; }
    }, 250);
  }

  // ---- keeping devices honest ----------------------------------------------
  // One JSON blob per account means the last writer wins, so a device sitting on
  // stale state could overwrite newer changes made elsewhere. We pull the cloud
  // copy whenever this device comes back to life (and periodically while open),
  // so it's current before you touch anything.
  let syncing = false;
  async function syncFromCloud(force){
    if (!cloud || !session || syncing) return;
    // Every one of these is a reason not to pull behind somebody's back. None
    // of them is a reason to ignore them asking for it: a forced pull is the
    // answer to a question already on screen, and the first version of this
    // kept all three, so pressing the button while the cursor still sat in a
    // text box did nothing at all.
    if (!force){
      if (savePending) return;
      // While a clash is up this device holds work the cloud has not got.
      // Pulling quietly would answer the question for her, in the direction
      // that loses it.
      if (clash) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (userBusy()) return;                     // never yank the UI mid-edit
    }
    syncing = true;
    try {
      const r = await store.get();
      if (r && r.value && r.updatedAt && (force || r.updatedAt !== lastRemoteAt)){
        S = Object.assign(blank(), JSON.parse(r.value));
        lastRemoteAt = r.updatedAt;
        lsSet(KEY, r.value);
        if (!S.profile) S.profile = blank().profile;
        if (!S.categories || !S.categories.length) S.categories = DEFAULT_CATS.map(c => Object.assign({}, c));
        applyTheme();
        render();
      }
    } catch(e){ /* offline — try again next time */ }
    finally { syncing = false; }
  }
  if (typeof window !== 'undefined'){
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncFromCloud(); });
    window.addEventListener('focus', syncFromCloud);
    window.addEventListener('online', syncFromCloud);
    setInterval(syncFromCloud, 60 * 1000);
  }

  // ---- undo -----------------------------------------------------------------
  // Snapshot the whole state before anything destructive; a brief bar offers to
  // put it back. Cheap because the state is one small blob.
  let undoState = null, undoTimer = null;
  function markUndo(label){
    undoState = { label: label, snap: JSON.stringify(S) };
    clearTimeout(undoTimer);
    undoTimer = setTimeout(() => { undoState = null; render(); }, 7000);
  }
  function doUndo(){
    if (!undoState) return;
    S = Object.assign(blank(), JSON.parse(undoState.snap));
    const back = undoState.back;
    undoState = null; clearTimeout(undoTimer);
    // Setup claims `ob` the first time it draws, and holds it. Undoing back
    // to a week that plainly does not need setting up has to let that go, or
    // the data comes back behind a welcome screen that will not leave.
    if (ob && !ob.rerun && S.profile && S.profile.onboarded) ob = null;
    save(); if (back) goRoom(back); else render();
  }

  /* ---------- theme ----------
     'dark' | 'light' | 'system'. We resolve the choice here and stamp the
     result on <html>, so the CSS only needs one light block. */
  let lightNow = false;               // set whenever the theme resolves; see tint()
  const prefersLight = () => (typeof window !== 'undefined' && window.matchMedia)
    ? window.matchMedia('(prefers-color-scheme: light)').matches : false;
  function themeChoice(){ return (S.profile && S.profile.theme) || 'dark'; }
  function applyTheme(){
    const choice = themeChoice();
    const resolved = choice === 'system' ? (prefersLight() ? 'light' : 'dark') : choice;
    lightNow = (resolved === 'light');
    try {
      document.documentElement.setAttribute('data-theme', resolved);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', resolved === 'light' ? '#FCFAF7' : '#2C2932');
      lsSet('athena:theme', choice);   // so the next boot paints correctly straight away
    } catch(_){}
  }
  // Paint the remembered theme before any data loads, to avoid a flash of the wrong one.
  try {
    const cached = lsGet('athena:theme');
    if (cached){
      const r = cached === 'system' ? (prefersLight() ? 'light' : 'dark') : cached;
      lightNow = (r === 'light');
      document.documentElement.setAttribute('data-theme', r);
    }
  } catch(_){}
  if (typeof window !== 'undefined' && window.matchMedia){
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onScheme = () => { if (themeChoice() === 'system') applyTheme(); };
    if (mq.addEventListener) mq.addEventListener('change', onScheme);
    else if (mq.addListener) mq.addListener(onScheme);
  }

  /* ---------- categories ----------
     Category colours are your data, not the theme's, so we can't just swap the
     palette. Instead the stored colour is adjusted on the fly in light mode:
     the same hue, settled to a level that reads on pale stone without going
     dark and heavy. Works for custom colours too, and never touches the data. */
  const shadeCache = {};
  function deepen(hex){
    const m = /^#?([0-9a-fA-F]{6})$/.exec(hex || '');
    if (!m) return hex;
    if (shadeCache[hex]) return shadeCache[hex];
    const n = parseInt(m[1], 16);
    const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    let h = 0, s = 0;
    if (d){
      s = d / (1 - Math.abs(2 * l - 1));
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60; if (h < 0) h += 360;
    }
    // Soft: the pastels are nudged, not shoved. Enough to read on stone paper,
    // not so far that a week of blocks looks like a bar chart drawn in navy.
    const L = 0.58, S = Math.min(0.44, Math.max(0.30, s * 1.6));
    const c = (1 - Math.abs(2 * L - 1)) * S;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const mm = L - c / 2;
    let rr, gg, bb;
    if (h < 60){ rr = c; gg = x; bb = 0; }
    else if (h < 120){ rr = x; gg = c; bb = 0; }
    else if (h < 180){ rr = 0; gg = c; bb = x; }
    else if (h < 240){ rr = 0; gg = x; bb = c; }
    else if (h < 300){ rr = x; gg = 0; bb = c; }
    else { rr = c; gg = 0; bb = x; }
    const to = v => Math.round((v + mm) * 255).toString(16).padStart(2, '0');
    return (shadeCache[hex] = '#' + to(rr) + to(gg) + to(bb));
  }
  const tint = hex => lightNow ? deepen(hex) : hex;

  const catOf = id => S.categories.find(c => c.id === id) || S.categories[0] || DEFAULT_CATS[0];
  const catColor = id => tint(catOf(id).color);

  /* ==========================================================================
     Guided first-run setup — a brand-new account (not onboarded, no events)
     gets a short, warm flow that builds a starter week from a few answers.
     ========================================================================== */
  let ob = null;   // onboarding state, or null
  // Only offer setup when we have actually confirmed with the cloud that this
  // account is empty. Otherwise a failed read looks identical to a new user.
  const needsOnboarding = () =>
    cloudLoaded && !loadFailed && !(S.profile && S.profile.onboarded) && !((S.events || []).length);

  const OB_CATS = [
    { id:'work',     label:'Work',     color:'#8DA9C4' },
    { id:'study',    label:'Study',    color:'#B0A8CE' },
    { id:'family',   label:'Family',   color:'#C4A8CE' },
    { id:'health',   label:'Health',   color:'#9CC0A9' },
    { id:'home',     label:'Home',     color:'#C4B79A' },
    { id:'admin',    label:'Life admin', color:'#93B0B5' },
    { id:'creative', label:'Creative', color:'#D0A8B0' }
  ];

  // Starting guesses, so nobody faces seven empty boxes. Deliberately modest:
  // too low is a nudge to raise it, too high is a week you resent on sight.
  const OB_PLAN = {
    work:  { hours: 20, days: 5 },  study:    { hours: 10, days: 5 },
    family:{ hours: 10, days: 7 },  health:   { hours:  4, days: 4 },
    home:  { hours:  5, days: 7 },  admin:    { hours:  2, days: 2 },
    creative:{ hours: 4, days: 2 }
  };
  const obPlanDefault = id => Object.assign({ hours: 4, days: 3 }, OB_PLAN[id]);

  // Which weekdays a "3 days a week" answer should mean. Spelled out rather
  // than computed, because an even spread by arithmetic gives you Saturday when
  // you plainly meant Thursday. 0 is Sunday.
  const OB_DAYS = {
    1: [3], 2: [2,4], 3: [1,3,5], 4: [1,2,4,5],
    5: [1,2,3,4,5], 6: [1,2,3,4,5,6], 7: [0,1,2,3,4,5,6]
  };

  // What a category already occupies in a normal week, used to prefill the
  // numbers on a rerun and to work out what is actually missing.
  function obWeeklyMins(catId){
    return (S.events || []).reduce((sum, e) => {
      if (e.cat !== catId || !e.rrule || !e.rrule.weekdays || !e.rrule.weekdays.length) return sum;
      const len = mins(e.end) - mins(e.start);
      if (len <= 0) return sum;
      return sum + (len * e.rrule.weekdays.length) / (e.rrule.interval || 1);
    }, 0);
  }
  function obWeeklyDays(catId){
    const seen = {};
    (S.events || []).forEach(e => {
      if (e.cat === catId && e.rrule && e.rrule.weekdays) e.rrule.weekdays.forEach(d => { seen[d] = 1; });
    });
    return Object.keys(seen).length;
  }

  function obSync(){
    if (!ob) return;
    const g = id => document.getElementById(id);
    if (g('ob_name'))  ob.name  = g('ob_name').value;
    if (g('ob_start')) ob.start = g('ob_start').value || ob.start;
    if (g('ob_end'))   ob.end   = g('ob_end').value || ob.end;
    if (g('ob_newcat')) ob.newcat = g('ob_newcat').value;
    ob.cats.forEach(id => {
      const hh = g('obp_h_' + id), dd = g('obp_d_' + id);
      if (!ob.plan[id]) ob.plan[id] = obPlanDefault(id);
      if (hh) ob.plan[id].hours = Math.max(0, Math.min(80, parseFloat(hh.value) || 0));
      if (dd) ob.plan[id].days  = Math.max(1, Math.min(7, parseInt(dd.value, 10) || 1));
    });
  }

  /* ---- turning hours a week into actual blocks in actual days ----
     The answers are a budget, not a timetable. This turns them into one, by
     walking each weekday and dropping each category into the earliest gap that
     will hold it. Existing blocks are obstacles, never overwritten, so the same
     code serves a first run and a rerun years later. Lunch is treated as a wall
     so nothing is scheduled straight through the middle of the day. */
  const OB_LUNCH = [12 * 60 + 30, 13 * 60];

  function obBusy(weekday){
    const busy = (S.events || [])
      .filter(e => e.rrule && e.rrule.weekdays && e.rrule.weekdays.indexOf(weekday) !== -1)
      .map(e => [mins(e.start), mins(e.end)])
      .filter(x => x[1] > x[0]);
    busy.push(OB_LUNCH.slice());
    return busy.sort((a, b) => a[0] - b[0]);
  }
  // Earliest point in [from,to] with `len` minutes free. Null if there is none.
  function obFirstFit(busy, from, to, len){
    let t = from;
    for (let i = 0; i < busy.length; i++){
      const a = busy[i][0], b = busy[i][1];
      if (b <= t) continue;
      if (a - t >= len) return t;
      if (b > t) t = b;
    }
    return (to - t >= len) ? t : null;
  }

  // The changes setup wants to make, as a list a person can read and veto.
  function obPlanChanges(startT, endT){
    const dayStart = mins(startT), dayEnd = mins(endT);
    const changes = [];
    const busy = {};
    for (let d = 0; d < 7; d++) busy[d] = obBusy(d);

    // Biggest commitments first: the big rocks go in before the sand, or they
    // never fit at all.
    const wants = ob.cats
      .map(id => ({ id: id, hours: (ob.plan[id] || obPlanDefault(id)).hours, days: (ob.plan[id] || obPlanDefault(id)).days }))
      .sort((a, b) => b.hours - a.hours);

    wants.forEach(w => {
      const cat = S.categories.find(c => c.id === w.id);
      const label = cat ? cat.label : w.id;
      const have = obWeeklyMins(w.id);
      const want = Math.round(w.hours * 60);

      if (want >= have + 15){
        let short = want - have;
        const days = OB_DAYS[Math.max(1, Math.min(7, Math.round(w.days)))];
        // Round the per-day slice to a quarter hour so the week reads tidily.
        const per = Math.max(15, Math.round((short / days.length) / 15) * 15);
        days.forEach(d => {
          if (short < 15) return;
          const len = Math.min(per, short);
          const at = obFirstFit(busy[d], dayStart, dayEnd, len);
          if (at === null) return;            // that day is full; try the rest
          changes.push({ kind:'add', cat:w.id, label:label, weekday:d, start:fmtM(at), end:fmtM(at + len), mins:len });
          busy[d].push([at, at + len]);
          busy[d].sort((a, b) => a[0] - b[0]);
          short -= len;
        });
      } else if (want <= have - 15){
        // Asking for less than is already there. Shorten the blocks rather than
        // delete them: the shape of the week is the part someone arranged and
        // cares about, and "you wanted less Health" is a thin reason to take
        // Tuesday evening away entirely. Only drop one when no sensible length
        // is left, which is also what asking for zero means.
        const ratio = want / have;
        (S.events || [])
          .filter(e => e.cat === w.id && e.rrule && e.rrule.weekdays && e.rrule.weekdays.length)
          .forEach(e => {
            const len = mins(e.end) - mins(e.start);
            if (len <= 0) return;
            const cut = Math.round((len * ratio) / 5) * 5;      // to the nearest five minutes
            const base = { cat:w.id, label:label, id:e.id, title:e.title,
                           start:e.start, end:e.end, days:e.rrule.weekdays.slice() };
            if (cut < 15) changes.push(Object.assign({ kind:'drop', mins:len }, base));
            else if (cut < len) changes.push(Object.assign({ kind:'trim', mins:len - cut, newEnd:fmtM(mins(e.start) + cut) }, base));
          });
      }
    });
    return changes;
  }

  function obApplyChanges(changes){
    const from = weekKey(clock());
    const byDay = {};
    changes.forEach((c, i) => {
      if (ob.skip[i] || c.kind !== 'add') return;
      // Blocks for the same category at the same time collapse into one
      // repeating block rather than seven identical singles.
      const key = c.cat + '|' + c.start + '|' + c.end;
      (byDay[key] = byDay[key] || { c: c, days: [] }).days.push(c.weekday);
    });
    Object.keys(byDay).forEach(k => {
      const g = byDay[k];
      S.events.push({
        id: 'ev_' + uid8(), title: g.c.label, cat: g.c.cat, note: '', allDay: false,
        start: g.c.start, end: g.c.end, date: null, ex: {}, skip: [],
        rrule: { freq:'weekly', interval:1, weekdays:g.days.sort((a,b)=>a-b), monthday:1, from:from, until:null }
      });
    });
    changes.forEach((c, i) => {
      if (ob.skip[i] || c.kind !== 'trim') return;
      const e = S.events.find(x => x.id === c.id);
      if (e) e.end = c.newEnd;
    });
    const drops = {};
    changes.forEach((c, i) => { if (!ob.skip[i] && c.kind === 'drop') drops[c.id] = 1; });
    if (Object.keys(drops).length) S.events = S.events.filter(e => !drops[e.id]);
  }

  // Two small habits, so the Habits tab is not an empty room on day one. Only
  // for a first run, and only if there is somewhere sensible to file them.
  function obSeedHabits(){
    if (ob && ob.rerun) return;
    if ((S.habits || []).length) return;
    const health = S.categories.find(c => /health|fitness/i.test(c.label));
    if (!health) return;
    S.habits = [
      { id:'hb_'+uid8(), label:'Move your body', cat:health.id, target:1 },
      { id:'hb_'+uid8(), label:'Water',          cat:health.id, target:4 }
    ];
  }

  // Categories offered on a rerun: the ones you already have, plus any of the
  // suggestions you have not taken up. Yours come first and start selected.
  function obChips(){
    const list = ob.rerun
      ? S.categories.map(c => ({ id:c.id, label:c.label, color:c.color, mine:true }))
      : [];
    OB_CATS.forEach(c => {
      if (!list.some(x => x.label.toLowerCase() === c.label.toLowerCase())) list.push({ id:c.id, label:c.label, color:c.color });
    });
    (ob.custom || []).forEach(c => {
      if (!list.some(x => x.label.toLowerCase() === c.label.toLowerCase())) list.push(c);
    });
    return list;
  }

  // Nobody's life fits seven suggestions. Colours are handed out from a palette,
  // skipping anything already on screen, so two categories are never the same.
  const OB_PALETTE = ['#A8BFD0','#B7A9CF','#CBA9C6','#9FC3AC','#C9BC9E','#98B4B8','#D3ABB3','#BFB0A0','#A9C2C9','#C7A8A8'];
  function obAddCustom(){
    obSync();
    const raw = (ob.newcat || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    ob.newcat = '';
    if (!raw) { render(); return; }
    const taken = obChips();
    if (taken.some(c => c.label.toLowerCase() === raw.toLowerCase())){
      // Already there under that name; just make sure it is ticked.
      const hit = taken.find(c => c.label.toLowerCase() === raw.toLowerCase());
      if (hit && ob.cats.indexOf(hit.id) === -1) ob.cats.push(hit.id);
      render(); return;
    }
    const used = taken.map(c => (c.color || '').toLowerCase());
    const color = OB_PALETTE.find(c => used.indexOf(c.toLowerCase()) === -1) || OB_PALETTE[taken.length % OB_PALETTE.length];
    const cat = { id: 'c_' + uid8(), label: raw, color: color };
    (ob.custom = ob.custom || []).push(cat);
    ob.cats.push(cat.id);
    ob.plan[cat.id] = obPlanDefault(cat.id);
    render();
  }

  // Settle the name and categories, which both runs share. On a rerun this only
  // ever adds a category: removing one would orphan the blocks and tasks
  // already filed under it, and nobody expects a setup wizard to do that.
  function obCommitProfile(){
    S.profile.name = (ob.name || '').trim().slice(0, 40);
    if (ob.rerun){
      ob.cats.forEach(id => {
        if (S.categories.some(c => c.id === id)) return;
        const src = obChips().find(c => c.id === id);
        if (src) S.categories.push({ id:src.id, label:src.label, color:src.color });
      });
    } else {
      const all = obChips();
      const chosen = ob.cats.length ? ob.cats : ['personal'];
      let cats = chosen.map(id => all.find(c => c.id === id)).filter(Boolean)
                       .map(c => ({ id:c.id, label:c.label, color:c.color }));
      if (!cats.length) cats = DEFAULT_CATS.map(c => Object.assign({}, c));
      S.categories = cats;
    }
  }

  /* Setup has always asked when the day starts and ends, and has always used
     the answer to place the starter blocks. It is the same question Settings
     asks, so it sets the same thing and the grid arrives already drawn to the
     hours just given. It is committed here rather than alongside the
     categories, because the categories have to exist before a rerun can work
     out its diff, and the window does not: holding it back is what lets a
     rerun be cancelled without having changed anything. */
  function obCommitWindow(){
    const s = mins(ob.start || '07:00'), e = mins(ob.end || '21:00');
    if (e > s && e - s >= DAY_MIN){ S.profile.dayStart = ob.start; S.profile.dayEnd = ob.end; }
  }

  function obFinish(){
    obSync();
    obCommitProfile();
    obCommitWindow();
    ob.skip = {};
    obApplyChanges(obPlanChanges(ob.start || '07:00', ob.end || '21:00'));
    obSeedHabits();
    S.profile.onboarded = true;
    ob = null; view = 'home';
    save(); render();
  }

  // A rerun changes an existing week, so it shows its working first and only
  // touches anything once it has been agreed to.
  function obReview(){
    obSync();
    obCommitProfile();               // categories must exist before we schedule
    ob.changes = obPlanChanges(ob.start || '07:00', ob.end || '21:00');
    ob.skip = {};
    ob.step = 5;
    save(); render();
  }

  function obApply(){
    markUndo('Setup changes applied');   // takes the old window with it
    obCommitWindow();
    obApplyChanges(ob.changes || []);
    S.profile.onboarded = true;
    ob = null; view = 'blocks';        // land where they can adjust
    save(); render();
  }

  function obStartRerun(){
    const win = savedWindow();
    const plan = {};
    S.categories.forEach(c => {
      const m = obWeeklyMins(c.id), d = obWeeklyDays(c.id);
      plan[c.id] = m > 0 ? { hours: Math.round(m / 60 * 2) / 2, days: d || 1 } : obPlanDefault(c.id);
    });
    ob = {
      step: 0, rerun: true, name: (S.profile && S.profile.name) || '',
      cats: S.categories.map(c => c.id), plan: plan, custom: [], newcat: '',
      start: win[0], end: win[1], changes: [], skip: {}
    };
    settingsOpen = false;
    render();
  }

  function obSkip(){
    obSync();
    S.profile.name = (ob && ob.name ? ob.name : '').trim().slice(0, 40);
    S.categories = DEFAULT_CATS.map(c => Object.assign({}, c));
    firstRun();                 // generic starter, marks onboarded
    ob = null; view = 'home';
    save(); render();
  }

  const DAY3 = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

  /* The three ideas Athena is built on, credited, in one place. The setup
     screen and the Settings panel both read from here. */
  const BELIEFS = [
    ['The jar', 'Stephen Covey',
      'Big rocks first, or the sand fills the jar and they never fit. Three things ' +
      'a day, chosen in the morning while you are still calm.', 'rocks'],
    ['Atomic Habits', 'James Clear',
      'Never miss twice. Go for the floor on a bad day. Every action is a vote for ' +
      'who you are becoming. Systems, not intentions.', 'habits'],
    ['The Pomodoro technique', 'Francesco Cirillo',
      'A short fixed commitment is far easier to start than an open ended one, and ' +
      'starting is the hard part.', 'pomo']
  ];
  const BELIEF_THREAD = 'All three are the same move: decide in advance, so the ' +
    'moment does not get to decide for you.';

  /* The order the screens come in, named by step id, so one can be slotted in
     without renumbering every branch that names a step. A rerun has read the
     ideas already and ends on its own review instead. */
  const OB_ORDER = [0, 6, 1, 2, 3, 4];
  const obOrder = () => (ob && ob.rerun) ? OB_ORDER.filter(s => s !== 6) : OB_ORDER;
  function obStepBy(from, by){
    const o = obOrder(), i = o.indexOf(from);
    if (i === -1) return from;
    return o[Math.max(0, Math.min(o.length - 1, i + by))];
  }

  function onboardingHTML(){
    if (!ob) ob = { step:0, rerun:false, name:(S.profile && S.profile.name) || '', cats:[], plan:{},
                    custom:[], newcat:'', start:'07:00', end:'21:00', changes:[], skip:{} };
    let h = '<div class="ob"><div class="ob-mark">' + MOON + '</div>';
    if (ob.step === 0){
      h += '<h1>'+(ob.rerun ? 'Let\'s reshape your week' : 'Welcome to Athena')+'</h1>';
      h += '<p class="ob-sub">'+(ob.rerun
        ? 'The same few questions, filled in with what you have now. Change whatever you like. Nothing moves until you say so at the end.'
        : 'A calm place to plan your days. A couple of quick questions and it\'s yours.')+'</p>';
      h += '<label class="fld"><span>What should we call you?</span><input id="ob_name" type="text" autocomplete="given-name" placeholder="Your name" value="'+esc(ob.name)+'"></label>';
      h += '<div class="ob-actions"><span style="flex:1"></span><button class="go" data-obnext>Next</button></div>';
      h += ob.rerun ? '<button class="linkish ob-skip" data-obcancel>Cancel</button>'
                    : '<button class="linkish ob-skip" data-obskip>Skip, just set me up</button>';
    } else if (ob.step === 6){
      // Before the questions, because what Athena is asking for only makes
      // sense once you know why it is asking.
      h += '<h1>What Athena believes</h1>';
      h += '<p class="ob-sub">Three ideas, from three people. None of it is ours and ' +
        'all of it is credited, because a nudge is easier to take when you know where ' +
        'it came from.</p>';
      h += '<div class="ob-beliefs">' + BELIEFS.map(b =>
        '<div class="belief"><b>' + esc(b[0]) + '</b><em>' + esc(b[1]) + '</em>' +
        '<p>' + esc(b[2]) + '</p></div>').join('') + '</div>';
      h += '<div class="ob-callout"><b>The thread</b><span>' + esc(BELIEF_THREAD) +
        ' Which is why Athena asks rather than quietly moving things for you. It is not ' +
        'trying to remember your life. It is trying to hold you to what you decided when ' +
        'you were thinking clearly.</span></div>';
      h += '<div class="ob-actions"><button class="ghost" data-obback>Back</button>' +
        '<span style="flex:1"></span><button class="go" data-obnext>Makes sense</button></div>';
      h += '<p class="ob-foot">All of this is in Settings under <b>What Athena ' +
        'believes</b> whenever you want it again.</p>';
    } else if (ob.step === 1){
      h += '<h1>What are your days about?</h1>';
      h += '<p class="ob-sub">'+(ob.rerun
        ? 'Yours are already ticked. Add anything new below, or untick one to leave it out of this round. Nothing gets deleted.'
        : 'Pick a few, and add any of your own below. These become your colour-coded categories, and each one gets a block in your week. Rename, recolour or change them anytime.')+'</p>';
      h += '<div class="ob-chips">' + obChips().map(c =>
        '<button class="ob-chip'+(ob.cats.indexOf(c.id) !== -1 ? ' on' : '')+'" data-obcat="'+c.id+'">'+
        '<span class="cd" style="background:'+tint(c.color)+'"></span>'+esc(c.label)+'</button>').join('') + '</div>';
      h += '<div class="ob-newcat">'+
        '<input id="ob_newcat" type="text" maxlength="24" autocomplete="off" placeholder="Something of your own" value="'+esc(ob.newcat || '')+'">'+
        '<button class="ghost" data-obaddcat>Add</button></div>';
      h += '<div class="ob-actions"><button class="ghost" data-obback>Back</button><span style="flex:1"></span><button class="go" data-obnext>Next</button></div>';
    } else if (ob.step === 2){
      h += '<h1>Your rhythm</h1>';
      h += '<p class="ob-sub">Roughly when does your day start and wind down? We\'ll sketch a light week you can reshape, or fill it with your AI later.</p>';
      h += '<div class="fld two"><label><span>Day starts</span><input id="ob_start" type="time" value="'+ob.start+'"></label>'+
        '<label><span>Wind down</span><input id="ob_end" type="time" value="'+ob.end+'"></label></div>';
      h += '<div class="ob-actions"><button class="ghost" data-obback>Back</button><span style="flex:1"></span><button class="go" data-obnext>Next</button></div>';
    } else if (ob.step === 3){
      // The budget. Hours a week is how people actually think about their time;
      // days is what turns that into a shape rather than one enormous Monday.
      const chips = obChips();
      h += '<h1>How much time do your days need?</h1>';
      h += '<p class="ob-sub">Roughly is plenty. Athena turns these into blocks and finds room for them between '+
        clockOf(ob.start)+' and '+clockOf(ob.end)+'. You can move anything afterwards.</p>';
      if (!ob.cats.length){
        h += '<p class="ob-sub">Go back a step and pick at least one category.</p>';
      } else {
        h += '<div class="obplan">' + ob.cats.map(id => {
          const c = chips.find(x => x.id === id) || { label:id, color:'#9CC0A9' };
          const p = ob.plan[id] || (ob.plan[id] = obPlanDefault(id));
          return '<div class="obplan-row">'+
            '<span class="obplan-name"><span class="cd" style="background:'+tint(c.color)+'"></span>'+esc(c.label)+'</span>'+
            '<span class="obplan-nums">'+
              '<label><input id="obp_h_'+id+'" type="number" inputmode="decimal" min="0" max="80" step="0.5" value="'+p.hours+'"><span>hrs a week</span></label>'+
              '<label><input id="obp_d_'+id+'" type="number" inputmode="numeric" min="1" max="7" step="1" value="'+p.days+'"><span>days</span></label>'+
            '</span></div>';
        }).join('') + '</div>';
        const tot = ob.cats.reduce((s, id) => s + ((ob.plan[id] || {}).hours || 0), 0);
        h += '<p class="obplan-tot">'+dur(Math.round(tot * 60))+' a week in all, about '+dur(Math.round(tot * 60 / 7))+' a day.</p>';
      }
      h += '<div class="ob-actions"><button class="ghost" data-obback>Back</button><span style="flex:1"></span><button class="go" data-obnext>Next</button></div>';
      if (ob.rerun) h += '<button class="linkish ob-skip" data-obcancel>Cancel</button>';
    } else if (ob.step === 5){
      // Rerun only: show the working before touching a week someone lives in.
      const ch = ob.changes || [];
      h += '<h1>Here is what I would change</h1>';
      if (!ch.length){
        const p = S.profile || {};
        const hoursMoved = ob.start !== (p.dayStart || ob.start) || ob.end !== (p.dayEnd || ob.end);
        h += '<p class="ob-sub">' + (hoursMoved
          ? 'No block needs moving. Your hours will change to ' + clockOf(ob.start) + ' to ' + clockOf(ob.end) + '.'
          : 'Nothing needs moving. Your week already matches what you asked for.') + '</p>';
        h += '<div class="ob-actions"><button class="ghost" data-obback>Back</button><span style="flex:1"></span><button class="go" data-obdone>Done</button></div>';
      } else {
        h += '<p class="ob-sub">Untick anything you would rather leave alone. Nothing changes until you tap Apply, and Undo will still be there afterwards.</p>';
        h += '<div class="obdiff">';
        ch.forEach((c, i) => {
          const on = !ob.skip[i];
          const cat = S.categories.find(x => x.id === c.cat);
          const col = tint(cat ? cat.color : '#9CC0A9');
          const verb = c.kind === 'add' ? 'Add' : c.kind === 'trim' ? 'Shorten' : 'Remove';
          const detail = c.kind === 'add'
            ? DAY3[c.weekday]+', '+clockOf(c.start)+' to '+clockOf(c.end)
            : c.kind === 'trim'
              ? clockOf(c.start)+' to '+clockOf(c.end)+' becomes '+clockOf(c.start)+' to '+clockOf(c.newEnd)+', on '+c.days.map(d => DAY3[d]).join(', ')
              : esc(c.title || c.label)+', '+clockOf(c.start)+' to '+clockOf(c.end)+' on '+c.days.map(d => DAY3[d]).join(', ');
          h += '<button class="obdiff-row'+(on ? ' on' : '')+'" data-obtoggle="'+i+'">'+
            '<span class="obdiff-box">'+(on ? TICK : '')+'</span>'+
            '<span class="cd" style="background:'+col+'"></span>'+
            '<span class="obdiff-txt"><b>'+verb+' '+esc(c.label)+'</b>'+
            '<span>'+detail+'</span></span></button>';
        });
        h += '</div>';
        const kept = ch.filter((c, i) => !ob.skip[i]);
        h += '<p class="obplan-tot">'+kept.length+' of '+ch.length+' selected: '+
          kept.filter(c => c.kind==='add').length+' to add, '+
          kept.filter(c => c.kind==='trim').length+' to shorten, '+
          kept.filter(c => c.kind==='drop').length+' to remove.</p>';
        h += '<div class="ob-actions"><button class="ghost" data-obback>Back</button><span style="flex:1"></span><button class="go" data-obapply>Apply</button></div>';
        h += '<button class="linkish ob-skip" data-obcancel>Cancel, change nothing</button>';
      }
    } else {
      const cc = S.categories.map(c => tint(c.color));
      const dot = i => '<b style="background:'+(cc[i % (cc.length || 1)] || '#9CC0A9')+'"></b>';
      h += '<h1>How Athena works</h1>';
      h += '<p class="ob-sub">Four pieces, and they fit together so you mostly don\'t have to think about them.</p>';
      h += '<ul class="ob-explain">'+
        '<li>'+dot(0)+'<span><b>Blocks</b> are the shape of your day. Repeating or one-off, they hold your time.</span></li>'+
        '<li>'+dot(1)+'<span><b>Tasks</b> are things to finish. Give one a category and it turns up inside the block that shares it, so you do it while you\'re already in that headspace.</span></li>'+
        '<li>'+dot(2)+'<span><b>Habits</b> are the small daily things you want a streak on.</span></li>'+
        '<li>'+dot(0)+'<span><b>Goals</b> are something bigger with a date, broken into steps that land in your week.</span></li>'+
        '</ul>';
      h += '<div class="ob-callout"><b>The quick way in</b>'+
        '<span>Got a head full of things? Tap <i>Ask your AI</i>, paste in a brain dump, and Athena sorts it into tasks, gives each a category and a priority, then drops them into the blocks where they belong. You approve everything before it lands.</span></div>';
      h += '<div class="ob-actions"><button class="ghost" data-obback>Back</button>' +
        '<span style="flex:1"></span><button class="go" data-obfinish>Build my week</button></div>';
      h += '<button class="linkish ob-skip" data-tour>Show me how it works first</button>';
    }
    h += '</div>';
    return h;
  }

  /* ==========================================================================
     Recurrence engine — the heart of the calendar.
     occursOn(event, dateObj) → does this event happen on that day?
     eventsOnDate(dateObj)    → resolved, sorted blocks for that day.
     ========================================================================== */
  function occursOn(evt, D){
    const dk = dayKey(D);
    if (evt.skip && evt.skip.indexOf(dk) !== -1) return false;
    const r = evt.rrule;
    if (!r) return evt.date === dk;                 // one-off
    if (dk < r.from) return false;
    if (r.until && dk > r.until) return false;
    if (r.freq === 'daily'){
      return daysBetween(r.from, dk) % (r.interval || 1) === 0;
    }
    if (r.freq === 'weekly'){
      if (!r.weekdays || r.weekdays.indexOf(D.getDay()) === -1) return false;
      const wa = weekKey(parseDay(r.from)), wb = weekKey(D);
      const weeks = Math.round(daysBetween(wa, wb) / 7);
      return weeks % (r.interval || 1) === 0;
    }
    if (r.freq === 'monthly'){
      const anchor = parseDay(r.from);
      const target = r.monthday || anchor.getDate();
      // clamp target to the month's length
      const last = new Date(D.getFullYear(), D.getMonth()+1, 0).getDate();
      if (D.getDate() !== Math.min(target, last)) return false;
      const months = (D.getFullYear()-anchor.getFullYear())*12 + (D.getMonth()-anchor.getMonth());
      return months >= 0 && months % (r.interval || 1) === 0;
    }
    return false;
  }

  function eventsOnDate(D){
    const dk = dayKey(D);
    const out = [];
    (S.events || []).forEach(evt => {
      if (!occursOn(evt, D)) return;
      const o = (evt.ex && evt.ex[dk]) || {};
      out.push({
        id: evt.id,
        uid: evt.id + '@' + dk,
        t: o.title != null ? o.title : evt.title,
        n: o.note  != null ? o.note  : evt.note,
        c: o.cat   != null ? o.cat   : evt.cat,
        sub: o.cat != null && o.cat !== evt.cat ? o.sub || null : evt.sub || null,
        allDay: evt.allDay,
        s: o.start != null ? o.start : evt.start,
        e: o.end   != null ? o.end   : evt.end
      });
    });
    out.sort((a,b) => (a.allDay?-1:0)-(b.allDay?-1:0) || mins(a.s||'00:00') - mins(b.s||'00:00'));
    return out;
  }
  const findEvent = id => (S.events || []).find(e => e.id === id);

  // Weekly goal steps that carry a day/time show up on the calendar as blocks,
  // marked as "toward" their goal and tied to that week's completion.
  function stepBlocksOnDate(D){
    const wd = D.getDay(), dk = dayKey(D), out = [];
    (S.goals || []).forEach(g => (g.steps || []).forEach(st => {
      if (st.freq !== 'weekly' || st.time == null) return;   // only scheduled weekly steps
      const day = (st.day == null) ? 1 : st.day;
      if (day !== wd) return;
      const s = st.time || '17:00';
      out.push({
        id: st.id, uid: 'step:' + st.id + '@' + dk,
        t: st.label, n: 'Toward ' + g.title, c: g.cat, allDay: false,
        s: s, e: fmtM(mins(s) + 30), step: { gid: g.id, sid: st.id }
      });
    }));
    return out;
  }
  /* ---- tasks that have been given a time ----
     Most tasks have no time: they are filed by category and turn up inside
     whichever block shares it. Some are appointments, though. Once a task has a
     time it stops being something to fit in and becomes something that happens,
     so it takes its own place on the rail and leaves the block lists alone. */
  // A time only means anything on a particular day. Set one with no date and no
  // repeat and it would belong to no day at all, so pin it to today rather than
  // silently dropping what someone just typed. A time also settles the question
  // the date was asking: this happens then, so "by" no longer applies.
  function normaliseAt(value, tk){
    const at = /^\d{1,2}:\d{2}$/.test(value || '') ? value : null;
    if (!at) return null;
    if (!tk.due && !tk.repeat) tk.due = dayKey(clock());
    tk.dateType = 'on';
    return at;
  }

  /* ---- snoozing ----
     tk.snooze is the day it comes back and tk.napFrom the day it went. In
     between it is nowhere: not in a block, a list, a count or a nudge. Both
     are kept afterwards, so a daily task that was put away for a week does not
     come back having missed seven days it was never asked for. */
  const asleep = (tk, d) => {
    const dk = dayKey(d);
    return !!tk.snooze && dk < tk.snooze && dk >= (tk.napFrom || '');
  };
  // The one thing a snooze may never do is sleep through a closing time.
  const napCap = (tk, today) => tk.hard && hardOK(tk) && tk.due >= today ? tk.due : '';
  const napDay = k => SD[parseDay(k).getDay()] + ' ' + goalDate(k);
  function napTo(n, unit){
    const d = clock(); d.setHours(0, 0, 0, 0);
    if (unit === 'm'){
      const day = d.getDate();
      d.setDate(1); d.setMonth(d.getMonth() + n);
      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    } else d.setDate(d.getDate() + n * (unit === 'w' ? 7 : 1));
    return dayKey(d);
  }
  function napPut(tk, until, move){
    const now = clock(), today = dayKey(now), hard = tk.hard && hardOK(tk);
    if (!asleep(tk, now)) tk.napFrom = today;
    tk.snooze = until;
    if (tk.pin && tk.pin.d < until) tk.pin = null;
    // A day it was to be done on moves with it. A day it is due by is somebody
    // else's deadline, and moves only when asked.
    if (!tk.repeat && !hard && tk.due && tk.due < until && (tk.dateType === 'on' || move)) tk.due = until;
  }
  function napWake(tk){
    if (tk.repeat) tk.snooze = dayKey(clock());
    else { delete tk.snooze; delete tk.napFrom; }
  }
  function taskAtOn(tk, D){
    if (!tk.at) return false;
    const dk = dayKey(D);
    if (asleep(tk, D)) return false;
    if (!tk.repeat) return tk.due === dk;
    // A date on a repeating task is the earliest it applies from, and nothing
    // more. It used to also decide which days, which is what broke this.
    if (tk.due && dk < tk.due) return false;
    // The off week of a fortnight is nobody's day.
    if (!fortnightOn(tk, D)) return false;
    // Named days win whenever they are there. Weekdays means those five,
    // whatever date happens to be attached to the task.
    const days = repDays(tk);
    if (days) return days.indexOf(D.getDay()) !== -1;
    const md = repMonthday(tk);
    if (md) return D.getDate() === monthDayOn(md, D);
    const f = tk.repeat.freq;
    if (f === 'daily') return true;
    // Weekly or monthly that named nothing has only the date to go on, and
    // without one there is no answer to give.
    if (!tk.due) return false;
    const due = parseDay(tk.due);
    if (f === 'weekly') return D.getDay() === due.getDay();
    return D.getDate() === due.getDate();
  }
  function taskBlocksOnDate(D){
    const dk = dayKey(D), out = [];
    (S.tasks || []).forEach(tk => {
      if (!taskAtOn(tk, D)) return;
      out.push({
        id: tk.id, uid: 'task:' + tk.id + '@' + dk,
        t: tk.title, n: tk.note || '', c: tk.cat, allDay: false,
        s: tk.at, e: fmtM(Math.min(24 * 60 - 1, mins(tk.at) + (tk.mins || 30))),
        task: tk
      });
    });
    return out;
  }

  // Everything that appears on a given day: real events, scheduled goal steps,
  // and tasks with a time of their own.
  function blocksForDate(D){
    const all = eventsOnDate(D).concat(stepBlocksOnDate(D)).concat(taskBlocksOnDate(D)).concat(routineBlocksOnDate(D));
    all.sort((a,b) => (a.allDay?-1:0)-(b.allDay?-1:0) || mins(a.s||'00:00') - mins(b.s||'00:00'));
    return all;
  }

  /* ---------- completions (per-date tick-offs) ---------- */
  function compVal(id, dk){ const m = S.completions[dk]; return m ? m[id] : undefined; }
  function isDone(id, dk, target){
    const v = compVal(id, dk);
    return target && target > 1 ? (v || 0) >= target : !!v;
  }
  function toggleDone(id, dk){
    const m = S.completions[dk] || (S.completions[dk] = {});
    if (m[id]) delete m[id]; else m[id] = true;
    if (!Object.keys(m).length) delete S.completions[dk];
  }
  function bumpCount(id, dk, target){
    const m = S.completions[dk] || (S.completions[dk] = {});
    m[id] = ((m[id] || 0) + 1) % (target + 1);
    if (!m[id]) delete m[id];
    if (!Object.keys(m).length) delete S.completions[dk];
  }

  /* ---------- the satisfying bit ----------
     Ticking something should feel good. One item at a time gets the "just done"
     treatment, a ring shows the day closing, and finishing the lot earns a
     moment. All of it respects prefers-reduced-motion via CSS. */
  /* ---------- the sound a thing makes when it goes down ---------- */
  /* A pentatonic, so no two of them can clash and the order never matters. */
  const TING = [69, 71, 74, 76, 78, 81, 83, 86];
  const TING_RUN = 3500;        // after this long it is a new run, from the bottom
  let ting = null;              // { ctx }, made on the first tick
  let tingAt = 0, tingRun = 0;

  const tingOn = () => voicePrefs().ticks !== false;

  /* One note. Sine for the body, a quieter partial above it that dies first,
     which is the whole difference between a tone and something struck. */
  function tingNote(midi, delay, vol, len){
    const ctx = ting.ctx, at = ctx.currentTime + (delay || 0);
    const f = 440 * Math.pow(2, (midi - 69) / 12);
    const dur = len || 0.3;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    g.connect(ctx.destination);
    const body = ctx.createOscillator();
    body.type = 'sine'; body.frequency.value = f;
    body.connect(g); body.start(at); body.stop(at + dur + 0.05);
    const bg = ctx.createGain();
    bg.gain.setValueAtTime(0.0001, at);
    bg.gain.exponentialRampToValueAtTime(vol * 0.28, at + 0.005);
    bg.gain.exponentialRampToValueAtTime(0.0001, at + Math.min(dur, 0.16));
    bg.connect(ctx.destination);
    const o2 = ctx.createOscillator();
    o2.type = 'sine'; o2.frequency.value = f * 3.01;
    o2.connect(bg); o2.start(at); o2.stop(at + dur + 0.05);
  }

  /* What each kind of thing sounds like. A rock is the only one that gets two
     notes, because three rocks is what the day was actually for and ticking
     one should not sound the same as ticking a habit. */
  function tingPlay(kind){
    if (!tingOn()) return;
    // The same rule the voice follows: a laptop lid is a request for silence.
    if (typeof document !== 'undefined' && document.hidden) return;
    try {
      const Ctx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
      if (!Ctx) return;
      // Made inside the click that asked for it, which is the gesture iOS
      // wants before it will let anything make a sound at all.
      if (!ting) ting = { ctx: new Ctx() };
      if (ting.ctx.state === 'suspended') ting.ctx.resume();

      if (kind === 'undo'){
        // Lower, softer, and outside the run: undoing is not a step backwards
        // through the phrase, it is simply not a step.
        tingNote(TING[0] - 12, 0, 0.045, 0.22);
        return;
      }
      const now = Date.now();
      if (now - tingAt > TING_RUN) tingRun = 0; else tingRun++;
      tingAt = now;
      const n = TING[Math.min(tingRun, TING.length - 1)];
      if (kind === 'all'){
        // The day, kept. The only flourish in here, and it can only happen
        // once a day.
        tingNote(TING[0], 0, 0.075);
        tingNote(TING[2], 0.09, 0.075);
        tingNote(TING[4], 0.18, 0.085, 0.5);
      } else if (kind === 'pip'){
        tingNote(n, 0, 0.05, 0.2);
      } else if (kind === 'timer'){
        // A round done, which is a longer thing than a tick and sounds it.
        tingNote(n, 0, 0.08, 0.42);
        tingNote(n + 5, 0.1, 0.07, 0.5);
      } else if (kind === 'rock'){
        tingNote(n, 0, 0.085);
        tingNote(n + 7, 0.055, 0.06, 0.42);
      } else if (kind === 'flag'){
        // A flag going in: two notes, the second a fifth up and left to ring.
        // Brighter than a rock, because a milestone is bigger than a day.
        tingNote(n, 0, 0.08);
        tingNote(n + 7, 0.09, 0.075, 0.6);
      } else if (kind === 'summit'){
        // The top. The same three note rise a kept day gets, held longer, and
        // it can only happen once per goal.
        tingNote(TING[0], 0, 0.075);
        tingNote(TING[2], 0.1, 0.075);
        tingNote(TING[4], 0.2, 0.09, 0.9);
      } else {
        tingNote(n, 0, 0.085);
      }
    } catch(_){ /* a browser that will not make a sound is not a problem */ }
  }

  /* How a thing feels, as against how it sounds. Shorter than it reads: 12
     milliseconds is a tap you register rather than a buzz you notice. */
  const TING_BUZZ = { habit: 12, block: 16, task: 12, step: 14, rock: [10, 40, 18], undo: 8,
    flag: [10, 30, 14], summit: [14, 60, 24] };

  let justDone = null, justDoneTimer = null;
  // Set only on the tick that completes the set, so the jar settles once
  // rather than on every render for the rest of the day.
  let rockCheer = null, rockCheerTimer = null;
  function cheerJar(dk){
    rockCheer = dk;
    clearTimeout(rockCheerTimer);
    rockCheerTimer = setTimeout(() => { rockCheer = null; render(); }, 1400);
  }
  let celebrate = null, celebrateTimer = null, celebratedFor = null;

  function buzz(ms){
    try { if (navigator.vibrate) navigator.vibrate(ms); } catch(_){}
  }
  // Flag one item so only it animates, and let a task linger a beat before it
  // clears out of the open list.
  function markJustDone(id, kind){
    justDone = id;
    tingPlay(kind || 'task');
    const b = TING_BUZZ[kind || 'task'];
    if (b) buzz(b);
    clearTimeout(justDoneTimer);
    justDoneTimer = setTimeout(() => { justDone = null; render(); }, 620);
  }
  // What "the day" means for the ring: today's blocks plus today's habits.
  // Tasks are deliberately excluded, an open task list never empties and a ring
  // that can't fill is discouraging rather than motivating.
  function dayProgress(){
    const now = clock(), dk = dayKey(now);
    let total = 0, done = 0;
    blocksForDate(now).filter(b => !b.allDay).forEach(b => {
      total++;
      if (b.step ? isDone('w:' + b.step.sid, weekKey(now)) : isDone(b.id, dk)) done++;
    });
    // A weekly habit counts once toward today, against its week. Counting it
    // against the day would mark the day short on the six days it is not due.
    activeHabits(now).forEach(hb => { total++; if (isDone(hb.id, habKey(hb.w, now), hb.target)) done++; });
    return { done, total };
  }
  /* In the header, between the name and the controls.

     It was here once before and was moved out because it fought the motif and
     wrapped. What wrapped was the sentence beside it, so this version has no
     sentence: the arc carries the proportion, the count sits inside it, and
     the whole thing is the size of the cog next to it, which is a shape a row
     of buttons already has room for. The words it used to say live on as its
     label, so hovering or a screen reader still gets the full sentence.

     Finished, the ring fills and the words become All kept, because eight of
     eight is not a sum anybody needs to read. */
  // Where the ring was last time it was drawn, so it has somewhere to sweep
  // from. null means it has never been drawn and should simply appear.
  let ringWas = null, ringDay = '';

  function dayProgressHTML(){
    const p = dayProgress();
    if (!p.total) return '';
    const pct = p.done / p.total;
    const dk = dayKey(clock());
    if (dk !== ringDay){ ringWas = null; ringDay = dk; }
    // 14 rather than 15: the stroke is 6 now and sits half outside the
    // radius, so 15 would put its edge exactly on the edge of the box.
    const R = 14, C = 2 * Math.PI * R;
    const all = p.done === p.total;
    const said = all ? 'All ' + p.total + ' kept today' : p.done + ' of ' + p.total + ' kept today';
    const out = '<div class="hprog' + (all ? ' full' : '') + '" role="img" title="' + esc(said) + '" ' +
      'aria-label="' + esc(said) + '">' +
      '<span class="hpr">' +
        '<svg viewBox="0 0 36 36" aria-hidden="true">' +
          '<circle class="rbg" cx="18" cy="18" r="' + R + '"></circle>' +
          // Drawn at the old proportion and told where it is going. sweepRing
          // moves it there on the next frame, which is the frame the browser
          // needs to have seen the old one to animate at all.
          '<circle class="rfg" cx="18" cy="18" r="' + R + '" stroke-dasharray="' + C.toFixed(1) + '" ' +
            'stroke-dashoffset="' + (C * (1 - (ringWas == null ? pct : ringWas))).toFixed(1) + '" ' +
            'data-to="' + (C * (1 - pct)).toFixed(1) + '"></circle>' +
        '</svg>' +
        (all ? '<span class="hpt">' + TICK + '</span>' : '') +
      '</span>' +
      '<span class="hpw"><b>' + (all ? 'All ' + p.total : p.done + ' of ' + p.total) + '</b>' +
      '<small>kept today</small></span>' +
      '</div>';
    ringWas = pct;
    return out;
  }

  /* The frame after the paint. Setting it inside the same frame would be the
     same as having drawn it there, which is the bug this exists to fix. */
  function sweepRing(){
    const el = app.querySelector('.rfg[data-to]');
    if (!el) return;
    const to = el.getAttribute('data-to');
    el.removeAttribute('data-to');
    if (el.getAttribute('stroke-dashoffset') === to) return;
    const go = () => { el.setAttribute('stroke-dashoffset', to); };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(go); else go();
  }
  // Called after any tick. Fires once per day, only on the transition to done.
  /* Only ever returns something it can stand behind. Ordered by how much the
     line earns the space, and silent when nothing qualifies. */
  function knownLine(now){
    const dk = dayKey(now), hr = now.getHours(), nowM = hr * 60 + now.getMinutes();
    const rocks = rocksOn(dk) || [];
    const kept = rocks.filter(r => rockDone(r, now)).length;
    if (rocks.length && kept === rocks.length) return 'Every rock down. The rest of today is yours.';
    if (rocks.length && hr < 9) return 'Rocks set before nine. That is the whole trick.';
    // The longest live run across the daily habits, counted back from
    // yesterday so that today being untouched does not read as a break.
    let best = null;
    looseHabits().filter(d => !d.w).forEach(d => {
      let n = 0;
      for (let i = 1; i < 90; i++){
        const dd = new Date(now); dd.setDate(dd.getDate() - i);
        if (isDone(d.id, dayKey(dd), d.target)) n++; else break;
      }
      if (isDone(d.id, dk, d.target)) n++;
      if (n >= 5 && (!best || n > best.n)) best = { n: n, l: d.l };
    });
    if (best) return best.n + ' days straight on ' + best.l + '. Do not be the one who breaks it.';
    // A clear stretch is only worth mentioning while it is still ahead.
    const todo = blocksForDate(now).filter(b => !b.allDay && b.s);
    const next = todo.find(b => mins(b.s) > nowM);
    if (next && hr >= 6 && hr < 18){
      const gap = mins(next.s) - nowM;
      if (gap >= 75) return 'Nothing until ' + clockOf(next.s) + '. That is ' + dur(gap) + ' of your own.';
    }
    if (todo.length && !next && hr >= 17) return 'Nothing left on the calendar. The day is done asking.';
    return '';
  }

  function maybeCelebrate(){
    const p = dayProgress();
    const dk = dayKey(clock());
    if (p.total > 0 && p.done === p.total && celebratedFor !== dk){
      celebratedFor = dk;
      celebrate = 'That is the day, kept.';
      tingPlay('all');
      buzz([14, 60, 24]);
      clearTimeout(celebrateTimer);
      celebrateTimer = setTimeout(() => { celebrate = null; render(); }, 4200);
    }
  }

  /* ---------- tasks ----------
     A one-off task is finished once (doneAt). A recurring one is finished per
     period, on the same completions map habits and goal steps use. */
  const PRIOS = [['high','High'], ['normal','Normal'], ['low','Low']];
  const DATEKINDS = [['by','Due by'], ['on','Do on']];
  // Monday first, Sunday last, because that is how a week is read here.
  const TWDAYS = [[1,'M'],[2,'T'],[3,'W'],[4,'T'],[5,'F'],[6,'S'],[0,'S']];
  const WEEKDAYS = [1,2,3,4,5];
  const sameDays = (a, b) => a.length === b.length && a.slice().sort().join() === b.slice().sort().join();

  /* The weekday row, which the editor has had all along and the add form
     never did: choosing Weekly there produced a repeat with no days on it,
     so Monday to Friday was not something you could actually ask for.

     Weekdays is its own button because it is the answer most of the time and
     five taps to say a common thing is five taps too many. */
  function weekdayRowHTML(days, attr, allAttr){
    const on = sameDays(days, WEEKDAYS);
    return '<div class="fld"><span>Which days</span><div class="wdrow">' +
      TWDAYS.map(w => '<button type="button" class="wdbtn' +
        (days.indexOf(w[0]) !== -1 ? ' on' : '') + '" data-' + attr + '="' + w[0] + '">' +
        w[1] + '</button>').join('') +
      '<button type="button" class="wdall' + (on ? ' on' : '') + '" data-' + allAttr + '>Weekdays</button>' +
      '</div></div>';
  }
  const MINOPTS = [[0,'How long?'], [10,'10 min'], [15,'15 min'], [20,'20 min'], [30,'30 min'],
    [45,'45 min'], [60,'1h'], [90,'1h 30m'], [120,'2h'], [180,'3h']];
  const prioRank = p => (p === 'high' ? 0 : p === 'low' ? 2 : 1);
  const periodKeyFor = (freq, d) => freq === 'daily' ? dayKey(d) : freq === 'monthly' ? monKey(d) : weekKey(d);
  // "Weekly" used to mean once this week, on whichever day you got to it, and
  // there was no way to say which day it belonged to. Naming days changes what
  // finishing it means: bins out every Sunday is one job a week, but gym on
  // Monday, Wednesday and Friday is three, and counting those as one would
  // tick all three off the moment you went once.
  // Whichever way a weekly task arrives from Athena, its days come back as
  // numbers, and anything that is not one of the seven is dropped.
  const specMonthday = spec => {
    const n = Math.round(+spec.monthday || 0);
    return (n >= 1 && n <= 31) ? n : 0;
  };
  const specDays = spec => (Array.isArray(spec.weekdays) ? spec.weekdays : [])
    .map(Number).filter(n => n >= 0 && n <= 6).filter((n, i, all) => all.indexOf(n) === i);
  const ord = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th'
    : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th');
  // The 31st of a thirty day month is its last day, not nothing. Clamped
  // rather than skipped, or a task set for the end of the month would quietly
  // miss February every year.
  const monthDayOn = (n, d) => Math.min(n, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate());
  const repMonthday = tk => (tk.repeat && tk.repeat.freq === 'monthly' && +tk.repeat.monthday >= 1)
    ? +tk.repeat.monthday : null;
  const repDays = tk => (tk.repeat && tk.repeat.freq === 'weekly' && (tk.repeat.days || []).length)
    ? tk.repeat.days : null;
  const taskPeriod = (tk, d) => repDays(tk) ? dayKey(d) : periodKeyFor(tk.repeat.freq, d);

  /* The one place a word from a dropdown or the assistant becomes a repeat,
     so the five places that make tasks cannot drift apart over it. */
  const REP_WORDS = ['daily', 'weekly', 'fortnightly', 'monthly'];
  function repeatFrom(rep, days, monthday, dk){
    if (REP_WORDS.indexOf(rep) < 0) return null;
    const weekly = rep === 'weekly' || rep === 'fortnightly';
    const r = { freq: rep === 'fortnightly' ? 'weekly' : rep,
      interval: rep === 'fortnightly' ? 2 : 1,
      days: weekly ? (days || []).slice().sort() : [],
      monthday: rep === 'monthly' ? (+monthday || 0) : 0 };
    if (rep === 'fortnightly') r.anchor = weekKey(dk ? parseDay(dk) : clock());
    return r;
  }
  // And back again, for a dropdown that has to show what a task already is.
  const repWord = r => !r ? 'once' : (r.freq === 'weekly' && +r.interval === 2 ? 'fortnightly' : r.freq);
  const isFortnightly = r => !!r && r.freq === 'weekly' && +r.interval === 2;

  /* Which week of the two. Counted in whole weeks from the anchor Monday, so
     a date anywhere in an on-week says on and anywhere in the other says off.
     The double modulo is for dates before the anchor, where % goes negative. */
  function fortWeekOn(anchor, d){
    const n = Math.round(daysBetween(anchor, weekKey(d)) / 7);
    return ((n % 2) + 2) % 2 === 0;
  }
  const fortnightOn = (tk, d) => !isFortnightly(tk.repeat) ||
    fortWeekOn(tk.repeat.anchor || weekKey(tk.createdAt ? new Date(tk.createdAt) : d), d);

  function taskDone(tk, d){
    if (!tk.repeat) return !!tk.doneAt;
    return isDone('t:' + tk.id, taskPeriod(tk, d));
  }
  function toggleTask(tk, d){
    if (!tk.repeat) tk.doneAt = tk.doneAt ? null : dayKey(d);
    else toggleDone('t:' + tk.id, taskPeriod(tk, d));
  }
  /* ---- sub areas ----
     An area can have parts: c.subs = [{ id, label }], named by whoever owns it
     and empty until they do. A thing filed in one still carries its area, so
     every block, colour, count and menu that matches on the area goes on
     working without knowing sub areas exist. A sub that no longer belongs to
     the area a thing is in simply stops applying. */
  const SUB_MAX = 32;
  const subsOf = cid => ((S.categories || []).find(c => c.id === cid) || {}).subs || [];
  const subOf = x => (x && x.sub && subsOf(x.cat).find(s => s.id === x.sub)) || null;
  const inSub = (x, sid) => !sid || (subOf(x) || {}).id === sid;
  const catLine = x => catOf(x.cat).label + (subOf(x) ? ' \u203a ' + subOf(x).label : '');
  /* Which blocks a task goes in. A sub area with blocks of its own keeps its
     tasks for them, and those blocks offer nothing else. One without shares
     the blocks of the whole area. So a thing has exactly one kind of block to
     be in, and this is the only place that decides which. */
  const subBlocked = (cid, sid) => {
    const today = dayKey(clock());
    return (S.events || []).some(e => e.cat === cid && e.sub === sid && (e.rrule ? !(e.rrule.until && e.rrule.until < today) : e.date >= today));
  };
  const homeKey = tk => tk.cat + '|' + (subOf(tk) && subBlocked(tk.cat, tk.sub) ? tk.sub : '');
  const blockKey = b => b.c + '|' + (b.sub && subsOf(b.c).some(s => s.id === b.sub) ? b.sub : '');
  // One picker for both, so filing something in a sub area is one choice and
  // not two. Its value is an area, or an area and a sub with a bar between.
  const catKey = x => subOf(x) ? x.cat + '|' + x.sub : x.cat || '';
  const catOpts = on => (S.categories || []).map(c => [[c.id, c.label]].concat((c.subs || []).map(s => [c.id + '|' + s.id, c.label + ' \u203a ' + s.label])))
    .reduce((l, x) => l.concat(x), [])
    .map(o => '<option value="' + esc(o[0]) + '"' + (o[0] === on ? ' selected' : '') + '>' + esc(o[1]) + '</option>').join('');
  function catPick(v, els){
    const p = String(v || '').split('|'), cat = p[0] || els || ((S.categories || [])[0] || {}).id;
    return { cat: cat, sub: subsOf(cat).some(s => s.id === p[1]) ? p[1] : null };
  }
  const findTask = id => (S.tasks || []).find(x => x.id === id);

  // A task's date means one of two things, and they behave differently:
  //   'on'  this has to happen that day, so it only surfaces that day
  //   'by'  this has to be finished by then, so it surfaces until it is done
  function taskAvailableOn(tk, d){
    // A weekly task that named its days belongs to those days and no others.
    const days = repDays(tk);
    if (days && days.indexOf(d.getDay()) === -1) return false;
    // A fortnightly one belongs to every other week and does not surface in
    // between, which is also what keeps its tick per fortnight: the week key
    // of an on-week is never shared with another on-week.
    if (!fortnightOn(tk, d)) return false;
    // A monthly one is more forgiving, because missing its day costs a whole
    // month rather than a few days. It shows from that date to the end of the
    // month, and ticking it anywhere in there finishes the month.
    const md = repMonthday(tk);
    if (md && d.getDate() < monthDayOn(md, d)) return false;
    if (!tk.due) return true;
    // A "do on" task used to appear on its day and nowhere else, so missing it
    // made it disappear, which is the opposite of what a deadline is for. It
    // now stays from its day onward until it is actually done, and the sorter
    // puts it at the top as overdue. Days before its date still leave it alone.
    if (tk.dateType === 'on') return tk.due <= dayKey(d);
    return true;
  }
  // Urgency first, then priority, then soonest, then oldest.
  function taskSorter(d){
    const today = dayKey(d);
    const rank = tk => {
      if (tk.due && tk.due < today) return 0;                        // overdue
      if (tk.due === today) return tk.dateType === 'on' ? 1 : 2;     // today, fixed before flexible
      return 3;
    };
    return (a, b) => {
      const r = rank(a) - rank(b); if (r) return r;
      const p = prioRank(a.priority) - prioRank(b.priority); if (p) return p;
      if (a.due && b.due && a.due !== b.due) return a.due < b.due ? -1 : 1;
      if (a.due && !b.due) return -1;
      if (!a.due && b.due) return 1;
      return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    };
  }
  // A just-ticked task lingers for a beat so you see it strike through before
  // it clears out of the list.
  const openTasks = d => (S.tasks || []).filter(tk => (!taskDone(tk, d) && !asleep(tk, d)) || tk.id === justDone);
  // The tasks a block should offer: same category, outstanding, and actually
  // relevant to that day (a "do on Friday" task stays out of Tuesday's blocks).
  /* Which days after `from` have a block for each category, so we can tell
     "there is nowhere for this to go" apart from "its turn has not come round
     yet". Scanned once per render rather than per task, and capped: past a
     month out, a task with no deadline is not waiting on a block, it is just
     not something Athena should be nagging about today. */
  const HOME_SCAN_DAYS = 31;
  function upcomingHomes(from){
    const out = {}, d = new Date(from);
    d.setDate(d.getDate() + 1);
    for (let i = 0; i < HOME_SCAN_DAYS; i++){
      const dk = dayKey(d), seen = {};
      blocksForDate(d).forEach(b => {
        const k = blockKey(b);
        if (b.step || b.task || seen[k]) return;
        seen[k] = 1;
        (out[k] = out[k] || []).push(dk);
      });
      d.setDate(d.getDate() + 1);
    }
    return out;
  }

  /* Is this a chance worth taking now, or can it wait?
     Deliberately counts chances rather than days: a task due in a fortnight is
     urgent if its category only has one block left before then, and relaxed if
     it has six. A task with no deadline is always worth offering, because a
     block is the only thing that will ever prompt it. */
  function taskIsSoon(tk, d, homes){
    if (!tk.due) return true;
    const today = dayKey(d);
    if (tk.due <= today) return true;                              // overdue or due today
    const chances = (homes[homeKey(tk)] || []).filter(k => k <= tk.due).length;
    if (chances <= 2) return true;                                 // running out of blocks
    return daysBetween(today, tk.due) <= 7;                        // or simply close
  }

  // A task with a time of its own has a place on the rail already, so it never
  // queues inside a block as well.
  const tasksForCat = (catId, d) =>
    openTasks(d).filter(tk => !taskAtOn(tk, d) && tk.cat === catId && taskAvailableOn(tk, d)).sort(taskSorter(d));

  /* ---- placing tasks by hand ----
     A task can be pinned to one block on one day: "do this during Work on
     Thursday". Pinning is per day as well as per block, because a block that
     repeats is a different occasion each time it comes round.

     Autofill is what Athena has always done, filling a block with everything of
     that category. It stays on by default and pinning sits on top of it, so
     dragging never has to be the only way to get a task in front of you. */
  const autofillOn = () => !(S.profile && S.profile.autofill === false);
  const pinnedTo = (tk, b, d) => !!(tk.pin && tk.pin.b === b.id && tk.pin.d === dayKey(d));
  // A pin on this day or a later one means the task has a place. It used to
  // count only on the pinned day itself, so a task placed on Thursday was
  // still being autofilled into Wednesday's block. A pin on an earlier day
  // that was never done has lapsed, and the task is free again.
  const pinLive = (tk, d) => !!(tk.pin && tk.pin.d >= dayKey(d));

  function tasksForBlock(b, d){
    if (b.step || b.task || b.routine) return [];
    const open = openTasks(d).filter(tk => !taskAtOn(tk, d) && taskAvailableOn(tk, d));
    const mine = open.filter(tk => pinnedTo(tk, b, d));
    if (!autofillOn()) return mine.sort(taskSorter(d));
    // Autofill leaves alone anything that already has a place, and anything
    // held back in the list on purpose.
    const auto = open.filter(tk => tk.cat === b.c && homeKey(tk) === blockKey(b) && !pinLive(tk, d) && !tk.hold);
    return mine.concat(auto).sort(taskSorter(d));
  }

  // What is still waiting to be given a place today. With autofill on, a task
  // already sitting in one of this day's blocks has a place, pin or no pin.
  // Counting only pins listed it twice: once in its block, and again here as
  // if it had nowhere to go. Anything dragged back to the list is held, so it
  // leaves its block and shows here, which is what dragging it back means.
  function unplacedTasks(d){
    const inBlock = {};
    if (autofillOn()) blocksForDate(d).forEach(b => {
      if (!b.allDay) tasksForBlock(b, d).forEach(tk => { inBlock[tk.id] = 1; });
    });
    return openTasks(d)
      .filter(tk => !taskAtOn(tk, d) && !pinLive(tk, d) && taskAvailableOn(tk, d) && !inBlock[tk.id])
      .sort(taskSorter(d));
  }

  /* ---- placing a pile of tasks into blocks, by the clock ----
     Autofill offers every task of a category to every block of it, which is
     fine for three tasks and useless for twelve: 4h 45m poured into a 2 hour
     block. This does what a person would. Most urgent first, it puts each task
     in the earliest block of its category with room for it, and when a block
     is full it moves on to the next one. A "do on" task only goes on its day, a
     "due by" task only before its date, and anything already put somewhere by
     hand keeps its room. What will not fit anywhere is held in the list rather
     than dumped back into an overflowing block. */
  const PLACE_HORIZON = 21;
  const placeable = tk => !tk.repeat && !tk.at && !tk.doneAt;

  function placeByCapacity(list, from){
    const start = new Date(from || clock()); start.setHours(0, 0, 0, 0);
    const now = clock(), todayK = dayKey(now), nowM = now.getHours() * 60 + now.getMinutes();
    const startK = dayKey(start);
    const ids = {}; list.forEach(tk => { ids[tk.id] = 1; });
    const used = {};
    (S.tasks || []).forEach(tk => {
      if (!tk.pin || ids[tk.id] || tk.doneAt) return;
      const k = tk.pin.b + '|' + tk.pin.d;
      used[k] = (used[k] || 0) + (tk.mins || 30);
    });
    // Every real block of each category over the horizon, in time order.
    const occ = {};
    for (let i = 0; i < PLACE_HORIZON; i++){
      const d = new Date(start); d.setDate(start.getDate() + i);
      const dk = dayKey(d);
      blocksForDate(d).forEach(b => {
        if (b.allDay || b.step || b.task || b.routine) return;
        const s = mins(b.s), e = mins(b.e);
        if (dk === todayK && e <= nowM) return;            // already over
        const k = blockKey(b);
        (occ[k] = occ[k] || []).push({ id: b.id, dk: dk, s: s, e: e });
      });
    }
    let placed = 0; const blocksUsed = {}; const left = [];
    list.slice().sort(taskSorter(start)).forEach(tk => {
      const len = tk.mins || 30;                           // no estimate: assume half an hour
      let lo = startK, hi = null;
      if (tk.due && tk.due >= startK){
        if (tk.dateType === 'on') lo = hi = tk.due;
        else hi = tk.due;
      }
      const spot = (occ[homeKey(tk)] || []).find(o =>
        o.dk >= lo && (!hi || o.dk <= hi) && (o.e - o.s) - (used[o.id + '|' + o.dk] || 0) >= len);
      if (!spot){ left.push(tk); return; }
      const k = spot.id + '|' + spot.dk;
      used[k] = (used[k] || 0) + len;
      tk.pin = { b: spot.id, d: spot.dk };
      tk.hold = false;
      placed++; blocksUsed[k] = 1;
    });
    left.forEach(tk => { tk.pin = null; tk.hold = true; });
    return { placed: placed, blocks: Object.keys(blocksUsed).length, left: left };
  }

  function placedSummary(r){
    const parts = [];
    if (r.placed) parts.push('Placed ' + r.placed + ' task' + (r.placed !== 1 ? 's' : '') +
      ' across ' + r.blocks + ' block' + (r.blocks !== 1 ? 's' : ''));
    if (r.left.length) parts.push(r.left.length + ' did not fit and ' +
      (r.left.length !== 1 ? 'are' : 'is') + ' waiting in your list');
    return parts.join('. ') || 'Nothing needed placing';
  }
  // Give a bulk change long enough on screen to read, with its undo.
  /* ---------- listening ---------- */
  const EarCtor = () => (typeof window === 'undefined') ? null
    : (window.SpeechRecognition || window.webkitSpeechRecognition || null);
  const earCan = () => !!EarCtor();

  let ear = null;             // the live recogniser, or null
  let earState = '';          // '' | 'listening' | 'thinking'
  let earHeard = '';          // what it has made out so far
  let earErr = '';
  let earChat = false;        // keep the conversation going between turns

  /* Yes and no, as people actually say them to a machine. Anything else is
     treated as a new instruction rather than an answer, because guessing
     that "maybe tomorrow" means yes is how an app moves something nobody
     agreed to move. */
  const APOS = "['\u2019]?";          // engines give a straight one, prose a curly one
  const EAR_YES = new RegExp('^(yes|yeah|yep|yup|sure|ok|okay|go on|do it|please do|that' +
    APOS + 's right|correct|confirm|apply|make (those|the|these) changes?)\\b', 'i');
  const EAR_NO  = new RegExp('^(no|nope|nah|cancel|stop|don' + APOS +
    't|leave it|never ?mind|forget it|change nothing)\\b', 'i');

  function earStop(){
    earChat = false;
    if (ear){ try { ear.abort(); } catch(_){} ear = null; }
    if (earState){ earState = ''; earHeard = ''; render(); }
  }

  /* One utterance. continuous is deliberately off: on it keeps the
     microphone open for minutes at a time, which is both a worse experience
     and a thing nobody asked for. */
  function earListen(){
    const Ctor = EarCtor();
    if (!Ctor){ earErr = 'This browser cannot listen. Chrome and Safari can.'; render(); return; }
    if (unattended()) return;
    // She must not hear herself. Her own voice through the speaker is a
    // perfectly good sentence as far as the microphone is concerned.
    speakStop();
    if (ear){ try { ear.abort(); } catch(_){} ear = null; }
    let r;
    try { r = new Ctor(); } catch(_){ earErr = 'The microphone could not be opened.'; render(); return; }
    r.lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-AU';
    r.interimResults = true;
    r.continuous = false;
    r.maxAlternatives = 1;

    r.onresult = e => {
      let said = '', done = false;
      for (let i = e.resultIndex; i < e.results.length; i++){
        said += e.results[i][0].transcript;
        if (e.results[i].isFinal) done = true;
      }
      earHeard = said.trim();
      // Shown under the bar as it arrives, so you can see it heard you
      // rather than wonder whether it did. Not in the box: the redraw puts
      // that back to its draft a moment later anyway.
      if (done && earHeard){ ear = null; try { r.stop(); } catch(_){} earHandle(earHeard); }
      else render();
    };
    r.onerror = e => {
      ear = null; earState = '';
      const c = e && e.error;
      earErr = c === 'not-allowed' || c === 'service-not-allowed'
        ? 'The microphone was refused. Allow it in the browser\u2019s own settings and try again.'
        : c === 'no-speech' ? ''
        : c === 'audio-capture' ? 'No microphone was found on this device.'
        : 'The microphone stopped unexpectedly.';
      earChat = false;
      render();
    };
    r.onend = () => { if (earState === 'listening'){ earState = ''; render(); } };

    ear = r; earState = 'listening'; earHeard = ''; earErr = '';
    try { r.start(); } catch(_){ ear = null; earState = ''; earErr = 'Could not start listening.'; }
    render();
  }

  /* What to do with a finished sentence. When a set of changes is already on
     screen waiting for an answer, yes and no mean yes and no. Anything else
     at that point is a new instruction, so the proposal is dropped rather
     than left sitting behind the next one. */
  function earHandle(said){
    earState = 'thinking';
    if (askChanges){
      if (EAR_YES.test(said)){
        earHeard = ''; earState = '';
        const box = document.getElementById('ask_q'); if (box) box.value = '';
        clearDraft('ask_q');
        askApply();
        if (earChat) earSoon();
        return;
      }
      if (EAR_NO.test(said)){
        earHeard = ''; earState = '';
        const box = document.getElementById('ask_q'); if (box) box.value = '';
        clearDraft('ask_q');
        askChanges = null; askPick = {};
        askSay('athena', 'Left everything as it was.');
        render();
        if (earChat) earSoon();
        return;
      }
      askChanges = null; askPick = {};
    }
    const box = document.getElementById('ask_q');
    if (box) box.value = said;
    drafts['ask_q'] = said;
    render();
    askAthena().then(() => {
      earState = '';
      // askErr means the next turn fails the same way. Stop rather than
      // reopen the microphone into a wall.
      if (earChat && !askErr) earSoon();
      else { earChat = false; render(); }
    }).catch(() => { earState = ''; earChat = false; render(); });
  }

  /* The next turn, once she has stopped talking. Polling the engine rather
     than hanging off an end event, because the end event belongs to an
     utterance that a redraw may already have orphaned. */
  let earWait = null;
  function earSoon(){
    clearTimeout(earWait);
    earWait = setTimeout(function again(){
      if (!earChat || unattended()) return;
      if (voiceCan() && window.speechSynthesis.speaking){
        earWait = setTimeout(again, 350); return;
      }
      earListen();
    }, 500);
  }

  function earToggle(){
    if (earState === 'listening' || earChat){ earStop(); return; }
    earChat = true;
    earListen();
  }

  /* ---------- the weather ---------- */
  const WX_KEY = 'athena:wx', WX_STALE = 30 * 60 * 1000;
  let wx = { at: 0, lat: 0, lon: 0, days: {}, busy: false, err: '' };

  const wxPrefs = () => Object.assign({ on: false, lat: 0, lon: 0, place: '' },
    (S.profile && S.profile.wx) || {});
  const wxOn = () => { const p = wxPrefs(); return !!(p.on && p.lat && p.lon); };
  function setWx(patch){
    if (!S.profile) S.profile = blank().profile;
    S.profile.wx = Object.assign(wxPrefs(), patch);
    save();
  }

  function wxLoad(){
    try {
      const j = JSON.parse(lsGet(WX_KEY) || 'null');
      if (!j) return;
      const p = wxPrefs();
      // A forecast for where you were last week is worse than none.
      if (Math.abs(j.lat - p.lat) > 0.05 || Math.abs(j.lon - p.lon) > 0.05) return;
      wx.days = j.days || {}; wx.at = j.at || 0; wx.lat = j.lat; wx.lon = j.lon;
      // The day has already been painted once by now, without this on it.
      if (Object.keys(wx.days).length) render();
    } catch(_){}
  }
  const wxStash = () => lsSet(WX_KEY, JSON.stringify({
    days: wx.days, at: wx.at, lat: wx.lat, lon: wx.lon
  }));

  /* WMO weather codes, which is what Open-Meteo speaks. Grouped rather than
     listed: nobody needs to be told the difference between light and
     moderate drizzle before breakfast. */
  function wxWords(code){
    const c = +code;
    if (c === 0) return { t: 'Clear', wet: false };
    if (c <= 2) return { t: 'Mostly sunny', wet: false };
    if (c === 3) return { t: 'Overcast', wet: false };
    if (c <= 49) return { t: 'Fog', wet: false };
    if (c <= 55) return { t: 'Drizzle', wet: true };
    if (c <= 57) return { t: 'Freezing drizzle', wet: true };
    if (c <= 65) return { t: 'Rain', wet: true };
    if (c <= 67) return { t: 'Freezing rain', wet: true };
    if (c <= 77) return { t: 'Snow', wet: true };
    if (c <= 82) return { t: 'Showers', wet: true };
    if (c <= 86) return { t: 'Snow showers', wet: true };
    return { t: 'Storms', wet: true };
  }

  async function wxFetch(force){
    if (!wxOn() || wx.busy) return;
    // Nothing to fetch still means there is something to draw, for a caller
    // that has just come back to the app with a cache already warm.
    if (!force && Date.now() - wx.at < WX_STALE){ render(); return; }
    const p = wxPrefs();
    wx.busy = true; wx.err = '';
    try {
      // Rounded before it leaves. About a kilometre, which decides rain and
      // does not identify a house.
      const lat = (+p.lat).toFixed(2), lon = (+p.lon).toFixed(2);
      const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat +
        '&longitude=' + lon +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
        '&hourly=weather_code,precipitation_probability,temperature_2m' +
        '&forecast_days=7&timezone=' + encodeURIComponent(appTZ());
      const r = await fetch(url);
      if (!r.ok) throw new Error('weather service said no');
      const j = await r.json();
      const days = {};
      (j.daily && j.daily.time || []).forEach((d, i) => {
        days[d] = {
          code: j.daily.weather_code[i],
          hi: Math.round(j.daily.temperature_2m_max[i]),
          lo: Math.round(j.daily.temperature_2m_min[i]),
          wet: j.daily.precipitation_probability_max[i],
          hours: []
        };
      });
      // Hour by hour, kept per day, so a later build can ask whether it rains
      // during one particular block rather than merely some time today.
      (j.hourly && j.hourly.time || []).forEach((t, i) => {
        const d = String(t).slice(0, 10), hh = +String(t).slice(11, 13);
        if (!days[d]) return;
        days[d].hours[hh] = {
          code: j.hourly.weather_code[i],
          wet: j.hourly.precipitation_probability[i],
          temp: Math.round(j.hourly.temperature_2m[i])
        };
      });
      wx.days = days; wx.at = Date.now(); wx.lat = +p.lat; wx.lon = +p.lon;
      wxStash();
    } catch(e){
      // Kept, not shown on the day: a failed forecast is not worth a banner
      // over somebody's morning. Settings says so if they go looking.
      wx.err = (e && e.message) || 'could not reach the weather service';
    }
    wx.busy = false;
    render();
  }

  const wxOn4 = dk => wxOn() ? (wx.days[dk] || null) : null;

  /* One line on the day. The temperature, what it is doing, and the first
     hour inside your own waking hours when rain becomes likely, because
     "60% chance today" is useless and "showers from 4pm" is a decision. */
  function wxLineHTML(vd){
    const d = wxOn4(dayKey(vd));
    if (!d) return '';
    const w = wxWords(d.code);
    const win = savedWindow();
    const from = Math.floor(mins(win[0]) / 60), to = Math.ceil(mins(win[1]) / 60);
    let first = -1;
    for (let h = from; h <= to && h < 24; h++){
      const hr = d.hours[h];
      if (hr && hr.wet >= 50){ first = h; break; }
    }
    const bits = [w.t, d.hi + '\u00b0'];
    if (first >= 0) bits.push('wet from ' + clockOf(pad(first) + ':00'));
    else if (d.wet >= 50) bits.push(d.wet + '% chance of rain');
    return '<p class="wxline' + (w.wet || first >= 0 ? ' wet' : '') + '">' +
      WX_ICON(d.code) + '<span>' + esc(bits.join(' \u00b7 ')) + '</span></p>';
  }

  // Four drawings rather than forty: sun, cloud, rain, storm.
  function WX_ICON(code){
    const c = +code, w = wxWords(c);
    const s = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">';
    if (c >= 95) return s + '<path d="M7 15a4 4 0 0 1 .6-7.95A5.5 5.5 0 0 1 18 8.5a3.5 3.5 0 0 1 .4 6.5"/>' +
      '<path d="M12 13l-2 4h3l-2 4"/></svg>';
    if (w.wet) return s + '<path d="M7 15a4 4 0 0 1 .6-7.95A5.5 5.5 0 0 1 18 8.5a3.5 3.5 0 0 1 .4 6.5"/>' +
      '<path d="M9 18.5v2M13 18v2.5M17 18.5v2"/></svg>';
    if (c === 0 || c <= 1) return s + '<circle cx="12" cy="12" r="4"/>' +
      '<path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/></svg>';
    return s + '<path d="M7 17a4.2 4.2 0 0 1 .6-8.35A5.6 5.6 0 0 1 18 9a3.6 3.6 0 0 1 .4 8Z"/></svg>';
  }

  let wxFinding = '';          // '' | 'device' | 'search'
  let wxHits = [];             // places a search turned up

  function wxUseDevice(){
    if (!navigator.geolocation){ wx.err = 'This browser will not say where it is.'; render(); return; }
    wxFinding = 'device'; wx.err = ''; render();
    navigator.geolocation.getCurrentPosition(pos => {
      wxFinding = '';
      setWx({ on: true, lat: pos.coords.latitude, lon: pos.coords.longitude, place: 'This device' });
      wx.days = {}; wx.at = 0;
      wxFetch(true);
      render();
    }, err => {
      wxFinding = '';
      wx.err = err && err.code === 1
        ? 'Location was refused. Type a town instead, which works just as well.'
        : 'Could not work out where this device is. Typing a town works just as well.';
      render();
    }, { timeout: 12000, maximumAge: 10 * 60 * 1000 });
  }

  /* Open-Meteo's own place lookup, also free and keyless. Sending a town
     name is a good deal less revealing than sending coordinates, which is
     why this is offered first in the panel. */
  async function wxSearch(){
    const q = ((document.getElementById('s_wxplace') || {}).value || '').trim();
    if (!q) return;
    wxFinding = 'search'; wx.err = ''; wxHits = []; render();
    try {
      const r = await fetch('https://geocoding-api.open-meteo.com/v1/search?count=6&name=' +
        encodeURIComponent(q));
      const j = await r.json();
      wxHits = (j.results || []).map(x => ({
        name: [x.name, x.admin1, x.country].filter(Boolean).join(', '),
        lat: x.latitude, lon: x.longitude
      }));
      if (!wxHits.length) wx.err = 'No such place came back. Try the nearest larger town.';
    } catch(_){ wx.err = 'Could not reach the place lookup.'; }
    wxFinding = ''; render();
  }
  function wxChoose(i){
    const h = wxHits[i];
    if (!h) return;
    setWx({ on: true, lat: h.lat, lon: h.lon, place: h.name });
    wxHits = []; wx.days = {}; wx.at = 0;
    clearDraft('s_wxplace');
    wxFetch(true); render();
  }

  function wxSettingsHTML(){
    const p = wxPrefs();
    let h = '<div class="modal-h" style="margin-top:8px">Weather</div>';
    h += '<p class="setnote">A line on your day saying what it is doing outside, and when ' +
      'the rain starts if it is going to. From Open-Meteo, which is free and wants no ' +
      'account. Your position is rounded to about a kilometre before it is sent, which is ' +
      'enough to know whether it will rain on you and is not your address.</p>';
    if (wxOn()){
      h += '<div class="tznow"><b>' + esc(p.place || 'Where you are') + '</b><span>' +
        (wx.at ? 'Forecast from ' + esc(clockOf(pad(new Date(wx.at).getHours()) + ':' +
          pad(new Date(wx.at).getMinutes()))) : 'Not fetched yet') + '</span></div>';
      h += '<div class="vrow"><button class="ghost" data-wxoff>Turn the weather off</button>' +
        '<button class="linkish" data-wxagain>Somewhere else</button></div>';
    } else {
      h += '<div class="vrow"><button class="go" data-wxhere>' +
        (wxFinding === 'device' ? 'Asking\u2026' : 'Use where I am') + '</button></div>';
      h += '<label class="fld"><span>Or name a town</span>' +
        '<input id="s_wxplace" type="text" placeholder="Your suburb or town" autocomplete="off"></label>';
      h += '<div class="vrow"><button class="ghost" data-wxfind>' +
        (wxFinding === 'search' ? 'Looking\u2026' : 'Find it') + '</button></div>';
      if (wxHits.length){
        h += '<div class="fldlist">' + wxHits.map((x, i) =>
          '<button class="ghost wxhit" data-wxpick="' + i + '">' + esc(x.name) + '</button>').join('') +
          '</div>';
      }
    }
    if (wx.err) h += '<div class="savewarn">' + esc(wx.err) + '</div>';
    h += '<label class="fld chk" style="margin-top:10px"><input id="s_offers" type="checkbox"' +
      (offersOn() ? ' checked' : '') + '><span>Let Athena mention things unprompted</span></label>';
    h += '<p class="setnote">One line on your day when something is worth saying: rain due on ' +
      'something that happens outside, or work that is late while there is still room for it. ' +
      'It only ever offers. The button hands the question to Ask Athena, which shows you what ' +
      'it would change and waits, exactly as if you had asked yourself. Dismissing one means ' +
      'that particular thing is never mentioned again.</p>';
    return h;
  }

  /* ---------- offers ---------- */
  /* Things that plainly happen outside. Deliberately short: a word that is
     usually indoors does not belong here, because a false warning about the
     weather is worse than a missing one. */
  const OUTDOORS = ('tennis|golf|run|running|parkrun|jog|jogging|walk|walking|hike|hiking|cycle|cycling|' +
    'ride|bike|swim|surf|beach|park|garden|gardening|mow|lawn|football|soccer|cricket|' +
    'netball|rugby|hockey|sailing|kayak|picnic|bbq|barbecue|market|playground|zoo|' +
    'bushwalk|camping|fishing|paddle|skate|climb').split('|');
  /* The senses of those words that happen at a desk. Checked first, and a
     match here settles it: an invoice run is not a run. */
  const NOT_OUTDOORS = new RegExp(
    '(invoice|payroll|test|dry|dress|trial|practice|final|first|last) run|' +
    'run (rate|through|book|sheet)|running (cost|costs|total|order|late)|' +
    'walk ?through|car ?park|market(ing| research| share| fit| day)|' +
    'parkinson|swim ?lane|ride ?along', 'i');
  const looksOutdoors = title => {
    const t = ' ' + String(title || '').toLowerCase().replace(/[^a-z ]/g, ' ')
      .replace(/\s+/g, ' ') + ' ';
    if (NOT_OUTDOORS.test(t)) return false;
    return OUTDOORS.some(w => t.indexOf(' ' + w + ' ') !== -1);
  };

  // The worst it gets during a stretch of the day, as a percentage.
  function wxDuring(dk, fromM, toM){
    const d = wxOn4(dk);
    if (!d || !d.hours) return 0;
    let worst = 0;
    for (let h = Math.floor(fromM / 60); h <= Math.floor((toM - 1) / 60) && h < 24; h++){
      const hr = d.hours[h];
      if (hr && hr.wet > worst) worst = hr.wet;
    }
    return worst;
  }

  /* What is left of your own day that is not already blocked out. Not the
     whole window: time that has already gone is not room. */
  function roomLeft(now){
    const w = savedWindow();
    const nowM = now.getHours() * 60 + now.getMinutes();
    const from = Math.max(mins(w[0]), nowM), to = mins(w[1]);
    if (to <= from) return 0;
    let used = 0;
    blocksForDate(now).filter(b => !b.allDay && b.s).forEach(b => {
      const s = Math.max(mins(b.s), from), e = Math.min(mins(b.e), to);
      if (e > s) used += e - s;
    });
    return Math.max(0, (to - from) - used);
  }

  const offerOffAll = () => (S.offerOff || (S.offerOff = {}));
  const offerHidden = id => !!offerOffAll()[id];
  function offerDismiss(id){ offerOffAll()[id] = true; save(); render(); }

  const offersOn = () => {
    const p = (S.profile && S.profile.offers);
    return p !== false;
  };

  /* Rain on something that happens outside, while there is still time to do
     anything about it. Only today, only ahead, only once it is likely rather
     than merely possible. */
  function offerRain(now){
    if (!wxOn()) return null;
    const dk = dayKey(now), nowM = now.getHours() * 60 + now.getMinutes();
    const blocks = blocksForDate(now).filter(b =>
      !b.allDay && b.s && mins(b.s) > nowM && looksOutdoors(b.t));
    for (let i = 0; i < blocks.length; i++){
      const b = blocks[i];
      /* The block, not the occurrence. uid carries the date on a repeating
         block, so keying on it would mean 'not today' while the button says
         'do not mention it again', and tennis every Tuesday would ask every
         Tuesday. The common reason to dismiss is that the guess was wrong
         about it being outdoors, and that does not change next week. */
      const id = 'rain:' + b.id;
      if (offerHidden(id)) continue;
      const wet = wxDuring(dk, mins(b.s), mins(b.e));
      if (wet < 55) continue;
      return {
        id: id,
        text: '<b>' + esc(b.t) + '</b> is at ' + clockOf(b.s) + ', and rain is ' + wet +
          '% likely then. Worth moving?',
        ask: 'It is going to rain around ' + clockOf(b.s) + '. Move ' + b.t +
          ' to a drier time today if there is one.',
        go: 'Find a drier time'
      };
    }
    return null;
  }

  /* Work that is already late, and room today to do it in. Both halves have
     to be true: telling somebody they are behind when the day is full is not
     help, it is commentary. */
  function offerOverdue(now){
    const b = dayBrief(now);
    if (b.late.length < 2) return null;
    const id = 'late:' + dayKey(now);
    if (offerHidden(id)) return null;
    const room = roomLeft(now);
    if (room < 60) return null;
    return {
      id: id,
      text: b.late.length + ' tasks are overdue, and you have <b>' + dur(room) +
        '</b> open today. Shall Athena find them somewhere?',
      ask: 'Place my overdue tasks into the open time I have today.',
      go: 'Find them a slot'
    };
  }

  /* One at a time, best first. The weather leads because it expires: a
     drier hour that has already passed is no use to anybody, and the overdue
     pile will still be there tomorrow. */
  function offerNow(now){
    if (!offersOn()) return null;
    return offerRain(now) || offerOverdue(now);
  }

  function offerHTML(now){
    // One voice at a time: while the briefing or the wrap-up is waiting, it says this.
    if (evening(now) ? wrapDue(now) : morningDue(now)) return '';
    const o = offerNow(now);
    if (!o) return '';
    return '<div class="offer">' +
      '<button class="offerx" data-offeroff="' + esc(o.id) + '" ' +
      'aria-label="Not this one, and do not mention it again" ' +
      'title="Not this one, and do not mention it again">\u00d7</button>' +
      '<p>' + o.text + '</p>' +
      '<button class="go" data-offergo="' + esc(o.id) + '">' + esc(o.go) + '</button>' +
      '</div>';
  }

  /* The button does not act. It asks, exactly as if the question had been
     typed, and the answer comes back as changes to be ticked off one at a
     time. Athena offering and Athena doing are different things and this is
     the only place where the difference could quietly be lost. */
  function offerGo(id){
    const o = offerNow(clock());
    if (!o || o.id !== id) return;
    const box = document.getElementById('ask_q');
    if (box) box.value = o.ask;
    drafts['ask_q'] = o.ask;
    if (!panelsOn() && view !== 'day') askOpen = true;
    render();
    askAthena();
  }

  /* ---------- the music, which is generated ---------- */
  const hz = m => 440 * Math.pow(2, (m - 69) / 12);

  /* A one four six five turnaround in F, two bars each, which is the most
     familiar warm resolution there is: it leaves and comes home, leaves and
     comes home, so nothing ever feels unresolved. Voicings carry the ninth
     and the thirteenth because a plain triad sounds like a hymn and the
     colour notes are the entire difference. */
  const CHORDS = [
    { n: 'Fmaj9', bass: 41, mid: [57, 60, 64, 67] },
    { n: 'Dm9',   bass: 38, mid: [57, 60, 62, 65] },
    { n: 'Gm9',   bass: 43, mid: [58, 62, 65, 69] },
    { n: 'C13',   bass: 36, mid: [58, 62, 64, 69] }
  ];
  // Where a chord lands in the bar. Never on the one: an off beat is most of
  // what separates this from a hymn.
  const COMP = [[1.66, 0.55], [3.0, 0.5], [3.66, 0.7]];
  const BPM = 96, SWING = 0.17;

  let mus = null;      // { ctx, out, wet, bar, timer }

  const musCan = () => typeof window !== 'undefined' &&
    (window.AudioContext || window.webkitAudioContext);
  const musOn = () => { const p = voicePrefs(); return p.music !== false; };

  function musStart(){
    if (mus || !musCan() || !musOn()) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const out = ctx.createGain();
      out.gain.value = 0;
      out.connect(ctx.destination);
      out.gain.linearRampToValueAtTime(0.09, ctx.currentTime + 3);

      // A small room rather than a cathedral. The first version's long tail
      // was half of why it felt haunted.
      const dly = ctx.createDelay(0.5);
      dly.delayTime.value = 0.28;
      const fb = ctx.createGain(); fb.gain.value = 0.22;
      const damp = ctx.createBiquadFilter();
      damp.type = 'lowpass'; damp.frequency.value = 2200;
      dly.connect(damp); damp.connect(fb); fb.connect(dly);
      const wet = ctx.createGain(); wet.gain.value = 0.22;
      dly.connect(wet); wet.connect(out);

      mus = { ctx: ctx, out: out, dly: dly, bar: 0, timer: null };
      musBar();
    } catch(_){ mus = null; }
  }

  /* An electric piano, near enough. A sine for the body and a quieter one an
     octave and a bit above for the bell on the attack, which decays faster
     than the body does: that difference is the sound. */
  function musKey(midi, at, dur, vol){
    if (!mus) return;
    const ctx = mus.ctx, f = hz(midi);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(vol, at + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 2600;
    g.connect(lp); lp.connect(mus.out); lp.connect(mus.dly);

    const body = ctx.createOscillator();
    body.type = 'sine'; body.frequency.value = f;
    body.connect(g); body.start(at); body.stop(at + dur + 0.05);

    const bell = ctx.createGain();
    bell.gain.setValueAtTime(0.0001, at);
    bell.gain.exponentialRampToValueAtTime(vol * 0.3, at + 0.008);
    bell.gain.exponentialRampToValueAtTime(0.0001, at + Math.min(dur, 0.42));
    bell.connect(lp);
    const o2 = ctx.createOscillator();
    o2.type = 'sine'; o2.frequency.value = f * 3.01;
    o2.connect(bell); o2.start(at); o2.stop(at + dur + 0.05);
  }

  function musBass(midi, at, dur){
    if (!mus) return;
    const ctx = mus.ctx;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(0.1, at + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 520;
    g.connect(lp); lp.connect(mus.out);
    const o = ctx.createOscillator();
    o.type = 'triangle'; o.frequency.value = hz(midi);
    o.connect(g); o.start(at); o.stop(at + dur + 0.05);
  }

  /* One bar at a time, scheduled a bar ahead so a busy main thread cannot
     make it stumble. Swing is the off beats arriving late, which is the
     whole feel and is one number. */
  function musBar(){
    if (!mus) return;
    const beat = 60 / BPM;
    const ch = CHORDS[mus.bar % CHORDS.length];
    const t0 = mus.ctx.currentTime + 0.06;
    const when = b => t0 + (b - 1) * beat + ((b % 1) ? SWING * beat : 0);

    // Walking, loosely: root, then a step toward the next chord's root.
    const nextRoot = CHORDS[(mus.bar + 1) % CHORDS.length].bass;
    musBass(ch.bass, when(1), beat * 0.9);
    musBass(ch.bass + 7, when(2.5), beat * 0.6);
    musBass(nextRoot > ch.bass ? ch.bass + 10 : ch.bass + 5, when(4), beat * 0.7);

    COMP.forEach((c, i) => {
      ch.mid.forEach((m, k) => {
        // A hair apart, so the chord sounds struck rather than switched on.
        musKey(m, when(c[0]) + k * 0.006, c[1] + 0.5, 0.055 - k * 0.004);
      });
      // A single note up top now and then, as a tune rather than a pattern.
      if (i === 1 && Math.random() < 0.55){
        const top = ch.mid[Math.floor(Math.random() * ch.mid.length)] + 12;
        musKey(top, when(c[0] + 0.34), 0.9, 0.04);
      }
    });

    mus.bar++;
    mus.timer = setTimeout(musBar, beat * 4 * 1000);
  }

  /* Under the voice, and back up afterwards. Without this it is either too
     quiet to be worth having or loud enough to fight the narration, and
     there is no fixed level that is both. */
  function musDuck(on){
    if (!mus) return;
    try {
      const t = mus.ctx.currentTime;
      mus.out.gain.cancelScheduledValues(t);
      mus.out.gain.setValueAtTime(mus.out.gain.value, t);
      mus.out.gain.linearRampToValueAtTime(on ? 0.028 : 0.09, t + (on ? 0.4 : 1.2));
    } catch(_){}
  }

  function musStop(){
    if (!mus) return;
    const m = mus; mus = null;
    clearTimeout(m.timer);
    try {
      const t = m.ctx.currentTime;
      m.out.gain.cancelScheduledValues(t);
      m.out.gain.setValueAtTime(m.out.gain.value, t);
      m.out.gain.linearRampToValueAtTime(0.0001, t + 1.1);
      // Long enough for the fade and the tail, or it ends on a click, which
      // is the one thing worse than no music.
      setTimeout(() => { try { m.ctx.close(); } catch(_){} }, 2200);
    } catch(_){}
  }

  /* ---------- Athena out loud ---------- */
  // Unhurried, and a little below the pitch these ship at. Both deliberately
  // gentle rather than dramatic: past about 0.85 on either, a voice stops
  // sounding calm and starts sounding unwell.
  const voiceDefaults = () => ({ on: false, name: '', rate: 0.92, pitch: 0.92, music: true, ticks: true });
  const voicePrefs = () => Object.assign(voiceDefaults(), (S.profile && S.profile.voice) || {});
  const voiceOn = () => !!voicePrefs().on;
  const voiceCan = () => typeof window !== 'undefined' && !!window.speechSynthesis &&
    typeof window.SpeechSynthesisUtterance === 'function';
  function setVoice(k, v){
    if (!S.profile) S.profile = blank().profile;
    const cur = voicePrefs();
    cur[k] = v;
    S.profile.voice = cur;
    save();
  }

  // Chrome hands back an empty list on the first call and fills it in a tick
  // later, so this is asked every time rather than kept.
  const langOf = v => String((v && v.lang) || '').slice(0, 2).toLowerCase();
  const myLang = () => String((typeof navigator !== 'undefined' && navigator.language) || 'en')
    .slice(0, 2).toLowerCase();

  // 'el' on its own means nothing to anybody. Intl knows the words.
  function langName(code){
    try {
      const n = new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code);
      if (n && n !== code) return n.charAt(0).toUpperCase() + n.slice(1);
    } catch(_){}
    return code.toUpperCase();
  }

  /* All of them, the device's own language first and the rest after in
     alphabetical order of language, so the common case is still the top of
     the list and the deliberate case is still reachable. */
  function voiceList(){
    if (!voiceCan()) return [];
    let all = [];
    try { all = window.speechSynthesis.getVoices() || []; } catch(_){ return []; }
    const mine = myLang();
    return all.slice().sort((x, y) => {
      const lx = langOf(x), ly = langOf(y);
      if (lx !== ly){
        if (lx === mine) return -1;
        if (ly === mine) return 1;
        return langName(lx) < langName(ly) ? -1 : 1;
      }
      const d = voiceScore(y) - voiceScore(x);
      if (d) return d;
      return (x.name || '') < (y.name || '') ? -1 : 1;
    });
  }

  // Grouped for the picker, in the order voiceList put them.
  function voiceGroups(){
    const out = [];
    voiceList().forEach(v => {
      const code = langOf(v);
      const last = out[out.length - 1];
      if (last && last.code === code) last.voices.push(v);
      else out.push({ code: code, label: langName(code), voices: [v] });
    });
    return out;
  }
  // True when the chosen voice does not speak the language Athena is written
  // in, which is a thing worth saying out loud rather than leaving to be
  // discovered.
  function voiceIsForeign(){
    const v = voicePick();
    return !!v && langOf(v) !== myLang();
  }
  /* Named voices, because the API has no gender and the name is all there
     is. These are the ones that actually ship with Windows, macOS, iOS,
     Android and Chrome, which covers nearly everybody; anything unknown
     simply scores neutral and keeps its place. */
  const SHE = ('zira hazel susan catherine linda eva heera elsa helena laura maria ' +
    'paulina irina sabina hortense samantha karen moira tessa fiona victoria allison ' +
    'ava vicki kathy serena nicky zoe alice amelie anna ellen joana luciana milena ' +
    'monica sara satu yuna melina lekha damayanti tracy aria jenny michelle sonia ' +
    'natasha clara libby denise'). split(' ');
  const HE = ('george james david mark richard daniel alex fred tom oliver lee rishi ' +
    'aaron nathan gordon ravi jorge diego thomas xander yuri otoya maged guy ryan ' +
    'william liam christopher eric brandon'). split(' ');
  const hasWord = (s, w) => new RegExp('(^|[^a-z])' + w + '([^a-z]|$)', 'i').test(s);

  /* 1 she, -1 he, 0 no idea. 'female' is checked before 'male' on purpose:
     the word female contains the word male, and a naive check calls every
     Google female voice a man. */
  function voiceSounds(v){
    const n = String((v && v.name) || '').toLowerCase();
    if (n.indexOf('female') !== -1 || n.indexOf('woman') !== -1) return 1;
    // Both as whole words. Samantha contains man, Normandy contains man,
    // and a substring test calls them both blokes.
    if (hasWord(n, 'male') || hasWord(n, 'man')) return -1;
    if (SHE.some(w => hasWord(n, w))) return 1;
    if (HE.some(w => hasWord(n, w))) return -1;
    return 0;
  }

  /* What Athena reaches for when nobody has chosen. A woman's voice first,
     then one that speaks the way the device does, because en-AU read in
     en-GB is subtly wrong all day in a way that is hard to put a finger on.
     The engine's own default is the last word, not the first: on Windows it
     is whichever voice was installed first, which is no recommendation. */
  function voiceScore(v){
    let n = 0;
    const g = voiceSounds(v);
    if (g > 0) n += 100; else if (g < 0) n -= 40;
    const full = String((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase();
    const vl = String((v && v.lang) || '').toLowerCase().replace('_', '-');
    if (full && vl === full) n += 30;
    else if (full && vl.slice(0, 2) === full.slice(0, 2)) n += 10;
    if (v && v.localService) n += 4;          // offline, and usually the better one
    if (v && v.default) n += 1;
    return n;
  }

  function voicePick(){
    const want = voicePrefs().name;
    const all = voiceList();
    if (!all.length) return null;
    const chosen = all.find(v => v.name === want);
    if (chosen) return chosen;
    return all.slice().sort((x, y) => voiceScore(y) - voiceScore(x))[0];
  }

  /* The permission, bought once. An empty utterance makes no sound and is
     not worth cancelling, and after it the page is allowed to speak for the
     rest of its life, including from inside a promise that resolved long
     after the tap that started it. */
  let voiceUnlocked = false;
  function voiceUnlock(){
    if (voiceUnlocked || !voiceCan()) return;
    voiceUnlocked = true;
    try {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      window.speechSynthesis.speak(u);
    } catch(_){}
  }

  // Said out loud, a time reads better spelt than punctuated, and a bare
  // dash in the middle of a sentence is read as nothing at all rather than
  // as the pause it was standing in for.
  function speakable(t){
    return String(t || '')
      .replace(/\u2014|\u2013/g, ', ')
      .replace(/\b(\d{1,2})(:(\d{2}))?(am|pm)\b/gi,
        (m, h, _c, mm, ap) => h + (mm && mm !== '00' ? ' ' + (+mm) : '') + ' ' + ap.toLowerCase().split('').join(' '))
      .replace(/\s+/g, ' ')
      .trim();
  }

  let speaking = '';           // a short tag naming what is being read, or ''
  let speakTimer = null;
  function speakStop(){
    musDuck(false);
    if (!voiceCan()) return;
    try { window.speechSynthesis.cancel(); } catch(_){}
    clearInterval(speakTimer); speakTimer = null;
    if (speaking){ speaking = ''; render(); }
  }

  /* The one way in. Everything that wants Athena to say something calls
     this, which is the whole point of its existing: the device's voice is
     behind it today and something better can be behind it tomorrow without
     a single caller changing. */
  // Hidden covers a locked screen, a minimised window, and another tab on
  // top. All three mean the same thing: nobody is listening.
  const unattended = () => typeof document !== 'undefined' && document.hidden;

  function say(text, tag){
    if (!voiceOn() || !voiceCan()) return false;
    if (unattended()) return false;
    const words = speakable(text);
    if (!words) return false;
    speakStop();                     // a new thing interrupts, it does not queue
    const p = voicePrefs();
    try {
      const u = new SpeechSynthesisUtterance(words);
      const v = voicePick();
      if (v){ u.voice = v; u.lang = v.lang; }
      u.rate = Math.min(2, Math.max(0.5, +p.rate || 1));
      u.pitch = Math.min(1.6, Math.max(0.5, +p.pitch || 1));
      speaking = tag || 'athena';
      musDuck(true);
      u.onend = u.onerror = () => {
        musDuck(false);
        if (speaking === (tag || 'athena')){ speaking = ''; render(); }
      };
      window.speechSynthesis.speak(u);
      /* Chrome stops speaking after about fifteen seconds unless it is
         poked, a bug old enough to vote. Resuming on a timer costs nothing
         and is the only reason a long brief finishes. */
      clearInterval(speakTimer);
      speakTimer = setInterval(() => {
        if (!window.speechSynthesis.speaking){ clearInterval(speakTimer); speakTimer = null; return; }
        try { window.speechSynthesis.pause(); window.speechSynthesis.resume(); } catch(_){}
      }, 9000);
      render();
      return true;
    } catch(_){ speaking = ''; return false; }
  }

  // Both places that offer to read the day use this, so they can never drift
  // into saying different things or looking like different controls.
  function briefBtnHTML(cls){
    if (!voiceOn() || !voiceCan()) return '';
    const going = speaking === 'brief';
    return '<button class="' + cls + (going ? ' talking' : '') + '" data-saybrief ' +
      'aria-label="' + (going ? 'Stop reading' : 'Read my day to me') + '" ' +
      'title="' + (going ? 'Stop reading' : 'Read my day to me') + '">' +
      (going ? SPKR_STOP : SPKR) + '</button>';
  }

  function announce(label){
    if (!undoState) return;
    undoState.label = label;
    clearTimeout(undoTimer);
    undoTimer = setTimeout(() => { undoState = null; render(); }, 12000);
  }
  const totalMins = list => list.reduce((a, tk) => a + (tk.mins || 0), 0);

  /* ==========================================================================
     Views
     ========================================================================== */
  /* The hours the day is drawn between. Six to half nine was a guess that
     suited nobody in particular, so it is a setting now.

     let, not const: everything that draws a day reads these, and they change
     when the setting does. dayWindow() is the only thing that writes them,
     and it is called wherever S arrives or changes.

     A window narrower than six hours is refused rather than clamped, because
     the failure it causes is invisible: blocks outside it simply stop being
     drawn, and a day that quietly loses half its contents is worse than a
     setting that will not take. */
  const DAY_FROM = '06:00', DAY_TO = '21:30', DAY_MIN = 6 * 60;
  let DS = mins(DAY_FROM), DE = mins(DAY_TO), SPAN = DE - DS;
  function dayWindow(){
    const p = (S && S.profile) || {};
    const s = mins(p.dayStart || DAY_FROM), e = mins(p.dayEnd || DAY_TO);
    const ok = e > s && (e - s) >= DAY_MIN;
    DS = ok ? s : mins(DAY_FROM);
    DE = ok ? e : mins(DAY_TO);
    SPAN = DE - DS;
  }

  // The hours actually in force, read the way the grid reads them. Setup used
  // to assume 7am to 9pm on a rerun, which quietly overwrote whatever had been
  // chosen in Settings. Anything asking the question now asks it here.
  function savedWindow(){
    const p = (S && S.profile) || {};
    const from = p.dayStart || DAY_FROM, to = p.dayEnd || DAY_TO;
    const s = mins(from), e = mins(to);
    return (e > s && (e - s) >= DAY_MIN) ? [from, to] : [DAY_FROM, DAY_TO];
  }

  function weekTotals(tot){
    const cats = S.categories;
    const all = cats.reduce((a,c) => a + (tot[c.id]||0), 0) || 1;
    let h = '<div class="wtot"><div class="balbar">' + cats.map(c =>
      tot[c.id] ? '<i style="width:'+(tot[c.id]/all*100)+'%;background:'+tint(c.color)+'"></i>' : '').join('') + '</div>';
    h += '<div class="balkey">' + cats.filter(c=>tot[c.id]).map(c =>
      '<span><b style="background:'+tint(c.color)+'"></b>'+esc(c.label)+' '+dur(tot[c.id])+'</span>').join('') + '</div>';
    const committed = cats.reduce((a,c) => a + (tot[c.id]||0), 0);
    h += '<p class="slack" style="padding-top:0">Across the week that is <b>'+dur(committed)+'</b> committed.</p></div>';
    return h;
  }

  // A real time grid over any set of days. Seven of them on a desktop, three on
  // a phone, where seven columns leave about 45px each and nothing is readable.
  /* A meeting is drawn, never edited. It gets its own lane down the right of
     the day rather than sitting among the blocks, because it is not one: you
     cannot move it, tick it or make it shorter, and dressing it up as a block
     would invite all three. The lane is what says at a glance how much of the
     day was decided by somebody else. */
  function meetHTML(m, px){
    const top = px(Math.max(m.sm, DS));
    const hgt = Math.max(16, px(Math.min(m.em, DE)) - top - 2);
    const of = m.of || 1, w = 100 / of, left = w * (m.lane || 0);
    const e = m.ev;
    const room = of === 1;
    const sub = (hgt >= 40 && room) ? clockOf(fmtM(m.sm)) + '\u2013' + clockOf(fmtM(Math.min(m.em, DE))) : '';
    const where = (hgt >= 58 && room && e.where) ? '<em>' + esc(e.where) + '</em>' : '';
    return '<div class="cmeet" style="top:' + top + 'px;height:' + hgt + 'px;' +
      'left:calc(' + left + '% + 3px);width:calc(' + w + '% - 6px)" ' +
      'title="' + esc(e.title + (e.where ? ' \u00b7 ' + e.where : '') + ' \u00b7 ' + e.from) + '">' +
      '<b>' + esc(e.title) + '</b>' + (sub ? '<em>' + sub + '</em>' : '') + where + '</div>';
  }

  const moreHTML = (laid, px) => (laid.extra || []).map(x =>
    '<div class="cmore" style="top:' + (px(x.at) + 2) + 'px">+' + x.n + '</div>').join('');

  // All-day entries have no place on a timed grid, so they sit above it.
  function allDayStrip(list){
    const ad = list.filter(isBanner);
    if (!ad.length) return '';
    return '<div class="cmeet-all">' + ad.map(m =>
      '<span title="' + esc(m.ev.title + ' \u00b7 ' + m.ev.from) + '">' + esc(m.ev.title) +
      (m.allDay ? '' : '<i>' + clockOf(fmtM(m.sm)) + '\u2013' + clockOf(fmtM(Math.min(m.em, DE))) + '</i>') +
      '</span>').join('') + '</div>';
  }

  function gridHTML(days, now, tot){
    const H = 680, px = m => (m - DS) / SPAN * H;
    const todayIdx = days.findIndex(d => dayKey(d) === dayKey(now));
    const t = todayIdx >= 0 ? (now.getHours()*60 + now.getMinutes()) : -1;
    let h = '<div class="calhead"><span class="sp"></span><span class="hs cols-'+days.length+'">' +
      days.map((d,i) => '<span'+(i===todayIdx?' class="td"':'')+'>'+SD[d.getDay()]+' '+d.getDate()+'</span>').join('') +
      '</span></div>';
    let hrs = '';
    for (let m = DS; m <= DE; m += 60) hrs += '<u style="top:'+px(m)+'px">'+clockOf(pad(Math.floor(m/60))+':00')+'</u>';
    let cols = '';
    days.forEach((dd, pos) => {
      const dk = dayKey(dd);
      const laidMeets = layMeets(meetingsOn(dd).filter(m => !isBanner(m)));
      let inner = '';
      for (let m = DS + 60; m < DE; m += 60) inner += '<div class="gl" style="top:'+px(m)+'px"></div>';
      // Blocks go inside a lane of their own once there are meetings to sit
      // beside. Without them the lane is the full width and nothing moves.
      inner += '<div class="clane">';
      blocksForDate(dd).filter(b => !b.allDay).forEach(b => {
        const st = Math.max(mins(b.s), DS), en = Math.min(mins(b.e), DE);
        if (en <= st) return;
        const col = catColor(b.c);
        if (b.step){
          inner += '<button class="cb cbstep" style="top:'+px(st)+'px;height:'+Math.max(20,(en-st)/SPAN*H-2)+'px;'+
            'background:'+col+'1F;border-left-color:'+col+'" data-gotogoal="'+b.step.gid+'">'+
            '<b>'+esc(b.t)+'</b><em>toward a goal</em></button>';
          return;
        }
        tot[b.c] = (tot[b.c]||0) + (mins(b.e) - mins(b.s));
        inner += '<button class="cb" style="top:'+px(st)+'px;height:'+Math.max(20,(en-st)/SPAN*H-2)+'px;'+
          'background:'+col+'2E;border-left-color:'+col+'" data-editinst="'+b.id+'|'+dk+'" '+
          'data-uid="'+b.id+'" data-dk="'+dk+'" data-sm="'+mins(b.s)+'" data-em="'+mins(b.e)+'" data-pos="'+pos+'">'+
          '<b>'+esc(b.t)+'</b><em>'+clockOf(b.s)+'–'+clockOf(b.e)+'</em><i class="rz"></i></button>';
      });
      inner += '</div>';
      if (laidMeets.length)
        inner += '<div class="cmlane">' + laidMeets.map(m => meetHTML(m, px)).join('') +
          moreHTML(laidMeets, px) + '</div>';
      if (pos === todayIdx && t >= DS && t <= DE) inner += '<div class="cbnow" style="top:'+px(t)+'px"></div>';
      cols += '<div class="calcol'+(pos===todayIdx?' td':'')+
        (laidMeets.length ? ' hasmeet lanes-'+laidMeets.widest : '')+'" '+
        'data-newon="'+dk+'">'+inner+'</div>';
    });
    // the drag handler reads the column dates straight off here
    return h + '<div class="cal"><div class="calhrs" style="height:'+H+'px">'+hrs+'</div>'+
      '<div class="calcols cols-'+days.length+'" data-dates="'+days.map(dayKey).join(',')+'" '+
      'style="height:'+H+'px">'+cols+'</div></div>';
  }

  function weekView(vd, now){
    const ORDER = [1,2,3,4,5,6,0];
    const monday = parseDay(weekKey(vd));
    const dates = {}, blocksByDay = {}, LBL = {};
    ORDER.forEach((d,i) => {
      const dd = new Date(monday); dd.setDate(monday.getDate()+i);
      dates[d] = dd;
      blocksByDay[d] = blocksForDate(dd).filter(b => !b.allDay);
      LBL[d] = SD[d] + ' ' + dd.getDate();
    });
    // The current-time marker only belongs on the week you're actually in.
    const thisWeek = weekKey(vd) === weekKey(now);
    const t = thisWeek ? (now.getHours()*60 + now.getMinutes()) : -1;
    const todayPos = thisWeek ? ORDER.indexOf(now.getDay()) : -1;
    const tot = {};
    let h = '';

    if (gridShown()){                       // desktop: the whole week at once
      h += gridHTML(ORDER.map(d => dates[d]), now, tot);
      h += weekTotals(tot);
      return h;
    }
    if (phoneGrid()){                       // phone: three readable days
      const days = [0,1,2].map(i => { const d = new Date(vd); d.setDate(vd.getDate()+i); return d; });
      h += gridHTML(days, now, tot);
      h += weekTotals(tot);
      return h;
    }

    // mobile strips: the whole week's shape at a glance
    h += '<div class="axis"><span>6am</span><span>9am</span><span>12pm</span><span>3pm</span><span>6pm</span><span>9pm</span></div>';
    ORDER.forEach((d, pos) => {
      const blocks = blocksByDay[d];
      const isToday = pos === todayPos;
      let segs = '';
      blocks.forEach(b => {
        const s = Math.max(mins(b.s), DS), e = Math.min(mins(b.e), DE);
        if (e <= s) return;
        if (!b.step) tot[b.c] = (tot[b.c]||0) + (mins(b.e) - mins(b.s));
        segs += '<i class="'+(b.step?'seg-step':'')+'" style="left:'+((s-DS)/SPAN*100)+'%;width:'+((e-s)/SPAN*100)+'%;background:'+catColor(b.c)+'"></i>';
      });
      // Meetings ride the same bar, drawn as a hollow band so a booked hour
      // reads differently from an hour you chose.
      meetingsOn(dates[d]).filter(m => !isBanner(m)).forEach(m => {
        const s = Math.max(m.sm, DS), e2 = Math.min(m.em, DE);
        if (e2 <= s) return;
        segs += '<i class="seg-meet" style="left:'+((s-DS)/SPAN*100)+'%;width:'+((e2-s)/SPAN*100)+'%"></i>';
      });
      if (isToday && t >= DS && t <= DE) segs += '<span class="wnow" style="left:'+((t-DS)/SPAN*100)+'%"></span>';
      h += '<div class="wrow'+(isToday?' today':'')+'"><span class="wday">'+LBL[d]+'</span>'+
        '<button class="wbar" data-day="'+d+'">'+segs+'</button></div>';
      if (openDay === d){
        h += '<div class="wlist">' + (blocks.length ? blocks.map(b =>
          '<button class="wl"'+(b.step ? ' data-gotogoal="'+b.step.gid+'"' : ' data-editinst="'+b.id+'|'+dayKey(dates[d])+'"')+'>'+
          '<span class="sw" style="background:'+catColor(b.c)+'"></span><span>'+esc(b.t)+(b.step?' <em class="steptag">· goal</em>':'')+'</span>'+
          '<em>'+clockOf(b.s)+'</em></button>').join('')
          : '<p class="park-empty" style="margin:0">Nothing on this day.</p>') +
          '<button class="wl wl-add" data-newon="'+dayKey(dates[d])+'">+ Add something</button></div>';
      }
    });
    h += weekTotals(tot);
    return h;
  }

  /* ---------- the whole rhythm: every block in one place ----------
     Blocks are otherwise only reachable on the day they fall on, so this is
     where you see and reshape the shape of your week. */
  function blocksManagerHTML(now){
    const today = dayKey(now);
    // How much work is pointed at each category, so a block can say what it
    // attracts rather than leaving you to hold it in your head. Appointments
    // are left out: they have their own time and never queue anywhere.
    const waiting = {};
    openTasks(now).filter(tk => !tk.at).forEach(tk => { waiting[tk.cat] = (waiting[tk.cat] || 0) + 1; });
    const all = S.events || [];
    const byTime = (a,b) => mins(a.start || '00:00') - mins(b.start || '00:00');
    const repeating = all.filter(e => e.rrule).slice().sort(byTime);
    const oneoff = all.filter(e => !e.rrule && e.date && e.date >= today)
      .slice().sort((a,b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : byTime(a,b)));
    const past = all.filter(e => !e.rrule && e.date && e.date < today).length;

    // A block is a piece of time, so draw it as one: the category colour down
    // its edge, the hours as the headline, a height that grows with how long it
    // runs, and the week it repeats on shown as seven days. Listed as plain rows
    // they read as tasks, which is exactly the wrong idea.
    const DAY1 = ['S','M','T','W','T','F','S'];
    const when = e => {
      if (!e.rrule){
        const x = parseDay(e.date);
        return '<span class="bcard-once">'+DAYS[x.getDay()]+' '+x.getDate()+' '+SHORT[x.getMonth()]+'</span>';
      }
      if (e.rrule.freq === 'monthly') return '<span class="bcard-once">Monthly, day '+(e.rrule.monthday || 1)+'</span>';
      const on = e.rrule.freq === 'daily' ? [0,1,2,3,4,5,6] : (e.rrule.weekdays || []);
      return '<span class="bcard-days'+(e.rrule.interval === 2 ? ' fort' : '')+'">'+
        DAY1.map((d, i) => '<span class="'+(on.indexOf(i) !== -1 ? 'on' : '')+'">'+d+'</span>').join('')+
        (e.rrule.interval === 2 ? '<em>every 2nd week</em>' : '')+'</span>';
    };
    const row = (e, dateCtx) => {
      const len = e.allDay ? 0 : Math.max(0, mins(e.end) - mins(e.start));
      // Longer blocks stand taller, but gently: a four hour block should read as
      // bigger than a half hour one without pushing everything else off screen.
      const tall = Math.round(Math.min(156, 76 + len * 0.19));
      return '<div class="bcard" style="--bc:'+catColor(e.cat)+';--bh:'+tall+'px">'+
        '<span class="bcard-edge"></span>'+
        '<button class="bcard-main" data-editinst="'+e.id+'|'+dateCtx+'">'+
          '<span class="bcard-top"><span class="bcard-title">'+esc(e.title)+'</span>'+
          '<span class="bcard-len">'+(e.allDay ? 'All day' : dur(len))+'</span></span>'+
          '<span class="bcard-time">'+(e.allDay ? '' : clockOf(e.start)+' to '+clockOf(e.end))+'</span>'+
          when(e)+
          // The category decides what flows into this block, which makes it the
          // most important thing about it. It used to be a coloured stripe and
          // nothing else, so you had to remember which colour meant what.
          '<span class="bcard-cat"><b></b>'+esc(catOf(e.cat).label)+
            (e.allDay ? '' : ' \u00b7 '+(waiting[e.cat] || 0)+' waiting')+'</span>'+
        '</button>'+
        '<button class="bcard-del" data-delevent="'+e.id+'" aria-label="Remove block">×</button>'+
      '</div>';
    };

    let h = '<div class="tasknote"><b>A block is time set aside for one part of your life.</b>'+
      '<span>Give it a category and every task of that category turns up inside it, ready to tick off, so you do them while you are already in that headspace. '+
      'The number on each block is how many tasks of its category are waiting. Blocks are the shape of your week; tasks fill it in.</span></div>';
    h += '<p class="slack">Everything that shapes your week. Tap one to change it, or add another.</p>';
    if (!all.length){
      h += '<p class="park-empty">No blocks yet. Add the things that give your day its shape, like a morning routine or a focus block.</p>';
    }
    if (repeating.length){
      h += '<h2>Repeating <span class="tcount">'+repeating.length+'</span></h2>';
      h += '<div class="blist">' + repeating.map(e => row(e, today)).join('') + '</div>';
    }
    if (oneoff.length){
      h += '<h2>Coming up once <span class="tcount">'+oneoff.length+'</span></h2>';
      h += '<div class="blist">' + oneoff.map(e => row(e, e.date)).join('') + '</div>';
    }
    h += '<div class="dayadd" style="margin-top:18px"><button data-newon="'+today+'">+ Add a block</button></div>';
    if (past) h += '<p class="slack" style="padding-top:14px">'+past+' one-off '+(past === 1 ? 'block has' : 'blocks have')+' already passed and are hidden here.</p>';
    return h;
  }

  /* How tall a thing on the rail should be.
     Not strictly proportional. A ten minute block still has to be tappable and
     a four hour one must not need scrolling past, so both ends are clamped and
     the middle is linear. The point is that the difference reads, not that a
     pixel is a minute.

     The slope is set so an hour lands just above the height a card occupies
     anyway, about 90px. Any gentler and everything under two hours sits at that
     floor and the difference never shows, which was the whole point. */
  const blockHeight = len => Math.round(Math.min(176, Math.max(56, 59 + len * 0.489)));
  const gapHeight   = len => Math.round(Math.min(120, Math.max(34, 26 + len * 0.30)));

  /* ==========================================================================
     The day as a grid.
     The same drawing as the week, one day wide: real hour lines, blocks placed
     and sized by the clock, a line at now. Because it is genuinely proportional
     here, the lines can be drawn and be right.

     A block is wide enough to hold its own detail, so what used to sit in a
     list lives inside the block: the tick, the time, and the tasks waiting in
     it. Overlapping blocks share the width rather than hiding each other.
     ========================================================================== */
  const DAY_H = 1120;                       // full size: 30 minutes is about 36px
  const DAY_H_MIN = 560;                    // below this it stops being readable
  /* What is above and below the grid inside its column: the shell's padding
     at the top, the date strip, and enough at the bottom that the last hour
     is not flush against the edge. Measured rather than derived, because the
     date strip's height depends on whether there is a Today button in it. */
  const DAY_CHROME = 132;
  function dayH(){
    if (typeof window === 'undefined' || !panelsOn()) return DAY_H;
    return Math.max(DAY_H_MIN, Math.min(DAY_H, window.innerHeight - DAY_CHROME));
  }
  let openDayBlock = null;                  // which block has its detail open

  // Blocks that overlap each other share the width. Worked out per cluster, so
  // one clash at 9am does not squeeze the whole day into half-width columns.

  /* ---------- the day, blocks and meetings together ----------
     They used to be laid out separately and given half the column each:
     blocks down the left, meetings down the right, for the whole day, the
     moment the day had a single meeting anywhere in it.

     In a 600 pixel column that was generous. In a 300 pixel one it is two
     cramped halves. Measured on a real day: the meeting half came to 85
     pixels to hold "BSTAR Commercial Workshop: New Clients Leading and
     Active Referral Partnerships", and the blocks were cut to about twenty
     characters each by one half hour meeting at eight in the morning.

     The flaw is that the split was global and the overlap is local. So it is
     one pass over both now, and width is shared only where two things
     genuinely sit across each other in time. A morning with nothing booked
     over it is full width. An hour with a meeting across it is two halves,
     for that run of overlapping things and no further.

     Nothing is hidden. A cluster four deep draws four quarters rather than
     three and a counter, because four narrow things is a true picture of a
     day with four things across each other and a counter is not.

     x.b for a block and x.ev for a meeting, so the two renderers read
     exactly the fields they always did. The week has its own layout and its
     own lanes: seven days of room is a different problem. */
  function layDay(blocks, meets){
    const items = blocks.map(b => ({ kind:'block', b: b, s: Math.max(mins(b.s), DS), e: Math.min(mins(b.e), DE) }))
      .concat(meets.map(m => Object.assign({}, m, {
        kind: 'meet', s: Math.max(m.sm, DS), e: Math.min(m.em, DE) })))
      .filter(x => x.e > x.s)
      // Start time, then longest first, then yours before somebody else's so
      // a block takes the left-hand lane when the two begin together.
      .sort((x, y) => x.s - y.s || y.e - x.e ||
        (x.kind === y.kind ? 0 : x.kind === 'block' ? -1 : 1));
    let i = 0;
    while (i < items.length){
      let end = items[i].e, j = i + 1;
      while (j < items.length && items[j].s < end){ end = Math.max(end, items[j].e); j++; }
      const cluster = items.slice(i, j), lanes = [];
      // Yours first, so the left of the column is always your own day.
      cluster.filter(x => x.kind === 'block')
        .concat(cluster.filter(x => x.kind === 'meet'))
        .forEach(x => {
          let lane = 0;
          while (lane < lanes.length && lanes[lane] > x.s) lane++;
          lanes[lane] = x.e; x.lane = lane;
        });
      cluster.forEach(x => { x.of = lanes.length; });
      i = j;
    }
    return items;
  }

  function dayGridHTML(vd, now, soonHomes){
    const dk = dayKey(vd);
    const isToday = dk === dayKey(now);
    const t = isToday ? (now.getHours() * 60 + now.getMinutes()) : -1;
    const GRID_H = dayH();
    const px = m => (m - DS) / SPAN * GRID_H;
    const all = blocksForDate(vd);
    const allDay = all.filter(b => b.allDay);
    // Anything all day, or longer than most of one, is a banner above the
    // grid rather than a column down it, so it never enters the layout.
    const dmeets = meetingsOn(vd);
    const laidAll = layDay(all.filter(b => !b.allDay), dmeets.filter(m => !isBanner(m)));
    const laid = laidAll.filter(x => x.kind === 'block');
    // Outline the block whose contents are showing, so you can see which it is.
    const shown = detailBlock(vd, now), shownKey = shown ? String(shown.uid || shown.id) : '';

    let h = '';
    if (allDay.length){
      h += '<div class="allday">' + allDay.map(b =>
        '<button class="adchip" data-editinst="'+b.id+'|'+dk+'" style="border-color:'+catColor(b.c)+'55">'+
        '<span class="sw" style="background:'+catColor(b.c)+'"></span>'+esc(b.t)+'</button>').join('') + '</div>';
    }

    let hrs = '', lines = '';
    for (let m = DS; m <= DE; m += 60){
      hrs += '<u style="top:'+px(m)+'px">'+clockOf(pad(Math.floor(m/60))+':00')+'</u>';
      if (m > DS) lines += '<div class="gl" style="top:'+px(m)+'px"></div>';
    }

    // The hour lines stay on the column itself. Only the blocks go into the
    // lane, or they would stop short wherever a meeting pushed them in.
    let body = '';
    laid.forEach(x => {
      const b = x.b, hgt = Math.max(22, px(x.e) - px(x.s) - 2);
      const col = catColor(b.c);
      const isStep = !!b.step, isTask = !!b.task, isRoutine = !!b.routine;
      const rp = isRoutine ? routineProgress(b.routine, vd) : null;
      const done = isStep ? isDone('w:' + b.step.sid, weekKey(vd))
                 : isTask ? taskDone(b.task, vd)
                 : isRoutine ? (rp.total > 0 && rp.done === rp.total)
                 : isDone(b.id, dk);
      const live = t >= x.s && t < x.e;
      const doneAct = isStep ? 'data-stepweek="'+b.step.gid+':'+b.step.sid+'|'+dk+'"'
                    : isTask ? 'data-tasktoggle="'+b.task.id+'|'+dk+'"'
                    : isRoutine ? 'data-routinedone="'+b.routine.id+'|'+dk+'"'
                    : 'data-done="'+b.id+'|'+dk+'"';
      const waiting = tasksForBlock(b, vd).filter(tk => taskIsSoon(tk, vd, soonHomes) || pinnedTo(tk, b, vd));
      const w = 100 / (x.of || 1), left = w * (x.lane || 0);
      body += '<div class="dblk'+(done ? ' done' : '')+(live ? ' live' : '')+(justDone === b.id ? ' just' : '')+
        (shownKey === String(b.uid || b.id) ? ' sel' : '')+
        // Too short for the usual padding. Said here because only here is the
        // height known; CSS cannot ask how tall something turned out.
        (hgt < 34 ? ' squat' : '')+
        // Picked means you chose it, not just that it is on now. On a touch
        // screen only a picked block can be moved.
        (openDayBlock && openDayBlock === String(b.uid || b.id) ? ' picked' : '')+'" '+
        'data-blockid="'+esc(String(b.uid || b.id))+'"'+
        // An appointment can be dragged back to the pile to lose its time.
        (isTask ? ' draggable="true" data-dragtask="'+b.task.id+'"' : '')+
        ' style="top:'+px(x.s)+'px;height:'+hgt+'px;left:calc('+left+'% + 3px);width:calc('+w+'% - 6px);'+
        'background:'+col+'2E;border-left-color:'+col+'">'+
        (hgt >= 22 ? '<button class="dtick" '+doneAct+' style="'+(done ? 'background:'+col+';border-color:'+col : 'border-color:'+col)+'" '+
          'aria-label="'+(done ? 'Undo ' : 'Tick off ')+esc(b.t)+'">'+TICK+'</button>' : '')+
        '<button class="dmain" data-dayblock="'+esc(b.uid || b.id)+'">'+
          '<b>'+esc(b.t)+(isRoutine ? ' <em class="dcount">'+rp.done+'/'+rp.total+'</em>' : '')+'</b>'+
          (hgt >= 40 ? '<em>'+clockOf(b.s)+' – '+clockOf(b.e)+'</em>' : '')+
          (waiting.length && hgt >= 56 ? '<em class="dtasks">'+waiting.length+' task'+(waiting.length !== 1 ? 's' : '')+
            (totalMins(waiting) ? ' · '+dur(totalMins(waiting)) : '')+'</em>' : '')+
        '</button>'+
        // A goal step belongs to its goal, so it is not draggable here.
        // Everything else can be moved, and pulled longer from its bottom edge.
        (isStep ? '' : '<i class="drz"></i>')+
        '</div>';
    });
    // Blocks and meetings sit in the same column and were given their widths
    // by the same pass, so neither needs a lane of its own to live in.
    body = lines + body +
      laidAll.filter(x => x.kind === 'meet').map(m => meetHTML(m, px)).join('');
    if (isToday && t >= DS && t <= DE) body += '<div class="cbnow" style="top:'+px(t)+'px"></div>';

    h += allDayStrip(dmeets);
    h += '<div class="daygrid"><div class="calhrs" style="height:'+GRID_H+'px">'+hrs+'</div>'+
      '<div class="dcol" style="height:'+GRID_H+'px" '+
      'data-newon="'+dk+'">'+body+'</div></div>';
    return h;
  }

  /* What will not fit inside a block. A half hour block is about 36px tall,
     which holds a name and a time and nothing else, so the tasks waiting in it
     and a routine's steps open underneath the grid rather than being crammed in
     or, worse, lost. Defaults to whatever is happening now, so on most days the
     right thing is already open. */
  // Which block's detail is showing: the one you picked, or before you have
  // picked one, whatever is happening now. '' means you closed it.
  function detailBlock(vd, now){
    const t = dayKey(vd) === dayKey(now) ? (now.getHours() * 60 + now.getMinutes()) : -1;
    const blocks = blocksForDate(vd).filter(b => !b.allDay);
    let b = openDayBlock ? blocks.find(x => String(x.uid || x.id) === openDayBlock) : null;
    if (!b && openDayBlock === null) b = blocks.find(x => t >= mins(x.s) && t < mins(x.e));
    return b || null;
  }

  function dayDetailHTML(vd, now, soonHomes){
    const dk = dayKey(vd);
    const isToday = dk === dayKey(now);
    const t = isToday ? (now.getHours() * 60 + now.getMinutes()) : -1;
    const key = b => String(b.uid || b.id);
    const b = detailBlock(vd, now);
    if (!b) return '';

    const col = catColor(b.c);
    const live = t >= mins(b.s) && t < mins(b.e);
    const ref = b.task ? 'tk_' + b.task.id : (b.routine ? 'ro_' + b.routine.id : b.id);
    const spent = spentOnDay(ref, dk), planned = mins(b.e) - mins(b.s);
    let h = '<div class="ddet" style="--dc:'+col+'">'+
      '<div class="ddet-h"><b>'+esc(b.t)+'</b><span>'+clockOf(b.s)+' – '+clockOf(b.e)+
      (live ? ' · now' : '')+
      (spent ? ' · <b class="dspent'+(spent > planned * 1.25 ? ' over' : '')+'">'+dur(spent)+' tracked</b>' : '')+'</span>'+
      '<button class="ddet-x" data-dayclose aria-label="Close">×</button></div>';

    if (b.routine){
      const hs = routineHabits(b.routine);
      h += hs.length
        ? '<div class="rsteps">' + hs.map(hb => {
            const hcol = catColor(hb.c);
            if (hb.target){
              const v = compVal(hb.id, dk) || 0;
              let pips = '';
              for (let i = 0; i < hb.target; i++)
                pips += '<span class="pip'+(i<v?' on':'')+'" style="'+(i<v?'background:'+hcol+';border-color:'+hcol:'')+'"></span>';
              return '<button class="rstep'+(v>=hb.target?' done':'')+'" data-pip="'+hb.id+':'+hb.target+'">'+
                '<span class="rmark" style="border-color:'+hcol+'"></span><span class="rl">'+esc(hb.l)+'</span>'+
                '<span class="pips">'+pips+'</span></button>';
            }
            const on = isDone(hb.id, dk);
            return '<button class="rstep'+(on?' done':'')+(justDone===hb.id?' just':'')+'" data-done="'+hb.id+'">'+
              '<span class="rmark" style="'+(on?'background:'+hcol+';border-color:'+hcol:'border-color:'+hcol)+'">'+TICK+'</span>'+
              '<span class="rl">'+esc(hb.l)+'</span></button>';
          }).join('') + '</div>'
        : '<p class="tfit quiet">No habits in this routine yet.</p>';
      return h + '<div class="ddet-act"><button class="linkish" data-gotoroutine="'+b.routine.id+'">Edit this routine</button></div></div>';
    }
    if (b.step)
      return h + '<p class="tfit quiet">A step toward a goal.</p>'+
        '<div class="ddet-act"><button class="linkish" data-gotogoal="'+b.step.gid+'">Open the goal</button></div></div>';
    if (b.task)
      return h + '<p class="tfit quiet">An appointment: a task with a time of its own.</p>'+
        '<div class="ddet-act"><button class="linkish" data-taskedit="'+b.task.id+'">Edit this task</button></div></div>';

    const bt = tasksForBlock(b, vd);
    // Something you put here by hand is never folded away as "later". You have
    // already said this is where it goes.
    const soon = bt.filter(tk => taskIsSoon(tk, vd, soonHomes) || pinnedTo(tk, b, vd));
    const later = bt.filter(tk => soon.indexOf(tk) === -1);
    const est = totalMins(soon), room = mins(b.e) - mins(b.s);
    if (soon.length){
      if (est) h += '<div class="tfit'+(est > room ? ' over' : '')+'">'+
        (est > room ? dur(est)+' of tasks, only '+dur(room)+' here'
                    : dur(est)+' of tasks in a '+dur(room)+' block')+'</div>';
      // Saying it is overfull without offering to fix it is only half helpful.
      if (est > room)
        h += '<button class="linkish spreadbtn" data-spread="'+esc(key(b))+'">Keep what fits here, move the rest to the next '+
          esc(catOf(b.c).label)+' blocks</button>';
      h += '<div class="tlist inblock">'+soon.map(tk => taskRow(tk, vd, true)).join('')+'</div>';
    } else {
      h += '<p class="tfit quiet">Nothing waiting in '+esc(catOf(b.c).label)+' right now.</p>';
    }
    if (later.length){
      const open = openBlockLater === key(b);
      h += '<button class="taskchip later'+(open?' on':'')+'" data-blocklater="'+key(b)+'">+'+later.length+' later<em>'+(open?'▴':'▾')+'</em></button>';
      if (open) h += '<div class="tlist inblock">'+later.map(tk => taskRow(tk, vd, true)).join('')+'</div>';
    }
    let act = '<div class="ddet-act"><button class="linkish" data-editinst="'+b.id+'|'+dk+'">Edit this block</button>';
    if (cal.accounts.length && !b.step && !b.task && !b.routine){
      const evt = findEvent(b.id);
      if (mirrorId(evt, dk))
        act += '<button class="linkish" data-unmirror="'+b.id+'|'+dk+'">Take out of Outlook</button>';
      else if (writeAccount())
        act += '<button class="linkish" data-mirror="'+b.id+'|'+dk+'">Put in Outlook</button>';
      else
        act += '<button class="linkish" data-settings>Choose a calendar to add to</button>';
    }
    return h + act + '</div></div>';
  }

  /* The longest stretch of blocks with no real gap between them. Athena can see
     this coming and it costs nothing to mention it, which is a kinder thing to
     do than let someone find out at four o'clock. */
  function longestRun(blocks){
    const list = blocks.filter(b => !b.allDay).slice().sort((a, b) => mins(a.s) - mins(b.s));
    let best = null, from = null, to = null;
    list.forEach(b => {
      const s = mins(b.s), e = mins(b.e);
      if (from === null){ from = s; to = e; }
      else if (s - to <= 10){ to = Math.max(to, e); }        // a ten minute gap is not a break
      else { if (!best || to - from > best.mins) best = { mins: to - from, from: fmtM(from), at: fmtM(to) }; from = s; to = e; }
    });
    if (from !== null && (!best || to - from > best.mins)) best = { mins: to - from, from: fmtM(from), at: fmtM(to) };
    return best;
  }

  /* ---- how the day actually went ----
     Athena collects all of this and has never once shown it back. A day you
     kept is worth seeing whole, and a day you did not is worth seeing honestly
     rather than letting it roll quietly into tomorrow. */
  let reviewOpen = false;

  function dayReviewHTML(vd){
    const dk = dayKey(vd);
    const blocks = blocksForDate(vd).filter(b => !b.allDay);
    const kept = [], missed = [];
    blocks.forEach(b => {
      let done;
      if (b.step) done = isDone('w:' + b.step.sid, weekKey(vd));
      else if (b.task) done = taskDone(b.task, vd);
      else if (b.routine){ const p = routineProgress(b.routine, vd); done = p.total > 0 && p.done === p.total; }
      else done = isDone(b.id, dk);
      (done ? kept : missed).push(b);
    });
    const habits = activeHabits(vd);
    const habitsDone = habits.filter(hb => isDone(hb.id, dk, hb.target));
    const tasksDone = (S.tasks || []).filter(tk => taskDone(tk, vd) && (tk.doneAt === dk || !!tk.repeat));

    // Planned against tracked, by category. This is the number that makes every
    // estimate in Athena mean something.
    const spent = spentDay(dk), byCat = {};
    Object.keys(spent).forEach(ref => {
      let cat = null;
      if (ref.indexOf('tk_') === 0){ const tk = findTask(ref.slice(3)); cat = tk && tk.cat; }
      else if (ref.indexOf('ro_') === 0){ const r = routinesAll().find(x => x.id === ref.slice(3)); cat = r && r.cat; }
      else { const ev = findEvent(ref); cat = ev && ev.cat; }
      byCat[cat || 'other'] = (byCat[cat || 'other'] || 0) + spent[ref];
    });
    const tracked = Object.keys(byCat).reduce((a, k) => a + byCat[k], 0);
    const planned = blocks.filter(b => !b.step && !b.task).reduce((a, b) => a + (mins(b.e) - mins(b.s)), 0);

    let h = '<div class="review"><div class="review-h"><b>How today went</b>'+
      '<button class="ddet-x" data-reviewclose aria-label="Close">×</button></div>';
    h += '<div class="rvrow"><span class="rvn">'+kept.length+'</span><span class="rvl">of '+blocks.length+' block'+(blocks.length!==1?'s':'')+' kept</span></div>';
    if (habits.length)
      h += '<div class="rvrow"><span class="rvn">'+habitsDone.length+'</span><span class="rvl">of '+habits.length+' habit'+(habits.length!==1?'s':'')+'</span></div>';
    if (tasksDone.length)
      h += '<div class="rvrow"><span class="rvn">'+tasksDone.length+'</span><span class="rvl">task'+(tasksDone.length!==1?'s':'')+' finished</span></div>';

    if (tracked){
      h += '<div class="rvbar-h">'+dur(tracked)+' tracked'+(planned ? ' against '+dur(planned)+' planned' : '')+'</div>';
      h += '<div class="balbar">' + Object.keys(byCat).map(cid => {
        const c = S.categories.find(x => x.id === cid);
        return '<i style="width:'+(byCat[cid]/tracked*100)+'%;background:'+(c ? tint(c.color) : '#8A867F')+'"></i>';
      }).join('') + '</div>';
      h += '<div class="balkey">' + Object.keys(byCat).map(cid => {
        const c = S.categories.find(x => x.id === cid);
        return '<span><b style="background:'+(c ? tint(c.color) : '#8A867F')+'"></b>'+
          esc(c ? c.label : 'Other')+' '+dur(byCat[cid])+'</span>';
      }).join('') + '</div>';
    } else {
      h += '<p class="tfit quiet">No time tracked today. Aim the focus timer at a block and this fills itself in.</p>';
    }

    if (missed.length){
      h += '<div class="rvbar-h">Left undone</div><ul class="rvlist">' +
        missed.slice(0, 6).map(b => '<li>'+esc(b.t)+'<em>'+clockOf(b.s)+'</em></li>').join('') +
        (missed.length > 6 ? '<li class="more">and '+(missed.length - 6)+' more</li>' : '') + '</ul>';
    } else if (blocks.length){
      h += '<p class="tfit quiet">Every block kept. That is the whole day.</p>';
    }
    return h + '</div>';
  }

  function dayRail(vd, now, want){
    const isToday = dayKey(vd) === dayKey(now);
    // Only "today" has a live moment; other days render as plain, unstyled time.
    const t = isToday ? (now.getHours()*60 + now.getMinutes()) : -1;
    const dk = dayKey(vd);
    const all = blocksForDate(vd);
    const allDay = all.filter(b => b.allDay);
    const blocks = all.filter(b => !b.allDay);

    // Scanned once here: both the block queues and the "nowhere to go" list
    // need to know when each category next has a block.
    const soon = upcomingHomes(vd);
    const items = [];
    blocks.forEach((b,i) => {
      items.push({ type:'block', b:b });
      const nx = blocks[i+1];
      if (nx){ const g = mins(nx.s) - mins(b.e); if (g >= 30) items.push({ type:'gap', from:mins(b.e), to:mins(nx.s), next:nx }); }
    });
    const openTotal = items.filter(x=>x.type==='gap').reduce((a,x)=>a+(x.to-x.from),0);
    // Goal steps and timed tasks don't count as "booked": both commonly sit
    // inside a block that already claimed that time, and counting them would
    // book the same hour twice.
    const timed = blocks.filter(b => !b.step && !b.task);
    const booked = timed.reduce((a,b)=>a+(mins(b.e)-mins(b.s)),0);
    const split = {};
    timed.forEach(b => { split[b.c] = (split[b.c]||0) + (mins(b.e)-mins(b.s)); });

    let h = '';
    if (isToday){
      // A second miss goes above the chips, not among them. The whole idea is
      // that it is the one thing worth doing next, and a chip in a row of
      // chips is the one thing you scroll past.
      // The offer sits above To place where there is a column for it, since
      // that is where it would land what it is offering to move.
      if (!twoPanels()) h += offerHTML(now);
      h += slipHTML(now);
      // Habits sit with the ring they count toward. Only today's: a tick here
      // always lands on today, so offering them on another day would mislead.
      // A habit inside a routine is ticked in its routine's block instead.
      if (looseHabits().some(x => !x.w)){
        const every = looseHabits().filter(x => !x.w);
        const kept = every.filter(hb => isDone(hb.id, dayKey(now), hb.target)).length;
        h += foldHTML('habits',
          'Every day',
          kept + ' of ' + every.length + ' kept',
          chipsHTML(now, false),
          '<button class="pomo-q fold-q" data-why="habits" aria-label="How the habits work" ' +
          'title="How the habits work">?</button>');
      }
      // Beneath them, and only on the day you are actually on. A weekly chip
      // is the same tick all week, so it belongs with today rather than with
      // a Thursday you are merely looking at.
      if (looseHabits().some(x => x.w)) h += '<h2 class="dayhab-h">This week</h2>' + chipsHTML(now, true);
    }
    if (booked){
      const bar = '<div class="balbar">' + S.categories.map(c =>
        split[c.id] ? '<i style="width:'+(split[c.id]/booked*100)+'%;background:'+tint(c.color)+'"></i>' : '').join('') + '</div>' +
        '<div class="balkey">' + S.categories.filter(c=>split[c.id]).map(c =>
        '<span><b style="background:'+tint(c.color)+'"></b>'+esc(c.label)+' '+dur(split[c.id])+'</span>').join('') + '</div>';
      const parts = S.categories.filter(c => split[c.id]).length;
      h += foldHTML('shape',
        'Today asks for <b>'+dur(booked)+'</b>, and leaves <b>'+dur(openTotal)+'</b> open in between.',
        'across ' + parts + ' part' + (parts !== 1 ? 's' : '') + ' of your life',
        bar, wxLineHTML(vd));
    } else {
      h += wxLineHTML(vd);
      h += '<p class="slack">Nothing scheduled '+(isToday ? 'today' : 'this day')+'. '+
        '<button class="linkish" data-newon="'+dk+'">Add something</button>, or enjoy the open day.</p>';
    }

    // A long unbroken run is worth noticing before you live it, not after.
    const run = longestRun(blocks);
    if (run && run.mins >= 180)
      h += '<p class="breakhint">'+dur(run.mins)+' back to back from '+clockOf(run.from)+
        '. <button class="linkish" data-addbreak="'+run.at+'|'+dk+'">Put a break in</button></p>';

    // Everything so far is the day described rather than the day itself, and
    // it stays in the middle column with the assistant.
    const head = h; h = '';

    // The day drawn as a grid: hour lines, blocks placed and sized by the clock,
    // a line at now. Detail that will not fit inside a block opens underneath it.
    h += dayGridHTML(vd, now, soon);
    // Where there is a capture column the detail lives in it, beside the grid.
    // Drawn here as well it would sit a whole day's height below, out of
    // sight, looking like it had not changed.
    if (!twoPanels()) h += dayDetailHTML(vd, now, soon);

    // On a phone, the block you tapped gets a bar at the foot of the screen.
    // Tapping does not scroll you down to the detail, because that would carry
    // the block away just as you went to move it. The bar offers the jump.
    if (!panelsOn() && openDayBlock){
      const pb = detailBlock(vd, now);
      if (pb){
        const n = (pb.step || pb.task || pb.routine) ? 0 :
          tasksForBlock(pb, vd).filter(tk => taskIsSoon(tk, vd, soon) || pinnedTo(tk, pb, vd)).length;
        h += '<div class="pickbar" style="--dc:'+catColor(pb.c)+'">'+
          '<span class="pb-t"><b>'+esc(pb.t)+'</b>'+(pb.step ? '' : '<em>Drag it to move it</em>')+'</span>'+
          '<button class="pb-go" data-blkjump>'+(n ? n+' task'+(n !== 1 ? 's' : '') : 'Details')+' ↓</button>'+
          '<button class="pb-x" data-dayclose aria-label="Put it down">×</button></div>';
      }
    }

    // The grid, and on a phone the two things that only make sense directly
    // under it. This is the part that moves to a column of its own.
    const grid = h; h = '';

    // Athena promises that tasks find their own way into your day. When a task's
    // category has no block today there is nowhere for it to land, and it would
    // otherwise vanish from this screen entirely. Say so, rather than quietly
    // breaking the promise.
    // Only where there is no To place panel to say it in, which is a phone.
    const homeless = twoPanels() ? [] : homelessTasks(vd);
    if (homeless.length){
      const names = {};
      homeless.forEach(tk => { const c = S.categories.find(x => x.id === tk.cat); names[c ? c.label : 'Other'] = 1; });
      const where = esc(Object.keys(names).join(', '));
      const many = homeless.length !== 1;
      h += '<div class="homeless"><div class="homeless-h">'+
        '<b>'+homeless.length+' task'+(many ? 's' : '')+' with nowhere to go</b>'+
        '<span>Nothing scheduled for '+where+' between now and when '+
        (many ? 'these are' : 'this is')+' due. Tick them off here, or give them '+
        'somewhere to live.</span></div>'+
        '<div class="tlist">'+homeless.map(tk => taskRow(tk, vd, true)).join('')+'</div>'+
        '<button class="linkish" data-newon="'+dk+'">Add a block for today</button></div>';
    }

    if (reviewOpen) h += dayReviewHTML(vd);

    h += '<div class="dayadd">' + snapBtn('ai-btn') +
      '<button data-newon="'+dk+'">+ New event</button>'+
      '<button class="ai-btn" data-aiopen>✦ Dump a list</button>'+
      // An ordinary button all day, and the obvious one to press once the
      // evening it belongs to has arrived and it has not been answered yet.
      (isToday ? '<button'+((now.getHours() >= eveHour() && !tomorrowSorted()) ? ' class="go"' : '')+
        ' data-tomorrow>Wrap up the day</button>' : '')+
      (reviewOpen ? '' : '<button data-review>How today went</button>')+'</div>';

    // 'grid' is the left column, 'page' is the middle with the grid taken out,
    // and nothing at all is the phone, where the three are one column again.
    return want === 'grid' ? grid : want === 'page' ? head + h : head + grid + h;
  }

  /* ---------- setting up tomorrow ----------
     Athena could already tell you how today went, and it could already fill
     tomorrow's blocks. What it had no way to do was the five minutes in the
     evening where those two meet: deciding what happens to the things you did
     not get to, and seeing tomorrow whole before you are standing in it.

     Nothing moves on its own. Automatic rollover is how tomorrow quietly fills
     with a fortnight of avoidance, and the whole point of this screen is that
     every leftover gets looked at once and answered. */
  let tomorrowOpen = false;
  // What has been decided for each loose end, by key: 'move', 'drop' or absent
  // for leave it where it is, which is also what happens if you change nothing.
  let tmrw = {};

  // The hour the evening belongs to. A setting of its own when nudges land;
  // until then, eight o'clock, which is when most people stop planning today.
  const eveHour = () => {
    const n = (S.profile && S.profile.nudges) || {};
    const h = parseInt(String(n.eveningAt || '').slice(0, 2), 10);
    return (h >= 0 && h <= 23) ? h : 20;
  };
  const tomorrowDate = () => { const d = clock(); d.setHours(0,0,0,0); d.setDate(d.getDate() + 1); return d; };
  // Whether tonight's tomorrow has already been dealt with, so the button can
  // stop asking once it has been answered.
  const tomorrowSorted = () => ((S.profile || {}).sortedFor === dayKey(tomorrowDate()));

  /* Everything today is about to leave behind. Two kinds, because they deserve
     different answers: a task can be moved, left or dropped, while a block that
     has already been and gone can only be put on tomorrow or let go. */
  function looseEnds(){
    const now = clock(), today = clock(); today.setHours(0,0,0,0);
    const dk = dayKey(today), nowM = now.getHours() * 60 + now.getMinutes();

    const tasks = (S.tasks || []).filter(tk => {
      if (tk.repeat || taskDone(tk, today) || asleep(tk, today)) return false;   // repeating things do not roll
      // Later tonight has not been missed yet either, by the clock or by a deadline.
      if (taskAtOn(tk, today) && mins(tk.at) > nowM) return false;
      if (tk.hard && hardOK(tk) && tk.due === dk && mins(hardClose(tk)) > nowM) return false;
      const due = tk.due && tk.due <= dk;
      const pinned = tk.pin && tk.pin.d === dk;               // put in a block today, never ticked
      return !!(due || pinned);
    }).sort(taskSorter(today));

    // Only blocks that have actually finished. A block at nine tonight has not
    // been missed yet, and calling it a loose end at eight would be a lie.
    const blocks = blocksForDate(today).filter(b => {
      if (b.allDay || b.step || b.task || b.routine) return false;
      if (mins(b.e) > nowM) return false;
      return !isDone(b.id, dk);
    });
    return { tasks: tasks, blocks: blocks };
  }

  /* What can be done with each. Nothing arrives already chosen: a row that
     looks answered before it has been read is a row nobody reads. Athena says
     what it would do and puts that button first, and doing nothing is what you
     get by touching nothing. A row you have answered leaves the list, so what
     is left on screen is exactly what still needs you. */
  const TM_PICKING = 'move';                        // chosen another day, not yet which
  const tmrwDone = key => {
    const v = tmrw[key];
    return !!v && v !== TM_PICKING;
  };
  const tmrwDay = key => {
    const v = tmrw[key] || '';
    return v.indexOf('day:') === 0 ? v.slice(4) : '';
  };
  const WRAP_FULL = 420;
  const wrapDays = () => [0, 1, 2, 3, 4, 5, 6].map(i => { const d = tomorrowDate(); d.setDate(d.getDate() + i); return d; });
  const wrapDayName = k => k === dayKey(tomorrowDate()) ? 'Tomorrow' : DAYS[parseDay(k).getDay()];

  function wrapRows(){
    const l = looseEnds();
    return l.tasks.map(tk => ({ key: 'task:' + tk.id, title: tk.title, tk: tk }))
      .concat(l.blocks.map(b => ({ key: 'block:' + b.id, title: b.t, b: b })));
  }

  // The first block on a day that is for this kind of task and has room for it.
  function wrapFit(tk, D, used){
    const dk = dayKey(D), need = tk.mins || 30;
    return blocksForDate(D).filter(b => !b.allDay && !b.step && !b.task && !b.routine && blockKey(b) === homeKey(tk)).find(b => {
      const pins = (S.tasks || []).filter(x => x.id !== tk.id && x.pin && x.pin.b === b.id && x.pin.d === dk && !x.doneAt).reduce((n, x) => n + (x.mins || 30), 0);
      return mins(b.e) - mins(b.s) - pins - ((used || {})[b.id + '|' + dk] || 0) >= need;
    }) || null;
  }

  /* Where Athena would put each leftover, and why, worked through in order so
     two of them are never promised the same half hour. Some get no answer on
     purpose: a deadline that has shut, and anything two weeks late, are
     questions about whether and not about when. */
  function wrapPlan(rows){
    const out = {}, used = {}, days = wrapDays(), dk = dayKey(clock()), first = dayKey(days[0]);
    // What a day already carries: its hours, and the tasks due on it with no
    // hour yet. Seven hours is where the briefing starts calling a day full.
    const load = {};
    days.forEach(D => {
      const k = dayKey(D);
      load[k] = DE - DS - openWindows(D).reduce((n, w) => n + w.e - w.s, 0) +
        (S.tasks || []).filter(x => x.due === k && !x.repeat && !x.doneAt && !x.at && !x.pin).reduce((n, x) => n + (x.mins || 30), 0);
    });
    const say = (r, k, why) => { out[r.key] = { v: k === first ? 'tomorrow' : 'day:' + k, label: wrapDayName(k), why: why }; };
    rows.forEach(r => {
      if (r.b){
        const ev = findEvent(r.b.id), s = mins(r.b.s), e = mins(r.b.e);
        if (ev && ev.rrule){
          const D = days.find(d => blocksForDate(d).some(b => b.id === r.b.id));
          out[r.key] = { v: 'letgo', label: 'Let it go', why: D ? 'It comes round again ' + (dayKey(D) === first ? 'tomorrow' : 'on ' + wrapDayName(dayKey(D))) + '.' : 'It repeats, so it will come round again.' };
          return;
        }
        const D = days.find(d => openWindows(d).some(w => w.s <= s && w.e >= e));
        if (D) say(r, dayKey(D), wrapDayName(dayKey(D)) + ' is free at the same time.');
        return;
      }
      const tk = r.tk, over = tk.due && tk.due < dk ? daysBetween(tk.due, dk) : 0, need = tk.mins || 30;
      if (tk.hard && hardOK(tk)){ out[r.key] = { why: 'Must not miss, and it has closed. Did it happen, or does it need a new date?' }; return; }
      if (over >= 14){ out[r.key] = { why: over + ' days over. Is it still worth doing?' }; return; }
      const late = over ? dueLabel(tk.due, clock(), tk.dateType).text + '. ' : '';
      if (tk.at){
        const s = mins(tk.at), D = days.find(d => openWindows(d).some(w => w.s <= s && w.e >= s + need));
        if (D) say(r, dayKey(D), late + wrapDayName(dayKey(D)) + ' is free at ' + clockOf(tk.at) + ' too.');
        return;
      }
      // Its own kind of block first, since that is time already set aside for it.
      for (let i = 0; i < days.length; i++){
        const b = wrapFit(tk, days[i], used), k = dayKey(days[i]);
        if (!b) continue;
        used[b.id + '|' + k] = (used[b.id + '|' + k] || 0) + need;
        say(r, k, late + 'There is room in ' + b.t + (i ? ' on ' + wrapDayName(k) : ' tomorrow') + '.');
        return;
      }
      const can = trackOf(tk.cat) === 'work' ? days.filter(d => d.getDay() % 6) : days, fits = D => load[dayKey(D)] + need <= WRAP_FULL;
      // When the whole week is full, the lightest day in it is still an answer.
      const D = can.find(fits) || can.reduce((b, d) => load[dayKey(d)] < load[dayKey(b)] ? d : b);
      const k = dayKey(D), room = fits(D);
      load[k] += need;
      say(r, k, late + (!room ? 'It is a full week. ' + wrapDayName(k) + ' is the lightest day in it.'
        : k === first ? 'Tomorrow has room.' : (load[first] + need > WRAP_FULL ? 'Tomorrow is full. ' : '') + wrapDayName(k) + ' has room.'));
    });
    return out;
  }

  // The ones already answered, kept in a line at the bottom so a mistap is a
  // tap to undo rather than something you have to close the whole panel over.
  function tmrwSortedHTML(rows){
    const done = rows.filter(r => tmrwDone(r.key));
    if (!done.length) return '';
    const word = key => {
      const v = tmrw[key];
      if (v === 'tomorrow') return 'tomorrow';
      if (v === 'drop' || v === 'letgo') return 'let go';
      const d = tmrwDay(key);
      return d ? goalDate(d) : 'sorted';
    };
    return '<div class="tmsorted">' + done.map(r =>
      '<span class="tmsp">' + esc(r.title) + ' <em>' + esc(word(r.key)) + '</em>' +
      '<button data-tmundo="' + esc(r.key) + '" aria-label="Put ' + esc(r.title) + ' back">\u00d7</button>' +
      '</span>').join('') + '</div>';
  }

  /* ---- the evening wrap-up ----
     The other end of the briefing, in three short pages: how today actually
     went, what it is leaving behind, and tomorrow. Worked out here from what
     Athena already holds, so it is there with no signal and nothing is sent. */
  const WRAP_SHOW = 8;
  let wrapStep = 'day';               // 'day' | 'left' | 'next'
  const evening = now => now.getHours() >= eveHour();
  const wrapDue = now => evening(now) && !tomorrowSorted() && (S.profile || {}).wrapSkip !== dayKey(now);
  function openWrap(){ tomorrowOpen = true; tmrw = {}; wrapStep = 'day'; clearDraft('wr_head'); }
  function closeWrap(){ tomorrowOpen = false; tmrw = {}; wrapStep = 'day'; clearDraft('wr_head'); }

  function wrapPromptHTML(now){
    if (!wrapDue(now)) return '';
    return '<div class="sitprompt"><div class="sp-row sp-wrap"><span>Your evening wrap-up is ready. Five minutes, and tomorrow is already decided.</span>' +
      '<button class="ghost" data-wrapskip>Not tonight</button><button class="go" data-tomorrow>Wrap up</button></div></div>';
  }

  // A repeat that belongs to today and not to the week or month around it.
  const wrapDaily = tk => !!tk.repeat && (tk.repeat.freq === 'daily' || !!repDays(tk));
  const wrapTasksDone = now => (S.tasks || []).filter(tk => tk.repeat
    ? wrapDaily(tk) && taskDone(tk, now) : tk.doneAt === dayKey(now));
  const wrapBlocks = now => blocksForDate(now).filter(b => !b.allDay && !b.step && !b.task && !b.routine && mins(b.e) <= briefMins(now));

  function wrapShape(now){
    const rocks = rocksOn(dayKey(now)) || [], blocks = wrapBlocks(now);
    if (rocks.length && rocks.every(r => rockDone(r, now))) return ['A day that', 'counted'];
    const kept = blocks.filter(b => isDone(b.id, dayKey(now))).length, did = wrapTasksDone(now).length + rocks.filter(r => rockDone(r, now)).length;
    return did >= 3 || (did && kept * 2 >= blocks.length) ? ['A good', 'day'] : did || kept ? ['A steady', 'day'] : ['A quiet', 'day'];
  }
  function wrapWords(now){
    const dk = dayKey(now), out = [], tasks = wrapTasksDone(now), rocks = rocksOn(dk) || [], blocks = wrapBlocks(now);
    if (tasks.length) out.push('You finished ' + spokenList(tasks.slice(0, 3).map(tk => tk.title).concat(tasks.length > 3 ? [(tasks.length - 3) + ' more'] : [])) + '.');
    if (rocks.length){
      const n = rocks.filter(r => rockDone(r, now)).length;
      out.push(n === rocks.length ? (n === 1 ? 'Your one rock is down.' : n === 2 ? 'Both rocks are down.' : 'All ' + spokenN(n) + ' rocks are down.')
        : n ? n + ' of your ' + rocks.length + ' rocks ' + (n === 1 ? 'is' : 'are') + ' down.' : '');
    }
    const kept = blocks.filter(b => isDone(b.id, dk)).length;
    if (kept) out.push(kept === blocks.length ? (kept === 1 ? 'The one block you had, you kept.' : 'You kept every block.') : 'You kept ' + kept + ' of ' + blocks.length + ' blocks.');
    if (!tasks.length && !kept && !rocks.some(r => rockDone(r, now)))
      out.push('Nothing is ticked off yet. If things happened, say so below. If they did not, that is allowed too.');
    return out.filter(Boolean);
  }

  const wrapChip = (attr, label, color, on, count) => '<button class="chip' + (on ? ' on' : '') + '" ' + attr + ' aria-pressed="' + !!on + '"' +
    (on ? ' style="background:' + color + '22;border-color:' + color + '55"' : '') + '><span class="cl">' + esc(label) + '</span>' +
    (count ? '<small>' + count + '</small>' : '') + '<span class="mark"' + (on ? ' style="background:' + color + ';border-color:' + color + '"' : '') + '></span></button>';

  function wrapDayHTML(now){
    const dk = dayKey(now), t = briefMins(now), shape = wrapShape(now), rocks = rocksOn(dk) || [];
    let h = '<div class="br-top"><div><h2>' + shape[0] + ' <em>' + shape[1] + '</em></h2><p>' + wrapWords(now).map(esc).join(' ') + '</p></div></div>';

    hardTasks().filter(tk => tk.due === dk && mins(hardClose(tk)) > t).forEach(tk => {
      h += '<div class="br-it hot"><b>' + esc(tk.title) + '</b><small>Must not miss. It closes at ' + clockOf(hardClose(tk)) + ' tonight.</small>' +
        '<div><button class="yes" data-tasktoggle="' + tk.id + '|' + dk + '">Done</button></div></div>';
    });
    if (rocks.length) h += '<div class="rvbar-h">Today was about</div><div class="chips one">' + rocks.map((r, i) =>
      wrapChip('data-rocktick="' + dk + '|' + i + '"', r.text, catColor((findTask(r.ref) || {}).cat), rockDone(r, now))).join('') + '</div>';

    // Everything that has had its moment, ticked or not, so a wrong tap is the
    // same tap again.
    const chips = wrapBlocks(now).map(b => wrapChip('data-done="' + esc(b.id) + '|' + dk + '"', b.t, catColor(b.c), isDone(b.id, dk)))
      .concat((S.tasks || []).filter(tk => wrapDaily(tk) && !asleep(tk, now) && (taskDone(tk, now) || taskAvailableOn(tk, now)))
        .map(tk => wrapChip('data-tasktoggle="' + tk.id + '|' + dk + '"', tk.title, catColor(tk.cat), taskDone(tk, now))))
      .concat(activeHabits(now).filter(x => !x.w).map(x => {
        const on = isDone(x.id, dk, x.target);
        return x.target ? wrapChip('data-pip="' + x.id + ':' + x.target + ':' + dk + '"', x.l, catColor(x.c), on, (compVal(x.id, dk) || 0) + ' of ' + x.target)
          : wrapChip('data-done="' + x.id + '|' + dk + '"', x.l, catColor(x.c), on);
      }));
    if (chips.length) h += '<div class="rvbar-h">Did these happen?</div><div class="chips">' + chips.join('') + '</div>';

    const owed = needAnswer(now);
    if (owed.length) h += '<div class="rvbar-h">You said you would</div><div class="br-list">' + owed.map(c => '<div class="br-it"><b>' + esc(c.text) + '</b><small>' +
      esc(c.by < dk ? dueLabel(c.by, now, 'by').text : 'Due today') + '</small><div><button class="yes" data-cmans="' + c.id + '|done">Did it</button>' +
      '<button data-cmans="' + c.id + '|not yet">Not yet</button><button data-cmans="' + c.id + '|let go">Let it go</button></div></div>').join('') + '</div>';
    if (!wrapRows().length) h += '<p class="tmclean wr-clean">Today is leaving nothing behind.</p>';
    return h;
  }

  function wrapLeftHTML(){
    const rows = wrapRows(), open = rows.filter(r => !tmrwDone(r.key)), plan = wrapPlan(rows);
    const show = open.slice(0, WRAP_SHOW), can = show.filter(r => (plan[r.key] || {}).v);
    let h = '<div class="br-top"><div><h2>Left <em>over</em></h2><p>' + (open.length
      ? 'Nothing moves until you press Next, and anything you leave alone stays where it is.'
      : rows.length ? 'All sorted.' : 'Today is leaving nothing behind.') + '</p></div></div>';
    if (can.length > 1) h += '<button class="ghost wr-all" data-tmall>Go with all ' + can.length + ' suggestions</button>';
    h += '<div class="br-list">' + show.map(r => {
      const p = plan[r.key] || {}, off = r.tk ? 'drop' : 'letgo';
      const btn = (v, label, yes) => '<button class="' + (yes ? 'yes' : '') + '" data-tmpick="' + esc(r.key) + '|' + v + '">' + label + '</button>';
      const from = tomorrowDate();
      return '<div class="br-it" style="--ac:' + catColor(r.tk ? r.tk.cat : r.b.c) + '"><b>' + esc(r.title) + '</b><small>' +
        esc(p.why || (r.b ? 'Set for ' + clockOf(r.b.s) + ', not ticked off.' : 'No obvious day for it this week.')) + '</small><div>' +
        (p.v ? btn(p.v, p.label, 1) : '') + (p.v !== 'tomorrow' ? btn('tomorrow', 'Tomorrow') : '') + btn(TM_PICKING, 'Another day') +
        (r.tk ? '<button data-tasktoggle="' + r.tk.id + '|' + dayKey(clock()) + '">Done</button>'
              : '<button data-done="' + esc(r.b.id) + '|' + dayKey(clock()) + '">It happened</button>') +
        (p.v !== off ? btn(off, 'Let it go') : '') + '</div>' +
        (tmrw[r.key] === TM_PICKING ? '<input class="tmday" type="date" data-tmday="' + esc(r.key) + '" min="' + dayKey(from) + '" aria-label="Which day for ' + esc(r.title) + '">' : '') + '</div>';
    }).join('') + '</div>';
    if (open.length > show.length) h += '<p class="br-more">And ' + (open.length - show.length) + ' more, which come up as you clear these.</p>';
    return h + tmrwSortedHTML(rows);
  }

  function wrapNextHTML(){
    const tm = tomorrowDate(), tmk = dayKey(tm), shape = briefShape(tm), clash = briefClash(tm);
    const all = blocksForDate(tm), blocks = all.filter(b => !b.allDay), loose = unplacedTasks(tm).filter(tk => tk.due === tmk), waiting = loose.filter(tk => !tk.hard);
    let h = '<div class="br-top"><div><h2>' + shape[0] + ' <em>' + shape[1] + '</em> tomorrow</h2><p>' + briefWords(tm).map(esc).join(' ') + '</p>' + wxLineHTML(tm) + '</div></div>';
    if (clash) h += '<div class="savewarn">Two things at once: ' + esc(clash[0].t) + ' runs to ' + clockOf(fmtM(clash[0].e)) + ' and ' + esc(clash[1].t) + ' starts at ' + clockOf(fmtM(clash[1].s)) + '.</div>';
    hardTasks().filter(tk => tk.due === tmk).forEach(tk => {
      h += '<div class="br-it hot wr-hot"><b>' + esc(tk.title) + '</b><small>Must not miss. It closes at ' + clockOf(hardClose(tk)) + ' tomorrow' + (loose.indexOf(tk) >= 0 ? ', and it has no time yet' : '') + '.</small></div>';
    });
    if (all.length) h += '<div class="rvbar-h">' + DAYS[tm.getDay()] + '</div><div class="tmblocks">' + all.filter(b => b.allDay).concat(blocks).slice(0, 10).map(b =>
      '<div class="tmb"><span class="cd" style="background:' + catColor(b.c) + '"></span><span class="tmt">' + esc(b.t) + '</span><em>' + (b.allDay ? 'All day' : clockOf(b.s)) + '</em></div>').join('') +
      (all.length > 10 ? '<p class="smore">and ' + (all.length - 10) + ' more</p>' : '') + '</div>';
    const run = longestRun(blocks);
    if (run && run.mins >= 180) h += '<p class="tmnote">' + dur(run.mins) + ' back to back from ' + clockOf(run.from) + '. Worth a gap.</p>';
    if (waiting.length){
      h += '<div class="rvbar-h">Due tomorrow, with no time yet</div><div class="tmblocks">' + waiting.slice(0, 8).map(tk =>
        '<div class="tmb"><span class="cd" style="background:' + catColor(tk.cat) + '"></span><span class="tmt">' + esc(tk.title) + '</span><em>' + (tk.mins ? dur(tk.mins) : '') + '</em></div>').join('') +
        (waiting.length > 8 ? '<p class="smore">and ' + (waiting.length - 8) + ' more</p>' : '') + '</div>';
    }
    // Offered only when there is a block one of them would actually go in. A
    // button that would move nothing is a button that lies.
    if (loose.some(tk => placeable(tk) && wrapFit(tk, tm))) h += '<button class="ghost tmplace" data-tmplace>Find them blocks</button>';
    const said = (S.parked || []).filter(p => p.at === dayKey(clock())).slice(-4);
    h += '<div class="rvbar-h">Anything still in your head?</div><p class="tmnote">Put it here and stop carrying it. It waits with your parked thoughts.</p>' +
      (said.length ? '<ul class="wr-said">' + said.map(p => '<li>' + esc(p.t) + '</li>').join('') + '</ul>' : '') +
      '<div class="wr-head"><input id="wr_head" type="text" maxlength="200" autocomplete="off" aria-label="Something still in your head" placeholder="Anything at all"><button class="ghost" data-wrhead>Add</button></div>';
    return h;
  }

  function tomorrowHTML(){
    const now = clock(), left = wrapRows().length;
    let h = '<div class="modal-back" data-closetomorrow></div><div class="modal sit brief wrapup"><div class="modal-h">' + DAYS[now.getDay()] + ' wrap-up</div>';
    h += wrapStep === 'left' ? wrapLeftHTML() : wrapStep === 'next' ? wrapNextHTML() : wrapDayHTML(now);
    h += '<div class="modal-actions">' + (wrapStep === 'day' ? '<button class="ghost" data-closetomorrow>Not now</button>' : '<button class="ghost" data-wrapgo="back">Back</button>') +
      '<span style="flex:1"></span>' + (wrapStep === 'next' ? '<button class="go" data-tmdone>Tomorrow is sorted</button>'
        : '<button class="go" data-wrapgo="on">Next: ' + (wrapStep === 'day' && left ? 'what is left' : 'tomorrow') + '</button>');
    return h + '</div></div>';
  }
  function wrapGo(way){
    if (way === 'back') wrapStep = wrapStep === 'next' && wrapRows().length ? 'left' : 'day';
    else if (wrapStep === 'day') wrapStep = wrapRows().length ? 'left' : 'next';
    else { tomorrowApply(); wrapStep = 'next'; }
    render();
    const box = app.querySelector('.wrapup');
    if (box) box.scrollTop = 0;
  }
  function wrapPark(){
    const i = document.getElementById('wr_head'), v = i ? i.value.trim() : '';
    clearDraft('wr_head');
    if (!v) return false;
    (S.parked || (S.parked = [])).push({ t: v.slice(0, 200), at: dayKey(clock()) });
    return true;
  }
  function wrapHead(){
    if (wrapPark()){ save(); render(); }
    const i = document.getElementById('wr_head'), box = app.querySelector('.wrapup');
    if (i) i.focus();
    if (box) box.scrollTop = box.scrollHeight;       // the list grew, so keep the box in view
  }
  function wrapFinish(){
    wrapPark();
    (S.profile || (S.profile = {})).sortedFor = dayKey(tomorrowDate());
    closeWrap(); save(); render();
  }

  /* Everything decided, applied in one go under a single undo. A task carries
     its stale pin with it if you are not careful: it would land on tomorrow
     still attached to a block that finished hours ago, and never surface. */
  function tomorrowApply(){
    const tmk = dayKey(tomorrowDate()), moved = [], dropped = [];
    // Another day with no day on it yet, and Let it go on a block, both mean
    // leave the data alone. One is unfinished, the other is a decision.
    const todo = Object.keys(tmrw).filter(k => tmrwDone(k) && tmrw[k] !== 'letgo');
    if (!todo.length){ tmrw = {}; return; }
    markUndo('Leftovers sorted');
    todo.forEach(key => {
      const choice = tmrw[key], onto = choice === 'tomorrow' ? tmk : tmrwDay(key);
      const kind = key.slice(0, key.indexOf(':')), id = key.slice(key.indexOf(':') + 1);
      if (kind === 'task'){
        const tk = findTask(id);
        if (!tk) return;
        if (choice === 'drop'){ S.tasks = (S.tasks || []).filter(x => x.id !== id); dropped.push(tk.title); return; }
        // It may only have been pencilled in for today. A real deadline later
        // on is still the deadline, and is not pulled forward by a new day.
        if (!(tk.due && tk.due > onto)) tk.due = onto;
        tk.hold = false; tk.pin = null;
        const b = tk.at ? null : wrapFit(tk, parseDay(onto));
        if (b) tk.pin = { b: b.id, d: onto };
        moved.push(onto);
      } else if (choice !== 'drop'){
        const ev = findEvent(id);
        if (!ev) return;
        // A one-off simply changes its date. A repeating block cannot be moved
        // to a day it does not repeat on, so that day gets a copy of its own
        // and the repeat carries on untouched.
        if (!ev.rrule) ev.date = onto;
        else S.events.push({ id:'ev_'+uid8(), title:ev.title, note:ev.note || '', cat:ev.cat, sub:ev.sub || null,
          allDay:!!ev.allDay, start:ev.start, end:ev.end, rrule:null, date:onto, ex:{}, skip:[] });
        moved.push(onto);
      }
    });
    const parts = [];
    // Only say tomorrow when tomorrow is where everything actually went.
    if (moved.length) parts.push(moved.length + (moved.some(d => d !== tmk) ? ' moved on' : ' moved to tomorrow'));
    if (dropped.length) parts.push(dropped.length + ' let go');
    announce(parts.join(', '));
    tmrw = {};
    save();
  }

  /* ---------- habits ---------- */
  /* Some things are not daily. Swimming twice a week or ringing your mum is
     a real habit and a terrible daily one: shown every day it is wrong six
     days out of seven, and a streak built on it means nothing.

     A weekly habit is counted against the week instead of the day, so its
     target is times per week and ticking it on Tuesday is the same tick as
     ticking it on Friday. A habit with no freq is daily, which is every habit
     that existed before this. */
  const habWeekly = h => !!h && h.freq === 'weekly';
  const habKey = (w, d) => w ? weekKey(d) : dayKey(d);
  function habitList(){
    const out = (S.habits || []).map(x => ({ id:x.id, l:x.label, c:x.cat||'health', sub:x.sub,
      target:(x.target&&x.target>1)?x.target:0, w:habWeekly(x), own:true }));
    (S.goals || []).forEach(g => (g.steps||[]).forEach(st => {
      if (st.freq === 'daily') out.push({ id:st.id, l:st.label, c:g.cat||'work', sub:g.sub, target:0, goal:true });
    }));
    return out;
  }

  /* A habit could be made and deleted and never changed, so a typo or a
     change of mind meant losing the history with it. Everything a habit is
     lives in four fields, so it gets a proper editor rather than an inline
     rename that could only fix one of them. */
  // Ten, because ten glasses of water is a real thing someone counts. Past
  // that the pips stop reading as a glance and start needing counting, which
  // is the one thing a chip is for.
  const HABN = [1,2,3,4,5,6,7,8,9,10];
  let habEdit = null;
  function openHabitEditor(id){
    const hb = (S.habits || []).find(x => x.id === id);
    if (!hb) return;
    clearModalDrafts();
    habEdit = { id: hb.id, label: hb.label, cat: catKey(hb) || (S.categories[0] || {}).id,
      freq: habWeekly(hb) ? 'weekly' : 'daily', target: Math.max(1, +hb.target || 1),
      floor: hb.floor || '', anchor: (routineOf(hb.id) || {}).id || '' };
    render();
  }
  function habitEditorHTML(){
    const e = habEdit;
    const CATOPTS = catOpts(e.cat);
    let h = '<div class="modal-back" data-closehabit></div><div class="modal"><div class="modal-h">Edit habit</div>';
    h += '<label class="fld"><span>Habit</span><input id="he_label" type="text" value="'+esc(e.label)+'" autocomplete="off"></label>';
    h += '<label class="fld"><span>Category</span><select id="he_cat">'+CATOPTS+'</select></label>';
    h += '<label class="fld"><span>The smallest version</span>'+
      '<input id="he_floor" type="text" value="'+esc(e.floor || '')+'" autocomplete="off" '+
      'placeholder="'+esc(e.target > 1 ? 'one glass' : 'one page')+'"></label>';
    h += '<p class="setnote">What you do instead on a day it is not happening. Athena only offers it '+
      'after you have missed twice, so it stays a way back rather than the thing you aim for.</p>';
    // Stacking, in Clear's sense: hang the new thing off something already
    // solid rather than off a time you hope to be free. Athena already runs
    // habits inside routines, so the anchor is a routine, and setting it from
    // here is the part that was missing.
    const ROPTS = '<option value="">On its own, any time of day</option>' +
      routinesAll().map(r => '<option value="'+esc(r.id)+'"'+(r.id === e.anchor ? ' selected' : '')+'>'+
        'After ' + esc(r.name) + (r.time ? ', ' + clockOf(r.time) : '') + '</option>').join('');
    if (routinesAll().length){
      h += '<label class="fld"><span>When</span><select id="he_anchor">'+ROPTS+'</select></label>';
      h += '<p class="setnote">Hung off a routine, it happens when that routine happens and stops '+
        'asking on days the routine does not run. That is the difference between a habit you '+
        'remember and one you simply do.</p>';
    }
    h += '<div class="fld two">'+
      '<label><span>How often</span><select id="he_freq">'+
        '<option value="daily"'+(e.freq==='daily'?' selected':'')+'>Every day</option>'+
        '<option value="weekly"'+(e.freq==='weekly'?' selected':'')+'>Every week</option></select></label>'+
      '<label><span>How many times</span><select id="he_target">'+HABN.map(n =>
        '<option value="'+n+'"'+(n===e.target?' selected':'')+'>'+(n===1?'Once':n===2?'Twice':n+' times')+'</option>').join('')+
      '</select></label></div>';
    h += '<small class="gform-hint">Changing how often it happens keeps the history you already have. A daily run and a weekly run are counted separately, so the old one is still there if you change back.</small>';
    h += '<div class="modal-actions"><button class="del" data-delhabit="'+e.id+'">Delete</button>'+
      '<span style="flex:1"></span><button class="ghost" data-closehabit>Cancel</button>'+
      '<button class="go" data-savehabit>Save</button></div></div>';
    return h;
  }
  function commitHabit(){
    const g = id => document.getElementById(id);
    const hb = (S.habits || []).find(x => x.id === habEdit.id);
    if (!hb){ habEdit = null; render(); return; }
    const lab = ((g('he_label') || {}).value || '').trim();
    if (!lab){ if (g('he_label')) g('he_label').focus(); return; }
    hb.label = lab.slice(0, 80);
    Object.assign(hb, catPick((g('he_cat') || {}).value, hb.cat));
    hb.freq = ((g('he_freq') || {}).value === 'weekly') ? 'weekly' : 'daily';
    hb.target = Math.max(1, Math.min(10, +((g('he_target') || {}).value) || 1));
    const fl = ((g('he_floor') || {}).value || '').trim().slice(0, 80);
    if (fl) hb.floor = fl; else delete hb.floor;
    // Moving the anchor means taking it out of wherever it was first, or it
    // would quietly belong to two routines and be owed twice a day.
    const an = g('he_anchor') ? String(g('he_anchor').value || '') : null;
    if (an !== null){
      routinesAll().forEach(r => {
        r.habits = (r.habits || []).filter(x => x !== hb.id);
      });
      const to = routinesAll().find(r => r.id === an);
      if (to) (to.habits || (to.habits = [])).push(hb.id);
    }
    habEdit = null; clearModalDrafts(); save(); render();
  }

  /* ---- routines ----
     A habit inside a routine is not also a loose chip. It happens when its
     routine happens, which is the whole reason for putting it in one: you do
     not decide separately when to take your vitamins, you take them as part of
     the morning. On a day its routine does not run, it does not come up at all
     and does not count against the day. */
  const routinesAll = () => (S.routines || []);
  const runsOn = (r, D) => !(r.weekdays || []).length || r.weekdays.indexOf(D.getDay()) !== -1;
  const routinesOnDate = D => routinesAll().filter(r => r.time && runsOn(r, D)).slice()
    .sort((a, b) => mins(a.time) - mins(b.time));
  const routineOf = habitId => routinesAll().find(r => (r.habits || []).indexOf(habitId) !== -1) || null;
  const looseHabits = () => habitList().filter(h => !routineOf(h.id));
  function routineHabits(r){
    const all = habitList();
    return (r.habits || []).map(id => all.find(h => h.id === id)).filter(Boolean);
  }
  // Everything that counts toward today: loose habits, plus the members of any
  // routine actually running today.
  function activeHabits(D){
    const out = looseHabits();
    routinesAll().forEach(r => { if (runsOn(r, D) && r.time) routineHabits(r).forEach(h => out.push(h)); });
    return out;
  }
  function routineProgress(r, D){
    const hs = routineHabits(r), dk = dayKey(D);
    return { done: hs.filter(h => isDone(h.id, dk, h.target)).length, total: hs.length };
  }
  function routineBlocksOnDate(D){
    const dk = dayKey(D);
    return routinesOnDate(D).map(r => ({
      id: r.id, uid: 'routine:' + r.id + '@' + dk,
      t: r.name, n: '', c: r.cat || (routineHabits(r)[0] || {}).c || (S.categories[0] || {}).id,
      allDay: false, s: r.time, e: fmtM(Math.min(24 * 60 - 1, mins(r.time) + 30)),
      routine: r
    }));
  }
  /* ---------- never miss twice ----------
     Clear's rule, and the only one of his that needed no new data at all:
     every tick Athena has ever recorded is already here.

     One miss is not a problem. That is the whole point of the rule, so on one
     miss Athena says nothing whatsoever. It is the second in a row that turns
     a bad day into a new pattern, and that is the only moment she speaks.

     Two guards stop it becoming a nag. A habit you have never once kept is
     not slipping, it is not started, so the rule waits until there is
     something to slip from. And a habit is only counted as missed on days it
     was actually due: a habit inside a routine that runs on weekdays cannot
     miss on a Sunday. */
  const SLIP_LOOK = 14;      // days of history that count as 'you have kept this'

  // The keys this habit was last due on, most recent first, today excluded.
  // Today is excluded because the day is not over and a habit you have not
  // done yet at nine in the morning has not been missed.
  function habDueKeys(h, now, n){
    const out = [];
    if (h.w){
      for (let i = 1; out.length < n && i <= n + 2; i++){
        const d = new Date(now); d.setDate(d.getDate() - (i * 7));
        out.push(weekKey(d));
      }
      return out;
    }
    const r = routineOf(h.id);
    for (let i = 1; out.length < n && i <= 60; i++){
      const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
      if (r && !runsOn(r, d)) continue;
      out.push(dayKey(d));
    }
    return out;
  }

  // 0 you are fine, 1 you missed once and Athena keeps it to herself,
  // 2 or more and she says something.
  function habSlip(h, now){
    const keys = habDueKeys(h, now, SLIP_LOOK);
    if (!keys.length) return 0;
    // Nothing to slip from yet.
    if (!keys.some(k => isDone(h.id, k, h.target))) return 0;
    let n = 0;
    for (let i = 0; i < keys.length; i++){
      if (isDone(h.id, keys[i], h.target)) break;
      n++;
    }
    return n;
  }

  // The smallest version that still counts as showing up. Clear's two minute
  // rule: the point is not the glass of water, it is not becoming someone who
  // skips. Her own words when she has written them, and something sensible
  // when she has not.
  function habFloorWords(h){
    const own = ((S.habits || []).find(x => x.id === h.id) || {}).floor;
    if (own) return String(own);
    if (h.target > 1) return 'just one';
    return 'just once, however badly';
  }

  // Whether Athena should say anything right now. The run behind you is only
  // half of it: once you have shown up today, however small, the run is
  // broken and she has nothing left to say. Any tick counts, not a finished
  // target, because one glass is the whole point of the small version and
  // being told off straight after doing it is how an app stops being trusted.
  function habSlipping(h, now){
    if (compVal(h.id, habKey(h.w, now))) return 0;
    return habSlip(h, now);
  }

  // Three hours before you wind down. Not a fixed hour, because somebody
  // who finishes at eleven has an evening somebody who finishes at six does
  // not, and the whole point is to ask when the time left is short.
  const SLIP_TAIL = 180;
  function slipHour(now){
    const w = savedWindow();
    const s = mins(w[0]), e = mins(w[1]);
    const from = Math.max(s, e - SLIP_TAIL);
    const m = now.getHours() * 60 + now.getMinutes();
    // Past the wind down hour still counts: the day is not over until it is.
    return m >= from;
  }

  /* Whether there is still comfortably time to do the thing properly. A
     weekly habit is not running out on a Tuesday evening, so for those the
     end of the week is the moment, not the end of each day in it. */
  function slipDue(h, now){
    if (h.w) return now.getDay() === 6 || now.getDay() === 0;   // Saturday or Sunday
    return slipHour(now);
  }

  /* Dismissed for this day, or this week. One entry per habit holding the
     period it was waved away in, so it grows to the number of habits and no
     further, and tomorrow is a different key and the card comes back. */
  const slipOffAll = () => (S.slipOff || (S.slipOff = {}));
  const slipHidden = (h, now) => slipOffAll()[h.id] === habKey(h.w, now);
  function slipDismiss(id){
    const h = activeHabits(clock()).find(x => x.id === id);
    if (!h) return;
    slipOffAll()[id] = habKey(h.w, clock());
    save(); render();
  }

  // Everything currently slipping, worst first. Weekly habits are counted in
  // weeks, so two of those is a fortnight and worth hearing about.
  function slippingHabits(now){
    return activeHabits(now)
      .filter(h => !h.goal)
      .map(h => ({ h, n: habSlipping(h, now) }))
      .filter(x => x.n >= 2 && slipDue(x.h, now) && !slipHidden(x.h, now))
      .sort((x, y) => y.n - x.n);
  }

  /* ---------- the run behind a habit ----------
     Never miss twice is about a run being broken, and until now Athena only
     ever said how big the gap was. Drawn, it puts the thing you built next to
     the thing you are one day from losing, which is the entire argument for
     doing the small version right now.

     The days counted are the days it was due, not the last fourteen squares
     of calendar: a habit inside a weekday routine has no business showing two
     gaps every weekend it was never asked about. Today is drawn too, as an
     open slot rather than a miss, because the day is not over. */
  const HRUN = h => h.w ? 8 : 14;

  function habRun(h, now){
    const past = habDueKeys(h, now, HRUN(h));          // most recent first
    const cells = past.map(k => ({
      kept: isDone(h.id, k, h.target), today: false
    })).reverse();
    const tk = habKey(h.w, now);
    cells.push({
      kept: isDone(h.id, tk, h.target),
      // Started but not finished. One glass of ten is not a full day and not
      // a missed one, and after the small version that is exactly where you
      // are, so it gets its own height rather than being rounded either way.
      part: !isDone(h.id, tk, h.target) && !!compVal(h.id, tk),
      today: true
    });
    return cells;
  }

  // --runc is left open rather than hard coded, so a caller on a surface that
  // is not already the accent can hand it the habit's own colour.
  function habRunHTML(h, now, col){
    const cells = habRun(h, now);
    const kept = cells.filter(c => !c.today && c.kept).length;
    const of = cells.length - 1;
    const style = col ? ' style="--runc:' + col + '"' : '';
    return '<div class="hrun"' + style + ' role="img" aria-label="' +
      esc(kept + ' of the last ' + of + ' kept') + '">' +
      cells.map(c => '<i class="' +
        (c.kept ? 'kept' : c.part ? 'part' : c.today ? 'open' : 'miss') +
        '"></i>').join('') + '</div>';
  }

  // Said in whole words underneath, because a row of bars is a shape and the
  // count is a fact, and the two do different jobs.
  function habRunWords(h, now){
    const cells = habRun(h, now);
    const kept = cells.filter(c => !c.today && c.kept).length;
    const of = cells.length - 1;
    const slip = habSlip(h, now);
    const base = kept + ' of the last ' + of + ' kept';
    if (slip < 2) return base + '.';
    return base + ', then the last ' + slip + '.';
  }

  function slipHTML(now){
    const slips = slippingHabits(now);
    if (!slips.length) return '';
    let h = '<div class="sliplist">';
    slips.slice(0, 3).forEach(x => {
      const unit = x.h.w ? 'week' : 'day';
      const dk = habKey(x.h.w, now);
      h += '<div class="slip">' +
        '<button class="slipx" data-slipoff="' + esc(x.h.id) + '" ' +
        'aria-label="Not tonight" title="Not tonight">\u00d7</button>' +
        habRunHTML(x.h, now) +
        '<p class="hrun-w">' + esc(habRunWords(x.h, now)) + '</p>' +
        '<p><b>' + esc(x.h.l) + '</b>, ' + x.n + ' ' + unit + (x.n === 1 ? '' : 's') + ' missed. ' +
        'Do not go for the whole thing. Go for <b>' + esc(habFloorWords(x.h)) + '</b>, now.</p>' +
        '<button class="go" data-slipfloor="' + esc(x.h.id) + '|' + dk + '">Do the small version</button>' +
        '</div>';
    });
    return h + '</div>';
  }

  // Recording the floor is recording one. For a habit counted to ten that is
  // one of ten, and for a habit that is simply done or not it is done. Either
  // way the streak survives, which is the entire point.
  function slipFloorDo(spec){
    const bits = String(spec).split('|');
    const id = bits[0], dk = bits[1];
    const h = activeHabits(clock()).find(x => x.id === id);
    if (!h) return;
    markUndo('Small version');
    const m = S.completions[dk] || (S.completions[dk] = {});
    m[id] = h.target > 1 ? Math.max(1, (+m[id] || 0)) : true;
    markJustDone(id, 'habit');
    announce(h.l + ', kept');
    save(); render();
  }

  function chipsHTML(now, weekly){
    const want = !!weekly;
    let h = '<div class="chips">';
    looseHabits().filter(d => !!d.w === want).forEach(d => {
      const dk = habKey(d.w, now);
      const col = catColor(d.c);
      const slipped = habSlipping(d, now) >= 2 ? ' slipping' : '';
      const tint = 'background:'+col+'22;border-color:'+col+'55';
      if (d.target){
        const v = compVal(d.id, dk) || 0;
        let p=''; for (let i=0;i<d.target;i++) p += '<span class="pip'+(i<v?' on':'')+'" style="'+(i<v?'background:'+col+';border-color:'+col:'')+'"></span>';
        // Six or fewer read fine in a line. Past that they go two even rows,
        // because ten in a row pushes the label off the chip and ten wrapped
        // wherever they land is the ragged mess this replaced.
        const cols = d.target > 6 ? Math.ceil(d.target / 2) : d.target;
        h += '<button class="chip'+(v>=d.target?' on':'')+(justDone===d.id?' just':'')+slipped+'" style="'+(v>=d.target?tint:'')+'" data-pip="'+d.id+':'+d.target+':'+dk+'"><span class="cl">'+esc(d.l)+'</span><span class="pips" style="--pc:'+cols+'">'+p+'</span></button>';
      } else {
        const on = isDone(d.id, dk);
        h += '<button class="chip'+(on?' on':'')+(justDone===d.id?' just':'')+slipped+'" style="'+(on?tint:'')+'" data-done="'+d.id+'|'+dk+'"><span class="cl">'+esc(d.l)+'</span>'+
          '<span class="mark" style="'+(on?'background:'+col+';border-color:'+col:'')+'"></span></button>';
      }
    });
    h += '</div>';
    return h;
  }
  /* ==========================================================================
     Notes — a board for things worth keeping.
     Park is the scratchpad for today; this is the shelf. A note is either prose
     or a tickable list, and its checkboxes are its own business: they never
     become tasks, because a packing list is not six things on your day.
     ========================================================================== */
  let noteEdit = null;        // the note being edited, or null
  let noteSearch = '';
  let notesArchived = false;  // showing the archive rather than the board
  /* Which tags the board is narrowed to. A list, not one tag, because a note
     can carry several and the whole point of that is asking for the overlap:
     Recipes plus Christmas 2026 is the Christmas cooking, which neither tag
     gives you on its own. Picking more narrows, it never widens.

     '__none' is the untagged pile and cannot be combined with anything,
     since untagged and tagged at once is always empty. */
  let tagSel = [];
  let tagEdit = null;         // { was, name } while a tag is being renamed
  let openFolder = null;      // 'area' or 'area|part' being looked inside, or null for the shelf
  let folderEdit = null;      // { id, name, into } while one is being renamed, '' id for a new one
  let tagDraft = '';          // what is being typed into the tag box
  let newFolder = null;       // the name being typed for a folder made from the editor

  // Named colours rather than hex, so each one can be a pale wash on stone and
  // a deep tint in the dark without storing two values or computing a blend.
  const NOTE_COLORS = ['none','rose','amber','sage','sky','lilac','stone'];

  const notesAll = () => (S.notes || []);

  /* ---- where a note lives ----
     In an area, or in a part of one: the same folders the menu has, so there
     is one filing system and not two. A note is in exactly one place, which is
     the whole difference from a tag, and filing it here or on the area's own
     page is the same act. A place is written 'area' or 'area|part'.

     Notes used to have folders of their own, in S.folders with n.folder naming
     one. They stay readable until their owner has said where each belongs,
     which is what the tidy below is for, and nothing makes a new one. */
  const FOLDER_MAX = SUB_MAX;
  const homeOf = n => {
    if (!n || !n.area || !(S.categories || []).some(c => c.id === n.area)) return null;
    return n.area + (n.sub && subsOf(n.area).some(s => s.id === n.sub) ? '|' + n.sub : '');
  };
  // An area includes its parts, the same as it does everywhere else.
  const notesIn = (key, list) => (list || notesAll()).filter(n => {
    const h = homeOf(n);
    return h === key || (!!h && !!key && key.indexOf('|') < 0 && h.split('|')[0] === key);
  });
  function folderName(key){
    const p = String(key || '').split('|'), c = (S.categories || []).find(x => x.id === p[0]);
    if (!c) return '';
    return p[1] ? (subsOf(p[0]).find(s => s.id === p[1]) || {}).label || '' : c.label;
  }
  const folderPath = key => (String(key || '').indexOf('|') > 0 ? folderName(key.split('|')[0]) + ' \u203a ' : '') + folderName(key);
  const cleanFolder = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, FOLDER_MAX);
  // into is the area it goes inside, or '+own' for one that stands by itself.
  function folderAdd(name, into){
    const nm = cleanFolder(name);
    if (!nm) return null;
    if (into === '+own'){
      let c = S.categories.find(x => tagKey(x.label) === tagKey(nm));
      if (!c) S.categories.push(c = { id: 'c_' + uid8(), label: nm, color: freshColor() });
      return c.id;
    }
    const c = areaById(into);
    return c ? c.id + '|' + subInto(c, nm) : null;
  }
  function folderRename(key, name){
    const p = String(key).split('|'), l = subsOf(p[0]), s = l.find(x => x.id === p[1]), nm = cleanFolder(name);
    if (!s || !nm) return null;
    const clash = l.find(x => x !== s && tagKey(x.label) === tagKey(nm));
    if (!clash){ s.label = nm; return key; }
    // Renaming onto another merges them, the same as tags do.
    refile(p[0], sid => sid === s.id ? [p[0], clash.id] : null);
    areaById(p[0]).subs = l.filter(x => x !== s);
    return p[0] + '|' + clash.id;
  }

  /* ---- the folders notes used to have ----
     Shown once, to anybody who has some. Every folder arrives with the best
     guess already chosen: the area or part of the same name, or a new part of
     the area its notes were already shown in. Where there is no telling, it
     asks. A note that was in a folder and also shown somewhere else is in two
     places, and picking for her would be guessing, so that is asked as well. */
  let tidy = null;            // { to: { folder: choice }, pick: { note: 'f' | 'a' }, tried }
  const oldFolders = () => (S.folders || []).filter(f => f && f.id);
  const oldNotes = f => notesAll().filter(n => n.folder === f.id);
  const oldName = n => n.folder && !homeOf(n) ? (oldFolders().find(f => f.id === n.folder) || {}).name || '' : '';
  function tidyGuess(f){
    const k = tagKey(f.name), tally = {};
    oldNotes(f).forEach(n => { const h = homeOf(n); if (h){ const c = h.split('|')[0]; tally[c] = (tally[c] || 0) + 1; } });
    const most = Object.keys(tally).sort((x, y) => tally[y] - tally[x])[0];
    const area = (S.categories || []).find(c => tagKey(c.label) === k);
    if (area) return 'to:' + area.id;
    const has = (S.categories || []).filter(c => subsOf(c.id).some(s => tagKey(s.label) === k)), c = has.find(x => x.id === most) || (has.length === 1 ? has[0] : null);
    if (c) return 'to:' + c.id + '|' + subsOf(c.id).find(s => tagKey(s.label) === k).id;
    return most && !has.length ? 'in:' + most : '';
  }
  // Where a choice would put things. A part not made yet has no id, so '+'.
  function tidyLands(f, v){
    if (!v || v === 'none') return null;
    if (v.indexOf('to:') === 0) return v.slice(3);
    if (v === 'own') return (S.categories.find(c => tagKey(c.label) === tagKey(f.name)) || { id: '+' }).id;
    const cid = v.slice(3), s = subsOf(cid).find(x => tagKey(x.label) === tagKey(cleanFolder(f.name)));
    return cid + '|' + (s ? s.id : '+');
  }
  // Being shown in an area and filed in a part of that area is one place, said twice.
  const tidyTorn = f => {
    const at = tidyLands(f, tidy.to[f.id]);
    return !at ? [] : oldNotes(f).filter(n => { const h = homeOf(n); return h && h !== at && at.indexOf(h + '|') !== 0; });
  };
  function tidyOpen(){
    tidy = { to: {}, pick: {}, tried: false };
    oldFolders().forEach(f => { tidy.to[f.id] = tidyGuess(f); });
    render();
  }
  function tidyHTML(){
    const l = oldFolders();
    let torn = [];
    let h = '<div class="modal-back" data-tidyclose></div><div class="modal sit tidy"><div class="modal-h">One set of folders</div>' +
      '<p class="ai-intro">Your note folders are moving in with the areas in your menu. Say where each one belongs. Nothing is deleted.</p>';
    l.forEach(f => {
      const v = tidy.to[f.id], n = oldNotes(f).length, opt = (x, t) => '<option value="' + esc(x) + '"' + (x === v ? ' selected' : '') + '>' + esc(t) + '</option>';
      torn = torn.concat(tidyTorn(f).map(x => ({ n: x, f: f })));
      h += '<label class="ty-row' + (tidy.tried && !v ? ' miss' : '') + '"><span><b>' + esc(f.name) + '</b><em>' + (n ? n + (n === 1 ? ' note' : ' notes') : 'empty') + '</em></span>' +
        '<select data-tidyto="' + esc(f.id) + '">' + opt('', 'Choose where\u2026') +
        (S.categories || []).map(c => '<optgroup label="' + esc(c.label) + '">' +
          (subsOf(c.id).some(s => tagKey(s.label) === tagKey(cleanFolder(f.name))) ? '' : opt('in:' + c.id, c.label + ' \u203a ' + f.name + ' (new)')) +
          subsOf(c.id).map(s => opt('to:' + c.id + '|' + s.id, c.label + ' \u203a ' + s.label)).join('') +
          opt('to:' + c.id, c.label + ' itself') + '</optgroup>').join('') +
        '<optgroup label="Somewhere else">' + opt('own', 'An area of its own') + opt('none', n ? 'Not filed, tagged ' + f.name : 'Nowhere, it is empty') + '</optgroup></select></label>';
    });
    if (torn.length) h += '<div class="rvbar-h">In two places at once</div><p class="setnote">Each note lives in one place now. Which is right?</p>' + torn.map(x => {
      const p = tidy.pick[x.n.id], b = (k, t) => '<button data-tidypick="' + esc(x.n.id) + '|' + k + '" aria-pressed="' + (p === k) + '" class="' + (p === k ? 'on' : '') + '">' + esc(t) + '</button>';
      return '<div class="ty-torn' + (tidy.tried && !p ? ' miss' : '') + '"><b>' + esc(noteHeadline(x.n) || 'A photo') + '</b><div>' + b('f', x.f.name) + b('a', folderPath(homeOf(x.n))) + '</div></div>';
    }).join('');
    return h + (tidy.tried ? '<p class="ty-need" role="status">Just the ones marked are left.</p>' : '') +
      '<div class="modal-actions"><span style="flex:1"></span><button class="ghost" data-tidyclose>Not now</button><button class="go" data-tidygo>Move them</button></div></div>';
  }
  function tidyGo(){
    const l = oldFolders().map(f => ({ f: f, v: tidy.to[f.id], notes: oldNotes(f), torn: tidyTorn(f) }));
    if (l.some(x => !x.v || x.torn.some(n => !tidy.pick[n.id]))){
      tidy.tried = true; render();
      const m = app.querySelector('.tidy .miss'); if (m) m.scrollIntoView({ block: 'center' });
      return;
    }
    markUndo(l.length === 1 ? 'Note folder moved' : l.length + ' note folders moved');
    l.forEach(x => {
      const key = x.v === 'none' ? null : x.v.indexOf('to:') === 0 ? x.v.slice(3) : folderAdd(x.f.name, x.v === 'own' ? '+own' : x.v.slice(3));
      x.notes.forEach(n => {
        n.folder = null;
        // Staying where it was shown, or nowhere: the old name is kept as a tag.
        if (!key || (x.torn.indexOf(n) >= 0 && tidy.pick[n.id] === 'a')){ noteAddTag(n, x.f.name); return; }
        const p = key.split('|');
        n.area = p[0]; n.sub = p[1] || null; noteDropTag(n, folderName(key));
      });
    });
    S.folders = []; tidy = null; openFolder = null;
    save(); render();
  }

  /* ---- tags ----
     Tags live on the notes that carry them and nowhere else. There is no
     list of tags kept alongside, because a list like that goes stale the
     moment the last note using one changes its mind, and then you are
     tidying a filing system instead of writing things down.

     Everything matches on a folded key, so Recipes and recipes cannot both
     exist. That one rule is the whole difference between tags that stay
     useful and tags that rot into near-duplicates nobody trusts. */
  const TAG_MAX = 24, TAGS_PER_NOTE = 8;
  const tagKey   = s => String(s || '').trim().toLowerCase();
  const cleanTag = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, TAG_MAX);
  const noteTags = n => (n && n.tags) || [];
  const noteHasTag = (n, t) => noteTags(n).some(x => tagKey(x) === tagKey(t));
  const selOn   = t => tagSel.some(x => tagKey(x) === tagKey(t));
  const selReal = () => tagSel.filter(t => t !== '__none');
  // Prose for the one and the several, because "in Recipes and Christmas
  // 2026" reads like a sentence and "in Recipes, Christmas 2026" does not.
  function selWords(){
    const t = selReal();
    return t.length < 2 ? (t[0] || '') : t.slice(0, -1).join(', ') + ' and ' + t[t.length - 1];
  }

  // Every tag in use, with how many notes carry it and when one was last
  // touched. Most recently used first, so something seasonal like Christmas
  // 2026 sinks on its own in January rather than needing to be tidied away.
  function tagsInUse(list){
    const by = {};
    (list || notesAll()).forEach(n => noteTags(n).forEach(t => {
      const k = tagKey(t);
      if (!k) return;
      if (!by[k]) by[k] = { tag: t, n: 0, last: '' };
      by[k].n++;
      const at = n.updatedAt || n.createdAt || '';
      if (at > by[k].last) by[k].last = at;
    }));
    return Object.keys(by).map(k => by[k]).sort((x, y) => y.last < x.last ? -1 : y.last > x.last ? 1 : 0);
  }

  function noteAddTag(n, raw){
    const t = cleanTag(raw);
    if (!t || noteHasTag(n, t) || noteTags(n).length >= TAGS_PER_NOTE) return false;
    // A note filed in Recipes does not also need tagging Recipes. Two words
    // saying one thing is exactly the muddle that having both invites.
    if (homeOf(n) && tagKey(folderName(homeOf(n))) === tagKey(t)) return false;
    // Borrow the spelling already in play, so one tag never becomes two.
    const seen = tagsInUse().find(x => tagKey(x.tag) === tagKey(t));
    n.tags = noteTags(n).concat([seen ? seen.tag : t]);
    return true;
  }
  function noteDropTag(n, raw){
    n.tags = noteTags(n).filter(x => tagKey(x) !== tagKey(raw));
  }

  /* Renaming across every note that carries it. Renaming onto a tag that
     already exists merges the two, which is the entire reason anyone renames
     a tag: Recipies becoming Recipes. The merge has to be said out loud
     first, because it is the one version of this that cannot be guessed
     from the word Rename.

     Order is kept and duplicates folded, so a note already carrying both
     ends up with one. */
  function tagRename(was, to){
    const name = cleanTag(to);
    if (!name) return 0;
    let touched = 0;
    notesAll().forEach(n => {
      if (!noteHasTag(n, was)) return;
      const out = [];
      noteTags(n).forEach(t => {
        const next = tagKey(t) === tagKey(was) ? name : t;
        if (!out.some(x => tagKey(x) === tagKey(next))) out.push(next);
      });
      n.tags = out;
      touchNote(n);
      touched++;
    });
    return touched;
  }

  // Taking a tag off everything. The notes stay: a tag is a label on a thing,
  // never the thing, and nobody removing a label expects to lose the note.
  function tagRemove(tag){
    let touched = 0;
    notesAll().forEach(n => {
      if (!noteHasTag(n, tag)) return;
      noteDropTag(n, tag);
      touchNote(n);
      touched++;
    });
    return touched;
  }

  // Whether renaming to this would land on a tag that already exists, which
  // is a merge rather than a rename. Changing only the case of a tag is not
  // one: that is restyling the tag you already have.
  function tagMergeTarget(was, to){
    const name = cleanTag(to);
    if (!name || tagKey(name) === tagKey(was)) return null;
    const hit = tagsInUse().find(x => tagKey(x.tag) === tagKey(name));
    return hit || null;
  }

  /* Filing a note where a tag already said it belonged drops the tag, for the
     same reason. This runs when the folder is chosen rather than quietly in
     the background, so the chip visibly goes as the folder is picked. */
  function noteFile(n, key){
    const p = String(key || '').split('|');
    n.area = p[0] || null; n.sub = p[1] || null; n.folder = null;
    if (key) noteDropTag(n, folderName(key));
    touchNote(n);
  }

  // A tag that names one of your categories is a far better guess than the
  // first one in the list, and it costs nothing to look. This is the whole
  // reason a note no longer needs a category field of its own.
  function catFromTags(n){
    const cats = S.categories || [];
    if (n.area && cats.some(c => c.id === n.area)) return n.area;
    const hit = noteTags(n).map(t => cats.find(c => tagKey(c.label) === tagKey(t))).filter(Boolean)[0];
    return hit ? hit.id : (cats[0] || {}).id;
  }

  /* A note used to carry a planner category. It did nothing on the board and
     existed only so a task made from the note landed somewhere sensible,
     which catFromTags now does better. Clearing cat as it goes is what stops
     this running twice and resurrecting a tag since removed. */
  // Run on the way in, so a note cannot sit unreachable waiting for somebody
  // to notice it is missing.
  function healOrphanNotes(){
    let n = 0;
    S.notes = (S.notes || []).filter(x => x && typeof x === 'object');
    S.folders = (S.folders || []).filter(f => f && f.id);
    S.notes.forEach(x => {
      if (x.folder && !S.folders.some(f => f.id === x.folder)){ x.folder = null; n++; }
    });
    return n;
  }

  function migrateNoteTags(){
    (S.notes || []).forEach(n => {
      if (!n || !n.cat) return;
      const c = (S.categories || []).find(x => x.id === n.cat);
      if (c) noteAddTag(n, c.label);
      n.cat = null;
    });
  }

  function noteMatches(n, q){
    if (!q) return true;
    const hay = (n.title + ' ' + n.body + ' ' + noteTags(n).join(' ') + ' ' +
      folderPath(homeOf(n)) + ' ' + oldName(n) + ' ' +
      (n.items || []).map(i => i.text).join(' ')).toLowerCase();
    return hay.indexOf(q) !== -1;
  }
  function newNote(kind){
    const n = {
      id: 'nt_' + uid8(), kind: kind === 'list' ? 'list' : 'text',
      title: '', body: '', items: [], images: [], color: 'none', folder: null, tags: [],
      pinned: false, archived: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    S.notes = notesAll().concat([n]);
    return n;
  }
  const findNote = id => notesAll().find(n => n.id === id);
  // Whatever the board is filtered to is what you meant. Typing a recipe
  // while looking at Recipes and finding it untagged would be daft.
  function newNoteHere(kind){
    const n = newNote(kind);
    if (openFolder) noteFile(n, openFolder);
    selReal().forEach(t => noteAddTag(n, t));
    return n;
  }
  const noteIsBlank = n => !n.title && !n.body && !(n.items || []).length && !(n.images || []).length;
  // The note a photo is currently being uploaded for, if any.
  let imgFor = null;
  const safeToDrop = n => !!n && noteIsBlank(n) && imgFor !== n.id;
  function touchNote(n){ n.updatedAt = new Date().toISOString(); }

  /* ---- photos on notes ----
     The only part of Athena that does not live in the JSON blob, because it
     cannot: the blob is read and rewritten on every change, and a few phone
     photos would make that tens of megabytes a tick. Files go to Supabase
     Storage under <user>/<note>/<file>.jpg and the note keeps only the path.

     Everything is shrunk in the browser first. A 4MB photo lands at a few
     hundred KB, which is the difference between a note board that opens
     instantly on mobile data and one that does not. */
  const IMG_MAX = 1600;          // longest edge, plenty for a note
  const IMG_QUALITY = 0.82;
  const IMG_PER_NOTE = 6;
  let imgBusy = '';              // message while a photo is being added
  // Why the last photo failed. An alert is useless for this: it vanishes, it
  // cannot be screenshotted on a phone, and by the time anyone asks "what did
  // it say" the answer is gone. This sits on the screen until it is fixed.
  let imgError = '';
  let diagOpen = false;
  const PLOG_KEY = 'athena:photolog';
  let photoLog = [];
  try { photoLog = JSON.parse(lsGet(PLOG_KEY) || '[]') || []; } catch(_){ photoLog = []; }
  if (!Array.isArray(photoLog)) photoLog = [];
  function logPhoto(what){
    const t = clock();
    photoLog.push(DAY3[t.getDay()] + ' ' + pad(t.getHours()) + ':' + pad(t.getMinutes()) +
      ':' + pad(t.getSeconds()) + '  ' + what);
    while (photoLog.length > 14) photoLog.shift();
    try { lsSet(PLOG_KEY, JSON.stringify(photoLog)); } catch(_){}
  }
  const imgUrls = {};            // path -> { url, exp } signed-URL cache

  // Turn whatever came back into something a person can act on, and keep the
  // raw wording too, because that is what actually identifies the fault.
  function photoProblem(e){
    const msg = (e && (e.message || e.error || e.statusCode)) ? String(e.message || e.error || e.statusCode) : String(e || 'unknown');
    let plain = '';
    if (/bucket not found|does not exist/i.test(msg))
      plain = 'The photo store has not been created in Supabase yet. The storage part of the setup SQL did not take.';
    else if (/row-level security|violates|not authorized|403|unauthorized/i.test(msg))
      plain = 'Supabase refused it. The bucket exists but its three permission rules are missing or wrong.';
    else if (/not.?found|NoSuchKey/i.test(msg))
      plain = 'The file is not in the photo store. The note remembers it, but it never arrived or has since been removed.';
    else if (/unreadable/i.test(msg))
      plain = 'This device could not read that image file.';
    else if (/encode/i.test(msg))
      plain = 'This device could not shrink that image. It may be very large.';
    else if (/network|fetch|load failed/i.test(msg))
      plain = 'The upload could not reach Supabase. Check the connection and try again.';
    return { plain: plain, raw: msg };
  }

  function shrinkImage(file){
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const im = new Image();
      im.onload = () => {
        URL.revokeObjectURL(url);
        const scale = Math.min(1, IMG_MAX / Math.max(im.width, im.height));
        const w = Math.max(1, Math.round(im.width * scale));
        const h = Math.max(1, Math.round(im.height * scale));
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        cv.getContext('2d').drawImage(im, 0, 0, w, h);
        cv.toBlob(b => b ? resolve({ blob: b, w: w, h: h }) : reject(new Error('could not encode')),
          'image/jpeg', IMG_QUALITY);
      };
      im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('unreadable')); };
      im.src = url;
    });
  }

  /* ---------- reading a photograph of something ---------- */
  let readBusy = '';        // what it is doing, while it is doing it
  let readErr = '';
  let readFound = null;     // { out, path, w, h } waiting to be confirmed

  const b64 = blob => new Promise((resolve, reject) => {
    const r = new FileReader();
    // The reader hands back a data: URL and the API wants the part after the
    // comma, which is the base64 on its own.
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('could not read that file'));
    r.readAsDataURL(blob);
  });

  async function readSnap(file){
    if (!file) return;
    if (!cloud || !session){
      readErr = 'Not signed in on this device, so there is nowhere safe to put a photo.';
      render(); return;
    }
    readErr = ''; readFound = null; readBusy = 'Shrinking the photo\u2026'; render();
    try {
      const shrunk = await shrinkImage(file);
      readBusy = 'Keeping a copy\u2026'; render();
      // The photograph is kept, and not only so it can be shown back. What
      // Athena read is a summary of a document, and a summary is the wrong
      // thing to check an amount against. The original has to still be there.
      const id = 'bl_' + uid8();
      const path = session.user.id + '/bills/' + id + '.jpg';
      const up = await sb.storage.from('note-images')
        .upload(path, shrunk.blob, { contentType: 'image/jpeg', upsert: false });
      if (up.error) throw up.error;
      readBusy = 'Reading it\u2026'; render();
      const data = await b64(shrunk.blob);
      const { data: sess } = await sb.auth.getSession();
      const token = sess && sess.session ? sess.session.access_token : '';
      const r = await fetch(api('ai'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          mode: 'read', image: data, media: 'image/jpeg',
          categories: S.categories.map(c => c.label).join(', '),
          today: dayKey(clock())
        })
      });
      let j = {};
      try { j = await r.json(); } catch (_){}
      readBusy = '';
      if (!r.ok){
        readErr = (j && j.error) || 'That did not work. Try again in a moment.';
        // The copy is no use without a reading, so it does not sit there.
        try { await sb.storage.from('note-images').remove([path]); } catch (_){}
        render(); return;
      }
      let out = {};
      try { out = JSON.parse(j.text); } catch (_){
        readErr = 'Athena replied in a shape Athena did not understand.';
        try { await sb.storage.from('note-images').remove([path]); } catch (_){}
        render(); return;
      }
      if (out.kind === 'unreadable'){
        readErr = 'Athena could not read that one. ' +
          (out.saw ? out.saw + ' ' : '') + 'Try it again with more light, square on.';
        try { await sb.storage.from('note-images').remove([path]); } catch (_){}
        render(); return;
      }
      readFound = { out: out, path: path, w: shrunk.w, h: shrunk.h };
      render();
    } catch (e){
      readBusy = '';
      readErr = 'That did not work. ' + ((e && e.message) ? e.message : '') + ' \u00b7 v' + BUILD;
      render();
    }
  }

  /* Nothing is created until this runs, and this only runs from a button she
     pressed. Every field is taken off the form rather than out of the reading,
     so a correction she made in the card is the thing that gets saved. */
  function readCardHTML(){
    if (!readFound) return '';
    const o = readFound.out || {};
    const cats = S.categories || [];
    const guess = cats.find(c => c.label === o.category) || cats[0] || { id: '' };
    const what = o.kind === 'bill' ? 'a bill'
      : o.kind === 'invitation' ? 'an invitation'
      : o.kind === 'appointment' ? 'an appointment' : 'something';
    let h = '<div class="modal-back" data-readdrop></div>';
    h += '<div class="modal readcard"><div class="modal-h">Athena read this as ' + what + '</div>';
    h += '<div class="rd-grid">';
    h += '<div class="rd-shot"><img data-imgpath="' + esc(readFound.path) + '" alt="The photo you took"></div>';
    h += '<div class="rd-fields">';
    h += '<label class="fld"><span>What it is</span>' +
      '<input id="rd_title" type="text" value="' + esc(o.title || '') + '" autocomplete="off"></label>';
    h += '<label class="fld"><span>Amount</span>' +
      '<input id="rd_amount" type="text" value="' + esc(o.amount || '') + '" autocomplete="off" ' +
      'placeholder="Not printed on it"></label>';
    h += '<label class="fld"><span>Due</span>' +
      '<input id="rd_due" type="date" value="' + esc(o.due || '') + '"></label>';
    h += '<label class="fld"><span>Part of your life</span><select id="rd_cat">' +
      cats.map(c => '<option value="' + esc(c.id) + '"' +
        (c.id === guess.id ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('') +
      '</select></label>';
    h += '</div></div>';
    // What it actually read, in its own words. This is the line that catches a
    // glare across the total or a date it could not make out, and it is also
    // where anything strange printed on the bill gets reported rather than
    // quietly acted on.
    if (o.saw) h += '<p class="rd-saw"><b>Athena says:</b> ' + esc(o.saw) + '</p>';
    if (!o.due) h += '<p class="rd-warn">No due date was printed on it, so there is none here. ' +
      'Without one this is a task on your list rather than something Athena will remind you about.</p>';
    if (o.confidence === 'low') h += '<p class="rd-warn">Athena is not confident about this reading. ' +
      'Check it against the photo before you keep it.</p>';
    h += '<p class="ai-howto">Nothing has been added yet. Correct anything that is wrong. ' +
      'The photo stays attached, so you can check it against this later.</p>';
    h += '<div class="modal-actions"><button class="ghost" data-readdrop>Not this</button>' +
      '<span style="flex:1"></span><button class="go" data-readkeep>Add it</button></div>';
    return h + '</div>';
  }

  function readKeep(){
    if (!readFound) return;
    const g = id => (document.getElementById(id) || {}).value || '';
    const title = g('rd_title').trim().slice(0, 200);
    if (!title){ readErr = 'Give it a name first.'; render(); return; }
    const due = g('rd_due');
    const amount = g('rd_amount').trim().slice(0, 60);
    const cat = g('rd_cat') || (S.categories[0] || {}).id || '';
    const bits = [];
    if (readFound.out.who) bits.push(readFound.out.who);
    if (amount) bits.push(amount);
    if (readFound.out.reference) bits.push('Ref ' + readFound.out.reference);
    const tk = {
      id: 'tk_' + uid8(), title: title, note: bits.join(' \u00b7 '),
      cat: cat, priority: due ? 'high' : 'normal', due: due || '',
      dateType: 'by', mins: 0, repeat: null, at: null,
      // The photograph travels with the task, so the thing Athena read off is
      // still there when she goes to pay it.
      img: readFound.path,
      createdAt: new Date().toISOString(), doneAt: null
    };
    // A due date makes it a deadline, which is what puts it in front of her
    // on the morning it matters rather than in a list she has to go and read.
    if (hardOK(tk)) tk.hard = true;
    S.tasks.push(tk);
    lastAdded = tk.id;
    readFound = null; readErr = '';
    save(); render();
  }

  function readDrop(){
    if (readFound && readFound.path){
      try { sb.storage.from('note-images').remove([readFound.path]); } catch (_){}
    }
    readFound = null; readErr = ''; render();
  }

  // Takes a list, because a drop can carry several at once and doing them one
  // at a time with a count is friendlier than a silent pause.
  async function addNoteImages(files, note){
    imgError = '';
    const all = Array.prototype.slice.call(files || []);
    if (!all.length) return;
    // Some phones hand back a file with no MIME type at all. Trusting the type
    // alone means the file is silently dropped and nothing whatever happens,
    // which is the worst kind of failure: there is nothing to report.
    all.forEach(f => logPhoto('chose ' + (f.name || 'no name') + ', ' +
      (f.type || 'no type') + ', ' + Math.round((f.size || 0) / 1024) + 'KB'));
    const list = all.filter(f => /^image\//.test(f.type || '') ||
      /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp)$/i.test(f.name || ''));
    if (!list.length){
      imgError = 'That did not look like an image. [' +
        all.map(f => (f.name || 'no name') + ', ' + (f.type || 'no type') + ', ' + Math.round((f.size || 0) / 1024) + 'KB').join(' | ') +
        '] · v' + BUILD;
      render(); return;
    }
    if (!cloud || !session){ imgError = 'Not signed in on this device, so there is nowhere safe to put a photo.'; render(); return; }
    const n = note || noteEdit;
    // The one way a photo could fail without a word: no note to attach it to.
    // Everything else in here reports, so this reports too.
    if (!n){
      logPhoto('no note to attach it to');
      imgError = 'The note was not open any more, so there was nowhere to put it. Open the note and try again. · v' + BUILD;
      render(); return;
    }
    const room = IMG_PER_NOTE - (n.images || []).length;
    if (room <= 0){ imgError = 'That is already ' + IMG_PER_NOTE + ' photos, which is plenty for one note.'; render(); return; }
    const take = list.slice(0, room);
    imgFor = n.id;          // keep this note alive until the photo is on it
    for (let i = 0; i < take.length; i++){
      imgBusy = take.length > 1 ? ('Adding ' + (i + 1) + ' of ' + take.length + '…') : 'Adding photo…';
      render();
      try {
        const f = take[i];
        const shrunk = await shrinkImage(f);
        const id = 'im_' + uid8();
        const path = session.user.id + '/' + n.id + '/' + id + '.jpg';
        const { error } = await sb.storage.from('note-images')
          .upload(path, shrunk.blob, { contentType: 'image/jpeg', upsert: false });
        if (error) throw error;
        // Look the note up again: this is the far side of two waits, and the
        // object held since before them may no longer be the one in S.
        const live = findNote(n.id);
        if (!live){
          logPhoto('note ' + n.id + ' vanished while the photo uploaded');
          imgError = 'The note disappeared while the photo was uploading, so there was nowhere to ' +
            'put it. The photo is safe, open the note and add it again. \u00b7 v' + BUILD;
          break;
        }
        if (live !== n) logPhoto('note was replaced mid-upload, attached to the current one');
        live.images = (live.images || []).concat([{ id: id, path: path, w: shrunk.w, h: shrunk.h }]);
        // And the editor has to be shown the one that is really in the data,
        // or it carries on drawing a copy that nothing will ever save.
        if (noteEdit && noteEdit.id === live.id) noteEdit = live;
        logPhoto('uploaded and attached ' + id + '.jpg (' + Math.round(shrunk.blob.size / 1024) + 'KB)');
        touchNote(live); save();
      } catch (e){
        const p = photoProblem(e);
        const f = take[i];
        // Everything needed to work out what went wrong, in one screenshottable
        // line: the plain reason, the exact wording, and what was being sent.
        imgError = (p.plain ? p.plain + ' ' : '') + '[' + p.raw + '] · ' +
          Math.round((f.size || 0) / 1024) + 'KB ' + (f.type || 'unknown type') + ' · v' + BUILD;
        logPhoto('upload failed: ' + p.raw);
        if (typeof console !== 'undefined') console.error('Athena photo failed:', e, f && f.type, f && f.size);
        break;                       // one clear failure beats six identical ones
      }
    }
    if (!imgError && list.length > room) imgError = 'Added ' + room + '. A note holds ' + IMG_PER_NOTE + ' photos.';
    imgFor = null;
    // The editor may have been closed while this was running, and the note
    // kept alive only because of it. If the photo never arrived there is
    // genuinely nothing in it, so let it go now rather than leaving an empty
    // note behind as a souvenir of a failure.
    const after = findNote(n.id);
    if (after && noteEdit !== after && noteIsBlank(after)) S.notes = notesAll().filter(x => x.id !== after.id);
    imgBusy = ''; save(); render();
  }
  const addNoteImage = file => addNoteImages([file]);

  async function removeNoteImage(n, imgId){
    const img = (n.images || []).find(x => x.id === imgId);
    if (!img) return;
    n.images = (n.images || []).filter(x => x.id !== imgId);
    touchNote(n); save(); render();
    // The file goes too. Orphans nobody can see still fill the quota.
    try { if (cloud && session) await sb.storage.from('note-images').remove([img.path]); } catch(_){}
  }

  // Why the last photo could not be fetched, in the same words the upload
  // uses, so one line explains either direction.
  let imgReadError = '';
  async function signedUrl(path){
    const hit = imgUrls[path];
    if (hit && hit.exp > Date.now()) return hit.url;
    if (!cloud || !session){
      imgReadError = 'Not signed in on this device, so Athena cannot fetch your photos.';
      return null;
    }
    try {
      const { data, error } = await sb.storage.from('note-images').createSignedUrl(path, 3600);
      if (error || !data){
        const p = photoProblem(error || new Error('no url came back'));
        imgReadError = (p.plain ? p.plain + ' ' : '') + '[' + p.raw + '] \u00b7 reading ' + path + ' \u00b7 v' + BUILD;
        logPhoto('no link for ' + path + ': ' + p.raw);
        if (typeof console !== 'undefined') console.error('Athena photo read failed:', error, path);
        return null;
      }
      imgUrls[path] = { url: data.signedUrl, exp: Date.now() + 50 * 60 * 1000 };
      return data.signedUrl;
    } catch(e){
      const p = photoProblem(e);
      imgReadError = (p.plain ? p.plain + ' ' : '') + '[' + p.raw + '] \u00b7 reading ' + path + ' \u00b7 v' + BUILD;
      return null;
    }
  }

  // Images are fetched after the page is drawn, so a signed URL round trip never
  // holds up a render. Each <img> asks for its own and fills itself in.
  const imgDead = {};          // paths whose picture would not load, reported once
  const imgShown = {};         // and the ones that have, so the log says it once
  const gone = el => el.replaceWith(Object.assign(document.createElement('div'),
    { className: 'note-img missing', textContent: 'Photo unavailable' }));

  async function hydrateImages(){
    const els = app.querySelectorAll('img[data-imgpath]:not([data-loaded])');
    if (!els.length) return;
    let said = imgReadError;
    for (let i = 0; i < els.length; i++){
      const el = els[i];
      el.setAttribute('data-loaded', '1');
      const p = el.dataset.imgpath;
      // Known bad: draw it as such and ask for nothing. Fetching a link for
      // it again would fail again and ask for another redraw, forever.
      if (imgDead[p]){ gone(el); continue; }
      const url = await signedUrl(p);
      if (url){
        el.addEventListener('error', () => {
          if (imgDead[p]){ gone(el); return; }
          imgDead[p] = 1;
          logPhoto('link worked but the picture would not load: ' + p);
          imgReadError = 'The link to the photo worked but the picture behind it would not load. ' +
            'The file is probably not in the photo store. [image did not load] \u00b7 ' + p + ' \u00b7 v' + BUILD;
          gone(el);
          if (noteEdit) render();
        }, { once: true });
        el.addEventListener('load', () => {
          if (!imgShown[p]){ imgShown[p] = 1; logPhoto('showed ' + p); }
        }, { once: true });
        el.src = url;
      }
      else el.replaceWith(Object.assign(document.createElement('div'), { className: 'note-img missing', textContent: 'Photo unavailable' }));
    }
    // Only redraw if something new went wrong, or this loops forever.
    if (imgReadError && imgReadError !== said && noteEdit) render();
  }

  /* ---- arriving from an Android share ----
     The service worker has parked whatever was shared and bounced us back here
     with a flag. Turn it into a note, then empty the cache, so a photo shared
     from the gallery lands in Athena the way it would in any other app. iOS
     cannot do this: only an App Store app can appear in its share sheet. */
  async function consumeShare(){
    if (!/[?&]shared=1/.test(location.search)) return;
    // Clear the flag first, so a refresh cannot import the same thing twice.
    try { history.replaceState(null, '', location.pathname); } catch(_){}
    if (!window.caches) return;
    let meta = null;
    const files = [];
    try {
      const cache = await caches.open('athena-share');
      const metaRes = await cache.match('./__share/meta');
      if (!metaRes) return;
      meta = await metaRes.json();
      for (let i = 0; i < (meta.files || []).length; i++){
        const key = meta.files[i];
        const r = await cache.match(key);
        if (r){
          const b = await r.blob();
          files.push(new File([b], 'shared-' + i + '.jpg', { type: b.type || 'image/jpeg' }));
        }
        await cache.delete(key);
      }
      await cache.delete('./__share/meta');
    } catch(_){ return; }
    if (!meta) return;

    const text = [meta.text, meta.url].filter(Boolean).join('\n').trim();
    const given = (meta.title || '').trim();
    const lines = text ? text.split('\n') : [];
    const title = given || (lines.length ? lines[0].slice(0, 140) : (files.length ? 'Shared photo' : ''));
    if (!title && !text && !files.length) return;

    // When the title had to be borrowed from the first line, that line is now
    // the title, and repeating it underneath just looks like a mistake.
    const body = (!given && lines.length && lines[0].slice(0, 140) === title)
      ? lines.slice(1).join('\n').trim()
      : text;

    const n = newNote('text');
    n.title = title.slice(0, 140);
    n.body = body.slice(0, 8000);
    view = 'notes'; noteEdit = n;
    save(); render();
    if (files.length) await addNoteImages(files, n);
  }

  // The one line that best names this note, for when it becomes something else.
  const noteHeadline = n =>
    (n.title || String(n.body || '').split('\n').map(s => s.trim()).find(Boolean) || '').slice(0, 140);

  /* What this note would become as tasks. A checklist gives one task per item
     still outstanding, which is the whole point of ticking half a list and
     wanting the rest on your actual day. A prose note gives one task named
     after it. Ticked items are left behind: they are already done. */
  function noteToTasks(n){
    if (n.kind === 'list')
      return (n.items || []).filter(i => !i.done && i.text.trim()).map(i => i.text.trim().slice(0, 140));
    const head = noteHeadline(n);
    return head ? [head] : [];
  }

  function noteCardHTML(n){
    const done = (n.items || []).filter(i => i.done).length;
    const imgs = n.images || [];
    let h = '<div class="note c-'+esc(n.color || 'none')+'" data-noteopen="'+n.id+'">';
    h += '<button class="note-pin'+(n.pinned?' on':'')+'" data-notepin="'+n.id+'" '+
      'aria-label="'+(n.pinned?'Unpin':'Pin to top')+'">'+PIN+'</button>';
    if (imgs.length){
      // One photo leads the card; the rest are counted rather than stacked, so a
      // note with six holiday shots is still a card and not a scroll.
      h += '<div class="note-imgwrap"><img class="note-img" data-imgpath="'+esc(imgs[0].path)+'" alt="" '+
        (imgs[0].w ? 'style="aspect-ratio:'+imgs[0].w+'/'+imgs[0].h+'"' : '')+'>'+
        (imgs.length > 1 ? '<span class="note-imgn">+'+(imgs.length - 1)+'</span>' : '')+'</div>';
    }
    if (n.title) h += '<div class="note-t">'+esc(n.title)+'</div>';
    if (n.kind === 'list'){
      const show = (n.items || []).slice(0, 6);
      h += '<ul class="note-list">' + show.map(i =>
        '<li class="'+(i.done?'done':'')+'"><button data-noteitem="'+n.id+':'+i.id+'" aria-label="'+
        (i.done?'Untick':'Tick')+' '+esc(i.text)+'"><span class="mark">'+TICK+'</span></button>'+
        '<span>'+esc(i.text)+'</span></li>').join('') + '</ul>';
      if ((n.items || []).length > 6) h += '<div class="note-more">+'+((n.items||[]).length - 6)+' more</div>';
      if ((n.items || []).length) h += '<div class="note-meta">'+done+' of '+n.items.length+' done</div>';
    } else if (n.body){
      h += '<div class="note-b">'+esc(n.body)+'</div>';
    }
    if (!n.title && !n.body && !(n.items || []).length && !imgs.length) h += '<div class="note-b empty">Empty note</div>';
    // Two tags and a count, not six. A card is a glance, and the row of chips
    // above is where you go when you want to see everything in one.
    const tg = noteTags(n);
    // The folder reads differently from the tags on purpose: where it lives
    // is not the same kind of fact as what it is about, and two rows of
    // identical chips would say it was. Only outside the folder, since
    // inside it every card would carry the same word.
    const at = homeOf(n), home = at === openFolder ? '' : openFolder ? folderName(at) : at ? folderPath(at) : oldName(n);
    if (home || tg.length) h += '<div class="note-tags">' +
      (home ? '<span class="in">' + esc(home) + '</span>' : '') +
      tg.slice(0, 2).map(t => '<span>' + esc(t) + '</span>').join('') +
      (tg.length > 2 ? '<span class="more">+' + (tg.length - 2) + '</span>' : '') + '</div>';
    h += '</div>';
    return h;
  }

  /* The row across the top. Counts come from the whole board rather than
     what is on screen, because a count that changes as you filter is telling
     you about the filter instead of about your notes. */
  function tagBarHTML(live){
    const tags = tagsInUse(live);
    if (!tags.length) return '';
    const loose = live.filter(n => !noteTags(n).length).length;
    let h = '<div class="ntagwrap"><div class="ntagbar">';
    h += '<button class="ntagc' + (!tagSel.length ? ' on' : '') + '" data-notetagfilter="">' +
      'All <span>' + live.length + '</span></button>';
    tags.forEach(t => {
      h += '<button class="ntagc' + (selOn(t.tag) ? ' on' : '') + '" ' +
        'data-notetagfilter="' + esc(t.tag) + '">' + esc(t.tag) + ' <span>' + t.n + '</span></button>';
    });
    if (loose)
      h += '<button class="ntagc' + (selOn('__none') ? ' on' : '') + '" data-notetagfilter="__none">' +
        'Untagged <span>' + loose + '</span></button>';
    h += '</div></div>';

    const picked = selReal();
    if (tagEdit){
      const merge = tagMergeTarget(tagEdit.was, tagEdit.name);
      h += '<div class="ntagedit">' +
        '<input id="tg_name" type="text" maxlength="' + TAG_MAX + '" autocomplete="off" value="' + esc(tagEdit.name) + '">' +
        '<button class="go" data-tagsave>Save</button>' +
        '<button class="linkish" data-tagcancel>Cancel</button>' +
        (merge
          ? '<small><b>' + esc(merge.tag) + '</b> already exists. Saving puts these notes under it, ' +
            'and the two become one tag.</small>'
          : '<small>Changes it on every note carrying it. Nothing else moves.</small>') +
        '</div>';
    } else if (picked.length === 1){
      // Renaming and removing are about one tag, so they only appear when the
      // board is narrowed to one. Two selected is a question about the overlap.
      const only = picked[0];
      const n = (tagsInUse(live).find(x => tagKey(x.tag) === tagKey(only)) || {}).n || 0;
      // The count sits on the button rather than beside it. Nothing else here
      // asks twice, so the label is the only place the blast radius gets
      // said, and saying it in both places just reads as noise.
      h += '<div class="ntagmeta"><span>' + esc(only) + '</span>' +
        '<button class="linkish" data-tagrename="' + esc(only) + '">Rename</button>' +
        '<button class="linkish danger" data-tagremove="' + esc(only) + '">Remove from ' +
          n + ' note' + (n === 1 ? '' : 's') + '</button></div>';
    } else if (picked.length > 1){
      h += '<div class="ntagmeta"><span>Notes in ' + esc(selWords()) + '</span>' +
        '<button class="linkish" data-notetagfilter="">Clear</button></div>';
    }
    return h;
  }

  /* The shelf: the areas, with the parts of each that have something in them.
     This is the thing a folder buys that a tag could not, so it leads rather
     than hiding behind a filter. What is empty is one quiet line, there to be
     opened and written in, not a screenful of rows saying nothing. */
  const peekOf = l => l.slice(0, 3).map(n => n.title || noteHeadline(n) || 'Untitled').join(', ') + (l.length > 3 ? ' and ' + (l.length - 3) + ' more' : '');
  const subRowHTML = (key, n) => '<button class="fldsub" data-folderopen="' + esc(key) + '"><span>' + esc(folderName(key)) + '</span><i>' + (n || 'empty') + '</i></button>';
  function shelfHTML(live){
    const none = [];
    let h = '', old = oldFolders();
    if (old.length) h += '<div class="fldtidy"><p><b>Your note folders and your menu can be one thing now.</b> ' +
      (old.length === 1 ? old[0].name + ' needs' : old.slice(0, 3).map(f => esc(f.name)).join(', ') + (old.length > 3 ? ' and ' + (old.length - 3) + ' more need' : ' need')) +
      ' a home in your areas.</p><button class="go" data-tidyopen>Sort them out</button></div>';
    const rows = (S.categories || []).map(c => {
      const l = notesIn(c.id, live), subs = subsOf(c.id).map(s => [c.id + '|' + s.id, 0]).map(x => [x[0], notesIn(x[0], live).length]);
      subs.filter(x => !x[1]).forEach(x => none.push(x[0]));
      if (!l.length){ none.push(c.id); return ''; }
      const full = subs.filter(x => x[1]);
      return '<div class="fldset" style="--ac:' + catColor(c.id) + '"><button class="fldrow" data-folderopen="' + esc(c.id) + '"><span class="fldn"><i></i>' + esc(c.label) + '</span>' +
        '<span class="fldc">' + l.length + '</span>' + (full.length ? '' : '<em>' + esc(peekOf(l)) + '</em>') + '</button>' +
        full.map(x => subRowHTML(x[0], x[1])).join('') + '</div>';
    }).join('');
    if (rows) h += '<div class="fldlist">' + rows + '</div>';
    if (none.length) h += '<div class="fldnone"><span>' + (rows ? 'Nothing in these yet' : 'File a note in') + '</span>' +
      none.map(k => '<button data-folderopen="' + esc(k) + '">' + esc(folderPath(k)) + '</button>').join('') + '</div>';
    return h + (folderEdit && !folderEdit.id ? folderFormHTML(live) : '<div class="dayadd fldadd"><button data-foldernew>+ New folder</button></div>');
  }
  function folderFormHTML(live){
    const f = folderEdit;
    let h = '<div class="ntagedit fldedit"><input id="fd_name" type="text" maxlength="' + FOLDER_MAX + '" autocomplete="off" placeholder="Folder name" aria-label="Folder name" value="' + esc(f.name) + '">' +
      (f.id ? '' : '<select id="fd_in" aria-label="Where it goes">' + folderInto(f.into) + '</select>') +
      '<button class="go" data-foldersave>Save</button><button class="linkish" data-foldercancel>Cancel</button>' +
      '<small>' + (f.id ? 'Renames it in your menu too. What is inside does not move.' : 'It turns up in your menu as well, so tasks and goals can live there too.') + '</small></div>';
    // Tags were doing a folder's job before folders existed, and retyping
    // them would be daft. Offered once she has said she wants a folder.
    const spare = f.id ? [] : tagsInUse(live).filter(t => !S.categories.some(c => tagKey(c.label) === tagKey(t.tag) || subsOf(c.id).some(s => tagKey(s.label) === tagKey(t.tag)))).slice(0, 6);
    if (spare.length) h += '<div class="fldoffer"><p class="setnote">Or make one out of a tag you already use. Notes carrying it move in, unless they are filed somewhere else already.</p>' +
      '<div class="tagsug">' + spare.map(t => '<button data-folderfromtag="' + esc(t.tag) + '">' + esc(t.tag) + ' <span>' + t.n + '</span></button>').join('') + '</div></div>';
    return h;
  }
  const folderInto = on => (S.categories || []).map(c => '<option value="' + esc(c.id) + '"' + (c.id === on ? ' selected' : '') + '>Inside ' + esc(c.label) + '</option>').join('') +
    '<option value="+own"' + (on === '+own' || !(S.categories || []).length ? ' selected' : '') + '>An area of its own</option>';

  function notesView(now){
    const q = noteSearch.trim().toLowerCase();
    const all = notesAll().filter(n => !!n.archived === notesArchived);
    // A folder that has been deleted from under the view, or an archive with
    // nothing of it in, should not strand you inside a room that is not there.
    if (openFolder && !folderName(openFolder)) openFolder = folderName(openFolder.split('|')[0]) ? openFolder.split('|')[0] : null;
    if (notesArchived) openFolder = null;
    // Inside a folder, everything below works on that folder alone: the tag
    // chips, their counts, the search. A tag is a cut across the folders when
    // you are standing outside them, and a cut within one when you are in it.
    const inFolder = openFolder !== null;
    const live = inFolder ? notesIn(openFolder, all) : all;
    // A tag whose last note just lost it would otherwise leave the board
    // filtered to nothing, with no way back that looks like a way back.
    const inUse = tagsInUse(live);
    tagSel = tagSel.filter(t => t === '__none' || inUse.some(x => tagKey(x.tag) === tagKey(t)));
    const inTag = !tagSel.length ? live
      : selOn('__none') ? live.filter(n => !noteTags(n).length)
      : live.filter(n => selReal().every(t => noteHasTag(n, t)));
    const shown = inTag.filter(n => noteMatches(n, q));
    const archivedCount = notesAll().filter(n => n.archived).length;
    // Nothing narrower asked for, so the folders speak for what is in them and
    // the board below shows what is not in one. Pinned notes come through
    // wherever they live, because a pin means keep this in front of me and a
    // folder should not quietly take that away.
    const atRest = !notesArchived && !selReal().length && !selOn('__none') && !q, onShelf = !inFolder && atRest;
    const parts = inFolder && openFolder.indexOf('|') < 0 ? subsOf(openFolder) : [];
    const board = atRest ? shown.filter(n => homeOf(n) === openFolder || n.pinned) : shown;
    const pinned = board.filter(n => n.pinned);
    const rest = board.filter(n => !n.pinned);

    let h = '';
    if (inFolder){
      const up = openFolder.split('|'), isSub = up.length > 1;
      h += '<div class="fldhead"><button class="fldback" ' + (isSub ? 'data-folderopen="' + esc(up[0]) + '">\u2190 ' + esc(folderName(up[0])) : 'data-foldershelf>\u2190 All notes') + '</button>' +
        '<div class="fldtop"><span class="fldname">' + esc(folderName(openFolder)) + ' <span class="tcount">' + live.length + '</span></span>' +
        '<span class="fldacts">' + (isSub ? '<button data-folderrename="' + esc(openFolder) + '">Rename</button><button class="danger" data-subdel="' + esc(openFolder) + '">Remove</button>' : '') +
        '<button data-room="areas:' + esc(openFolder) + '">Everything in ' + esc(folderName(openFolder)) + '</button></span></div></div>';
      if (folderEdit && folderEdit.id === openFolder) h += folderFormHTML(live);
    }
    if (!notesArchived){
      h += '<div class="notenew">'+
        '<input id="nt_quick" type="text" placeholder="' +
          (inFolder ? 'Take a note in ' + esc(folderName(openFolder)) + '…'
            : selReal().length ? 'Take a note in ' + esc(selWords()) + '…'
            : 'Take a note…') +
          '" autocomplete="off">'+
        '<button data-notequick>Add</button>'+
        '<button class="ghost" data-notenew="list" aria-label="New checklist">+ List</button>'+
        '<button class="ghost" data-notephoto aria-label="New note with a photo">+ Photo</button>'+
        '</div>';
      if (cloud && session && canGrid())
        h += '<p class="notehint">Or paste a screenshot straight in. Anything typed here ' +
          'becomes its title.</p>';
    }
    if (!notesArchived) h += tagBarHTML(live);
    if (onShelf) h += shelfHTML(all);
    if (atRest && parts.length) h += '<div class="fldset in">' + parts.map(s => subRowHTML(openFolder + '|' + s.id, notesIn(openFolder + '|' + s.id, all).length)).join('') + '</div>';
    if (notesAll().length >= 5 || q)
      h += '<div class="notesearch"><input id="nt_search" type="search" placeholder="Search notes…" '+
        'autocomplete="off" value="'+esc(noteSearch)+'"></div>';

    if (!board.length && (!atRest || !all.length || (inFolder && !live.length))){
      h += '<p class="park-empty">' + (q
        ? 'Nothing matches “'+esc(noteSearch)+'”' + (selReal().length ? ' in ' + esc(selWords()) : '') + '.'
        : notesArchived
          ? 'Nothing archived yet.'
          : selOn('__none')
            ? 'Every note has a tag on it.'
            : selReal().length > 1
              ? 'Nothing is in ' + esc(selWords()) + ' at once. Each on its own still has notes in it.'
              : selReal().length
                ? 'Nothing tagged ' + esc(selWords()) + ' yet' + (inFolder ? ' in this folder' : '') + '. Anything you add here will be.'
                : inFolder
                  ? 'This folder is empty. Anything you add here goes straight in it.'
                  : 'No notes yet. Anything worth keeping: a list, a half-formed idea, the wifi password.') + '</p>';
    }
    if (pinned.length){
      h += '<h2>Pinned <span class="tcount">'+pinned.length+'</span></h2>';
      h += '<div class="noteboard">'+pinned.map(noteCardHTML).join('')+'</div>';
    }
    if (rest.length){
      // Named only when there is something above it to be distinguished from.
      const title = onShelf ? 'Not filed yet' : atRest && live.some(n => homeOf(n) !== openFolder) ? 'The rest of ' + esc(folderName(openFolder)) : 'Everything else';
      if (pinned.length || title !== 'Everything else')
        h += '<h2>' + title + ' <span class="tcount">'+rest.length+'</span></h2>';
      h += '<div class="noteboard">'+rest.map(noteCardHTML).join('')+'</div>';
    }
    if (archivedCount || notesArchived){
      h += '<div class="dayadd" style="margin-top:18px"><button data-notearchiveview>'+
        (notesArchived ? 'Back to your notes' : 'Archived ('+archivedCount+')')+'</button></div>';
    }
    return h;
  }

  function noteEditorHTML(){
    const n = noteEdit;
    let h = '<div class="modal-back" data-notecancel></div><div class="modal note-modal c-'+esc(n.color||'none')+'">';
    h += '<div class="modal-h">'+(n.kind === 'list' ? 'Checklist' : 'Note')+'</div>';
    h += '<label class="fld"><span>Title</span><input id="ne_title" type="text" value="'+esc(n.title)+'" autocomplete="off" placeholder="Optional"></label>';
    if (n.kind === 'list'){
      h += '<div class="fld"><span>Items</span><div class="ne-items">';
      (n.items || []).forEach(i => {
        h += '<div class="ne-item">'+
          '<button class="ne-tick'+(i.done?' on':'')+'" data-noteitem="'+n.id+':'+i.id+'" aria-label="Tick">'+TICK+'</button>'+
          '<input type="text" data-noteitemtext="'+i.id+'" value="'+esc(i.text)+'" autocomplete="off">'+
          '<button class="del" data-noteitemdel="'+i.id+'" aria-label="Remove">×</button></div>';
      });
      h += '</div><div class="ne-add"><input id="ne_newitem" type="text" placeholder="Add an item" autocomplete="off">'+
        '<button class="ghost" data-noteadditem>Add</button></div></div>';
    } else {
      h += '<label class="fld"><span>Note</span><textarea id="ne_body" rows="7" placeholder="Anything worth keeping">'+esc(n.body)+'</textarea></label>';
    }
    h += '<div class="fld"><span>Photos</span><div class="ne-imgs">'+
      (n.images || []).map(im =>
        '<div class="ne-img"><img data-imgpath="'+esc(im.path)+'" alt="">'+
        '<button class="del" data-noteimgdel="'+n.id+':'+im.id+'" aria-label="Remove photo">×</button></div>').join('')+
      ((n.images || []).length < IMG_PER_NOTE
        ? '<label class="ne-imgadd'+(imgBusy?' busy':'')+'">'+(imgBusy || '+ Photo')+
          '<input id="ne_file" type="file" accept="image/*"></label>'
        : '')+
      '</div>'+
      (imgError ? '<div class="errdetail"><b>Photo did not go</b><span>'+esc(imgError)+'</span></div>' : '')+
      (!imgError && imgReadError ? '<div class="errdetail"><b>Photo would not come back</b><span>'+esc(imgReadError)+'</span></div>' : '')+
      (!cloud || !session
        ? '<small class="gform-hint">Photos need an account, so they are stored safely and reach your other devices.</small>'
        : '<small class="gform-hint">On a computer you can also paste a picture straight in, or drag one onto this note.</small>')+
      '</div>';
    h += '<div class="fld"><span>Colour</span><div class="ne-colors">'+NOTE_COLORS.map(c =>
      '<button class="ne-color c-'+c+(c===(n.color||'none')?' on':'')+'" data-notecolor="'+c+'" aria-label="'+c+'"></button>').join('')+'</div></div>';
    /* Tags replaced the category this used to ask for. The category only ever
       mattered at the moment a note became a task, and catFromTags works that
       out from a tag that names one, so there is nothing left to ask. */
    h += '<label class="fld"><span>Where does this live?</span><select id="ne_area"><option value="">Not filed yet' + (oldName(n) ? ' (was in ' + esc(oldName(n)) + ')' : '') + '</option>' +
      catOpts(homeOf(n) || '') + '<option value="__new"' + (newFolder !== null ? ' selected' : '') + '>New folder\u2026</option></select></label>';
    if (newFolder !== null)
      h += '<div class="ne-newfld"><input id="ne_newfolder" type="text" maxlength="' + FOLDER_MAX + '" ' +
        'autocomplete="off" placeholder="What is it called?" aria-label="Name of the new folder" value="' + esc(newFolder) + '">' +
        '<select id="ne_newin" aria-label="Where it goes">' + folderInto((homeOf(n) || '').split('|')[0] || (S.categories[0] || {}).id) + '</select>' +
        '<button class="ghost" data-foldermake>Make it</button></div>';

    const tg = noteTags(n), room = tg.length < TAGS_PER_NOTE;
    h += '<div class="fld"><span>Tags</span><div class="ne-tags">' +
      tg.map(t => '<span class="ntag">' + esc(t) +
        '<button data-notetagdel="' + esc(t) + '" aria-label="Remove ' + esc(t) + '">×</button></span>').join('') +
      (room
        ? '<input id="ne_tag" type="text" maxlength="' + TAG_MAX + '" autocomplete="off" ' +
          // The example used to name real folders, which on a note filed in
          // one of them suggested the very thing the folder already says.
          'placeholder="' + (tg.length ? 'Another' : 'What else is it about?') + '" value="' + esc(tagDraft) + '">' +
          '<button class="ghost" data-notetagadd>Add</button>'
        : '') + '</div>';
    if (room){
      // What you already use, narrowed as you type. Tapping one is how a tag
      // stays a single tag instead of quietly becoming two spellings of one.
      const k = tagKey(tagDraft);
      // Never suggest the folder's own name: a note in Recipes tagged Recipes
      // is the muddle that having both systems invites, and the easiest place
      // to create it is a suggestion sitting right there.
      const sug = tagsInUse()
        .filter(x => !noteHasTag(n, x.tag) && (!k || tagKey(x.tag).indexOf(k) !== -1) &&
                     !(homeOf(n) && tagKey(x.tag) === tagKey(folderName(homeOf(n)))))
        .slice(0, 8);
      if (sug.length) h += '<div class="tagsug">' + sug.map(x =>
        '<button data-notetagpick="' + esc(x.tag) + '">' + esc(x.tag) + '</button>').join('') + '</div>';
    }
    h += (!n.area && tg.some(t => (S.categories || []).some(c => tagKey(c.label) === tagKey(t)))
      ? '<small class="gform-hint">Tasks made from this note will go under ' +
        esc((S.categories.find(c => noteHasTag(n, c.label)) || {}).label) + '.</small>'
      : '') + '</div>';
    h += '<div class="ne-row">'+
      '<button class="ghost" data-notepin="'+n.id+'">'+(n.pinned ? 'Unpin' : 'Pin to top')+'</button>'+
      '<button class="ghost" data-notearchive="'+n.id+'">'+(n.archived ? 'Unarchive' : 'Archive')+'</button>'+
      (n.kind === 'text'
        ? '<button class="ghost" data-notetolist="'+n.id+'">Turn into a checklist</button>'
        : '<button class="ghost" data-notetotext="'+n.id+'">Turn into a note</button>')+
      '</div>';
    // The bridge from the shelf to the day. Nothing here touches the note: a
    // note you acted on is often still worth keeping, and quietly consuming it
    // would be a nasty surprise.
    const willMake = noteToTasks(n).length;
    if (willMake || noteHeadline(n))
      h += '<div class="ne-row make">'+
        (willMake ? '<button class="ghost" data-notemaketask="'+n.id+'">Make '+
          (willMake === 1 ? 'a task' : willMake + ' tasks')+'</button>' : '')+
        (noteHeadline(n) ? '<button class="ghost" data-notemakeblock="'+n.id+'">Make a block</button>' : '')+
        '</div>';
    h += '<div class="modal-actions"><button class="del" data-notedelete="'+n.id+'">Delete</button>'+
      '<span style="flex:1"></span><button class="ghost" data-notecancel>Cancel</button>'+
      '<button class="go" data-notesave>Save</button></div></div>';
    return h;
  }

  // Read the editor's fields back into the note. Called before anything that
  // re-renders the modal, so typing is never lost to a colour tap.
  function noteSync(){
    if (!noteEdit) return;
    const g = id => document.getElementById(id);
    if (g('ne_title')) noteEdit.title = g('ne_title').value.slice(0, 140);
    if (g('ne_body'))  noteEdit.body  = g('ne_body').value.slice(0, 8000);
    if (g('ne_tag'))   tagDraft       = g('ne_tag').value;
    if (g('ne_newfolder')) newFolder  = g('ne_newfolder').value;
    (noteEdit.items || []).forEach(i => {
      const el = document.querySelector('[data-noteitemtext="'+i.id+'"]');
      if (el) i.text = el.value.slice(0, 200);
    });
  }

  const RD = ['S','M','T','W','T','F','S'];

  function routineDays(r){
    const wd = (r.weekdays || []).slice().sort();
    if (!wd.length || wd.length === 7) return 'Every day';
    if (wd.length === 5 && wd.indexOf(0) === -1 && wd.indexOf(6) === -1) return 'Weekdays';
    if (wd.length === 2 && wd.indexOf(0) !== -1 && wd.indexOf(6) !== -1) return 'Weekends';
    return wd.map(d => SD[d]).join(' & ');
  }

  function routinesView(now){
    const rs = routinesAll();
    // Weekly habits are left out on purpose: a routine happens at a time on
    // given days, and a habit that belongs to the whole week cannot sensibly
    // be ticked inside one.
    const spare = habitList().filter(h => h.own && !h.w && !routineOf(h.id));
    let h = '<p class="slack">A routine is a handful of habits you do together, at a time. '+
      'Its habits turn up in your day inside the routine, and nowhere else, so you are not deciding twice when to take your vitamins.</p>';

    if (!rs.length)
      h += '<p class="park-empty">No routines yet. A morning one is the usual place to start.</p>';

    rs.forEach(r => {
      const hs = routineHabits(r);
      const p = routineProgress(r, now);
      const col = catColor(r.cat || (hs[0] || {}).c || (S.categories[0] || {}).id);
      h += '<div class="rcard" style="--rc:'+col+'">';
      h += '<div class="rhead"><span class="rbar"></span>'+
        '<div class="rname"><input type="text" data-rname="'+r.id+'" value="'+esc(r.name)+'" autocomplete="off">'+
        '<small>'+(hs.length ? p.done+' of '+p.total+' done today' : 'No habits in it yet')+'</small></div>'+
        '<button class="del" data-delroutine="'+r.id+'" aria-label="Remove routine">×</button></div>';
      h += '<div class="rwhen">'+
        '<label><span>At</span><input type="time" data-rtime="'+r.id+'" value="'+esc(r.time || '07:00')+'"></label>'+
        '<label><span>Category</span><select data-rcat="'+r.id+'">'+S.categories.map(c =>
          '<option value="'+c.id+'"'+((r.cat || '') === c.id ? ' selected' : '')+'>'+esc(c.label)+'</option>').join('')+
        '</select></label>'+
        '<span class="rdays">'+RD.map((d, i) =>
          '<button class="'+(runsOn(r, { getDay: () => i }) ? 'on' : '')+'" data-rwd="'+r.id+':'+i+'">'+d+'</button>').join('')+
        '</span></div>';
      h += '<div class="rlist">' + (hs.length ? hs.map((hb, i) =>
        '<div class="rrow"><span class="cd" style="background:'+catColor(hb.c)+'"></span>'+
        '<span class="rrl">'+esc(hb.l)+'</span>'+
        '<button class="rmove" data-rup="'+r.id+':'+hb.id+'"'+(i === 0 ? ' disabled' : '')+' aria-label="Move up">↑</button>'+
        '<button class="rmove" data-rdown="'+r.id+':'+hb.id+'"'+(i === hs.length-1 ? ' disabled' : '')+' aria-label="Move down">↓</button>'+
        '<button class="del" data-rout="'+r.id+':'+hb.id+'" aria-label="Take out of the routine">×</button></div>').join('')
        : '<p class="park-empty" style="margin:2px 0 0">Add a habit below, or make a new one.</p>') + '</div>';
      h += '<div class="radd">'+
        '<input type="text" id="rnew_'+r.id+'" placeholder="New habit for this routine" autocomplete="off">'+
        '<button class="ghost" data-raddnew="'+r.id+'">Add</button></div>';
      if (spare.length)
        h += '<div class="radd"><select id="rpick_'+r.id+'"><option value="">Move an existing habit in…</option>'+
          spare.map(s => '<option value="'+s.id+'">'+esc(s.l)+'</option>').join('')+'</select>'+
          '<button class="ghost" data-raddexisting="'+r.id+'">Move</button></div>';
      h += '</div>';
    });

    h += '<h2>Add a routine</h2><div class="gform">'+
      '<input id="ro_name" type="text" placeholder="Morning routine" autocomplete="off">'+
      '<div class="frow"><input id="ro_time" type="time" value="07:00">'+
      '<select id="ro_days"><option value="all">Every day</option><option value="wd" selected>Weekdays</option><option value="we">Weekends</option></select></div>'+
      '<button class="go" data-addroutine>Add routine</button>'+
      '<small class="gform-hint">You can change the days one at a time once it exists.</small></div>';
    return h;
  }

  function habitsView(now){
    const today = dayKey(now);
    const monday = parseDay(weekKey(now));
    const start = new Date(monday); start.setDate(monday.getDate() - 21);

    let h = '<h2>Every day</h2>' + chipsHTML(now, false);
    if (looseHabits().some(x => x.w)) h += '<h2>This week</h2>' + chipsHTML(now, true);
    h += '<h2>The last four weeks</h2>';
    h += '<div class="habhead"><div class="hdow">' + ['M','T','W','T','F','S','S'].map(x=>'<span>'+x+'</span>').join('') + '</div></div>';

    // The history shows every habit, routine members included: their streaks are
    // the thing worth looking at, even though they are ticked inside a routine.
    habitList().filter(d => !d.w).forEach(d => {
      const col = catColor(d.c);
      const inR = routineOf(d.id);
      let cells = '', count = 0, elapsed = 0;
      for (let i = 0; i < 28; i++){
        const dd = new Date(start); dd.setDate(start.getDate() + i);
        const k = dayKey(dd);
        const fut = k > today, isTd = k === today;
        const on = !fut && isDone(d.id, k, d.target);
        if (!fut){ elapsed++; if (on) count++; }
        cells += '<i class="'+(fut?'fut':'')+(isTd?' td':'')+'" style="'+(on?'background:'+col+';border-color:'+col:'')+'"></i>';
      }
      let streak = 0;
      for (let i = 0; i < 200; i++){
        const dd = new Date(now); dd.setDate(now.getDate() - i);
        if (isDone(d.id, dayKey(dd), d.target)) streak++;
        else if (i > 0) break;
      }
      h += '<div class="hab"><div class="hl">'+
        (d.own ? '<button class="habname" data-habedit="'+d.id+'">'+esc(d.l)+'</button>' : '<b>'+esc(d.l)+'</b>')+
        '<small>'+count+' of '+elapsed+' days'+(streak>1?' · <em>'+streak+' day run</em>':'')+
        (inR ? ' · <em class="inroutine">'+esc(inR.name)+'</em>' : '')+'</small></div>'+
        '<div class="hgrid">'+cells+'</div>'+
        (d.own ? '<button class="del" data-delhabit="'+d.id+'" aria-label="Remove habit">×</button>' : '')+
        '</div>';
    });

    // A weekly habit gets a history in weeks, because a row of days would be
    // six blanks and a tick, which reads like failure and is not.
    const weeklies = habitList().filter(d => d.w);
    if (weeklies.length){
      h += '<h2>The last twelve weeks</h2>';
      weeklies.forEach(d => {
        const col = catColor(d.c);
        let cells = '', hit = 0, gone = 0, run = 0, broke = false;
        for (let i = 11; i >= 0; i--){
          const ww = new Date(monday); ww.setDate(monday.getDate() - i * 7);
          const wk = weekKey(ww), isNow = i === 0;
          const on = isDone(d.id, wk, d.target);
          gone++; if (on) hit++;
          cells += '<i class="'+(isNow?'td':'')+'" style="'+(on?'background:'+col+';border-color:'+col:'')+'"></i>';
        }
        for (let i = 0; i < 200; i++){
          const ww = new Date(monday); ww.setDate(monday.getDate() - i * 7);
          if (isDone(d.id, weekKey(ww), d.target)) run++;
          else if (i > 0) break;
        }
        h += '<div class="hab"><div class="hl">'+
          (d.own ? '<button class="habname" data-habedit="'+d.id+'">'+esc(d.l)+'</button>' : '<b>'+esc(d.l)+'</b>')+
          '<small>'+hit+' of '+gone+' weeks'+(run>1?' · <em>'+run+' week run</em>':'')+
          (d.target?' · '+d.target+' times a week':'')+'</small></div>'+
          '<div class="hgrid wk">'+cells+'</div>'+
          (d.own ? '<button class="del" data-delhabit="'+d.id+'" aria-label="Remove habit">×</button>' : '')+
          '</div>';
      });
    }

    const CATOPTS = catOpts();
    h += '<h2>Add a habit</h2><div class="gform">'+
      '<input id="hl" type="text" placeholder="Something you want to do regularly" autocomplete="off">'+
      '<div class="frow">'+
        '<select id="hc">'+CATOPTS+'</select>'+
        '<select id="hf"><option value="daily" selected>Every day</option><option value="weekly">Every week</option></select>'+
        '<select id="hn">'+HABN.map(n=>'<option value="'+n+'"'+(n===1?' selected':'')+'>'+(n===1?'Once':n===2?'Twice':n+' times')+'</option>').join('')+'</select>'+
      '</div>'+
      '<button class="go" data-addhabit>Add habit</button>'+
      '<small class="gform-hint">A weekly one is the same tick all week, so swimming twice a week is two ticks whenever they happen. Daily ones build the run you can see above.</small></div>';
    h += '<p class="slack" style="padding-top:14px">History starts from the first day you tick something here. Days you did not open Athena stay blank.</p>';
    return h;
  }

  /* ---------- goals ----------
     A goal is the long view: what you are building toward, how you will know
     you got there, and the few repeatable things that will take you. Progress
     comes from whichever of those suits the goal: a number worth logging (5km,
     ten clients, four thousand saved), or milestones to tick off. Everything
     past the title is optional, because goals made before any of it existed
     are still goals. */
  const stepDone = (st, now) => {
    if (st.freq === 'daily') return isDone(st.id, dayKey(now));
    if (st.freq === 'weekly') return isDone('w:'+st.id, weekKey(now));
    return isDone('m:'+st.id, monKey(now));
  };
  const freqText = st => st.freq === 'daily' ? 'Every day'
    : st.freq === 'weekly' ? (st.time != null ? SD[st.day == null ? 1 : st.day] + ' ' + clockOf(st.time) : 'Weekly')
    : 'Monthly';
  const goalDate = d => { const x = parseDay(d); return x.getDate()+' '+SHORT[x.getMonth()]; };
  const fmtNum = n => String(Math.round(n * 100) / 100);

  // Milestones in date order, undated last: a plan reads as a sequence.
  const goalMs = g => (g.milestones || []).slice()
    .sort((a, b) => String(a.by || '9999-99-99').localeCompare(String(b.by || '9999-99-99')));
  const goalTasks = g => (S.tasks || []).filter(tk => tk.goal === g.id);
  // A measure only counts if it has somewhere to get to.
  const measureOf = g => {
    const m = g.measure;
    if (!m || !+m.target) return null;
    return { label: m.label || 'Progress', unit: m.unit || '', start: +m.start || 0, target: +m.target };
  };
  const goalValue = g => {
    const log = g.log || [];
    if (log.length) return +log[log.length - 1].v;
    const m = measureOf(g);
    return m ? m.start : 0;
  };
  /* One number for the ring, from whichever measure the goal actually has.
     Steps are the last resort: "kept today" is a poor measure of a year, but
     it beats a ring that never moves. */
  function goalPct(g, now){
    const m = measureOf(g);
    if (m && m.target !== m.start)
      return Math.max(0, Math.min(1, (goalValue(g) - m.start) / (m.target - m.start)));
    const ms = goalMs(g);
    if (ms.length) return ms.filter(x => x.doneAt).length / ms.length;
    const steps = g.steps || [];
    if (!steps.length) return 0;
    return steps.filter(st => stepDone(st, now || clock())).length / steps.length;
  }
  // The next thing that would actually move it, so a card says what to do
  // rather than only how far along you are.
  function goalNext(g, now){
    const open = goalMs(g).filter(x => !x.doneAt)[0];
    if (open) return open.label + (open.by ? ' · ' + goalDate(open.by) : '');
    const tk = goalTasks(g).filter(x => !taskDone(x, now)).sort(taskSorter(now))[0];
    if (tk) return tk.title + (tk.due ? ' · ' + dueLabel(tk.due, now, tk.dateType).text : '');
    const st = (g.steps || []).filter(x => !stepDone(x, now))[0];
    if (st) return st.label + ' · ' + freqText(st);
    return '';
  }
  // Behind means a date has gone by with the work not done. Said only when
  // true: a goal that cries wolf gets ignored.
  function goalLate(g, today, now){
    if (goalMs(g).some(x => !x.doneAt && x.by && x.by < today)) return true;
    return !!(g.by && g.by < today && goalPct(g, now) < 1);
  }

  function ringHTML(pct, col, size){
    const r = (size - 5) / 2, c = 2 * Math.PI * r, mid = size / 2;
    return '<svg class="gring" width="'+size+'" height="'+size+'" viewBox="0 0 '+size+' '+size+'" aria-hidden="true">'+
      '<circle cx="'+mid+'" cy="'+mid+'" r="'+r+'" fill="none" stroke="var(--line)" stroke-width="4"/>'+
      '<circle cx="'+mid+'" cy="'+mid+'" r="'+r+'" fill="none" stroke="'+col+'" stroke-width="4" stroke-linecap="round" '+
        'stroke-dasharray="'+(c * pct).toFixed(1)+' '+c.toFixed(1)+'" transform="rotate(-90 '+mid+' '+mid+')"/>'+
      '<text x="'+mid+'" y="'+(mid + 4)+'" text-anchor="middle" class="gringt">'+Math.round(pct * 100)+'</text></svg>';
  }

  /* The milestones as a line from here to the date. Dots sit at even spacing
     rather than by date: with one milestone a fortnight away and the next in
     June, true spacing squashes the near ones into an unreadable clump. */
  function timelineHTML(g, col){
    const ms = goalMs(g);
    if (ms.length < 2) return '';
    const n = ms.length;
    const pos = i => i / (n - 1) * 100;
    const edge = i => i === 0 ? 'translateX(0)' : i === n - 1 ? 'translateX(-100%)' : 'translateX(-50%)';
    let lastDone = -1;
    ms.forEach((x, i) => { if (x.doneAt) lastDone = i; });
    let h = '<div class="gtl"><i class="gtl-line"></i>'+
      '<i class="gtl-line on" style="width:'+(lastDone < 0 ? 0 : pos(lastDone))+'%;background:'+col+'"></i>';
    ms.forEach((x, i) => {
      h += '<span class="gtl-dot'+(x.doneAt ? ' on' : '')+'" style="left:'+pos(i)+'%;transform:'+edge(i)+';'+
        (x.doneAt ? 'background:'+col+';border-color:'+col : 'border-color:'+col)+'"></span>';
    });
    // Only the ends are named. A label per dot collides as soon as there are
    // four of them on a phone, and the card already says which one is next.
    h += '</div><div class="gtl-lbl"><span>'+esc(ms[0].label)+'</span>'+
      '<span>'+esc(ms[n - 1].label)+'</span></div>';
    return h;
  }

  /* When the goal began. Written down for new goals; for older ones the
     earliest thing that happened to it, failing that a season before its
     date, failing that a month ago. Stable across renders, which matters
     more here than being exactly right: a start that moves draws a mountain
     that slides. */
  function goalSince(g, now){
    if (g.since) return g.since;
    const seen = [];
    (g.log || []).forEach(e => { if (e && e.d) seen.push(e.d); });
    (g.milestones || []).forEach(m => { if (m.doneAt) seen.push(m.doneAt); });
    if (seen.length) return seen.sort()[0];
    const d = new Date(now);
    if (g.by){
      const by = parseDay(g.by), guess = new Date(by); guess.setDate(by.getDate() - 90);
      return dayKey(guess < d ? guess : new Date(d.getFullYear(), d.getMonth(), d.getDate() - 30));
    }
    d.setDate(d.getDate() - 30);
    return dayKey(d);
  }

  /* Everything the drawing needs, worked out once. Pure layout: nothing in
     here touches the DOM, so it can be drawn full size on the page and small
     on a card from the same numbers. */
  function climbModel(g, now){
    const W = 400, H = 170, PL = 14, PR = 22, PT = 22, PB = 26;
    const today = dayKey(now);
    const since = goalSince(g, now);
    const ms = goalMs(g);
    // The far edge. The goal's date, or if it has none, far enough past its
    // last dated milestone and never less than a season, so the mountain has
    // somewhere to go.
    let end = g.by || '';
    if (!end){
      const dated = ms.map(m => m.by).filter(Boolean).sort();
      const base = parseDay(dated.length ? dated[dated.length - 1] : since);
      base.setDate(base.getDate() + (dated.length ? 30 : 90));
      end = dayKey(base);
      if (end <= today){ const t = new Date(now); t.setDate(t.getDate() + 30); end = dayKey(t); }
    }
    if (end <= since){ const t = parseDay(since); t.setDate(t.getDate() + 30); end = dayKey(t); }
    const span = Math.max(1, daysBetween(since, end));
    const xOf = d => PL + Math.max(0, Math.min(1, daysBetween(since, d) / span)) * (W - PL - PR);
    const yOf = p => H - PB - Math.max(0, Math.min(1, p)) * (H - PT - PB);

    // Camps along the ridge. Each dated milestone sits at its date; an undated
    // one is spread evenly between the last known point and the summit, so a
    // plan with no dates still reads as a sequence rather than a pile.
    const n = ms.length;
    const camps = [];
    let lastX = xOf(since);
    ms.forEach((m, i) => {
      let x;
      if (m.by) x = xOf(m.by);
      else {
        // How many undated ones follow this, up to the next dated or the end.
        let j = i, left = 0; while (j < n && !ms[j].by){ left++; j++; }
        const nextX = j < n ? xOf(ms[j].by) : xOf(end);
        x = lastX + (nextX - lastX) / (left + 1);
      }
      x = Math.max(lastX, x); lastX = x;
      camps.push({ id: m.id, label: m.label, x: x, y: yOf((i + 1) / (n + 1)), done: !!m.doneAt, by: m.by || '' });
    });
    const ridge = [{ x: xOf(since), y: yOf(0) }].concat(camps.map(c => ({ x: c.x, y: c.y })))
      .concat([{ x: xOf(end), y: yOf(1) }]);

    // You: at today across, at your real progress up.
    const p = goalPct(g, now);
    const youX = xOf(today), youY = yOf(p);
    // Where the ridge is at today, so the gap can be said in words.
    let pace = 0;
    for (let i = 1; i < ridge.length; i++){
      const a0 = ridge[i - 1], a1 = ridge[i];
      if (youX <= a1.x || i === ridge.length - 1){
        const t = a1.x === a0.x ? 1 : Math.max(0, Math.min(1, (youX - a0.x) / (a1.x - a0.x)));
        pace = ((H - PB) - (a0.y + (a1.y - a0.y) * t)) / (H - PT - PB);
        break;
      }
    }
    const nextCamp = camps.find(c => !c.done) || null;
    return { W: W, H: H, PL: PL, PR: PR, PT: PT, PB: PB, since: since, end: end, today: today,
      camps: camps, ridge: ridge, p: p, pace: pace, you: { x: youX, y: youY },
      next: nextCamp, summit: p >= 0.999, dated: !!g.by, base: yOf(0), top: yOf(1), xEnd: xOf(end), xStart: xOf(since) };
  }

  /* The drawing. thumb leaves the words off and draws lighter, for a card. */
  function climbHTML(g, now, thumb){
    const m = climbModel(g, now), col = catColor(g.cat);
    const pt = p => p.x.toFixed(1) + ',' + p.y.toFixed(1);
    // The terrain: the ridge, closed down to the base line and back.
    const terrain = 'M' + pt(m.ridge[0]) + ' L' + m.ridge.map(pt).join(' L') +
      ' L' + m.xEnd.toFixed(1) + ',' + m.base.toFixed(1) + ' Z';
    const ridgePath = 'M' + m.ridge.map(pt).join(' L');
    // What you have climbed: a gentle curve from the start up to you. Drawn
    // strong, because this is the part that is yours.
    const start = m.ridge[0];
    const cx = start.x + (m.you.x - start.x) * 0.55, cy = m.base;
    const trail = 'M' + pt(start) + ' Q' + cx.toFixed(1) + ',' + cy.toFixed(1) + ' ' + pt(m.you);
    let h = '<svg class="clm' + (thumb ? ' thumb' : '') + '" viewBox="0 0 ' + m.W + ' ' + m.H + '" ' +
      'style="--gc:' + col + '" aria-hidden="true">';
    if (!thumb){
      // Fixed by the goal's id: the same sky every time this goal is drawn.
      const seed = String(g.id || '').split('').reduce((v, ch) => (v * 31 + ch.charCodeAt(0)) >>> 0, 7);
      const rnd = i => (((seed + i * 97) * 2654435761) >>> 0) / 4294967296;
      // Clouds, in the wide part of the sky on the left where the ridge is low.
      // One outlined path each: a flat base and three bumps.
      const CLOUD = 'M-16,6 C-21,6 -21,-2 -13,-2 C-13,-10 -1,-12 1,-4 C6,-10 16,-6 13,0 C19,0 19,6 13,6 Z';
      for (let i = 0; i < 2; i++){
        const cx = m.PL + 30 + rnd(i) * (m.W * 0.45), cy = m.PT - 6 + rnd(i + 3) * 12, s = 0.7 + rnd(i + 6) * 0.4;
        h += '<path class="clm-cloud" transform="translate(' + cx.toFixed(1) + ' ' + cy.toFixed(1) + ') scale(' + s.toFixed(2) + ')" d="' + CLOUD + '"/>';
      }
      // A bird or two, higher and further along.
      for (let i = 0; i < 2; i++){
        const bx = m.W * 0.45 + rnd(i + 9) * m.W * 0.3, by = m.PT + rnd(i + 11) * 18;
        h += '<path class="clm-bird" transform="translate(' + bx.toFixed(1) + ' ' + by.toFixed(1) + ')" d="M-4,0 q2,-3 4,0 q2,-3 4,0"/>';
      }
      // The sun, above the summit. Pale until the summit is reached.
      const sx = m.W - m.PR - 6, sy = m.PT - 8;
      h += '<g class="clm-sun' + (m.summit ? ' out' : '') + '" transform="translate(' + sx + ' ' + sy + ')">' +
        (m.summit ? [0,45,90,135,180,225,270,315].map(dg => '<line class="clm-ray" x1="0" y1="-10" x2="0" y2="-13.5" transform="rotate(' + dg + ')"/>').join('') : '') +
        '<circle r="6.5"/></g>';
    }
    h += '<path class="clm-terrain" d="' + terrain + '"/>';
    h += '<path class="clm-ridge" d="' + ridgePath + '"/>';
    h += '<line class="clm-base" x1="' + m.PL + '" y1="' + m.base.toFixed(1) + '" x2="' + (m.W - m.PR) + '" y2="' + m.base.toFixed(1) + '"/>';
    if (m.you.x > start.x + 1 || m.p > 0) h += '<path class="clm-trail" d="' + trail + '"/>';
    // Camps. A planted flag where a milestone is done, a hollow mark where it
    // is not, and the next one slightly larger so the eye knows where to go.
    m.camps.forEach(c => {
      const isNext = m.next && m.next.id === c.id;
      if (c.done){
        const just = justDone === c.id ? ' just' : '';
        h += '<g class="clm-flag' + just + '" transform="translate(' + c.x.toFixed(1) + ' ' + c.y.toFixed(1) + ')">' +
          '<title>' + esc(c.label) + '</title>' +
          '<line x1="0" y1="0" x2="0" y2="-16"/>' +
          '<path d="M0,-16 L11,-12.5 L0,-9 Z"/></g>';
      } else {
        h += '<circle class="clm-camp' + (isNext ? ' next' : '') + '" cx="' + c.x.toFixed(1) + '" cy="' + c.y.toFixed(1) + '" r="' + (isNext ? 5 : 3.5) + '">' +
          '<title>' + esc(c.label) + '</title></circle>';
      }
    });
    // The summit. A peak mark, and a flag on it once the goal is done.
    const top = m.ridge[m.ridge.length - 1];
    if (m.summit){
      h += '<g class="clm-flag summit' + (justDone === 'summit:' + g.id ? ' just' : '') + '" transform="translate(' + top.x.toFixed(1) + ' ' + top.y.toFixed(1) + ')">' +
        '<line x1="0" y1="0" x2="0" y2="-20"/><path d="M0,-20 L14,-15.5 L0,-11 Z"/></g>';
    } else {
      h += '<path class="clm-peak" d="M' + (top.x - 6).toFixed(1) + ',' + (top.y + 3).toFixed(1) + ' L' + top.x.toFixed(1) + ',' + (top.y - 6).toFixed(1) + ' L' + (top.x + 6).toFixed(1) + ',' + (top.y + 3).toFixed(1) + ' Z"/>';
    }
    // You. A dot on a card, a walker on the page: head, pack, stride, pole,
    // feet on the line, facing the summit.
    if (thumb){
      h += '<circle class="clm-you" cx="' + m.you.x.toFixed(1) + '" cy="' + m.you.y.toFixed(1) + '" r="5"/>';
    } else {
      h += '<g class="clm-hiker' + (m.summit ? ' up' : '') + '" transform="translate(' + m.you.x.toFixed(1) + ' ' + m.you.y.toFixed(1) + ')">' +
        '<rect class="pack" x="-4.2" y="-12" width="3" height="5" rx="1.2"/>' +
        '<line x1="0" y1="-12" x2="0" y2="-5"/>' +
        '<line x1="0" y1="-5" x2="-3.6" y2="0.4"/><line x1="0" y1="-5" x2="3.2" y2="0.4"/>' +
        '<line x1="0" y1="-10" x2="3.8" y2="-7"/><line class="pole" x1="3.8" y1="-7.5" x2="5.4" y2="0.6"/>' +
        (m.summit ? '<line x1="0" y1="-10" x2="-3.6" y2="-14.5"/>' : '') +
        '<circle class="head" cx="0" cy="-15" r="2.8"/></g>';
    }
    if (!thumb){
      h += '<text class="clm-txt" x="' + m.PL + '" y="' + (m.H - 8) + '">' + esc(goalDate(m.since)) + '</text>';
      h += '<text class="clm-txt" x="' + (m.W - m.PR) + '" y="' + (m.H - 8) + '" text-anchor="end">' +
        esc(m.dated ? goalDate(m.end) : 'no date yet') + '</text>';
      h += '<text class="clm-txt you" x="' + m.you.x.toFixed(1) + '" y="' + (m.you.y - 22).toFixed(1) + '" text-anchor="middle">' +
        Math.round(m.p * 100) + '%</text>';
    }
    return h + '</svg>';
  }

  /* The sentence under the mountain. Always the next camp and what moves it,
     never the size of the gap: the drawing has already shown that, and a
     screen that says it twice is nagging. */
  function climbNextHTML(g, now){
    const m = climbModel(g, now);
    if (m.summit) return '<p class="clm-next summit">Summit. ' + esc(g.title) + ', done.</p>';
    let line;
    if (m.next){
      line = 'Next camp: <b>' + esc(m.next.label) + '</b>' +
        (m.next.by ? ', ' + esc(goalDate(m.next.by)) : '');
    } else {
      const st = (g.steps || []).filter(x => !stepDone(x, now))[0];
      line = st ? 'Nothing between you and the top but the steps. <b>' + esc(st.label) + '</b> is still open.'
                : 'No camps on this climb yet. A milestone is a point you can name on the way.';
    }
    // Said gently, and only one way: ahead is worth hearing, behind is already
    // visible, and on the line is the quiet default.
    const gap = m.p - m.pace;
    const mood = gap > 0.08 ? ' You are ahead of the path.' : '';
    return '<p class="clm-next">' + line + mood + '</p>';
  }

  /* Reaching the top, once. Stored on the goal so a second look, a reload or
     an undone-and-redone milestone cannot play the summit twice. */
  function maybeSummit(g, now){
    if (!g || g.summitAt) return;
    if (goalPct(g, now) < 0.999) return;
    g.summitAt = dayKey(now);
    justDone = 'summit:' + g.id;
    celebrate = 'Summit. ' + g.title + ', done.';
    tingPlay('summit');
    buzz(TING_BUZZ.summit);
    clearTimeout(celebrateTimer);
    celebrateTimer = setTimeout(() => { celebrate = null; render(); }, 5200);
  }

  /* A step, read the way Areas reads a commitment, so the same history can be
     drawn. The keys match stepDone exactly: a daily step is ticked under its
     own id, a weekly one under w: and a monthly one under m:. */
  const stepCommit = st => ({
    key: st.freq === 'daily' ? st.id : st.freq === 'weekly' ? 'w:' + st.id : 'm:' + st.id,
    label: st.label, target: 0, kind: 'step', days: null,
    per: st.freq === 'daily' ? 'day' : st.freq === 'weekly' ? 'week' : 'month',
    note: freqText(st)
  });

  /* One step: the tick it always had, and underneath it the last 28 days, 12
     weeks or 6 months, so whether it is actually happening is visible at a
     glance rather than something to remember. */
  function stepRowHTML(g, st, now, col){
    const on = stepDone(st, now);
    const c = stepCommit(st), s = commitStats(c, now);
    const unit = c.per === 'day' ? 'days' : c.per === 'week' ? 'weeks' : 'months';
    const one = c.per === 'day' ? 'day' : c.per;
    const cells = s.cells.map(x =>
      '<i class="' + (x.on ? 'on' : '') + (x.now ? ' td' : '') + '"' +
      (x.on ? ' style="background:' + col + ';border-color:' + col + '"' : '') + '></i>').join('');
    return '<div class="clm-step' + (on ? ' on' : '') + '">' +
      '<div class="grow2"><button class="mini' + (on ? ' on' : '') + '" data-step="' + g.id + ':' + st.id + '">' +
        '<span class="mark" style="' + (on ? 'background:' + col + ';border-color:' + col : '') + '"></span>' +
        '<span>' + esc(st.label) + '</span><span class="day">' + esc(freqText(st)) + '</span></button>' +
        '<button class="del" data-delstep="' + g.id + ':' + st.id + '" aria-label="Remove step">×</button></div>' +
      '<div class="ar-strip clm-hist' + (c.per === 'day' ? '' : ' wide') + '">' +
        '<div class="ar-sl"><small>' + s.hit + ' of ' + s.of + ' ' + unit +
          (s.run > 1 ? ' \u00b7 <em>' + s.run + ' ' + one + ' run</em>' : '') +
          (s.best > s.run && s.best > 1 ? ' \u00b7 best ' + s.best : '') + '</small></div>' +
        '<div class="ar-cells">' + cells + '</div></div></div>';
  }

  /* The readings, as the line they make. Across is time from the first
     reading to today; up is from where you started to the target. A bar says
     where you are. This says how you got there, which is the part that keeps
     a person logging. */
  function measureSparkHTML(g, now, col){
    const m = measureOf(g), log = (g.log || []).filter(e => e && e.d && e.v != null);
    if (!m || log.length < 2) return '';
    const W = 240, H = 44, P = 4;
    const d0 = log[0].d, d1 = dayKey(now);
    const span = Math.max(1, daysBetween(d0, d1));
    const lo = Math.min(m.start, m.target), hi = Math.max(m.start, m.target);
    const xOf = d => P + Math.max(0, Math.min(1, daysBetween(d0, d) / span)) * (W - 2 * P);
    const yOf = v => H - P - Math.max(0, Math.min(1, (v - lo) / ((hi - lo) || 1))) * (H - 2 * P);
    const pts = log.map(e => xOf(e.d).toFixed(1) + ',' + yOf(+e.v).toFixed(1));
    const last = log[log.length - 1];
    return '<svg class="clm-spark" viewBox="0 0 ' + W + ' ' + H + '" style="--gc:' + col + '" aria-hidden="true">' +
      '<line class="clm-spark-t" x1="' + P + '" y1="' + yOf(m.target).toFixed(1) + '" x2="' + (W - P) + '" y2="' + yOf(m.target).toFixed(1) + '"/>' +
      '<polyline points="' + pts.join(' ') + '"/>' +
      '<circle cx="' + xOf(last.d).toFixed(1) + '" cy="' + yOf(+last.v).toFixed(1) + '" r="3.5"/></svg>';
  }

  function goalCardHTML(g, now){
    const today = dayKey(now), col = catColor(g.cat);
    const pct = goalPct(g, now), late = goalLate(g, today, now), nxt = goalNext(g, now);
    let sub;
    if (!g.by) sub = 'No date set';
    else {
      const left = daysBetween(today, g.by);
      sub = left > 1 ? goalDate(g.by)+' · '+left+' days to go'
          : left === 1 ? 'Tomorrow · '+goalDate(g.by)
          : left === 0 ? 'Today is the day'
          : 'Date passed · '+goalDate(g.by);
    }
    sub = Math.round(pct * 100) + '% \u00b7 ' + sub;
    let h = '<div class="gcard'+(late ? ' late' : '')+'" style="--gc:'+col+'">'+
      '<button class="gcard-h" data-goalopen="'+g.id+'">'+climbHTML(g, now, true)+
      '<span class="gc-l"><b>'+esc(g.title)+'</b>'+
      '<small'+(late ? ' class="late"' : '')+'>'+esc(sub)+'</small></span>'+
      '<span class="gc-go" aria-hidden="true">›</span></button>';
    const m = measureOf(g);
    if (m) h += '<div class="gc-meas"><span>'+esc(m.label)+'</span>'+
      '<b>'+fmtNum(goalValue(g))+' of '+fmtNum(m.target)+(m.unit ? ' '+esc(m.unit) : '')+'</b></div>';
    if (nxt) h += '<div class="gc-next"><em>Next</em>'+esc(nxt)+'</div>';
    h += timelineHTML(g, col);
    return h + '</div>';
  }

  function goalsView(now){
    if (openGoal){
      const g = (S.goals || []).find(x => x.id === openGoal);
      if (g) return goalPageHTML(g, now);
      openGoal = null;
    }
    const CATOPTS = catOpts();
    let h = '<h2>What you are building</h2>';
    h += '<div class="dayadd" style="margin:0 0 16px"><button class="ai-btn" data-goalai>\u2726 Plan a goal with Athena</button></div>';
    if (!(S.goals || []).length){
      h += '<p class="park-empty">Nothing set yet. Name one thing you are building toward, give it a date, then open it and break it into milestones and small repeatable steps. Daily steps join your everyday ticks, and weekly steps land on your calendar.</p>';
    }
    (S.goals || []).forEach(g => { h += goalCardHTML(g, now); });
    h += '<h2>New goal</h2><div class="gform">'+
      '<input id="gt" type="text" placeholder="What are you building toward?" autocomplete="off">'+
      '<div class="frow"><input id="gb" type="date"><select id="gc">'+CATOPTS+'</select></div>'+
      '<button class="go" data-addgoal>Add goal</button></div>';
    return h;
  }

  /* A goal gets a page of its own. On a card there is room for how far along
     you are and what is next; everything else about it lives here. */
  function goalPageHTML(g, now){
    const today = dayKey(now), col = catColor(g.cat), m = measureOf(g);
    const pct = goalPct(g, now), late = goalLate(g, today, now);
    const ms = goalMs(g), steps = g.steps || [], tasks = goalTasks(g);
    const CATOPTS = catOpts(catKey(g));
    const DAYOPTS = [1,2,3,4,5,6,0].map(d => "<option value='"+d+"'>"+SD[d]+"</option>").join('');

    let when = 'No date set';
    if (g.by){
      const left = daysBetween(today, g.by);
      when = goalDate(g.by)+' · '+(left > 1 ? left+' days to go' : left === 1 ? 'tomorrow'
           : left === 0 ? 'today is the day' : 'date passed');
    }

    let h = '<button class="gp-back" data-goalback>‹ All goals</button>'+
      '<div class="gp-h" style="--gc:'+col+'">'+
      '<div class="gp-ht"><h1>'+esc(g.title)+'</h1>'+
      '<p'+(late ? ' class="late"' : '')+'>'+esc(catOf(g.cat).label)+' · '+esc(when)+'</p></div></div>';
    if (g.why) h += '<p class="gp-why">'+esc(g.why)+'</p>';
    h += '<div class="clm-wrap">' + climbHTML(g, now, false) + climbNextHTML(g, now) + '</div>';

    if (m){
      const v = goalValue(g), span = m.target - m.start;
      const w = span ? Math.max(0, Math.min(1, (v - m.start) / span)) * 100 : 0;
      h += '<div class="gp-meas"><div class="gp-mh"><span>'+esc(m.label)+'</span>'+
        '<b>'+fmtNum(v)+' of '+fmtNum(m.target)+(m.unit ? ' '+esc(m.unit) : '')+'</b></div>'+
        '<div class="gmeter"><i style="width:'+w.toFixed(1)+'%;background:'+col+'"></i></div>'+
        measureSparkHTML(g, now, col)+
        '<div class="gp-log"><input id="lg_'+g.id+'" type="number" step="any" inputmode="decimal" '+
          'placeholder="Where are you now?" autocomplete="off">'+
          '<button class="ghostbtn" data-goallog="'+g.id+'">Log it</button></div>';
      const log = g.log || [];
      if (log.length > 1){
        const first = +log[0].v, moved = v - first;
        h += '<p class="gp-logged">Logged '+log.length+' times'+
          (moved ? ' · '+(moved > 0 ? 'up ' : 'down ')+fmtNum(Math.abs(moved))+(m.unit ? ' '+esc(m.unit) : '')+
            ' since '+goalDate(log[0].d) : '')+'</p>';
      }
      h += '</div>';
    }

    h += '<h2>Milestones</h2>';
    if (!ms.length) h += '<p class="park-empty">None yet. A milestone is a point you can name and tick off on the way, like "3km without walking".</p>';
    h += '<div class="mslist">' + ms.map(x =>
      '<div class="msrow'+(x.doneAt ? ' done' : '')+(!x.doneAt && x.by && x.by < today ? ' late' : '')+'">'+
        '<button class="mstick" data-mstick="'+g.id+':'+x.id+'" aria-label="'+(x.doneAt ? 'Undo ' : 'Tick off ')+esc(x.label)+'">'+
          '<span class="mark" style="'+(x.doneAt ? 'background:'+col+';border-color:'+col : 'border-color:'+col)+'">'+TICK+'</span></button>'+
        '<span class="msl"><b>'+esc(x.label)+'</b>'+
          (x.by ? '<em>'+esc(x.doneAt ? 'done '+goalDate(x.doneAt) : goalDate(x.by))+'</em>' : '')+'</span>'+
        '<button class="del" data-delms="'+g.id+':'+x.id+'" aria-label="Remove milestone">×</button></div>').join('') + '</div>';
    h += '<div class="gform"><input id="ml_'+g.id+'" type="text" placeholder="A point on the way" autocomplete="off">'+
      '<div class="frow"><input id="mld_'+g.id+'" type="date">'+
      '<button class="go" data-addms="'+g.id+'">Add milestone</button></div></div>';

    h += '<h2>The steps</h2>';
    if (!steps.length) h += '<p class="park-empty">No repeating steps yet. What will you do daily, weekly or monthly to get there?</p>';
    steps.forEach(st => { h += stepRowHTML(g, st, now, col); });
    h += '<div class="gform">'+
      '<input id="sl_'+g.id+'" type="text" placeholder="A step you will repeat" autocomplete="off">'+
      '<div class="frow">'+
        '<select id="sf_'+g.id+'"><option value="daily">Daily</option><option value="weekly" selected>Weekly</option><option value="monthly">Monthly</option></select>'+
        '<select id="sday_'+g.id+'">'+DAYOPTS+'</select>'+
        '<input id="stime_'+g.id+'" type="time" value="17:00">'+
      '</div>'+
      '<button class="go" data-addstep="'+g.id+'">Add step</button>'+
      '<small class="gform-hint">Day and time apply to weekly steps, which then appear on your calendar.</small></div>';

    if (tasks.length){
      h += '<h2>Tasks for this</h2><div class="tlist">'+
        tasks.slice().sort(taskSorter(now)).map(tk => taskRow(tk, now, true)).join('')+'</div>';
    }

    h += '<h2>The goal itself</h2><div class="gform">'+
      '<input id="gt_'+g.id+'" type="text" value="'+esc(g.title)+'" autocomplete="off">'+
      '<input id="gw_'+g.id+'" type="text" value="'+esc(g.why || '')+'" placeholder="Why it matters, in one line" autocomplete="off">'+
      '<div class="frow"><input id="gb_'+g.id+'" type="date" value="'+esc(g.by || '')+'"><select id="gc_'+g.id+'">'+CATOPTS+'</select></div>'+
      '<small class="gform-hint">A number to track, if this goal has one. Leave the target empty to go by milestones instead.</small>'+
      '<div class="frow" style="margin-top:8px">'+
        '<input id="gml_'+g.id+'" type="text" value="'+esc((g.measure && g.measure.label) || '')+'" placeholder="What you measure" autocomplete="off">'+
        '<input id="gmt_'+g.id+'" type="number" step="any" value="'+esc(g.measure && g.measure.target != null ? String(g.measure.target) : '')+'" placeholder="Target">'+
        '<input id="gmu_'+g.id+'" type="text" value="'+esc((g.measure && g.measure.unit) || '')+'" placeholder="Unit" autocomplete="off">'+
      '</div>'+
      '<button class="go" data-goalsave="'+g.id+'">Save changes</button></div>';
    h += '<button class="del wide" data-delgoal="'+g.id+'">Remove this goal</button>';
    return h;
  }

  /* ---- planning a goal with Athena ----
     Two passes, deliberately. The first asks the handful of things nobody can
     guess: what success actually looks like, by when, how much time there is,
     when in the week it fits, and what has stopped them before. A plan built
     on assumptions is a plan for somebody else.

     The second gets a proper brief rather than a list of answers: the goal in
     their words, every question and what they said, and the shape of the week
     it has to fit into, down to the routines it must not clash with. Then it
     writes the goal SMART and breaks it into milestones, a routine, repeating
     steps and the first few tasks.

     Nothing lands until it has been ticked. An assistant that fills your week
     on its own is a thing you end up fighting. */
  let goalAI = null;

  function goalAIOpen(){
    goalAI = { step:'ask', seed:'', smart:'', questions:[], answers:[], extra:'',
      rounds:0, plan:null, pick:{}, busy:false, error:'' };
    render();
  }

  async function goalAICall(extra){
    if (!cloud || !session) throw new Error('Sign in first to use the built-in assistant.');
    const { data } = await sb.auth.getSession();
    const token = data && data.session ? data.session.access_token : '';
    const r = await fetch(api('ai'), {
      method: 'POST',
      headers: { 'content-type':'application/json', Authorization:'Bearer ' + token },
      body: JSON.stringify(Object.assign({
        categories: S.categories.map(c => c.label).join(', '),
        today: dayKey(clock())
      }, extra))
    });
    let j = {};
    try { j = await r.json(); } catch(_){}
    if (!r.ok) throw new Error((j && j.error) || 'That did not work. Try again in a moment.');
    return aiParse(j.text);
  }

  async function goalAIQuestions(){
    if (!goalAI) return;
    const seed = ((document.getElementById('gai_seed') || {}).value || '').trim();
    if (!seed){ const i = document.getElementById('gai_seed'); if (i) i.focus(); return; }
    goalAI.seed = seed; goalAI.busy = true; goalAI.error = ''; render();
    try {
      const out = await goalAICall({ mode:'goalAsk', ask:seed });
      goalAI.smart = String(out.smart || '');
      goalAI.questions = (out.questions || []).slice(0, 6);
      goalAI.answers = goalAI.questions.map(() => '');
      goalAI.rounds = 1;
      goalAI.step = 'questions'; goalAI.busy = false; render();
    } catch(e){ goalAI.busy = false; goalAI.error = e.message; render(); }
  }

  /* Whatever is typed right now goes into state before any redraw, so asking
     for more questions never costs you the answers already given. */
  function goalAICapture(){
    if (!goalAI) return;
    goalAI.answers = goalAI.questions.map((q, i) => {
      const el = document.getElementById('gai_a'+i);
      return el ? (el.value || '').trim() : (goalAI.answers[i] || '');
    });
    const ex = document.getElementById('gai_extra');
    if (ex) goalAI.extra = (ex.value || '').trim();
  }

  /* Another round, asked knowing everything said so far. Some goals are worth
     a dozen questions and most are not, so it is a button rather than a rule. */
  async function goalAIMore(){
    if (!goalAI) return;
    goalAICapture();
    goalAI.busy = 'more'; goalAI.error = ''; render();
    try {
      const out = await goalAICall({ mode:'goalAsk', ask:goalAI.seed, brief:goalAIBrief() });
      if (out.smart) goalAI.smart = String(out.smart);
      const seen = {};
      goalAI.questions.forEach(q => { seen[String(q.label).trim().toLowerCase()] = 1; });
      const more = (out.questions || [])
        .filter(q => q.label && !seen[String(q.label).trim().toLowerCase()]).slice(0, 4);
      if (!more.length){
        goalAI.error = 'Athena has run out of things it needs to ask. Make the plan whenever you are ready.';
      } else {
        goalAI.questions = goalAI.questions.concat(more);
        more.forEach(() => goalAI.answers.push(''));
        goalAI.rounds++;
      }
      goalAI.busy = false; render();
    } catch(e){ goalAI.busy = false; goalAI.error = e.message; render(); }
  }

  /* What the week already looks like, in a few lines. This is the difference
     between a plan and a wish: Athena knows the evenings are gone and the
     morning routine is at half six, so it can put the running somewhere that
     actually exists. */
  function goalAIWeek(){
    const now = clock(), out = [];
    const byCat = {};
    for (let i = 0; i < 7; i++){
      const d = new Date(now); d.setDate(now.getDate() + i);
      blocksForDate(d).forEach(b => {
        if (b.step || b.task || b.allDay) return;
        const c = catOf(b.c).label;
        byCat[c] = (byCat[c] || 0) + (mins(b.e) - mins(b.s));
      });
    }
    const cats = Object.keys(byCat);
    if (cats.length) out.push('Their week already holds ' + cats.map(c => dur(byCat[c]) + ' of ' + c).join(', ') + '.');
    const rs = routinesAll().filter(r => r.time)
      .map(r => r.name + ' on ' + weekdayList(r.weekdays) + ' at ' + clockOf(r.time));
    if (rs.length) out.push('Routines they already run: ' + rs.join('; ') + '. Do not clash with these, and add to one rather than inventing a second at the same hour.');
    const hs = habitList().map(h => h.l);
    if (hs.length) out.push('Habits they already keep: ' + hs.join(', ') + '.');
    const gs = (S.goals || []).map(g => g.title + (g.by ? ' by ' + g.by : ''));
    if (gs.length) out.push('Other goals on the go: ' + gs.join('; ') + '. Their time has to come from somewhere, so keep this one modest alongside them.');
    return out;
  }

  // The whole brief, in the order a person would tell it.
  function goalAIBrief(){
    const lines = ['Their goal, in their words: ' + goalAI.seed];
    if (goalAI.smart) lines.push('A first reading of it: ' + goalAI.smart);
    goalAI.questions.forEach((q, i) => {
      lines.push('Asked: ' + q.label + ' They said: ' + (goalAI.answers[i] || '(nothing, so decide for them)'));
    });
    if (goalAI.extra) lines.push('They added: ' + goalAI.extra);
    const week = goalAIWeek();
    if (week.length) lines.push('', 'The week this has to fit into:', week.join(' '));
    lines.push('', 'Today is ' + dayKey(clock()) + ', a ' + DAYS[clock().getDay()] + '.');
    return lines.join('\n');
  }

  async function goalAIPlan(){
    if (!goalAI) return;
    goalAICapture();
    goalAI.busy = 'plan'; goalAI.error = ''; render();
    try {
      goalAI.plan = await goalAICall({ mode:'goalPlan', ask:goalAI.seed, brief:goalAIBrief() });
      goalAI.pick = {}; goalAI.step = 'plan'; goalAI.busy = false; render();
    } catch(e){ goalAI.busy = false; goalAI.error = e.message; render(); }
  }

  const gaiOn = k => !goalAI || goalAI.pick[k] !== false;
  const okTime = t => /^\d\d:\d\d$/.test(String(t || '')) ? t : '07:00';
  const okDay = n => (+n >= 0 && +n <= 6) ? +n : 1;
  const weekdayList = wd => {
    const list = (wd || []).map(Number).filter(n => n >= 0 && n <= 6).sort();
    if (!list.length || list.length === 7) return 'every day';
    return list.map(n => SD[n]).join(', ');
  };
  const planStepWhen = s => s.freq === 'daily' ? 'Every day'
    : s.freq === 'monthly' ? 'Monthly'
    : SD[okDay(s.weekday)] + ' ' + clockOf(okTime(s.time));

  function gpickRow(k, title, sub){
    return '<label class="gpick"><input type="checkbox" data-gpick="'+k+'"'+(gaiOn(k) ? ' checked' : '')+'>'+
      '<span class="gpk"><b>'+esc(title)+'</b>'+(sub ? '<em>'+esc(sub)+'</em>' : '')+'</span></label>';
  }

  function goalAIPlanHTML(p){
    const cat = catOf(matchCat(p.category));
    const bits = [];
    if (p.targetDate) bits.push('by '+goalDate(p.targetDate));
    bits.push(cat.label);
    if (+p.measureTarget) bits.push((p.measureLabel || 'Progress')+': '+fmtNum(+p.measureStart || 0)+
      ' to '+fmtNum(+p.measureTarget)+(p.measureUnit ? ' '+p.measureUnit : ''));
    let h = '<div class="gai-goal"><b>'+esc(p.title)+'</b><em>'+esc(bits.join(' · '))+'</em>'+
      (p.why ? '<p>'+esc(p.why)+'</p>' : '')+'</div>';
    h += '<p class="ai-intro">Untick anything you do not want. The goal itself is kept either way, and you can change all of it afterwards.</p>';

    if (p.routineName && (p.routineHabits || []).length){
      h += '<div class="gai-h">A routine</div>';
      h += gpickRow('ro', p.routineName,
        weekdayList(p.routineWeekdays)+' at '+clockOf(okTime(p.routineTime))+' · '+p.routineHabits.join(', '));
    }
    if ((p.steps || []).length){
      h += '<div class="gai-h">What repeats</div>';
      p.steps.forEach((s, i) => { h += gpickRow('st:'+i, s.label, planStepWhen(s)); });
    }
    if ((p.tasks || []).length){
      h += '<div class="gai-h">To start with</div>';
      p.tasks.forEach((tk, i) => {
        const sub = [tk.due ? 'by '+goalDate(tk.due) : '', +tk.minutes ? dur(+tk.minutes) : ''].filter(Boolean).join(' · ');
        h += gpickRow('tk:'+i, tk.title, sub);
      });
    }
    if ((p.milestones || []).length){
      h += '<div class="gai-h">Milestones</div>';
      p.milestones.forEach((ms, i) => { h += gpickRow('ms:'+i, ms.label, ms.by ? goalDate(ms.by) : ''); });
    }
    if (p.note) h += '<p class="ai-howto">'+esc(p.note)+'</p>';
    return h;
  }

  // A question with a short list of answers is a tap, not typing, which is the
  // difference between six questions being thorough and being a chore.
  function goalAIQuestionHTML(q, i){
    const val = (goalAI.answers[i] || '');
    const opts = (q.options || []).filter(Boolean).slice(0, 6);
    if (opts.length)
      return '<label class="fld"><span>'+esc(q.label)+'</span>'+
        '<select id="gai_a'+i+'"><option value="">Choose one</option>'+
        opts.map(o => '<option value="'+esc(o)+'"'+(o === val ? ' selected' : '')+'>'+esc(o)+'</option>').join('')+
        '<option value="'+esc(val)+'"'+(val && opts.indexOf(val) === -1 ? ' selected' : '')+' hidden></option>'+
        '</select></label>';
    const kind = q.kind === 'date' ? 'date' : q.kind === 'number' ? 'number' : 'text';
    return '<label class="fld"><span>'+esc(q.label)+'</span>'+
      '<input id="gai_a'+i+'" type="'+kind+'" value="'+esc(val)+'" placeholder="'+esc(q.placeholder || '')+'" autocomplete="off"></label>';
  }

  function goalAIHTML(){
    const a = goalAI;
    let h = '<div class="modal-back" data-gaiclose></div><div class="modal"><div class="modal-h">Plan a goal with Athena</div>';
    if (a.step === 'ask'){
      h += '<p class="ai-intro">Say it however it comes out. Athena asks a few things it cannot guess, then turns it into something specific and dated, broken into steps that fit the week you already have.</p>';
      h += '<label class="fld"><span>What do you want?</span>'+
        '<textarea id="gai_seed" rows="3" placeholder="e.g. get fit, or launch my side business"></textarea></label>';
      h += '<button class="go ai-primary" data-gaiask'+(a.busy ? ' disabled' : '')+'>'+
        (a.busy ? 'Thinking…' : 'Ask Athena')+'</button>';
    } else if (a.step === 'questions'){
      if (a.smart) h += '<p class="ai-intro">Athena is reading that as <b>'+esc(a.smart)+'</b>. Answer what you like, tell it anything it has not thought to ask, then send it off or ask for more questions.</p>';
      a.questions.forEach((q, i) => { h += goalAIQuestionHTML(q, i); });
      h += '<label class="fld"><span>Anything else it should know?</span>'+
        '<textarea id="gai_extra" rows="2" placeholder="What has got in the way before, what you have already, anything to work around">'+esc(a.extra || '')+'</textarea></label>';
      h += '<button class="go ai-primary" data-gaiplan'+(a.busy ? ' disabled' : '')+'>'+
        (a.busy === 'plan' ? 'Writing the plan…' : 'That is enough, make the plan')+'</button>';
      // Some goals are worth a dozen questions and most are not, so how far to
      // go is theirs to decide rather than a number Athena picked.
      const enough = a.questions.length >= 10;
      h += '<button class="linkish ai-alt" data-gaimore'+((a.busy || enough) ? ' disabled' : '')+'>'+
        (a.busy === 'more' ? 'Thinking what else to ask…'
          : enough ? 'That is everything Athena can think to ask'
          : 'Ask me more questions')+'</button>';
      h += '<p class="ai-howto">Skip anything you are unsure about. Athena decides it for you, and the plan is yours to change afterwards.</p>';
    } else if (a.plan){
      h += goalAIPlanHTML(a.plan);
    }
    if (a.error) h += '<p class="ai-error">'+esc(a.error)+'</p>';
    h += '<div class="modal-actions">'+
      (a.step === 'plan'
        ? '<button class="ghost" data-gaiback>Back</button><span style="flex:1"></span>'+
          '<button class="go" data-gaiapply>Add to my week</button>'
        : '<button class="ghost" data-gaiclose>Cancel</button><span style="flex:1"></span>')+
      '</div></div>';
    return h;
  }

  /* Only what was left ticked. The goal itself always lands: it is the thing
     they asked for, and an empty goal is still somewhere to put the rest. */
  function goalAIApply(){
    const p = goalAI && goalAI.plan;
    if (!p) return;
    const gid = 'g_'+uid8(), cat = matchCat(p.category);
    const goal = {
      id: gid,
      title: String(p.title || goalAI.seed).slice(0, 120),
      why: String(p.why || '').slice(0, 200),
      by: p.targetDate || '',
      cat: cat,
      measure: +p.measureTarget ? {
        label: String(p.measureLabel || 'Progress').slice(0, 60),
        unit: String(p.measureUnit || '').slice(0, 16),
        target: +p.measureTarget, start: +p.measureStart || 0
      } : null,
      log: [], milestones: [], steps: [], since: dayKey(clock())
    };
    (p.milestones || []).forEach((ms, i) => {
      if (!gaiOn('ms:'+i)) return;
      goal.milestones.push({ id:'ms_'+uid8(), label:String(ms.label).slice(0, 120), by:ms.by || '', doneAt:null });
    });
    (p.steps || []).forEach((s, i) => {
      if (!gaiOn('st:'+i)) return;
      const st = { id:'st_'+uid8(), label:String(s.label).slice(0, 120),
        freq: s.freq === 'daily' ? 'daily' : s.freq === 'monthly' ? 'monthly' : 'weekly' };
      if (st.freq === 'weekly'){ st.day = okDay(s.weekday); st.time = okTime(s.time); }
      goal.steps.push(st);
    });
    S.goals.push(goal);

    // A routine is its habits: they are what gets ticked, and the routine is
    // the time they happen at.
    if (gaiOn('ro') && p.routineName && (p.routineHabits || []).length){
      const ids = [];
      p.routineHabits.slice(0, 6).forEach(l => {
        const id = 'hb_'+uid8();
        S.habits.push({ id, label:String(l).slice(0, 80), cat:cat, target:1 });
        ids.push(id);
      });
      S.routines = (S.routines || []).concat([{
        id: 'ro_'+uid8(), name: String(p.routineName).slice(0, 60), time: okTime(p.routineTime),
        weekdays: (p.routineWeekdays || []).map(Number).filter(n => n >= 0 && n <= 6), cat: cat, habits: ids
      }]);
    }
    (p.tasks || []).forEach((tk, i) => {
      if (!gaiOn('tk:'+i)) return;
      S.tasks.push({
        id: 'tk_'+uid8(), title: String(tk.title).slice(0, 120), note: '', cat: cat,
        priority: tk.priority === 'high' ? 'high' : tk.priority === 'low' ? 'low' : 'normal',
        due: tk.due || null, dateType: 'by', mins: +tk.minutes || 0, at: null, repeat: null,
        pin: null, hold: false, doneAt: null, goal: gid, createdAt: new Date().toISOString()
      });
    });

    goalAI = null; clearDraft('gai_seed'); clearDraft('gai_extra');
    view = 'grow'; growMode = 'goals'; openGoal = gid;
    save(); render();
  }

  /* ---------- the coach, part one: tracks and commitments ----------
     A task is something to get done. A commitment is different: it is a thing
     you said out loud that you would do, and the whole point is that it can be
     broken. Nothing in Athena could be broken before this, which is exactly why
     nothing in it held you to anything.

     Two tracks, Work and Life, because being challenged about revenue and being
     challenged about sleep are not the same conversation. Each of your
     categories belongs to one of them.

     One rule runs through all of it: skipping costs nothing. No streaks, no
     count of missed days, no guilt for a quiet week. An app that tells you off
     is an app you stop opening, and then it cannot help you at all. */
  const TRACKS = [['work', 'Work'], ['life', 'Life']];
  const trackName = t => (t === 'work' ? 'Work' : 'Life');

  function coach(){
    if (!S.coach) S.coach = {};
    const c = S.coach;
    if (!c.tracks) c.tracks = {};
    if (!c.commitments) c.commitments = [];
    return c;
  }
  // Until you say otherwise, anything that is not the work category is life.
  // A guess you can see and change beats a question nobody wanted asked.
  function trackOf(catId){
    const t = coach().tracks[catId];
    return (t === 'work' || t === 'life') ? t : (catId === 'work' ? 'work' : 'life');
  }
  const commitments = () => coach().commitments;
  const liveCommits = () => commitments().filter(c => c.state === 'live');
  const commitsOn = t => liveCommits().filter(c => c.track === t);
  // Everything that has come due and is still open. A commitment with no date
  // is a standing one and never falls due, so it never gets asked about.
  const dueCommits = d => liveCommits().filter(c => c.by && c.by <= dayKey(d));
  const askedToday = (c, d) => !!(c.asked && c.asked[dayKey(d)]);
  const needAnswer = d => dueCommits(d).filter(c => !askedToday(c, d));
  // How many times you have said not yet. Not shown as a scold, shown because
  // the fifth time is information and the first time is not.
  const notYets = c => Object.keys(c.asked || {}).filter(k => c.asked[k] === 'not yet').length;

  function newCommit(text, by, track){
    const c = { id: 'cm_' + uid8(), text: String(text).slice(0, 160), by: by || '',
      track: (track === 'work' ? 'work' : 'life'), madeAt: dayKey(clock()),
      state: 'live', closedAt: null, reason: '', asked: {} };
    commitments().push(c);
    return c;
  }
  const findCommit = id => commitments().find(c => c.id === id);
  function answerCommit(id, how){
    const c = findCommit(id);
    if (!c) return;
    const today = dayKey(clock());
    c.asked = c.asked || {};
    if (how === 'done'){ c.state = 'done'; c.closedAt = today; markJustDone(c.id, 'rock'); }
    else if (how === 'let go'){ c.state = 'let go'; c.closedAt = today; }
    else c.asked[today] = 'not yet';
    save();
  }

  /* ---- the daily check ----
     Not on the day at the moment, by request. The call that drew it is
     commented out where the day is built. Everything below still works and
     is one line from coming back.
     Thirty seconds. It shows what is live, and asks about anything that has
     come due, once, with three answers. It never asks why: that belongs in the
     weekly session where there is room for the answer. Daily is for
     acknowledging, weekly is for understanding. */
  function dailyCheckHTML(now){
    const live = liveCommits();
    if (!live.length) return '';
    const ask = needAnswer(now);
    const today = dayKey(now);

    let h = '<div class="check"><div class="ck-h">Today’s check</div>';
    if (!ask.length){
      const soon = live.filter(c => c.by).sort((a, b) => a.by.localeCompare(b.by))[0];
      // Saying "next one due" about something already two days late reads as
      // though Athena has not noticed, which is the one thing it must not do.
      const tail = !soon ? 'None of them has a date.'
        : soon.by < today ? 'One is past its date, and answered for today.'
        : 'Next one due ' + goalDate(soon.by) + '.';
      h += '<p class="ck-quiet">' + live.length + ' commitment' + (live.length !== 1 ? 's' : '') + ' live. ' + tail + '</p>';
      return h + '</div>';
    }

    ask.forEach(c => {
      const late = c.by < today;
      const n = notYets(c);
      const bits = [trackName(c.track)];
      bits.push(late ? dueLabel(c.by, now, 'by').text : 'Due today');
      if (n) bits.push('not yet, ' + n + (n === 1 ? ' time' : ' times'));
      h += '<div class="ck-row"><span class="ck-t"><b>' + esc(c.text) + '</b>' +
        '<em>' + esc(bits.join(' · ')) + '</em></span>' +
        '<span class="ck-acts">' +
          '<button class="ck-yes" data-cmans="' + c.id + '|done">Did it</button>' +
          '<button data-cmans="' + c.id + '|not yet">Not yet</button>' +
          '<button data-cmans="' + c.id + '|let go">Letting it go</button>' +
        '</span></div>';
    });
    h += '<p class="ck-note">No streaks and nothing counted. Skip it and nothing happens.</p>';
    return h + '</div>';
  }

  /* ---- the commitments screen ---- */
  let commitTrack = 'work';
  function commitRow(c, closed){
    const bits = [trackName(c.track)];
    if (c.by) bits.push(closed ? '' : dueLabel(c.by, clock(), 'by').text);
    if (closed && c.closedAt) bits.push((c.state === 'done' ? 'Done ' : 'Let go ') + goalDate(c.closedAt));
    const n = notYets(c);
    if (!closed && n) bits.push('not yet, ' + n + (n === 1 ? ' time' : ' times'));
    return '<div class="cmrow' + (closed ? ' closed' : '') + (justDone === c.id ? ' just' : '') + '">' +
      (closed ? '<span class="cm-mark' + (c.state === 'done' ? ' did' : '') + '">' + (c.state === 'done' ? TICK : '×') + '</span>'
              : '<button class="cm-tick" data-cmans="' + c.id + '|done" aria-label="Done">' + TICK + '</button>') +
      '<span class="cm-t"><b>' + esc(c.text) + '</b><em>' + esc(bits.filter(Boolean).join(' · ')) + '</em></span>' +
      (closed ? '' : '<button class="cm-go" data-cmans="' + c.id + '|let go">Let go</button>') +
      '</div>';
  }

  function commitmentsView(now){
    const c = coach();
    let h = '<div class="tasknote"><b>A commitment is a thing you said you would do.</b>' +
      '<span>Fewer than tasks and heavier than tasks. Athena asks about each one on the day it falls due, and keeps asking until you either do it or say out loud that you are letting it go. ' +
      'Nothing here is counted or scored.</span></div>';

    h += '<div class="gform">' +
      '<input id="cm_text" type="text" placeholder="What are you committing to?" autocomplete="off">' +
      '<div class="frow">' +
        '<select id="cm_track">' + TRACKS.map(t =>
          '<option value="' + t[0] + '"' + (commitTrack === t[0] ? ' selected' : '') + '>' + t[1] + '</option>').join('') + '</select>' +
        '<input id="cm_by" type="date">' +
      '</div>' +
      '<button class="go" data-cmadd>Commit to it</button>' +
      '<small class="gform-hint">A date is what makes it a commitment rather than a wish. Leave it off and it stays live without ever being asked about.</small></div>';

    h += '<div class="dayadd" style="margin-bottom:6px">' + TRACKS.map(t =>
      '<button data-sitopen="' + t[0] + '">' +
        (sessionDone(t[0], now) ? t[1] + ' session, done this week' : 'Sit down with ' + t[1]) +
      '</button>').join('') + '</div>';

    TRACKS.forEach(t => {
      const list = commitsOn(t[0]).slice().sort((a, b) =>
        String(a.by || '9999-99-99').localeCompare(String(b.by || '9999-99-99')));
      if (!list.length) return;
      h += '<h2>' + t[1] + ' <span class="tcount">' + list.length + '</span></h2>';
      h += '<div class="cmlist">' + list.map(x => commitRow(x, false)).join('') + '</div>';
    });
    if (!liveCommits().length)
      h += '<p class="park-empty">Nothing committed to yet. One or two is the right number, not ten.</p>';

    h += notesSectionHTML();
    h += '<div class="gform"><input id="nt_own" type="text" placeholder="Tell Athena something about yourself" autocomplete="off">' +
      '<div class="frow"><select id="nt_track">' + TRACKS.map(t =>
        '<option value="' + t[0] + '">' + t[1] + '</option>').join('') + '</select></div>' +
      '<button class="ghost" data-noteadd>Write it down</button>' +
      '<small class="gform-hint">Anything it should know and could not work out on its own. It reads these every time it sits down with you.</small></div>';

    const closed = commitments().filter(x => x.state !== 'live')
      .sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || ''))).slice(0, 20);
    if (closed.length){
      h += '<h2><button class="linkish" data-cmshow>' + (showClosedCommits ? 'Hide' : 'Show') +
        ' what is finished (' + closed.length + ')</button></h2>';
      if (showClosedCommits) h += '<div class="cmlist">' + closed.map(x => commitRow(x, true)).join('') + '</div>';
    }
    return h;
  }
  let showClosedCommits = false;

  /* ---- which part of your life is which ---- */
  function trackSettingsHTML(){
    let h = '<div class="modal-h" style="margin-top:8px">Coaching</div>';
    h += '<p class="setnote">Athena coaches two sides of your life separately, because being challenged about work and being challenged about the rest are not the same conversation. ' +
      'Put each category on the side it belongs to.</p>';
    h += '<div class="catlist">';
    S.categories.forEach(c => {
      h += '<div class="trackrow"><span class="cd" style="background:' + catColor(c.id) + '"></span>' +
        '<span class="tr-l">' + esc(c.label) + '</span>' +
        '<span class="tr-seg">' + TRACKS.map(t =>
          '<button class="tr-b' + (trackOf(c.id) === t[0] ? ' on' : '') + '" data-settrack="' + c.id + '|' + t[0] + '">' +
          t[1] + '</button>').join('') + '</span></div>';
    });
    h += '</div>';
    h += '<p class="setnote" style="margin-top:10px">When you sit down with each side. Work points forwards, so it suits the start of the week; Life looks back, so it suits the end of one.</p>';
    TRACKS.forEach(t => {
      const w = sessionWhen(t[0]);
      h += '<div class="fld two"><label><span>' + t[1] + ' session</span>' +
        '<select data-sitday="' + t[0] + '">' + SESSION_DAYS.map(d =>
          '<option value="' + d[0] + '"' + (+d[0] === w.day ? ' selected' : '') + '>' + d[1] + '</option>').join('') +
        '</select></label>' +
        '<label><span>At</span><select data-nudgeval="sit_' + t[0] + '">' + hourOpts(w.time) + '</select></label></div>';
    });
    return h;
  }

  /* ---------- the coach, part two: the weekly sitting ----------
     The daily check acknowledges. This is where things are understood.

     Two of them, one per track, on days you choose, because being challenged
     about revenue and being challenged about sleep are not the same
     conversation. Work defaults to Monday morning, which is worth more pointing
     forwards, and Life to Sunday evening, which is worth more looking back.

     Everything in the review is counted rather than written. Not one word of it
     comes from a model, which means it is true, it is instant, and it works on
     a train. The voice arrives in part three and will sit on top of exactly
     these numbers.

     The window is the last seven days rolling, not the calendar week, so the
     review is the same shape whichever day you happen to sit down. */
  const SESSION_DAYS = [['0','Sunday'],['1','Monday'],['2','Tuesday'],['3','Wednesday'],
    ['4','Thursday'],['5','Friday'],['6','Saturday']];
  const sessionDefaults = () => ({ work: { day: 1, time: '09:00' }, life: { day: 0, time: '19:00' } });
  function sessionWhen(track){
    const w = (coach().when || {})[track] || {};
    const d = sessionDefaults()[track];
    return { day: (w.day == null ? d.day : +w.day), time: w.time || d.time };
  }
  function setSessionWhen(track, k, v){
    const c = coach();
    if (!c.when) c.when = {};
    if (!c.when[track]) c.when[track] = Object.assign({}, sessionDefaults()[track]);
    c.when[track][k] = (k === 'day' ? +v : v);
    save();
  }
  const sessions = () => (coach().sessions || (coach().sessions = []));
  const sessionDone = (track, now) => sessions().some(s => s.track === track && s.week === weekKey(now));
  // Due once its day has come round and the hour has passed, and only if this
  // week's has not happened. Never nags: it is a line on the day, not an alarm.
  function sessionDue(track, now){
    if (sessionDone(track, now)) return false;
    const w = sessionWhen(track);
    if (now.getDay() !== w.day) return false;
    return (now.getHours() * 60 + now.getMinutes()) >= mins(w.time);
  }
  const catsOn = track => (S.categories || []).filter(c => trackOf(c.id) === track);

  /* Everything the last seven days actually did, for one side of your life. */
  function weekReview(track, now){
    const catIds = catsOn(track).map(c => c.id);
    const mine = id => catIds.indexOf(id) !== -1;
    const days = [], prev = [];
    for (let i = 6; i >= 0; i--){ const d = new Date(now); d.setHours(0,0,0,0); d.setDate(d.getDate() - i); days.push(d); }
    for (let i = 13; i >= 7; i--){ const d = new Date(now); d.setHours(0,0,0,0); d.setDate(d.getDate() - i); prev.push(d); }
    const from = dayKey(days[0]), today = dayKey(now);
    const nowM = now.getHours() * 60 + now.getMinutes();

    // Blocks that have been and gone, and whether they were ticked.
    let kept = 0, missed = 0;
    days.forEach(d => {
      const dk = dayKey(d), isToday = dk === today;
      blocksForDate(d).forEach(b => {
        if (b.allDay || b.step || b.task || b.routine || !mine(b.c)) return;
        if (isToday && mins(b.e) > nowM) return;          // not missed yet
        if (isDone(b.id, dk)) kept++; else missed++;
      });
    });

    // Minutes actually tracked, this seven against the seven before it.
    const tally = list => {
      let n = 0;
      list.forEach(d => {
        const day = spentDay(dayKey(d));
        Object.keys(day).forEach(ref => {
          let c = null;
          if (ref.indexOf('tk_') === 0){ const t = findTask(ref.slice(3)); c = t && t.cat; }
          else if (ref.indexOf('ro_') === 0){ const r = routinesAll().find(x => x.id === ref.slice(3)); c = r && r.cat; }
          else { const ev = findEvent(ref); c = ev && ev.cat; }
          if (mine(c)) n += day[ref];
        });
      });
      return n;
    };
    const spent = tally(days), spentBefore = tally(prev);

    // Commitments: what closed in the window, and what is still standing.
    const closed = commitments().filter(c => c.track === track && c.state !== 'live' &&
      c.closedAt && c.closedAt >= from);
    const live = commitsOn(track).slice().sort((a, b) =>
      String(a.by || '9999-99-99').localeCompare(String(b.by || '9999-99-99')));

    const goals = (S.goals || []).filter(g => mine(g.cat)).map(g => ({
      g: g, pct: goalPct(g, now), late: goalLate(g, today, now), next: goalNext(g, now)
    }));

    // Out of seven for a daily one. A weekly one is out of its own target,
    // because "1 of 7" for something meant to happen twice a week is a lie.
    const habits = activeHabits(now).filter(hb => mine(hb.c)).map(hb => hb.w
      ? { l: hb.l, of: (hb.target || 1),
          hit: Math.min(hb.target || 1, compVal(hb.id, weekKey(now)) || (isDone(hb.id, weekKey(now)) ? 1 : 0)) }
      : { l: hb.l, of: 7, hit: days.filter(d => isDone(hb.id, dayKey(d), hb.target)).length });

    const tasksDone = (S.tasks || []).filter(tk => mine(tk.cat) && tk.doneAt && tk.doneAt >= from).length;

    return { kept, missed, spent, spentBefore, closed, live, goals, habits, tasksDone, from, catIds };
  }

  /* The week in front of you, which is the one you are about to make promises
     about. The week just gone gets its own read; this is the other half.

     Every number here is one that can be counted. There is deliberately no
     "hours free", because free depends on when you are willing to work and
     Athena does not know that, and a made up denominator would make the whole
     thing easy to dismiss. What it counts instead is: what is booked, what you
     have set aside, how much of what you set aside is already booked over, and
     what the tasks you have due actually add up to. */
  function weekAhead(track, now){
    const catIds = catsOn(track).map(c => c.id);
    const mine = id => catIds.indexOf(id) !== -1;
    const today = dayKey(now);
    let meetMins = 0, blockMins = 0, clashMins = 0, meetCount = 0;
    const days = [];
    for (let i = 0; i < 7; i++){
      const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + i);
      days.push(d);
      meetingsOn(d).filter(m => !isBanner(m)).forEach(m => { meetMins += m.em - m.sm; meetCount++; });
      blocksForDate(d).forEach(b => {
        if (b.allDay || b.step || b.task || b.routine || !mine(b.c)) return;
        const s = mins(b.s), e = mins(b.e);
        if (e <= s) return;
        blockMins += e - s;
        clashMins += bookedWithin(d, s, e);
      });
    }
    const last = dayKey(days[6]);
    const due = (S.tasks || []).filter(tk =>
      !tk.doneAt && !tk.repeat && mine(tk.cat) && tk.due && tk.due >= today && tk.due <= last && !asleep(tk, days[6]));
    const taskMins = due.reduce((n, tk) => n + (+tk.mins || 0), 0);
    const noEstimate = due.filter(tk => !tk.mins).length;
    // What you set aside that has not already been taken off you.
    const usable = Math.max(0, blockMins - clashMins);
    return { meetMins, meetCount, blockMins, clashMins, usable,
             taskMins, taskCount: due.length, noEstimate,
             over: taskMins > usable, short: taskMins - usable };
  }

  function weekAheadHTML(track, now){
    const w = weekAhead(track, now);
    if (!w.meetCount && !w.blockMins && !w.taskCount) return '';
    let h = '<div class="rvbar-h">The week in front of you</div>';
    const rows = [];
    if (w.meetCount) rows.push([dur(w.meetMins), 'already booked, ' + w.meetCount +
      ' meeting' + (w.meetCount !== 1 ? 's' : '')]);
    if (w.blockMins) rows.push([dur(w.blockMins), 'you have set aside']);
    if (w.clashMins) rows.push([dur(w.clashMins), 'of that is booked over']);
    if (w.taskCount) rows.push([dur(w.taskMins), w.taskCount + ' task' +
      (w.taskCount !== 1 ? 's' : '') + ' due' + (w.noEstimate ? ', ' + w.noEstimate + ' unestimated' : '')]);
    h += '<div class="rvgrid">' + rows.map(x =>
      '<div><b>' + esc(x[0]) + '</b><span>' + esc(x[1]) + '</span></div>').join('') + '</div>';

    // The part that is supposed to be uncomfortable. It only speaks when the
    // numbers actually say something, because a warning that is always there
    // is one you stop reading.
    if (w.over && w.taskMins && w.usable >= 0){
      h += '<p class="ahead-hard">You have <b>' + esc(dur(w.usable)) + '</b> of your own time left this week ' +
        'and <b>' + esc(dur(w.taskMins)) + '</b> of work due in it. That is <b>' + esc(dur(w.short)) +
        '</b> more than there is room for. Something here is not going to happen, so it may as well be ' +
        'you that decides which.</p>';
      if (w.noEstimate) h += '<p class="ai-howto">And ' + w.noEstimate + ' of those have no estimate on them, ' +
        'so the real number is worse than this one.</p>';
      // Only here. Not on the day, not in a weekly report, not as a score.
      h += valuesHTML();
    } else if (w.clashMins >= 60){
      h += '<p class="ahead-hard">' + esc(dur(w.clashMins)) + ' of the time you set aside already has a meeting ' +
        'sitting on it. Those blocks are not going to happen where they are.</p>';
    }
    return h;
  }

  /* ---------- who you are becoming ----------
     Clear's point is that a goal is something you hit once and a habit is
     something you are. So the thing worth naming is not the target, it is the
     person, and every small action is a vote for being them.

     The votes are not a new thing to track. They are the ticks Athena already
     has: a habit kept, a rock carried. Counting what is already there is the
     difference between a scorecard and yet another thing to fill in. */
  const IDENT_DAYS = 30;
  const identities = () => (S.identity || (S.identity = {}));
  const identityOf = track => String(identities()[track] || '');

  // A day's votes for one side of your life: habits kept and rocks carried,
  // counted in that side's categories only.
  function votesOn(track, d){
    const catIds = catsOn(track).map(c => c.id);
    const mine = id => catIds.indexOf(id) !== -1;
    const dk = dayKey(d);
    let n = 0;
    activeHabits(d).forEach(h => {
      if (!mine(h.c)) return;
      if (isDone(h.id, habKey(h.w, d), h.target)) n++;
    });
    (rocksAll()[dk] || []).forEach(r => { if (r.doneAt) n++; });
    return n;
  }

  function identityScore(track, now){
    let votes = 0, days = 0, streak = 0, best = 0;
    for (let i = IDENT_DAYS - 1; i >= 0; i--){
      const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
      const v = votesOn(track, d);
      votes += v;
      if (v){ days++; streak++; if (streak > best) best = streak; }
      else if (i > 0) streak = 0;   // today not voted yet is not a broken run
    }
    return { votes, days, of: IDENT_DAYS, streak, best };
  }

  function identityHTML(track, now){
    const who = identityOf(track);
    if (!who) return '';
    const s = identityScore(track, now);
    return '<div class="ident">' +
      '<p class="ident-who">You are becoming <b>' + esc(who) + '</b>.</p>' +
      '<p class="ident-score"><b>' + s.votes + '</b> vote' + (s.votes === 1 ? '' : 's') +
      ' in the last ' + s.of + ' days, on <b>' + s.days + '</b> of them' +
      (s.best > 1 ? ', longest run <b>' + s.best + '</b> days' : '') + '.</p>' +
      '</div>';
  }

  /* ---- the sitting itself ---- */
  let sitting = null;   // { track, step, pick:{}, carry:{} }

  function openSession(track){
    sitting = { track: track, step: 'review', pick: {}, carry: {},
      notice: '', questions: [], answers: [], extra: '', closing: '', newNotes: [], keepNote: {},
      busy: false, error: '' };
    commitsOn(track).forEach(c => { sitting.carry[c.id] = 'keep'; });
    render();
  }

  function sessionSuggestions(track, now){
    const catIds = catsOn(track).map(c => c.id);
    const mine = id => catIds.indexOf(id) !== -1;
    const out = [];
    // A goal that has slipped is the first thing worth promising about.
    (S.goals || []).forEach(g => {
      if (!mine(g.cat) || !goalLate(g, dayKey(now), now)) return;
      const nx = goalNext(g, now);
      if (nx) out.push({ key: 'g:' + g.id, text: nx.split(' · ')[0], why: 'behind on ' + g.title });
    });
    // Then whatever is most overdue and still open.
    openTasks(now).filter(tk => mine(tk.cat) && tk.due && tk.due < dayKey(now))
      .sort(taskSorter(now)).slice(0, 3)
      .forEach(tk => out.push({ key: 't:' + tk.id, text: tk.title, why: dueLabel(tk.due, now, tk.dateType).text }));
    return out.slice(0, 5);
  }

  function reviewHTML(r, track, now){
    const label = trackName(track);
    let h = '<p class="ai-intro">The last seven days on the ' + label.toLowerCase() + ' side, counted rather than guessed.</p>';

    const rows = [];
    if (r.kept + r.missed) rows.push([r.kept, 'of ' + (r.kept + r.missed) + ' block' + (r.kept + r.missed !== 1 ? 's' : '') + ' kept']);
    if (r.closed.length) rows.push([r.closed.filter(c => c.state === 'done').length,
      'of ' + r.closed.length + ' commitment' + (r.closed.length !== 1 ? 's' : '') + ' done']);
    if (r.tasksDone) rows.push([r.tasksDone, 'task' + (r.tasksDone !== 1 ? 's' : '') + ' finished']);
    if (rows.length)
      h += '<div class="rvgrid">' + rows.map(x =>
        '<div class="rvrow"><span class="rvn">' + x[0] + '</span><span class="rvl">' + esc(x[1]) + '</span></div>').join('') + '</div>';

    if (r.spent || r.spentBefore){
      const d = r.spent - r.spentBefore;
      const move = !r.spentBefore ? 'nothing tracked the week before'
        : d === 0 ? 'the same as the week before'
        : (d > 0 ? dur(d) + ' more' : dur(-d) + ' less') + ' than the week before';
      h += '<p class="tfit">' + dur(r.spent) + ' tracked, ' + move + '.</p>';
    } else {
      h += '<p class="tfit quiet">No time tracked. Aim the focus timer at a block and this fills itself in.</p>';
    }

    if (r.habits.length){
      h += '<div class="rvbar-h">Habits</div><ul class="rvlist">' +
        r.habits.map(x => '<li>' + esc(x.l) + '<em>' + x.hit + ' of ' + x.of + '</em></li>').join('') + '</ul>';
    }

    if (r.goals.length){
      h += '<div class="rvbar-h">Goals</div><ul class="rvlist">' +
        r.goals.map(x => '<li>' + esc(x.g.title) +
          '<em>' + Math.round(x.pct * 100) + '%' + (x.late ? ', behind' : '') + '</em></li>').join('') + '</ul>';
    }

    if (r.live.length){
      h += '<div class="rvbar-h">Still standing</div><ul class="rvlist">' +
        r.live.map(c => {
          const n = notYets(c);
          const bits = [];
          if (c.by) bits.push(dueLabel(c.by, now, 'by').text);
          if (n) bits.push('not yet, ' + n + (n === 1 ? ' time' : ' times'));
          return '<li>' + esc(c.text) + '<em>' + esc(bits.join(' · ')) + '</em></li>';
        }).join('') + '</ul>';
    }

    if (r.closed.length){
      h += '<div class="rvbar-h">Closed off</div><ul class="rvlist">' +
        r.closed.map(c => '<li>' + esc(c.text) + '<em>' + (c.state === 'done' ? 'done' : 'let go') + '</em></li>').join('') + '</ul>';
    }

    if (!rows.length && !r.live.length && !r.goals.length && !r.habits.length)
      h += '<p class="park-empty">Nothing on this side of your life has anything to report yet. That is a fine place to start from.</p>';
    return h;
  }

  function commitStepHTML(track, now){
    const live = commitsOn(track);
    const sug = sessionSuggestions(track, now);
    let h = '<p class="ai-intro">What are you committing to on the ' + trackName(track).toLowerCase() +
      ' side this week? One or two is the right number.</p>';
    // Before the promises, the arithmetic. Committing in ignorance of the week
    // is how a commitment becomes something to feel bad about on Friday.
    h += identityHTML(track, now);
    h += weekAheadHTML(track, now);

    if (live.length){
      h += '<div class="rvbar-h">Already standing</div>';
      live.forEach(c => {
        const on = sitting.carry[c.id] !== 'drop';
        h += '<div class="ck-row"><span class="ck-t"><b>' + esc(c.text) + '</b>' +
          '<em>' + esc(c.by ? dueLabel(c.by, now, 'by').text : 'no date') + '</em></span>' +
          '<span class="ck-acts">' +
            '<button class="' + (on ? 'ck-yes' : '') + '" data-sitcarry="' + c.id + '|keep">Carry on</button>' +
            '<button class="' + (!on ? 'ck-yes' : '') + '" data-sitcarry="' + c.id + '|drop">Let it go</button>' +
          '</span></div>';
      });
    }

    if (sug.length){
      h += '<div class="rvbar-h">Athena would suggest</div>';
      sug.forEach(s => {
        h += '<label class="gpick"><input type="checkbox" data-sitpick="' + esc(s.key) + '"' +
          (sitting.pick[s.key] ? ' checked' : '') + '>' +
          '<span class="gpk"><b>' + esc(s.text) + '</b><em>' + esc(s.why) + '</em></span></label>';
      });
      h += '<p class="ai-howto">Picked from what is actually overdue or behind. Tick what you mean, ignore the rest.</p>';
    }

    h += '<div class="rvbar-h">In your own words</div>';
    h += '<div class="gform"><input id="sit_text" type="text" placeholder="Anything else you are committing to" autocomplete="off">' +
      '<div class="frow"><input id="sit_by" type="date"></div>' +
      '<button class="ghost" data-sitadd>Add it</button></div>';
    return h;
  }

  function sessionHTML(now){
    const r = weekReview(sitting.track, now);
    let h = '<div class="modal-back" data-sitclose></div>';
    h += '<div class="modal sit"><div class="modal-h">' + trackName(sitting.track) + ', the week just gone</div>';
    h += sitting.step === 'review' ? reviewHTML(r, sitting.track, now)
      : sitting.step === 'talk' ? sittingTalkHTML()
      : sitting.step === 'closed' ? sittingClosedHTML()
      : commitStepHTML(sitting.track, now);
    const busy = !!sitting.busy;
    h += '<div class="modal-actions">';
    if (sitting.step === 'review'){
      h += '<button class="ghost" data-sitclose>Not now</button><span style="flex:1"></span>' +
        '<button class="go" data-sittalk>Next</button>';
    } else if (sitting.step === 'talk'){
      h += '<button class="ghost" data-sitback>Back</button><span style="flex:1"></span>' +
        '<button class="go" data-sitcommit'+(busy ? ' disabled' : '')+'>Next</button>';
    } else if (sitting.step === 'closed'){
      h += '<span style="flex:1"></span><button class="go" data-sitsave>Save and finish</button>';
    } else {
      h += '<button class="ghost" data-sitback2>Back</button><span style="flex:1"></span>' +
        '<button class="go" data-sitdone'+(busy ? ' disabled' : '')+'>'+
        (sitting.busy === 'close' ? 'Writing it up\u2026' : 'That is the session done')+'</button>';
    }
    h += '</div>';
    return h + '</div>';
  }

  /* Everything decided, written down in one go. The session itself is recorded
     so next week can say what changed, and so the nag knows to stop. */
  function sessionFinish(now){
    if (!sitting) return;
    const track = sitting.track;
    markUndo('Session recorded');
    const made = [];
    // Anything let go is let go, with the date it happened.
    Object.keys(sitting.carry).forEach(id => {
      if (sitting.carry[id] !== 'drop') return;
      const c = findCommit(id);
      if (c && c.state === 'live'){ c.state = 'let go'; c.closedAt = dayKey(now); }
    });
    // Suggestions ticked become real commitments, due by the end of the week.
    const end = new Date(now); end.setHours(0,0,0,0);
    end.setDate(end.getDate() + ((7 - end.getDay()) % 7 || 7));
    sessionSuggestions(track, now).forEach(s => {
      if (!sitting.pick[s.key]) return;
      made.push(newCommit(s.text, dayKey(end), track).id);
    });
    const r = weekReview(track, now);
    sessions().push({ id: 'ss_' + uid8(), track: track, week: weekKey(now), at: new Date().toISOString(),
      kept: r.kept, missed: r.missed, spent: r.spent, made: made });
    announce('Session done' + (made.length ? ', ' + made.length + ' new commitment' + (made.length !== 1 ? 's' : '') : ''));
    sitting = null;
    save(); render();
  }

  function sessionPromptHTML(now){
    const due = TRACKS.filter(t => sessionDue(t[0], now));
    if (!due.length) return '';
    return '<div class="sitprompt">' + due.map(t =>
      '<div class="sp-row"><span>Your <b>' + t[1] + '</b> session is due. Twenty minutes, and you leave with the week decided.</span>' +
      '<button class="go" data-sitopen="' + t[0] + '">Sit down with it</button></div>').join('') + '</div>';
  }

  /* ---------- the coach, part three: the voice and the memory ----------
     Parts one and two count things. This is the part that has a point of view
     about them, and the part that remembers you.

     The memory is the whole trick. A session that only reads this week is a
     form you fill in weekly. A session that read the last twenty is a coach.
     So after every sitting Athena writes down what it now knows about you, in
     one sentence at a time, and hands that back to itself next time. You can
     read and delete every line, which is the only reason it is safe to let it
     write them at all. */
  const NOTE_CAP = 40;
  const notesOn = track => {
    const c = coach();
    if (!c.notes) c.notes = {};
    if (!c.notes[track]) c.notes[track] = [];
    return c.notes[track];
  };
  function addNote(track, text, by){
    const list = notesOn(track);
    const t = String(text).trim().slice(0, 200);
    if (!t) return null;
    // Never twice. A model told the same thing two weeks running will write it
    // down twice unless something stops it.
    if (list.some(n => n.text.toLowerCase() === t.toLowerCase())) return null;
    const n = { id: 'nt_' + uid8(), text: t, at: dayKey(clock()), by: by === 'you' ? 'you' : 'athena' };
    list.push(n);
    // Forty sharp observations are a coach. Four hundred are noise, and they
    // would crowd out the brief they are meant to sharpen.
    while (list.length > NOTE_CAP) list.shift();
    return n;
  }
  const dropNote = (track, id) => { coach().notes[track] = notesOn(track).filter(n => n.id !== id); };

  /* Everything the coach is given: what it knows about you, the week counted,
     and the weeks before it. */
  function coachBrief(track, now, extra){
    const r = weekReview(track, now);
    const L = [];
    L.push('You are coaching the ' + trackName(track) + ' side of their life.');
    const who = identityOf(track);
    if (who){
      const sc = identityScore(track, now);
      L.push('They have said who they are trying to become on this side: "' + who + '".');
      L.push('Small actions are votes for that person. In the last ' + sc.of + ' days they cast ' +
        sc.votes + ', on ' + sc.days + ' separate days. Judge the week against that person, ' +
        'not against a tidy list.');
    }
    L.push('Today is ' + dayKey(now) + ', a ' + DAYS[now.getDay()] + '.');

    const known = notesOn(track);
    L.push('');
    if (known.length){
      L.push('What you already know about them, from past sittings:');
      known.forEach(n => L.push('  - ' + n.text + (n.by === 'you' ? ' (they wrote this one themselves)' : '')));
    } else {
      L.push('You have never sat down with them before. You know nothing about them yet beyond this week.');
    }

    // The week ahead, as numbers. The coach is asked to push back on a week
    // that does not fit, so it has to be able to see that it does not fit.
    // Hours only here too, for the same reason as everywhere else: what the
    // meetings are about is none of this conversation's business.
    const w = weekAhead(track, now);
    if (w.meetCount || w.blockMins || w.taskCount){
      L.push('');
      L.push('The seven days ahead, counted exactly:');
      L.push('  Already booked in their calendar: ' + (w.meetMins ? dur(w.meetMins) : 'nothing') +
        ' across ' + w.meetCount + ' meeting' + (w.meetCount === 1 ? '' : 's') + '.');
      L.push('  Time they have set aside themselves: ' + (w.blockMins ? dur(w.blockMins) : 'none') + '.');
      if (w.clashMins) L.push('  Of that, ' + dur(w.clashMins) + ' already has a meeting sitting on it.');
      L.push('  Their own time actually left: ' + dur(w.usable) + '.');
      L.push('  Work due in that window: ' + dur(w.taskMins) + ' across ' + w.taskCount +
        ' task' + (w.taskCount === 1 ? '' : 's') +
        (w.noEstimate ? ', of which ' + w.noEstimate + ' carry no estimate so the real figure is higher' : '') + '.');
      if (w.over){
        L.push('  That is ' + dur(w.short) + ' more work than there is room for. Say so, plainly, ' +
          'and make them choose what goes. Do not soften it and do not let them commit to more on top.');
        const v = values();
        if (v.length){
          L.push('  They have named what they are not willing to trade: ' + v.join('; ') + '.');
          L.push('  Use these to help them choose what goes, not to praise them for having values ' +
            'and not as a reason to keep everything. They are a tiebreak, not a speech.');
        }
      }
    }

    // Which habits are actually being kept. Athena cannot work out on her own
    // which of these matters most, and inventing a leverage score would be
    // making it up, so the numbers go to the coach and the judgement is asked
    // for rather than fabricated.
    const hstats = activeHabits(now).filter(h => !h.goal).map(h => {
      const keys = habDueKeys(h, now, 28);
      const kept = keys.filter(k => isDone(h.id, k, h.target)).length;
      return { l: h.l, kept, of: keys.length, slip: habSlip(h, now) };
    }).filter(x => x.of);
    if (hstats.length){
      L.push('');
      L.push('Their habits, kept against due, over the last four weeks:');
      hstats.forEach(x => L.push('  ' + x.l + ': ' + x.kept + ' of ' + x.of +
        (x.slip >= 2 ? ' (missed the last ' + x.slip + ' in a row)' : '')));
      L.push('Name the three with the most leverage, meaning the ones whose keeping would ' +
        'change the most else. Say why, in their own life, not in general. If the evidence ' +
        'does not support picking three, pick fewer and say so.');
    }

    L.push('');
    L.push('The last seven days, counted exactly:');
    L.push('  Blocks: ' + r.kept + ' of ' + (r.kept + r.missed) + ' kept.');
    L.push('  Time tracked: ' + (r.spent ? dur(r.spent) : 'none') +
      ', against ' + (r.spentBefore ? dur(r.spentBefore) : 'none') + ' the seven days before.');
    L.push('  Tasks finished: ' + r.tasksDone + '.');
    if (r.closed.length){
      L.push('  Commitments closed: ' + r.closed.map(c =>
        c.text + ' (' + (c.state === 'done' ? 'done' : 'let go') + ')').join('; ') + '.');
    }
    if (r.live.length){
      L.push('  Commitments still standing:');
      r.live.forEach(c => {
        const n = notYets(c);
        L.push('    - ' + c.text + (c.by ? ', due ' + c.by : ', no date') +
          (n ? ', said not yet ' + n + ' times' : ''));
      });
    }
    if (r.goals.length){
      L.push('  Goals:');
      r.goals.forEach(x => L.push('    - ' + x.g.title + ', ' + Math.round(x.pct * 100) + '%' +
        (x.late ? ', behind' : '') + (x.next ? ', next: ' + x.next : '')));
    }
    if (r.habits.length) L.push('  Habits: ' + r.habits.map(x =>
      x.l + ' ' + x.hit + ' of ' + x.of + (x.of === 7 ? ' days' : ' this week')).join(', ') + '.');

    const past = sessions().filter(s => s.track === track).slice(-5);
    if (past.length){
      L.push('');
      L.push('Earlier sittings on this side, oldest first:');
      past.forEach(s => L.push('  ' + String(s.at).slice(0, 10) + ': ' + s.kept + ' of ' +
        (s.kept + s.missed) + ' blocks kept, ' + (s.spent ? dur(s.spent) : 'no time') + ' tracked'));
    }

    if (extra) L.push('', extra);
    return L.join('\n');
  }

  async function coachCall(body){
    if (!cloud || !session) throw new Error('Sign in first, so Athena can do the talking part.');
    const { data } = await sb.auth.getSession();
    const token = data && data.session ? data.session.access_token : '';
    const r = await fetch(api('ai'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(Object.assign({
        categories: S.categories.map(c => c.label).join(', '),
        today: dayKey(clock())
      }, body))
    });
    let j = {};
    try { j = await r.json(); } catch(_){}
    if (!r.ok) throw new Error((j && j.error) || 'Athena could not be reached just now.');
    try { return JSON.parse(j.text); }
    catch(_){ throw new Error('Athena replied in a shape Athena did not understand.'); }
  }

  // What is typed goes into state before any redraw, same as the goal coach.
  function sittingCapture(){
    if (!sitting) return;
    sitting.answers = (sitting.questions || []).map((q, i) => {
      const el = document.getElementById('sit_a' + i);
      return el ? (el.value || '').trim() : (sitting.answers[i] || '');
    });
    const ex = document.getElementById('sit_extra');
    if (ex) sitting.extra = (ex.value || '').trim();
  }

  async function sittingTalk(){
    if (!sitting || sitting.questions.length) return;
    sitting.busy = 'talk'; sitting.error = ''; render();
    try {
      const out = await coachCall({ mode: 'coach', track: sitting.track, ask: 'weekly sitting',
        week: coachBrief(sitting.track, clock()) });
      sitting.notice = String(out.notice || '');
      sitting.questions = (out.questions || []).slice(0, 5);
      sitting.answers = sitting.questions.map(() => '');
      sitting.busy = false; render();
    } catch(e){ sitting.busy = false; sitting.error = e.message; render(); }
  }

  async function sittingClose(now){
    if (!sitting) return;
    sittingCapture();
    sitting.busy = 'close'; sitting.error = ''; render();
    const said = [];
    (sitting.questions || []).forEach((q, i) => {
      said.push('Asked: ' + q.label + ' They said: ' + (sitting.answers[i] || '(nothing, so they chose not to)'));
    });
    if (sitting.extra) said.push('They added, unprompted: ' + sitting.extra);
    const committed = sittingCommitTexts(now);
    if (committed.length) said.push('', 'What they have just committed to for the coming week: ' + committed.join('; ') + '.');
    try {
      const out = await coachCall({ mode: 'coachNotes', track: sitting.track, ask: 'closing the sitting',
        week: coachBrief(sitting.track, now,
          'What you asked and what they said:\n' + said.join('\n')) });
      sitting.closing = String(out.reply || '');
      sitting.newNotes = (out.notes || []).map(String).filter(Boolean).slice(0, 3);
      sitting.keepNote = {};
      sitting.newNotes.forEach((_, i) => { sitting.keepNote[i] = true; });
      sitting.step = 'closed'; sitting.busy = false; render();
    } catch(e){
      // The sitting is worth more than its last paragraph. If Athena cannot be
      // reached, the week still gets recorded.
      sitting.busy = false; sitting.error = e.message;
      sessionFinish(now); return;
    }
  }

  // What the commit step is about to create, in words, so the closing call can
  // see what was actually promised rather than guessing from tick boxes.
  function sittingCommitTexts(now){
    const out = [];
    sessionSuggestions(sitting.track, now).forEach(s => { if (sitting.pick[s.key]) out.push(s.text); });
    return out;
  }

  function sittingTalkHTML(){
    const a = sitting;
    let h = '';
    if (a.busy === 'talk') return '<p class="ai-intro">Athena is reading your week…</p>';
    if (a.error){
      h += '<div class="savewarn">' + esc(a.error) + '</div>';
      h += '<p class="ai-howto">The counted half of this sitting is done and still yours. Carry on without the talking part.</p>';
      return h;
    }
    if (a.notice) h += '<div class="notice"><p>' + esc(a.notice) + '</p></div>';
    a.questions.forEach((q, i) => {
      const val = a.answers[i] || '';
      const opts = (q.options || []).filter(Boolean).slice(0, 6);
      if (opts.length)
        h += '<label class="fld"><span>' + esc(q.label) + '</span>' +
          '<select id="sit_a' + i + '"><option value="">Choose one</option>' +
          opts.map(o => '<option value="' + esc(o) + '"' + (o === val ? ' selected' : '') + '>' + esc(o) + '</option>').join('') +
          '<option value="' + esc(val) + '"' + (val && opts.indexOf(val) === -1 ? ' selected' : '') + ' hidden></option>' +
          '</select></label>';
      else
        h += '<label class="fld"><span>' + esc(q.label) + '</span>' +
          '<input id="sit_a' + i + '" type="text" value="' + esc(val) + '" placeholder="' + esc(q.placeholder || '') + '" autocomplete="off"></label>';
    });
    h += '<label class="fld"><span>Anything else about this week?</span>' +
      '<textarea id="sit_extra" rows="2" placeholder="Whatever it did not think to ask">' + esc(a.extra || '') + '</textarea></label>';
    h += '<p class="ai-howto">Skip anything you would rather not answer. Nothing here is stored as an answer, only as what Athena learns from it, and you can read and delete every line of that.</p>';
    return h;
  }

  function sittingClosedHTML(){
    const a = sitting;
    let h = '';
    if (a.closing) h += '<div class="notice"><p>' + esc(a.closing) + '</p></div>';
    if (a.newNotes.length){
      h += '<div class="rvbar-h">Athena would write this down</div>';
      a.newNotes.forEach((n, i) => {
        h += '<label class="gpick"><input type="checkbox" data-sitnote="' + i + '"' +
          (a.keepNote[i] ? ' checked' : '') + '>' +
          '<span class="gpk"><b>' + esc(n) + '</b></span></label>';
      });
      h += '<p class="ai-howto">Untick anything that is not true. This is what it carries into next week, and nothing else.</p>';
    } else {
      h += '<p class="ai-howto">Nothing new learned this week, which is the honest answer most weeks.</p>';
    }
    return h;
  }

  /* What it has noticed about you, in plain sight rather than buried. */
  function notesSectionHTML(){
    let h = '<h2>What Athena has noticed</h2>';
    const any = TRACKS.some(t => notesOn(t[0]).length);
    if (!any){
      h += '<p class="park-empty">Nothing yet. Athena writes a line here after a sitting when it has learned something about you, and every line is yours to delete.</p>';
      return h;
    }
    TRACKS.forEach(t => {
      const list = notesOn(t[0]);
      if (!list.length) return;
      h += '<div class="rvbar-h">' + t[1] + '</div><div class="notelist">' +
        list.slice().reverse().map(n =>
          '<div class="noterow"><span class="nt-t">' + esc(n.text) +
          '<em>' + (n.by === 'you' ? 'you wrote this' : 'Athena, ' + goalDate(n.at)) + '</em></span>' +
          '<button class="del" data-delnote="' + t[0] + '|' + n.id + '" aria-label="Delete">×</button></div>').join('') +
        '</div>';
    });
    return h;
  }

  /* ---------- the morning check-in, and the three rocks ----------
     Covey's jar. Put the sand and the pebbles in first and the big rocks never
     fit. Put the big rocks in first and everything else falls in around them.
     The daily version is picking the three things that, if they happen, make it
     a good day, and deciding that before the day starts deciding for you.

     Two steps and no model involved. First what you have on, with the chance to
     shove a block to a better hour. Then your three, chosen from what is
     genuinely pressing or typed in yourself, each dropped into a block so the
     rock has somewhere to actually sit.

     Moving a block here moves it today only. The repeat is left exactly as it
     was, because a morning reshuffle is about this morning and not about every
     Monday for the rest of the year. */
  let morning = null;
  /* The row currently proposing a slot of its own: { key, s, mins }. One at a
     time on purpose, because two half-filled time forms on one screen is a
     question nobody answers. */
  let rockOwn = null;
  /* The day whose rocks are being placed outside the morning check-in. */
  let placing = null;

  const rocksAll = () => (coach().rocks || (coach().rocks = {}));
  const rocksOn = dk => rocksAll()[dk] || null;
  const rockDone = (r, d) => {
    if (r.kind === 'task'){ const tk = findTask(r.ref); return tk ? taskDone(tk, d) : !!r.doneAt; }
    if (r.kind === 'commitment'){ const c = findCommit(r.ref); return c ? c.state !== 'live' : !!r.doneAt; }
    return !!r.doneAt;
  };

  // Due once the morning you set has arrived and today has not been answered.
  // Answered includes saying you have no rocks today, which is a real answer.
  function morningDue(now){
    if (rocksOn(dayKey(now))) return false;
    const n = nudges();
    return (now.getHours() * 60 + now.getMinutes()) >= mins(n.morningAt || '07:00');
  }

  function openMorning(now){
    morning = { step: 'day', picks: [], custom: '' };
    // Already in today's three. Three is the ceiling, so an unlucky day that
    // left three open fills it and she drops what she no longer means.
    morning.picks = rocksCarried(now).slice(0, 3);
    render();
  }

  /* What today actually asks of you, counted. */
  /* ---------- Outlook and Microsoft 365 ----------
     What is already in the calendar, so the day Athena shows is the day you
     actually have rather than the one that would exist if nobody booked you.

     Read only, on purpose. Nothing here writes to Outlook. The events are a
     cached copy: kept in this browser so the day draws instantly and still
     draws on a train, refreshed quietly when it goes stale. They are never
     saved into S, because they are not yours to edit and a backup of them
     would go out of date the moment it was written. */
  // v2: the first version cached times with no timezone on them, which a
  // browser reads as local. Changing the name throws that cache away rather
  // than leaving a day looking wrong until the next refresh.
  const CAL_KEY = 'athena:cal2', CAL_STATE = 'athena:msstate';

  /* Which Outlook event, if any, each occurrence of a block has become.
     Keyed by day, because a repeating block is a different event in Outlook
     every week and one id could not stand for all of them.
       evt.ms = { '2026-10-20': 'AAMkAG...' }                               */
  const mirrorId = (evt, dk) => (evt && evt.ms && evt.ms[dk]) || '';
  function setMirror(evt, dk, id){
    if (!evt) return;
    if (id){ evt.ms = evt.ms || {}; evt.ms[dk] = id; }
    else if (evt.ms){ delete evt.ms[dk]; if (!Object.keys(evt.ms).length) delete evt.ms; }
  }

  /* Where a write would go. One connected and there is no question; more than
     one and it has to have been named, because the server will not guess and
     neither should the button. */
  const writeAccount = () => {
    if (!cal.accounts.length) return null;
    if (cal.accounts.length === 1) return cal.accounts[0];
    const want = (S.profile && S.profile.msWrite) || '';
    return cal.accounts.find(ac => String(ac.id) === String(want)) || null;
  };

  let calWriteBusy = '';
  let calWriteErr = '';
  let calNeedsWrite = false;   // connected, but before Athena could write

  async function msPost(payload){
    const { data } = await sb.auth.getSession();
    const token = data && data.session ? data.session.access_token : '';
    const r = await fetch(api('ms'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload)
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j: j };
  }

  /* One occurrence out to Outlook, or back again. Everything it needs is
     worked out here rather than passed in, so the only thing a caller can
     ask for is this block on this day. */
  async function mirrorBlock(id, dk, remove){
    if (!cloud || !session){ calWriteErr = 'Sign in first.'; render(); return; }
    const evt = findEvent(id);
    if (!evt){ calWriteErr = 'That block is not there any more.'; render(); return; }
    const picked = writeAccount();
    const acct = picked ? picked.id : '';
    calWriteErr = ''; calNeedsWrite = false;
    calWriteBusy = remove ? 'Taking it out of Outlook\u2026' : 'Putting it in Outlook\u2026';
    render();
    try {
      const had = mirrorId(evt, dk);
      let out;
      if (remove){
        if (!had){ calWriteBusy = ''; render(); return; }
        out = await msPost({ action: 'drop', account: acct, msId: had });
      } else {
        const D = parseDay(dk);
        const o = (evt.ex && evt.ex[dk]) || {};
        const s = o.start != null ? o.start : evt.start;
        const e = o.end != null ? o.end : evt.end;
        out = await msPost({
          action: 'put', account: acct, msId: had,
          title: (o.title != null ? o.title : evt.title) || 'Athena block',
          note: 'Put here by Athena.',
          start: dk + 'T' + s + ':00',
          end: dk + 'T' + e + ':00',
          allDay: !!evt.allDay,
          tz: appTZ()
        });
      }
      calWriteBusy = '';
      if (!out.ok){
        if (out.j && out.j.needsWrite){
          calNeedsWrite = true;
          calWriteErr = 'Athena can read your calendar but has not been given permission to add to it. ' +
            'Connect it again in Settings and Microsoft will ask you this time.';
        } else {
          calWriteErr = (out.j && out.j.error) || 'Microsoft would not take that just now.';
        }
        render(); return;
      }
      // Only once Microsoft has actually said yes.
      const live = findEvent(id);
      setMirror(live, dk, remove ? '' : (out.j.msId || ''));
      save(); render();
    } catch (err){
      calWriteBusy = '';
      calWriteErr = 'That did not work. ' + ((err && err.message) || '') + ' \u00b7 v' + BUILD;
      render();
    }
  }
  const CAL_STALE = 10 * 60 * 1000;      // refetch at most every ten minutes
  let cal = { accounts: [], events: [], at: 0, err: '', busy: false, tz: appTZ() };

  function calLoad(){
    // The first cache held times with no zone on them. It is not read any
    // more; this just stops it sitting in storage forever.
    try { localStorage.removeItem('athena:cal'); } catch(_){}
    try {
      const j = JSON.parse(lsGet(CAL_KEY) || 'null');
      if (j){
        cal.events = j.events || []; cal.accounts = j.accounts || []; cal.at = j.at || 0;
        cal.tz = j.tz || 'UTC';
        // Fly to Sydney and every clock in here is two hours out. Throwing the
        // cache away is cheaper than reasoning about it.
        if (cal.tz !== appTZ()){ cal.events = []; cal.at = 0; }
      }
    } catch(_){}
  }
  const calStash = () => lsSet(CAL_KEY, JSON.stringify({
    events: cal.events, accounts: cal.accounts, at: cal.at, tz: cal.tz
  }));

  async function calPost(body){
    const { data } = await sb.auth.getSession();
    const token = data && data.session ? data.session.access_token : '';
    const r = await fetch(api('ms'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok){ const e = new Error(j.error || 'That did not work.'); e.reconnect = !!j.reconnect; throw e; }
    return j;
  }

  // Which calendars are attached. This one goes straight to the database
  // rather than through the server, because the labels are not secret and the
  // row rules already limit it to yours.
  async function calAccounts(){
    if (!cloud || !session) return;
    try {
      const { data, error } = await sb.from('ms_accounts').select('id,label,created_at').order('created_at');
      if (error) throw error;
      cal.accounts = data || []; calStash();
    } catch(e){ cal.err = (e && e.message) || 'Could not check your calendars.'; }
  }

  async function calFetch(force){
    if (!cloud || !session || cal.busy) return;
    if (!cal.accounts.length) return;
    if (!force && Date.now() - cal.at < CAL_STALE) return;
    cal.busy = true; if (force) render();
    try {
      const from = clock(); from.setHours(0, 0, 0, 0);
      const to = new Date(from); to.setDate(to.getDate() + 8);
      const j = await calPost({
        action: 'events', from: from.toISOString(), to: to.toISOString(), tz: appTZ()
      });
      cal.events = j.events || []; cal.at = Date.now(); cal.tz = j.tz || 'UTC';
      // One calendar failing should not take the other one down with it, so
      // the server reports them separately and so does this.
      cal.err = (j.trouble || []).map(t => t.account + ': ' + t.why).join(' · ');
      calStash();
      // A meeting that turned up since the last save can silence a nudge that
      // is already queued. The hash means this costs nothing when nothing moved.
      try { pushQueueSync(false); } catch(_){}
    } catch(e){ cal.err = (e && e.message) || 'Could not read your calendar.'; }
    cal.busy = false; render();
  }

  async function calConnect(){
    cal.busy = true; cal.err = ''; render();
    try {
      // A one-off value that goes to Microsoft and has to come back unchanged.
      // It is what tells a real return from a link somebody else sent you.
      const st = uid8() + uid8() + uid8();
      try { sessionStorage.setItem(CAL_STATE, st); } catch(_){}
      const j = await calPost({ action: 'start', state: st });
      leaveTo(j.url);
    } catch(e){ cal.err = (e && e.message) || 'Could not start that.'; cal.busy = false; render(); }
  }

  // Coming back from Microsoft. The code lands in the address bar, so the
  // first thing to do is take it out of there: it is single use and short
  // lived, but it has no business sitting in history or in a screenshot.
  async function calReturn(){
    let q;
    try { q = new URLSearchParams(location.search); } catch(_){ return false; }
    const code = q.get('mscode'), sent = q.get('msstate'), err = q.get('mserror');
    if (!code && !err) return false;
    try { history.replaceState(null, '', location.pathname); } catch(_){}
    settingsOpen = true;
    if (err){ cal.err = err; return true; }
    let want = '';
    try { want = sessionStorage.getItem(CAL_STATE) || ''; sessionStorage.removeItem(CAL_STATE); } catch(_){}
    if (!want || want !== sent){
      cal.err = 'That sign-in did not start here, so Athena stopped it. Try Connect a calendar again.';
      return true;
    }
    cal.busy = true;
    try { const j = await calPost({ action: 'connect', code }); cal.err = ''; announce('Connected ' + j.label); }
    catch(e){ cal.err = (e && e.message) || 'Could not finish connecting.'; }
    cal.busy = false;
    await calAccounts();
    await calFetch(true);
    return true;
  }

  async function calForget(id){
    const who = (cal.accounts.find(x => x.id === id) || {}).label || 'that calendar';
    try {
      const { error } = await sb.from('ms_accounts').delete().eq('id', id);
      if (error) throw error;
    } catch(e){ cal.err = (e && e.message) || 'Could not disconnect that.'; render(); return; }
    cal.events = cal.events.filter(ev => ev.from !== who);
    cal.err = ''; announce('Disconnected ' + who);
    await calAccounts();
    if (cal.accounts.length){ await calFetch(true); }
    else { cal.events = []; calStash(); render(); }
  }

  /* The meetings on one day, in local time, ready to draw. Microsoft answers
     in UTC, which is the only sane thing for it to do and the wrong thing to
     show, so the conversion happens here, once. */
  // A time with no zone on it is read as local by every browser, and Microsoft
  // sends the zone in a separate field. The server anchors them now; this is
  // here so a stray unanchored one can never quietly shift by a whole offset.
  // The clocks arrive as wall time in the zone we asked for, which is this
  // device's own, so they are read as local. A string that already carries an
  // offset is left alone, and UTC only turns up if the zone was refused.
  const calMoment = s => {
    const t = String(s);
    if (/(Z|[+-]\d{2}:?\d{2})$/.test(t)) return new Date(t);
    return new Date(cal.tz === 'UTC' ? t + 'Z' : t);
  };

  /* Meetings that overlap need lanes of their own, or they print on top of
     one another and you get three titles in the same six millimetres. Same
     idea as layDay does for the day, but these already know their minutes.

     Three lanes is the most that stays readable on a phone. Past that the
     extras are counted rather than drawn, because four unreadable slivers
     tell you less than a number does. */
  const MEET_LANES = 3;
  function layMeets(list){
    const items = list.map(m => Object.assign({}, m, {
      s: Math.max(m.sm, DS), e: Math.min(m.em, DE)
    })).filter(x => x.e > x.s).sort((x, y) => x.s - y.s || y.e - x.e);
    const out = [], extra = [];
    let i = 0;
    while (i < items.length){
      let end = items[i].e, j = i + 1;
      while (j < items.length && items[j].s < end){ end = Math.max(end, items[j].e); j++; }
      const cluster = items.slice(i, j), lanes = [];
      cluster.forEach(x => {
        let lane = 0;
        while (lane < lanes.length && lanes[lane] > x.s) lane++;
        lanes[lane] = x.e; x.lane = lane;
      });
      const of = Math.min(lanes.length, MEET_LANES);
      cluster.forEach(x => { x.of = of; });
      const shown = cluster.filter(x => x.lane < MEET_LANES);
      const hidden = cluster.length - shown.length;
      out.push.apply(out, shown);
      if (hidden) extra.push({ at: cluster[0].s, n: hidden });
      i = j;
    }
    // How wide the lane needs to be to hold the worst pile-up on the day.
    out.widest = out.reduce((n, x) => Math.max(n, x.of), 1);
    out.extra = extra;
    return out;
  }

  const LONG_MEET = 6 * 60;
  const isBanner = m => m.allDay || (m.em - m.sm) >= LONG_MEET;

  function meetingsOn(d){
    if (!cal.events.length) return [];
    const dk = dayKey(d), out = [];
    cal.events.forEach(ev => {
      if (!ev || !ev.busy || !ev.start) return;
      // An all-day entry carries its own date and no clock worth converting.
      if (ev.allDay){ if ((ev.day || String(ev.start).slice(0, 10)) === dk) out.push({ ev, allDay: true, sm: DS, em: DS }); return; }
      const s = calMoment(ev.start), e = calMoment(ev.end || ev.start);
      if (isNaN(s.getTime())) return;
      if (dayKey(s) !== dk) return;
      const sm = s.getHours() * 60 + s.getMinutes();
      // A meeting running past midnight is shown running to the end of the
      // day rather than wrapping round to the morning.
      const raw = (!isNaN(e.getTime()) && dayKey(e) === dk) ? e.getHours() * 60 + e.getMinutes() : DE;
      out.push({ ev, allDay: false, sm, em: Math.max(raw, sm + 15) });
    });
    return out.sort((x, y) => x.sm - y.sm || x.em - y.em);
  }

  /* Stretches with nothing in them, meetings and blocks both counted, long
     enough to be worth offering. Only on a day that actually has meetings:
     a gap between your own blocks is just your day, and pointing at it would
     be Athena talking for the sake of it. */
  // Whether a given minute of a given day already belongs to somebody else.
  // Banners are excluded on purpose: a public holiday does not mean you are
  // in a meeting, and silencing a whole day of nudges because of one is not
  // what anybody asked for.
  function busyAt(d, minute){
    return meetingsOn(d).some(m => !isBanner(m) && minute >= m.sm && minute < m.em);
  }

  // How much of a span is already booked over. Used to tell you that the
  // three hours you set aside are three hours somebody else has taken.
  function bookedWithin(d, s, e){
    // Merged before it is counted. Two meetings that overlap each other are
    // still only one hour gone, and summing them separately would report an
    // hour and a half of a one hour clash.
    const spans = meetingsOn(d).filter(m => !isBanner(m))
      .map(m => [Math.max(s, m.sm), Math.min(e, m.em)])
      .filter(x => x[1] > x[0])
      .sort((x, y) => x[0] - y[0]);
    let n = 0, at = -1, end = -1;
    spans.forEach(sp => {
      if (sp[0] > end){ if (end > at) n += end - at; at = sp[0]; end = sp[1]; }
      else end = Math.max(end, sp[1]);
    });
    if (end > at) n += end - at;
    return n;
  }

  const GAP_MIN = 45;
  /* Every stretch of a day that is already spoken for, blocks and meetings
     together, merged so two things over the same hour count once. */
  function solidSpans(now){
    const ms = meetingsOn(now).filter(m => !isBanner(m));
    const spans = blocksForDate(now).filter(b => !b.allDay)
      .map(b => [mins(b.s), mins(b.e)])
      .concat(ms.map(m => [m.sm, m.em]))
      .sort((x, y) => x[0] - y[0]);
    const solid = [];
    spans.forEach(sp => {
      const last = solid[solid.length - 1];
      if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);
      else solid.push(sp.slice());
    });
    return solid;
  }

  /* What is free, in order, however small. calGaps below asks the same
     question with two rules on top: only on a day that has meetings, and only
     stretches worth offering. Placing a rock wants neither rule, because a
     day with nothing booked is exactly the day with room in it.

     from is a clock reading in minutes, so a slot is never proposed in an
     hour that has already gone. */
  function openWindows(now, from){
    const out = [];
    let at = Math.max(DS, from == null ? DS : from);
    solidSpans(now).forEach(sp => {
      if (sp[0] - at > 0) out.push({ s: at, e: sp[0] });
      at = Math.max(at, sp[1]);
    });
    if (DE - at > 0) out.push({ s: at, e: DE });
    return out;
  }

  function calGaps(now, from){
    const ms = meetingsOn(now).filter(m => !isBanner(m));
    if (!ms.length) return [];
    const out = [];
    let at = Math.max(DS, from == null ? DS : from);
    solidSpans(now).forEach(sp => {
      if (sp[0] - at >= GAP_MIN) out.push({ s: at, e: sp[0] });
      at = Math.max(at, sp[1]);
    });
    if (DE - at >= GAP_MIN) out.push({ s: at, e: DE });
    return out.slice(0, 4);
  }

  function dayBrief(now){
    const dk = dayKey(now), nowM = now.getHours() * 60 + now.getMinutes();
    const all = blocksForDate(now);
    const timed = all.filter(b => !b.allDay);
    const ahead = timed.filter(b => mins(b.e) > nowM);
    const booked = timed.filter(b => !b.step && !b.task).reduce((a, b) => a + (mins(b.e) - mins(b.s)), 0);
    const appts = timed.filter(b => b.task);
    const closing = hardTasks().filter(tk => tk.due === dk);
    const owed = dueCommits(now);
    const late = (S.tasks || []).filter(tk => !tk.repeat && !tk.doneAt && tk.due && tk.due < dk && !asleep(tk, now));
    const meets = meetingsOn(now);
    const meetMins = meets.filter(m => !isBanner(m)).reduce((n, m) => n + (m.em - m.sm), 0);
    return { all, timed, ahead, booked, appts, closing, owed, late, first: ahead[0],
             meets, meetMins, gaps: calGaps(now, nowM) };
  }

  /* Things worth being a rock, in the order they deserve it. */
  /* The most recent day that actually had rocks, not literally yesterday.
     Skip a weekend and Friday's unfinished rock is still the honest answer
     on Monday, where "yesterday" would be Sunday and would find nothing. */
  function lastRockDay(now){
    const today = dayKey(now), all = rocksAll();
    return Object.keys(all).filter(d => d < today && (all[d] || []).length)
      .sort().pop() || '';
  }

  /* What was set then and is still not done. A fortnight is the limit: a rock
     carried back from last month is not a nudge, it is an accusation about a
     different life, and nobody needs that at seven in the morning. */
  const CARRY_DAYS = 14;
  function rocksCarried(now){
    const from = lastRockDay(now);
    if (!from) return [];
    if (daysBetween(from, dayKey(now)) > CARRY_DAYS) return [];
    const on = parseDay(from);
    return (rocksAll()[from] || [])
      .filter(r => !rockDone(r, on))
      .map(r => ({
        key: 'carry:' + (r.id || r.text),
        text: r.text, kind: r.kind, ref: r.ref || '', block: '',
        from: from,
        // How many days it has been asked for, this one included.
        runs: (r.runs || 1) + 1,
        why: carryWhy((r.runs || 1) + 1, from)
      }));
  }

  /* Said plainly and without a telling-off. The number does the work: by the
     fourth morning the sentence is a question she can answer by taking it
     off, which is a real answer and not a failure. */
  function carryWhy(runs, from){
    const day = DAYS[parseDay(from).getDay()];
    if (runs >= 4) return 'asked for ' + runs + ' days running';
    if (runs === 3) return 'set twice already, still open';
    return 'you set this ' + day + ' and it is still open';
  }

  function rockCandidates(now){
    const b = dayBrief(now), out = [], seen = {};
    const add = (key, text, why, kind, ref) => {
      if (seen[key] || out.length >= 8) return;
      seen[key] = 1; out.push({ key, text, why, kind, ref });
    };
    b.closing.forEach(tk => add('t:' + tk.id, tk.title, 'closes ' + clockOf(hardClose(tk)) + ', must not miss', 'task', tk.id));
    b.owed.forEach(c => add('c:' + c.id, c.text, 'you committed to this', 'commitment', c.id));
    b.late.sort(taskSorter(now)).slice(0, 3).forEach(tk =>
      add('t:' + tk.id, tk.title, dueLabel(tk.due, now, tk.dateType).text, 'task', tk.id));
    openTasks(now).filter(tk => tk.due === dayKey(now)).sort(taskSorter(now)).slice(0, 3).forEach(tk =>
      add('t:' + tk.id, tk.title, 'due today', 'task', tk.id));
    (S.goals || []).forEach(g => {
      const nx = goalNext(g, now);
      if (nx) add('g:' + g.id, nx.split(' · ')[0], 'toward ' + g.title, 'free', '');
    });
    openTasks(now).filter(tk => tk.priority === 'high' && !tk.doneAt).sort(taskSorter(now)).slice(0, 3).forEach(tk =>
      add('t:' + tk.id, tk.title, 'high priority', 'task', tk.id));
    return out;
  }

  /* ---------- taking a block off today ----------
     The kids are sick, or it is the school holidays, and the day you planned
     is not the day you have. Clearing a block takes it off this one date and
     leaves every other time it repeats alone, which is what `skip` on an
     event has always meant. Nothing new is stored.

     The part worth getting right is what happens to the work that was in it.
     Most tasks are not really in a block at all: they surface in whichever
     block shares their category, so they find the next one by themselves and
     need no help. The ones that need help are the ones pinned here, by the
     morning check-in or by hand, because a pin names this block on this date
     and that date is about to stop existing.

     Those go through the same placer that fills a week: earliest block of
     their category with room, tomorrow or next week, never past a due date.
     Anything that will not fit inside three weeks is put back in the list
     rather than dropped into an already full block. */

  // Every task whose pin names this block on this day.
  const pinnedHere = (bl, d) => (S.tasks || []).filter(tk =>
    !tk.doneAt && tk.pin && tk.pin.b === bl.id && tk.pin.d === dayKey(d));

  // What clearing would move, so it can be said before it happens as well as
  // after. Counts the pinned ones, and separately the ones that were only
  // ever offered here and have somewhere else to be today anyway.
  function clearEffect(bl, d){
    const pinned = pinnedHere(bl, d);
    const shown = tasksForBlock(bl, d).filter(tk => !pinned.some(p => p.id === tk.id));
    return { pinned, loose: shown.length };
  }

  // Take one block off one day, and give its pinned work somewhere to go.
  function clearBlock(bl, d, quiet){
    const ev = findEvent(bl.id);
    if (!ev) return null;
    const dk = dayKey(d);
    const moving = pinnedHere(bl, d);
    // Off the day first. The placer reads blocksForDate, so it has to already
    // be gone or it will cheerfully put the tasks straight back where they were.
    ev.skip = (ev.skip || []).concat(ev.skip && ev.skip.indexOf(dk) !== -1 ? [] : [dk]);
    // A one-off block has no other days to protect, so skipping it leaves a
    // block that exists and never happens. Take it out properly.
    if (!ev.rrule) S.events = (S.events || []).filter(x => x.id !== ev.id);
    let res = { placed: 0, left: [] };
    if (moving.length){
      moving.forEach(tk => { tk.pin = null; });
      res = placeByCapacity(moving, d);
    }
    if (!quiet) announce(clearWords(bl, moving.length, res));
    return { moved: moving.length, res: res };
  }

  // Say where the work went, in the same breath as saying the block is gone.
  // Silence here is how you find out three days later that four things quietly
  // became overdue.
  // The one left behind that actually has a deadline, if there is one. A task
  // with no date sitting in the list is a choice; a dated one is a miss
  // waiting to happen, and it is worth its own words.
  const datedLeft = left => (left || []).filter(tk => tk.due)
    .sort((x, y) => String(x.due).localeCompare(String(y.due)))[0] || null;

  function leftWords(left){
    const n = (left || []).length;
    if (!n) return '';
    const dated = datedLeft(left);
    if (!dated) return n + ' back in the list';
    const rest = n - 1;
    return dated.title + ' has nowhere to go' + (rest ? ', and ' + rest + ' more' : '');
  }

  function clearWords(bl, moved, res){
    if (!moved) return bl.t + ' cleared';
    const bits = [];
    if (res.placed) bits.push(res.placed + ' moved on');
    const lw = leftWords(res.left);
    if (lw) bits.push(lw);
    return bl.t + ' cleared, ' + bits.join(' and ');
  }

  // The whole day, for the mornings where none of it is happening.
  function clearDay(d){
    const own = blocksForDate(d).filter(b => !b.allDay && !b.step && !b.task && !b.routine);
    if (!own.length) return;
    markUndo('Day cleared');
    let placed = 0, left = [];
    own.forEach(bl => {
      const r = clearBlock(bl, d, true);
      if (!r) return;
      placed += r.res.placed || 0;
      left = left.concat(r.res.left || []);
    });
    const bits = [own.length + ' block' + (own.length === 1 ? '' : 's') + ' cleared'];
    if (placed) bits.push(placed + ' moved on');
    const lw = leftWords(left);
    if (lw) bits.push(lw);
    announce(bits.join(', '));
    save(); render();
  }

  function clearOne(spec){
    const bits = String(spec).split('|');
    const d = parseDay(bits[1]);
    const bl = blocksForDate(d).find(b => String(b.id) === bits[0]);
    if (!bl) return;
    markUndo('Block cleared');
    clearBlock(bl, d, false);
    save(); render();
  }

  const SPOKEN_MONTHS = ['January','February','March','April','May','June','July',
                         'August','September','October','November','December'];
  function ordinal(n){
    const t = n % 100;
    if (t >= 11 && t <= 13) return n + 'th';
    return n + ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
  }
  const SMALL = ['no','one','two','three','four','five','six','seven','eight','nine','ten'];
  const spokenN = n => (n >= 0 && n <= 10) ? SMALL[n] : String(n);
  const spokenList = xs =>
    xs.length < 2 ? (xs[0] || '')
      : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];

  function spokenBrief(now){
    const b = dayBrief(now);
    const name = (S.profile && S.profile.name) ? ', ' + S.profile.name : '';
    const hr = now.getHours();
    const out = [(hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening') + name + '.'];
    out.push('It is ' + DAYS[now.getDay()] + ' the ' + ordinal(now.getDate()) + ' of ' +
      SPOKEN_MONTHS[now.getMonth()] + '.');

    // What is left of the day, not what the day had in it. At four in the
    // afternoon the three blocks you already finished are not news.
    const ahead = b.ahead.filter(x => !x.step && !x.task);
    if (!ahead.length && !b.meets.length){
      out.push('Nothing booked for the rest of today.');
    } else {
      if (ahead.length){
        out.push(ahead.length === 1
          ? 'One block left: ' + ahead[0].t + ' at ' + clockOf(ahead[0].s) + '.'
          : spokenN(ahead.length) + ' blocks left. The next is ' + ahead[0].t +
            ' at ' + clockOf(ahead[0].s) + '.');
      }
      const meets = b.meets.filter(m => !isBanner(m) && m.em > (hr * 60 + now.getMinutes()));
      if (meets.length) out.push(meets.length === 1
        ? 'One thing in your calendar: ' + (meets[0].ev.title || 'a meeting') + ' at ' + clockOf(fmtM(meets[0].sm)) + '.'
        : spokenN(meets.length) + ' things in your calendar, the next at ' +
          clockOf(fmtM(meets[0].sm)) + '.');
    }

    // The two that are genuinely urgent get named, because a count you
    // cannot act on is just a worry.
    if (b.closing.length) out.push(spokenList(b.closing.slice(0, 2).map(tk =>
      tk.title + ' closes at ' + clockOf(hardClose(tk)))) + '.');
    if (b.late.length) out.push(b.late.length === 1
      ? 'One task is overdue: ' + b.late[0].title + '.'
      : spokenN(b.late.length) + ' tasks are overdue.');
    if (b.owed.length) out.push(b.owed.length === 1
      ? 'You committed to ' + b.owed[0].text + ' today.'
      : spokenN(b.owed.length) + ' commitments are due today.');

    // And the question the whole thing is for.
    const rocks = rocksOn(dayKey(now));
    if (!rocks) out.push('You have not set your rocks yet. What are the three things that would make today a good day?');
    else if (!rocks.length) out.push('No rocks today.');
    else {
      const left = rocks.filter(r => !rockDone(r, now));
      const done = rocks.length - left.length;
      if (!left.length) out.push('Every rock is down. The rest of today is yours.');
      else if (done) out.push(spokenN(done) + ' of your ' + spokenN(rocks.length) + ' rocks ' +
        (done === 1 ? 'is' : 'are') + ' done. Still to go: ' +
        spokenList(left.map(r => r.text)) + '.');
      else out.push('Your ' + (rocks.length === 1 ? 'rock is ' : spokenN(rocks.length) + ' rocks are ') +
        spokenList(rocks.map(r => r.text)) + '.');
    }
    // Spelling the numbers leaves sentences starting in lower case, and some
    // engines read a capital as the hint that a new sentence has begun, so a
    // flat delivery is the cost of not doing this.
    return out.map(s => s.charAt(0).toUpperCase() + s.slice(1)).join(' ');
  }

  /* ---------- the briefing ----------
     What somebody good at the job would say on the way in: how the day looks,
     what needs a decision, and what they would make it about. Everything is
     worked out here from what Athena already holds, so it is instant, it is
     there with no signal, and nothing is sent anywhere to write it.

     It gives an opinion and then a button. An item that can only be read is a
     worry, so everything under "needs a decision" can be decided on the spot. */
  const briefMins = now => now.getHours() * 60 + now.getMinutes();
  function briefShape(now){
    const t = briefMins(now), left = solidSpans(now).reduce((n, s) => n + Math.max(0, s[1] - Math.max(s[0], t)), 0);
    return left >= 420 ? ['A full', 'day'] : left >= 180 ? ['A steady', 'day'] : left ? ['A light', 'day'] : ['A clear', 'day'];
  }
  function briefWords(now){
    const b = dayBrief(now), t = briefMins(now), out = [];
    const meets = b.meets.filter(m => !isBanner(m) && m.em > t).sort((p, q) => p.sm - q.sm), blocks = b.ahead.filter(x => !x.step && !x.task);
    if (meets.length) out.push(meets.length === 1 ? 'One meeting, at ' + clockOf(fmtM(meets[0].sm)) + '.'
      : meets.length + ' meetings, ' + dur(meets.reduce((n, m) => n + m.em - m.sm, 0)) + ' in all, the first at ' + clockOf(fmtM(meets[0].sm)) + '.');
    if (blocks.length){
      const f = blocks[0], on = mins(f.s) <= t;
      out.push((on ? 'You are in ' + f.t + ' until ' + clockOf(f.e) : (blocks.length === 1 ? 'One block, ' : blocks.length + ' blocks, starting with ') + f.t + ' at ' + clockOf(f.s)) + '.');
    }
    if (!meets.length && !blocks.length) out.push(b.appts.some(x => mins(x.e) > t) ? 'Nothing booked beyond the things you gave a time.' : 'Nothing booked. The day is yours to shape.');
    const free = openWindows(now, t).filter(w => w.e - w.s >= 60).sort((p, q) => (q.e - q.s) - (p.e - p.s))[0];
    if (free && (meets.length || blocks.length)) out.push('Your longest clear stretch is ' + clockOf(fmtM(free.s)) + ' to ' + clockOf(fmtM(free.e)) + '.');
    const plans = famPlansOn(now);
    if (plans.length) out.push(famName() + ': ' + plans.slice(0, 3).map(pl => pl.title + ' (' + famWho(pl) + (pl.start ? ', ' + clockOf(pl.start) : '') + ')').join('; ') + (plans.length > 3 ? ', and ' + (plans.length - 3) + ' more' : '') + '.');
    cdAhead(now).filter(c => cdDays(c, now) <= 7).slice(0, 2).forEach(c => {
      const n = cdDays(c, clock()); out.push(c.title + (n === 0 ? ' is today.' : n === 1 ? ' is tomorrow.' : ' is in ' + n + ' days.'));
    });
    return out;
  }
  // Two things that cannot both be gone to. A meeting on top of a block you
  // set aside is ordinary; two appointments at once is not.
  function briefClash(now){
    const t = briefMins(now), l = meetingsOn(now).filter(m => !isBanner(m)).map(m => ({ s: m.sm, e: m.em, t: m.ev.title || m.ev.subject || 'A meeting' }))
      .concat(blocksForDate(now).filter(b => b.task).map(b => ({ s: mins(b.s), e: mins(b.e), t: b.t }))).filter(x => x.e > t).sort((p, q) => p.s - q.s);
    for (let i = 1; i < l.length; i++) if (l[i].s < l[i - 1].e) return [l[i - 1], l[i]];
    return null;
  }
  const BRIEF_MAX = 5;
  function briefItems(now){
    const dk = dayKey(now), t = briefMins(now), out = [], seen = {}, b = dayBrief(now);
    // Handed out as they are offered, so two things are never offered the same hour.
    const wins = openWindows(now, Math.ceil((t + 5) / 15) * 15).map(w => ({ s: w.s, e: w.e }));
    const slot = tk => {
      const need = Math.max(15, tk.mins || 30), w = wins.find(x => x.e - x.s >= need);
      if (!w) return '';
      const s = fmtM(w.s); w.s += need; return s;
    };
    const add = (tk, why, o) => {
      if (seen[tk.id]) return; seen[tk.id] = 1;
      out.push(Object.assign({ tk: tk, why: why }, o));
    };
    const placed = tk => !!tk.at || pinLive(tk, now);
    b.closing.filter(tk => mins(hardClose(tk)) > t).forEach(tk => add(tk, 'Must not miss. It closes at ' + clockOf(hardClose(tk)) + '.', { hot: 1, place: !placed(tk), nap: 0 }));
    b.closing.filter(tk => mins(hardClose(tk)) <= t).forEach(tk => add(tk, 'This closed at ' + clockOf(hardClose(tk)) + '. Did it happen?', { hot: 1, place: 0, nap: 0, drop: 1 }));
    b.late.slice().sort(taskSorter(now)).forEach(tk => {
      const n = daysBetween(tk.due, dk);
      add(tk, n >= 14 ? n + ' days over. Do it, move it, or let it go.' : dueLabel(tk.due, now, tk.dateType).text + '.', { hot: 1, place: 1, nap: 1, drop: n >= 14 });
    });
    openTasks(now).filter(tk => !tk.repeat && tk.snooze === dk && !tk.doneAt).forEach(tk => add(tk, 'You snoozed this until today.', { place: !placed(tk), nap: 1 }));
    openTasks(now).filter(tk => !tk.repeat && !tk.doneAt && tk.due && tk.due >= dk && daysBetween(dk, tk.due) <= 1 && !placed(tk)).sort(taskSorter(now)).forEach(tk =>
      add(tk, (tk.due === dk ? 'Due today' : tk.hard ? 'Must not miss, and it closes tomorrow' : 'Due tomorrow') + ', and it has no time yet.', { place: !(tk.hard && tk.due !== dk), nap: tk.due !== dk || !tk.hard }));
    const show = out.slice(0, BRIEF_MAX);
    show.forEach(x => { if (x.place) x.at = slot(x.tk); });
    return { show: show, more: out.length - show.length };
  }
  function briefRocks(now){
    const out = [];
    rocksCarried(now).concat(rockCandidates(now)).forEach(r => {
      if (out.length < 3 && !out.some(p => p.key === r.key || (r.ref && p.ref === r.ref) || p.text === r.text)) out.push(r);
    });
    return out;
  }
  function briefPut(id, at){
    const tk = findTask(id), now = clock(); if (!tk) return;
    markUndo(at ? tk.title + ', today at ' + clockOf(at) : tk.title + ' moved to today');
    napWake(tk); tk.due = dayKey(now); tk.pin = null; tk.hold = false;
    if (at) tk.at = normaliseAt(at, tk); else tk.dateType = 'on';
    save(); render();
  }

  function morningDayHTML(now){
    const b = dayBrief(now);
    const shape = briefShape(now), items = briefItems(now), clash = briefClash(now), set = rocksOn(dayKey(now)) || [];
    let h = '<div class="br-top"><div><h2>' + shape[0] + ' <em>' + shape[1] + '</em></h2><p>' + briefWords(now).map(esc).join(' ') + '</p>' + wxLineHTML(now) + '</div>' + briefBtnHTML('spk-in') + '</div>';

    if (clash) h += '<div class="savewarn">Two things at once: ' + esc(clash[0].t) + ' runs to ' + clockOf(fmtM(clash[0].e)) + ' and ' + esc(clash[1].t) + ' starts at ' + clockOf(fmtM(clash[1].s)) + '.</div>';
    h += '<div class="rvbar-h">Needs a decision</div>';
    h += items.show.length ? '<div class="br-list">' + items.show.map(x => {
      const id = x.tk.id;
      return '<div class="br-it' + (x.hot ? ' hot' : '') + '" style="--ac:' + catColor(x.tk.cat) + '"><b>' + esc(x.tk.title) + '</b><small>' + esc(x.why) + '</small><div>' +
        (x.at ? '<button class="yes" data-brat="' + id + '|' + x.at + '">Do it at ' + clockOf(x.at) + '</button>' : x.place && x.tk.due !== dayKey(now) ? '<button class="yes" data-brat="' + id + '|">Do it today</button>' : '') +
        (x.nap ? '<button data-nap="' + id + '">Snooze</button>' : '') + '<button data-tasktoggle="' + id + '|' + dayKey(now) + '">Done</button>' +
        (x.drop ? '<button data-deltask="' + id + '">Let it go</button>' : '') + '</div></div>';
    }).join('') + '</div>' + (items.more ? '<p class="br-more">And ' + items.more + ' more like these in Tasks. These come first.</p>' : '')
      : '<p class="park-empty">Nothing is waiting on you. That is rarer than it sounds.</p>';
    if (b.owed.length) h += '<div class="rvbar-h">You said you would</div>' + b.owed.slice(0, 3).map(c => '<p class="br-said">' + esc(c.text) + '</p>').join('');

    const rocks = set.length ? set : briefRocks(now);
    if (rocks.length) h += '<div class="rvbar-h">' + (set.length ? 'Today is about' : 'If it were me, today would be about') + '</div><ol class="br-rocks">' + rocks.map(r =>
      '<li class="' + (set.length && rockDone(r, now) ? 'done' : '') + '"><b>' + esc(r.text) + '</b>' + (!set.length && r.why ? '<small>' + esc(r.why) + '</small>' : '') + '</li>').join('') + '</ol>';
    if (!b.ahead.length) return h;
    h += '<button class="linkish br-shift" data-brshift aria-expanded="' + !!morning.shift + '">' + (morning.shift ? 'Leave the blocks alone' : 'Move or clear a block today') + '</button>';
    return morning.shift ? h + morningBlocksHTML(now, b) : h;
  }

  function morningBlocksHTML(now, b){
    let h = '';
    h += '<div class="rvbar-h">Still to come</div>';
    h += '<p class="tmnote">Shifting one here moves it today only, and clearing one takes it off ' +
      'today only. Whatever either repeats on is left alone.</p>';
    const dk = dayKey(now);
    b.ahead.forEach(bl => {
      const own = !bl.step && !bl.task && !bl.routine;
      const eff = own ? clearEffect(bl, now) : null;
      const note = !eff ? ''
        : eff.pinned.length ? '<em class="mr-carry">' + eff.pinned.length + ' would move on</em>'
        : '';
      h += '<div class="mrow"><span class="cd" style="background:' + catColor(bl.c) + '"></span>' +
        '<span class="mr-t">' + esc(bl.t) + '<em>' + clockOf(bl.s) + ' to ' + clockOf(bl.e) + '</em>' + note + '</span>' +
        (own ? '<select class="mr-when" data-mvblock="' + bl.id + '">' + hourOptsFrom(bl.s) + '</select>' +
               '<button class="del" data-clearblock="' + esc(bl.id) + '|' + dk + '" ' +
               'aria-label="Clear ' + esc(bl.t) + ' from today">\u00d7</button>'
             : '<em class="mr-fixed">fixed</em>') + '</div>';
    });
    // For the mornings where it is not one block, it is the whole day.
    const own = b.ahead.filter(x => !x.step && !x.task && !x.routine);
    if (own.length > 1)
      h += '<button class="ghost danger" data-clearday="' + dk + '" style="margin-top:10px">' +
        'Clear the rest of today</button>';
    return h;
  }

  // The half hours, plus this block's own start if it is not on one, so moving
  // a 9:15 block does not silently drag it to 9:00 the moment you look at it.
  function hourOptsFrom(start){
    const list = HOURS.slice();
    if (list.indexOf(start) === -1) list.push(start);
    list.sort();
    return list.map(t => '<option value="' + t + '"' + (t === start ? ' selected' : '') + '>' + clockOf(t) + '</option>').join('');
  }


  /* What is actually free, offered rather than just noted. You asked for the
     offer: a gap you can see is a gap you skip, a gap with a button on it is
     a block. One tap makes the block and puts your first homeless rock in it. */
  function gapOfferHTML(now){
    const gaps = calGaps(now, now.getHours() * 60 + now.getMinutes());
    if (!gaps.length) return '';
    let h = '<div class="rvbar-h">Free between your meetings</div>';
    gaps.forEach(g => {
      h += '<button class="rkpick gapoff" data-gapblock="' + g.s + '-' + g.e + '">' +
        '<span class="rk-t"><b>' + dur(g.e - g.s) + ' free</b>' +
        '<em>' + clockOf(fmtM(g.s)) + ' to ' + clockOf(fmtM(g.e)) + '</em></span>' +
        '<span class="rk-plus">+</span></button>';
    });
    return h;
  }

  // Which part of your life a found hour belongs to. The rock's own category
  // if the rock is a task, because that is the one thing here that actually
  // knows. Otherwise whatever the day is mostly made of, which beats taking
  // the first category in the list and filing a work gap under Personal.
  function gapCat(now, rock){
    if (rock && rock.kind === 'task'){
      const tk = findTask(rock.ref);
      if (tk && tk.cat) return tk.cat;
    }
    const tally = {};
    blocksForDate(now).filter(b => !b.allDay && b.c).forEach(b => {
      tally[b.c] = (tally[b.c] || 0) + (mins(b.e) - mins(b.s));
    });
    const best = Object.keys(tally).sort((x, y) => tally[y] - tally[x])[0];
    return best || (S.categories[0] || {}).id;
  }

  // Turn a gap into a real block on the day, and hand it the first rock that
  // has nowhere to be. Undoable like everything else that changes the week.
  function gapBlock(spec){
    const now = clock(), dk = dayKey(now);
    const bits = String(spec).split('-');
    const s = +bits[0], e = +bits[1];
    if (!(e > s)) return;
    markUndo('Block from a gap');
    // Whichever set of rocks is being asked about. Without this the offer
    // still makes the block but hands it to nobody, which is a gap filled and
    // a question left unanswered.
    const pool = morning ? (morning.picks || []) : (placing ? (rocksOn(dk) || []) : []);
    const homeless = pool.find(r => rockHomeless(r));
    const title = homeless ? homeless.text.slice(0, 60) : 'Focus';
    const ev = {
      id: 'ev_' + uid8(), title, note: '', cat: gapCat(now, homeless),
      allDay: false, start: fmtM(s), end: fmtM(e), rrule: null, date: dk, ex: {}, skip: []
    };
    S.events.push(ev);
    if (homeless){
      homeless.block = ev.id; homeless.anytime = false;
      if (!morning) applyRockHome(homeless, dk);
    }
    announce(dur(e - s) + ' blocked, ' + clockOf(fmtM(s)));
    save(); render();
  }

  /* A rock has a home once it names a block or has been told it does not need
     one. Unset and "whenever" are not the same answer: one has been thought
     about and the other has not, and only the second is worth asking about. */
  const rockHomeless = r => !r.block && !r.anytime;

  /* How long to give a rock a slot of its own. A task knows its own length.
     Anything else gets 45 minutes, which is long enough to be a real go at
     something and short enough to fit inside an ordinary day. */
  function rockMins(r){
    if (r && r.kind === 'task'){
      const tk = findTask(r.ref);
      if (tk && tk.mins) return Math.max(15, tk.mins);
    }
    return 45;
  }

  /* The first window today big enough to hold it, starting a few minutes from
     now so nothing is ever proposed in an hour that has already gone. null
     when the day genuinely has no room, which is worth saying out loud rather
     than papering over with a slot that does not exist. */
  function rockSlot(now, r){
    const need = rockMins(r);
    const nowM = now.getHours() * 60 + now.getMinutes();
    const w = openWindows(now, nowM + 5).find(g => g.e - g.s >= need);
    return w ? { s: w.s, e: w.s + need } : null;
  }

  /* The block Athena would suggest, if the rock is going in one at all.

     A task-rock goes with its own category, earliest first, because the task
     is the one thing here that actually knows which part of her life it
     belongs to. Anything else goes in the longest block still ahead, on the
     grounds that the biggest stretch is the one with room to absorb it.

     Blocks that have already finished are never suggested. */
  function rockBlockPick(now, r){
    const nowM = now.getHours() * 60 + now.getMinutes();
    const list = blocksForDate(now).filter(b =>
      !b.allDay && !b.step && !b.task && mins(b.e) > nowM);
    if (!list.length) return '';
    if (r && r.kind === 'task'){
      const tk = findTask(r.ref);
      if (tk && tk.cat){
        const hit = list.filter(b => blockKey(b) === homeKey(tk))
          .sort((x, y) => mins(x.s) - mins(y.s))[0];
        if (hit) return hit.id;
      }
    }
    return list.slice().sort((x, y) =>
      (mins(y.e) - mins(y.s)) - (mins(x.e) - mins(x.s)))[0].id;
  }

  /* A rock that is a task turns up inside its block on the day as well as at
     the top, and the pin is the mechanism that already does that. Kept in one
     place because it has to run every time a rock's home changes, not only
     when the morning check-in finishes. Told to float, it lets go of the pin
     rather than leaving the task stranded in a block she just rejected. */
  function applyRockHome(r, dk){
    if (!r || r.kind !== 'task') return;
    const tk = findTask(r.ref);
    if (!tk) return;
    if (r.block){ tk.pin = { b: r.block, d: dk }; tk.hold = false; }
    else tk.pin = null;
  }

  /* Where a rock is happening, in words, for whichever screen is asking.

     A block named after the rock itself is one Athena made for that rock, and
     "in Ring the dentist" is a daft thing to print under "Ring the dentist",
     so those read as a time instead. Looked up in the day's blocks rather
     than the events, because an occurrence moved for today only knows its own
     start. */
  function rockWhere(now, r){
    if (!r.block) return r.anytime ? 'whenever it fits' : '';
    const b = blocksForDate(now).filter(x => !x.allDay).find(x => x.id === r.block);
    if (!b) return '';
    if (b.t === String(r.text || '').slice(0, 60)) return clockOf(b.s) + ' to ' + clockOf(b.e);
    return 'in ' + b.t + ', ' + clockOf(b.s);
  }

  function morningRocksHTML(now){
    const cands = rockCandidates(now);
    const picked = morning.picks;
    const full = picked.length >= 3;
    let h = '<p class="ai-intro">Three things that, if they happen, make today a good day. Not the list, the rocks.</p>';

    if (picked.length){
      h += '<div class="rvbar-h">Your ' + (picked.length === 1 ? 'rock' : picked.length + ' rocks') + '</div>';
      picked.forEach((r, i) => {
        h += '<div class="mrow"><span class="rk-n">' + (i + 1) + '</span>' +
          '<span class="mr-t' + (r.from ? ' carried' : '') + '">' + esc(r.text) +
            (r.why ? '<em>' + esc(r.why) + '</em>' : '') + '</span>' +
          '<button class="del" data-rockdrop="' + i + '" aria-label="Take it off">×</button></div>';
      });
    }

    // Matched on what the rock actually points at as well as on its key: a
    // carried rock's key says carry, and the same task offered fresh says
    // task, so the keys never collide and the thing shows up twice.
    const left = cands.filter(c => !picked.some(p =>
      p.key === c.key || (c.ref && p.ref === c.ref) || p.text === c.text));
    if (left.length && !full){
      h += '<div class="rvbar-h">Worth considering</div>';
      left.slice(0, 6).forEach(c => {
        h += '<button class="rkpick" data-rockadd="' + esc(c.key) + '">' +
          '<span class="rk-t"><b>' + esc(c.text) + '</b><em>' + esc(c.why) + '</em></span><span class="rk-plus">+</span></button>';
      });
    }

    if (!full){
      h += '<div class="gform" style="margin-top:10px">' +
        '<input id="rk_own" type="text" placeholder="Or name one yourself" autocomplete="off">' +
        '<button class="ghost" data-rockown>Make it a rock</button></div>';
    } else {
      h += '<p class="ai-howto">Three is the whole point. Take one off if something better turns up.</p>';
    }
    return h;
  }

  /* Where a rock can go, as a list of choices.

     "When?" is only offered while the question is still open, so it cannot be
     chosen back into: once she has answered, the answer is the selection and
     there is nothing to go back to. */
  function whenOptsHTML(blocks, r){
    let h = '';
    if (rockHomeless(r)) h += '<option value="" selected>When?</option>';
    h += '<option value="-"' + (r.anytime ? ' selected' : '') + '>Whenever it fits</option>';
    h += blocks.map(b => '<option value="' + b.id + '"' +
      (b.id === r.block ? ' selected' : '') + '>' +
      esc(b.t) + ', ' + clockOf(b.s) + '</option>').join('');
    return h;
  }

  /* One row per rock.

     scope is 'm' while the morning check-in still holds the rocks and nothing
     has been written, and 'p' once they are today's rocks on disk. The markup
     is identical either way, which is the whole reason the index travels in
     the attribute with its scope attached. */
  function whenRowsHTML(now, list, scope){
    const blocks = blocksForDate(now).filter(b => !b.allDay && !b.step && !b.task);
    let h = '';
    list.forEach((r, i) => {
      const key = scope + '|' + i;
      const state = rockWhere(now, r);
      h += '<div class="rkw' + (rockHomeless(r) ? '' : ' set') + '">' +
        '<div class="wr-top"><span class="rk-n">' + (i + 1) + '</span>' +
        '<span class="wr-t">' + esc(r.text) +
          (state ? '<em>' + esc(state) + '</em>' : '') + '</span></div>' +
        '<div class="wr-ctl">' +
        '<select class="mr-when" data-rwblock="' + key + '" ' +
          'aria-label="When ' + esc(r.text) + ' happens">' +
          whenOptsHTML(blocks, r) + '</select>' +
        // Worked out while drawing rather than on the press, so a day with
        // nothing free left never offers a button that cannot do anything.
        (rockSlot(now, r)
          ? '<button class="ghost wr-own" data-rwown="' + key + '">Its own time</button>'
          : '<button class="ghost wr-own" disabled ' +
            'title="Nothing free left in today">Day is full</button>') +
        '</div>';
      if (rockOwn && rockOwn.key === key){
        // Her own lengths as well as the usual ones, so a 20 minute task does
        // not silently become 15 or 30 on the way through here.
        const opts = [15, 30, 45, 60, 90];
        if (opts.indexOf(rockOwn.mins) < 0) opts.push(rockOwn.mins);
        opts.sort((x, y) => x - y);
        h += '<div class="wown">' +
          '<input type="time" data-rwtime value="' + fmtM(rockOwn.s) + '" aria-label="Start">' +
          '<select data-rwmins aria-label="How long">' + opts.map(mn =>
            '<option value="' + mn + '"' + (mn === rockOwn.mins ? ' selected' : '') + '>' +
            mn + ' min</option>').join('') + '</select>' +
          '<button class="go" data-rwgo="' + key + '">Block it out</button>' +
          '<button class="linkish" data-rwback>Back</button></div>';
      } else if (rockHomeless(r)){
        const sug = rockBlockPick(now, r);
        const sb = sug && blocks.find(x => x.id === sug);
        if (sb) h += '<div class="wsug"><button class="linkish" data-rwsug="' + key + '">' +
          'Put it in ' + esc(sb.t) + ', ' + clockOf(sb.s) + '</button></div>';
      }
      h += '</div>';
    });
    return h;
  }

  function whenHTML(now, list, scope){
    if (!list.length) return '<p class="ai-intro">No rocks to place.</p>';
    let h = '<p class="ai-intro">These are your rocks. When are you doing them? ' +
      'Each one either goes in a block you already have, or gets a slot of its ' +
      'own. Whenever it fits is a real answer too.</p>';
    h += whenRowsHTML(now, list, scope);
    h += gapOfferHTML(now);
    return h;
  }

  /* Which list a row belongs to, worked out fresh from the attribute rather
     than remembered, because the screen can be rebuilt between the press and
     the handler reading it. */
  function whenTarget(key){
    const bits = String(key).split('|');
    const scope = bits[0], i = +bits[1];
    const dk = dayKey(clock());
    const list = scope === 'm' ? ((morning && morning.picks) || []) : (rocksOn(dk) || []);
    return { scope: scope, i: i, dk: dk, list: list, r: list[i] };
  }

  /* The one place a rock's home changes, so the pin, the undo and the save
     cannot drift apart across the three ways of setting it. Nothing is written
     during the morning check-in: those rocks are not real until it finishes,
     and morningFinish does the pinning for the lot of them. */
  function setRockHome(w, val){
    if (!w.r || val === '') return;
    if (w.scope === 'p') markUndo('Where a rock goes');
    if (val === '-'){ w.r.block = ''; w.r.anytime = true; }
    else { w.r.block = val; w.r.anytime = false; }
    if (w.scope === 'p'){ applyRockHome(w.r, w.dk); save(); }
    rockOwn = null;
    render();
  }

  /* A slot of its own: a real block on the day named after the rock, which is
     the same thing the gap offer has always made. A label would have been less
     code and would not have shown up in the timetable, which is the entire
     point of asking. */
  function rockOwnBlock(now, w){
    if (!w.r || !rockOwn) return;
    const s = rockOwn.s, e = s + rockOwn.mins;
    if (!(e > s) || s < DS || e > DE){ announce('That will not fit inside your day'); return; }
    markUndo('A slot for a rock');
    const ev = {
      id: 'ev_' + uid8(), title: w.r.text.slice(0, 60), note: '', cat: gapCat(now, w.r),
      allDay: false, start: fmtM(s), end: fmtM(e), rrule: null,
      date: dayKey(now), ex: {}, skip: []
    };
    S.events.push(ev);
    w.r.block = ev.id; w.r.anytime = false;
    if (w.scope === 'p') applyRockHome(w.r, w.dk);
    rockOwn = null;
    announce(dur(e - s) + ' blocked, ' + clockOf(fmtM(s)));
    save(); render();
  }

  /* The same question asked about rocks that are already today's. A rock added
     at eleven in the morning never went through the check-in, so without this
     it would never be asked at all. */
  function placingHTML(now){
    let h = '<div class="modal-back" data-pclose></div>';
    h += '<div class="modal sit"><div class="modal-h">When are these happening?</div>';
    h += whenHTML(now, rocksOn(dayKey(now)) || [], 'p');
    h += '<div class="modal-actions"><span style="flex:1"></span>' +
      '<button class="go" data-pclose>Done</button></div>';
    return h + '</div>';
  }

  function morningHTML(now){
    let h = '<div class="modal-back" data-mclose></div>';
    h += '<div class="modal sit' + (morning.step === 'day' ? ' brief' : '') + '"><div class="modal-h">' + DAYS[now.getDay()] + (morning.step === 'day' ? ' briefing' : '') + '</div>';
    h += morning.step === 'day' ? morningDayHTML(now)
       : morning.step === 'when' ? whenHTML(now, morning.picks, 'm')
       : morningRocksHTML(now);
    h += '<div class="modal-actions">';
    if (morning.step === 'day'){
      const set = (rocksOn(dayKey(now)) || []).length, mine = !set && briefRocks(now).length;
      h += set ? '<span style="flex:1"></span><button class="go" data-mclose>Done</button>'
        : '<button class="ghost" data-mnone>No rocks</button><span style="flex:1"></span>' + (mine
          ? '<button class="ghost" data-mnext>Pick my own</button><button class="go" data-bruse>Use ' + (mine === 1 ? 'that' : 'those') + '</button>'
          : '<button class="go" data-mnext>Pick my rocks</button>');
    } else if (morning.step === 'when'){
      h += '<button class="ghost" data-mback>Back</button><span style="flex:1"></span>' +
        '<button class="go" data-mdone>That is the day set</button>';
    } else {
      // Picking rocks and saying when they happen are two questions, so the
      // button only promises the next one when there is something to place.
      h += '<button class="ghost" data-mback>Back</button><span style="flex:1"></span>' +
        (morning.picks.length
          ? '<button class="go" data-mwhen>Next, when?</button>'
          : '<button class="go" data-mdone>Skip the rocks</button>');
    }
    return h + '</div></div>';
  }

  function morningFinish(now){
    const dk = dayKey(now);
    markUndo('Morning check-in');
    const list = (morning.picks || []).map(r => ({
      id: 'rk_' + uid8(), text: r.text, why: r.why || '', kind: r.kind, ref: r.ref || '',
      block: r.block || '', anytime: !!r.anytime, doneAt: null,
      // How many mornings this has been asked for. Carried through so the
      // next one can say so, and so it keeps counting rather than resetting.
      runs: r.runs || 1
    }));
    list.forEach(r => applyRockHome(r, dk));
    rocksAll()[dk] = list;
    announce(list.length ? list.length + (list.length === 1 ? ' rock set for today' : ' rocks set for today') : 'Morning checked in');
    morning = null;
    clearDraft('rk_own');
    save(); render();
  }

  /* The rocks themselves, at the top of the day, all day. */
  /* The jar itself, because the whole idea is a jar and it was sitting there
     unused. Stones fill from the bottom as they are ticked, one slot per rock
     you actually set, so two rocks is a two stone jar rather than a jar that
     looks a third empty all day.

     Ellipses at slight angles rather than hand drawn paths: they read as
     stones, and they render the same everywhere. */
  function jarHTML(total, done, cheer, landed){
    const STONES = [
      { cx:22,   cy:47,   rx:12, ry:7.5, rot:-6 },
      { cx:20.5, cy:35.5, rx:10, ry:6.5, rot:9 },
      { cx:23,   cy:25.5, rx:8,  ry:5.5, rot:-11 }
    ].slice(0, Math.max(1, Math.min(3, total)));
    const stones = STONES.map((s, i) =>
      '<ellipse class="jst' + (i < done ? ' on' : '') + (i === landed ? ' landed' : '') + '" cx="' + s.cx + '" cy="' + s.cy +
      '" rx="' + s.rx + '" ry="' + s.ry + '" transform="rotate(' + s.rot + ' ' + s.cx + ' ' + s.cy + ')"/>').join('');
    // Sized to how many rocks there are. A full height jar holding one stone
    // is mostly empty glass, and it doubles the height of a box with one row
    // in it.
    const W = [46, 56, 64][STONES.length - 1], H = [63, 77, 88][STONES.length - 1];
    const full = total > 0 && done >= total;
    return '<svg class="jar'+(full ? ' full' : '')+(cheer ? ' cheer' : '')+'" ' +
      'viewBox="0 0 44 60" width="'+W+'" height="'+H+'" aria-hidden="true">' +
      '<path class="jrim" d="M13.5 4 h17 a2 2 0 0 1 2 2 v3.5 h-21 V6 a2 2 0 0 1 2 -2 z"/>' +
      '<path class="jbody" d="M9 14 q0 -4 4.5 -4.5 h17 Q35 10 35 14 v35 q0 6.5 -6.5 6.5 h-13 Q9 55.5 9 49 z"/>' +
      stones +
      '</svg>';
  }

  // { i } while a rock is being reworded, { i: -1 } while one is being added.
  let rockEdit = null;
  const ROCKS_MAX = 3;

  function rockEditHTML(dk, list){
    const adding = rockEdit.i < 0;
    const r = adding ? null : list[rockEdit.i];
    if (!adding && !r) return '';
    return '<div class="rk-edit">' +
      '<input id="rk_edit" type="text" maxlength="120" autocomplete="off" ' +
      'placeholder="' + (adding ? 'What else would make today good?' : 'The rock') + '" ' +
      'value="' + esc(adding ? '' : r.text) + '">' +
      '<button class="go" data-rocksave="' + esc(dk) + '">' + (adding ? 'Add it' : 'Save') + '</button>' +
      '<button class="linkish" data-rockcancel>Cancel</button>' +
      (adding ? '' : '<button class="linkish danger" data-rockgone="' + esc(dk) + '|' + rockEdit.i + '">Remove</button>') +
      '</div>';
  }

  function rocksHTML(now){
    const dk = dayKey(now);
    const list = rocksOn(dk);
    if (!list || !list.length) return '';

    const kept = list.filter(r => rockDone(r, now)).length;
    let h = '<div class="rocks"><div class="rk-main"><div class="rk-h">Today’s rocks' +
      '<button class="pomo-q" data-why="rocks" aria-label="Why three rocks" title="Why three rocks">?</button>' +
      '</div>';
    list.forEach((r, i) => {
      const done = rockDone(r, now);
      const where = rockWhere(now, r);
      h += '<div class="rkrow' + (done ? ' done' : '') + (justDone === r.id ? ' just' : '') + '">' +
        '<button class="rk-tick" data-rocktick="' + dk + '|' + i + '" aria-label="Tick off ' + esc(r.text) + '">' +
          (done ? TICK : (i + 1)) + '</button>' +
        '<button class="rk-t" data-rockedit="' + i + '" aria-label="Change ' + esc(r.text) + '">' +
        '<b>' + esc(r.text) + '</b>' +
        (where ? '<em>' + esc(where) + '</em>' : (r.why ? '<em>' + esc(r.why) + '</em>' : '')) +
        '</button></div>';
    });
    /* Rocks with no time on them. Only the ones still open: something already
       ticked off plainly found a moment, and asking when it is happening is a
       silly question to put to a job that is done. */
    const loose = list.filter(r => rockHomeless(r) && !rockDone(r, now)).length;
    if (loose && !rockEdit){
      h += '<button class="rk-place" data-rockplace>' +
        '<span>' + (loose === 1 ? 'One rock has no time yet' : loose + ' rocks have no time yet') + '</span>' +
        '<em>Place ' + (loose === 1 ? 'it' : 'them') + '</em></button>';
    }
    // The one moment in the day that has actually earned a sentence.
    if (kept && kept === list.length){
      h += '<div class="rk-all">' + (list.length === 1 ? 'That was the one thing.'
        : list.length === 2 ? 'Both of them.' : 'All three.') + ' Today counted.</div>';
    }
    if (rockEdit) h += rockEditHTML(dk, list);
    else if (list.length < ROCKS_MAX)
      h += '<button class="rk-add" data-rocknew>+ Add a rock</button>';
    // The newest stone is the last one filled, and it is only animated when
    // the rock that just went down is one of today's.
    const landed = (justDone && list.some(r => r.id === justDone)) ? kept - 1 : -1;
    return h + '</div>' + jarHTML(list.length, kept, rockCheer === dk, landed) + '</div>';
  }

  // What was set yesterday and not finished. Yesterday is read as yesterday
  // was, so a rock ticked off then stays ticked off.
  function morningPromptHTML(now){
    if (evening(now)) return '';               // by then it is the wrap-up's turn
    const set = rocksOn(dayKey(now));
    // Answered with nothing. Still an answer, so it does not nag, but it has
    // to leave a door open or the day is simply over for rocks.
    const saidNone = !!set && !set.length;
    const left = rocksCarried(now);
    // Whether to ask her to set today's. Before her morning hour, no.
    const asking = saidNone || morningDue(now);
    // Nothing to ask and nothing left open is the one case with nothing to
    // say, and then it says nothing.
    if (!asking && !left.length) return '';
    // The card is .sp-row. Anything hung outside one floats loose on the
    // page looking like it belongs to whatever is underneath it.
    let h = '<div class="sitprompt"><div class="sp-row sp-rocks' +
      (saidNone || !asking ? ' quiet' : '') + '">' +
      (!asking
        // Before her morning hour, with something still open. No prompt to
        // set today's, because that is what the hour is for, but the door is
        // open in case she is up early and wants it.
        ? '<span>Not quite your morning yet.</span>' +
          '<button class="ghost" data-mopen>Set the day anyway</button>'
        : saidNone
        ? '<span>No rocks today.</span><button class="ghost" data-mopen>Set some after all</button>'
        : '<span>Your briefing is ready. Five minutes, and the day stops deciding for you.</span>' +
          '<button class="go" data-mopen>Read it</button>');
    if (left.length){
      // Said plainly, because the first question when today looks empty is
      // whether yesterday is still there.
      const when = daysBetween(left[0].from, dayKey(now)) === 1
        ? 'Yesterday'
        : 'On ' + DAYS[parseDay(left[0].from).getDay()];
      // The run is the part worth saying out loud. A thing set four mornings
      // running is not a rock any more, it is a decision being avoided, and
      // nobody needs Athena to add the adjective.
      const runs = Math.max.apply(null, left.map(r => r.runs || 1));
      h += '<div class="sp-carry"><span>' + when + ' you set ' +
        (left.length === 1 ? 'one that is still open' : left.length + ' that are still open') + ': ' +
        esc(left.map(r => r.text).join(', ')) +
        (runs >= 4 ? '. That is ' + runs + ' mornings running.' : '') + '</span>' +
        '<button class="ghost" data-mcarry>Carry ' + (left.length === 1 ? 'it' : 'them') + ' over</button></div>';
    }
    return h + '</div></div>';
  }

  /* ---------- parked thoughts ---------- */
  /* ---- turning a parked thought into a task, with a guess ----
     "Ring the insurer about the excess" is a Life admin job, about ten
     minutes, and not urgent. Athena can work all of that out from the
     sentence, and used to file it under whichever category happened to be
     first and leave the rest blank.

     So it guesses, and then shows you the guess. The thought stays in the
     park until you save, so cancelling loses nothing, and a failed guess is
     not an error: you get the editor with the plain title, which is exactly
     what you used to get anyway. */
  // A thought typed in a hurry is a thought with a typo in it. Tapping the
  // words swaps them for a box, which is less machinery than an editor for
  // something that is one line of text and nothing else.
  let parkEdit = null;
  let parkBusy = null;
  async function parkToTask(i, dk, kind){
    const item = (S.parked || [])[i];
    if (!item) return;
    const appt = kind === 'appt';
    parkOpen = null;
    const tk = {
      id: 'tk_' + uid8(), title: item.t.slice(0, 140), note: '',
      cat: (S.categories[0] || {}).id, priority: 'normal',
      due: null, dateType: 'by', mins: null, repeat: null, at: null,
      createdAt: new Date().toISOString(), doneAt: null
    };
    let guessed = false;
    if (cloud && session){
      parkBusy = i; render();
      try {
        const out = await coachCall({ ask: item.t });
        // "Dentist Tuesday 2pm" comes back as an event, because that is what
        // a thing with a time is. Athena's appointments are tasks that carry
        // one, so the event is read for its time and its day and poured into
        // the same shape.
        const ev = (out.events || [])[0];
        if (appt && ev && /^\d{2}:\d{2}$/.test(String(ev.start || ''))){
          const ci = matchCatInfo(ev.category);
          if (!ci.guessed) tk.cat = ci.id;
          tk.at = ev.start;
          tk.dateType = 'on';
          tk.due = /^\d{4}-\d{2}-\d{2}$/.test(String(ev.date || '')) ? ev.date : dk;
          const len = /^\d{2}:\d{2}$/.test(String(ev.end || '')) ? mins(ev.end) - mins(ev.start) : 0;
          tk.mins = (len > 0 && len <= 600) ? len : 30;
          if (ev.note) tk.note = String(ev.note).slice(0, 200);
          guessed = true;
        }
        const spec = (out.tasks || [])[0];
        if (spec && !guessed){
          // The category is the one guess worth refusing. Athena answering
          // "Admin" to someone whose category is "Life admin" used to file it
          // silently under the first one in the list.
          const ci = matchCatInfo(spec.category);
          if (!ci.guessed) tk.cat = ci.id;
          if (['high','normal','low'].indexOf(spec.priority) >= 0) tk.priority = spec.priority;
          if (/^\d{4}-\d{2}-\d{2}$/.test(String(spec.due || ''))) tk.due = spec.due;
          if (spec.dateType === 'on') tk.dateType = 'on';
          if (+spec.minutes > 0) tk.mins = Math.min(600, Math.round(+spec.minutes));
          if (spec.note) tk.note = String(spec.note).slice(0, 200);
          tk.repeat = repeatFrom(spec.repeat, specDays(spec), specMonthday(spec), tk.due || '') || tk.repeat;
          tk.at = normaliseAt(typeof spec.at === 'string' ? spec.at : '', tk);
          guessed = true;
        }
      } catch(_){ /* a guess that cannot be made is not worth an error screen */ }
      parkBusy = null;
    }
    // An appointment without a time is not an appointment. Whatever was or
    // was not worked out, it leaves here with a day and an hour on it, and
    // the next round hour is as good a guess as any when nothing was said.
    if (appt){
      tk.dateType = 'on';
      if (!tk.due) tk.due = dk;
      if (!tk.at){ const n = clock(); tk.at = pad(Math.min(23, n.getHours() + 1)) + ':00'; }
      if (!tk.mins) tk.mins = 30;
      tk.at = normaliseAt(tk.at, tk);
    }
    S.tasks = (S.tasks || []).concat([tk]);
    save();
    openTaskEditor(tk.id);
    if (taskEdit){ taskEdit.fromPark = i; taskEdit.guessed = guessed; taskEdit.appt = appt; render(); }
  }

  /* ==========================================================================
     Sections

     Everything in Athena already carries a category, and until now nothing
     anywhere was ever filtered by one: all the habits together, all the tasks
     together, all the goals together. So there was no way to ask what is going
     on in one part of a life, which is how a part of a life goes quiet without
     anyone noticing.

     Two columns. The left is for doing and every row on it is tappable. The
     right is for seeing and nothing on it is. That split is the whole design:
     a screen that only showed the numbers would be very good at explaining why
     nothing is getting done and no use at all in getting it done.
     ========================================================================== */
  let areaCat = null;
  /* The cadence sticks between adds, the way the full form's does. Setting up
     a section is usually three or four recurring things in a row, and that
     should be three or four names rather than three or four trips through the
     same dropdown. */
  let areaRep = 'once';

  /* A commitment is anything done on a cadence, and Athena stores two kinds:
     habits, and tasks that repeat. They are the same idea to a person, so they
     are one list here. Splitting them on screen would only be showing her how
     they happen to be filed.

     per is the unit a run is counted in, which is not the same as the stated
     frequency: a weekly task that names its days is three separate jobs a week,
     ticked per day, so its run counts in days. */
  function areaCommitments(cid, sid){
    const out = [];
    habitList().filter(d => d.c === cid && inSub({ cat: d.c, sub: d.sub }, sid)).forEach(d => out.push({
      key: d.id, sub: d.sub, label: d.l, target: d.target, kind: d.goal ? 'goal' : 'habit',
      per: d.w ? 'week' : 'day', days: null,
      note: d.goal ? 'a step of a goal' : (d.w ? 'Weekly' : 'Every day')
    }));
    (S.tasks || []).filter(tk => tk.cat === cid && tk.repeat && inSub(tk, sid)).forEach(tk => {
      const days = repDays(tk);
      out.push({
        tk: tk.id, sub: tk.sub, nap: tk.snooze ? [tk.napFrom || '', tk.snooze] : null,
        key: 't:' + tk.id, label: tk.title, target: 0, kind: 'task', days: days,
        per: days ? 'day' : (tk.repeat.freq === 'monthly' ? 'month'
             : isFortnightly(tk.repeat) ? 'fortnight'
             : tk.repeat.freq === 'weekly' ? 'week' : 'day'),
        every2: isFortnightly(tk.repeat),
        anchor: tk.repeat.anchor || weekKey(tk.createdAt ? new Date(tk.createdAt) : clock()),
        note: repeatLabel(tk.repeat)
      });
    });
    return out;
  }

  // Which bucket a date falls in, for this commitment.
  const commitKeyOn = (c, d) =>
    (c.per === 'week' || c.per === 'fortnight') ? weekKey(d) : c.per === 'month' ? monKey(d) : dayKey(d);
  /* Only days it was actually asked for. A gym habit on Monday, Wednesday and
     Friday has not missed anything on a Tuesday, and counting Tuesday against
     it turns a kept promise into a 3 out of 7. */
  // Put away for this one. A week or a month counts as slept through only if
  // the snooze was still on when it ended, because until then there was time.
  function commitNapped(c, d){
    if (!c.nap) return false;
    let e = new Date(d);
    if (c.per === 'week' || c.per === 'fortnight'){ e = parseDay(weekKey(d)); e.setDate(e.getDate() + 6); }
    else if (c.per === 'month') e = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    const k = dayKey(e);
    return k >= c.nap[0] && k < c.nap[1];
  }
  const commitDue = (c, d) => !commitNapped(c, d) && (!c.days || c.days.indexOf(d.getDay()) >= 0) &&
    (!c.every2 || fortWeekOn(c.anchor, d));
  const commitOn = (c, d) => isDone(c.key, commitKeyOn(c, d), c.target);

  /* The history of one commitment: a cell per period, the run it is on, the
     best it has managed, and the two halves of the window compared so a thing
     that has quietly stopped can say so.

     A period still open does not break a run. Not having posted yet at nine in
     the morning is not a failure, and a screen that says it is will be wrong
     every morning. */
  function commitStats(c, now){
    const n = c.per === 'day' ? 28 : c.per === 'month' ? 6 : 12;
    const from = new Date(now);
    if (c.per === 'fortnight' && !fortWeekOn(c.anchor, from)) from.setDate(from.getDate() - 7);
    const cells = [];
    for (let i = n - 1; i >= 0; i--){
      const d = new Date(from);
      if (c.per === 'day') d.setDate(from.getDate() - i);
      else if (c.per === 'week') d.setDate(from.getDate() - i * 7);
      else if (c.per === 'fortnight') d.setDate(from.getDate() - i * 14);
      else d.setMonth(from.getMonth() - i);
      const due = c.per === 'day' ? commitDue(c, d) : !commitNapped(c, d) || commitOn(c, d);
      cells.push({ due: due, on: due && commitOn(c, d), now: i === 0 });
    }
    const live = cells.filter(x => x.due);
    let run = 0, i = live.length - 1;
    if (i >= 0 && !live[i].on) i--;
    for (; i >= 0 && live[i].on; i--) run++;
    let best = 0, cur = 0;
    live.forEach(x => { if (x.on){ cur++; if (cur > best) best = cur; } else cur = 0; });
    const half = Math.floor(live.length / 2);
    const recent = live.slice(live.length - half), early = live.slice(0, half);
    return {
      cells: cells, of: live.length, hit: live.filter(x => x.on).length,
      run: run, best: best,
      rHit: recent.filter(x => x.on).length, rOf: recent.length,
      eHit: early.filter(x => x.on).length, eOf: early.length
    };
  }

  // Open one-off tasks in a section. Repeating ones are commitments, above.
  function areaTasks(cid, now, sid){
    return (S.tasks || [])
      .filter(tk => tk.cat === cid && !tk.repeat && !taskDone(tk, now) && !asleep(tk, now) && inSub(tk, sid))
      .sort(taskSorter(now))
      .map(tk => {
        const lab = tk.due ? dueLabel(tk.due, now, tk.dateType) : null;
        return { tk: tk, lab: lab, late: !!(lab && lab.late), soon: !!(lab && lab.soon) };
      });
  }

  // Hours actually blocked out for a section, a day at a time.
  function areaHours(cid, now){
    const out = [];
    for (let i = 6; i >= 0; i--){
      const d = new Date(now); d.setDate(now.getDate() - i);
      let m = 0;
      blocksForDate(d).forEach(b => {
        if (b.c === cid && !b.allDay && !b.step && !b.task) m += mins(b.e) - mins(b.s);
      });
      out.push({ d: d, m: m });
    }
    return out;
  }

  // One-off tasks closed, by week. Repeating ones are left out on purpose:
  // they would swamp the count and they already have a strip of their own.
  function areaClosed(cid, now, sid){
    const out = [];
    for (let i = 7; i >= 0; i--){
      const d = new Date(now); d.setDate(now.getDate() - i * 7);
      const wk = weekKey(d);
      out.push({ wk: wk, n: (S.tasks || []).filter(tk =>
        tk.cat === cid && !tk.repeat && tk.doneAt && inSub(tk, sid) && weekKey(parseDay(tk.doneAt)) === wk).length });
    }
    return out;
  }

  // The line on a section card. What needs her first, then how today is going.
  function areaPulse(cid, now){
    const tasks = areaTasks(cid, now);
    const due = tasks.filter(x => x.late || x.soon).length;
    const today = areaCommitments(cid).filter(c => c.per === 'day' && commitDue(c, now));
    const kept = today.filter(c => commitOn(c, now)).length;
    const bits = [];
    if (due) bits.push(due + (due === 1 ? ' needs you' : ' need you'));
    if (today.length) bits.push(kept + ' of ' + today.length + ' today');
    if (!bits.length) bits.push(tasks.length ? tasks.length + ' open' : 'clear');
    return bits.join(' \u00b7 ');
  }

  function areaStripHTML(c, cid, now){
    const st = commitStats(c, now);
    const col = catColor(cid);
    const unit = c.per === 'day' ? 'days' : c.per === 'week' ? 'weeks' : c.per === 'fortnight' ? 'fortnights' : 'months';
    const one = c.per === 'day' ? 'day' : c.per === 'week' ? 'week' : c.per === 'fortnight' ? 'fortnight' : 'month';
    const cells = st.cells.map(x =>
      '<i class="' + (x.due ? (x.on ? 'on' : '') : 'na') + (x.now ? ' td' : '') + '"' +
      (x.on ? ' style="background:' + col + ';border-color:' + col + '"' : '') + '></i>').join('');
    return '<div class="ar-strip' + (c.per === 'day' ? '' : ' wide') + '">' +
      '<div class="ar-sl"><b>' + esc(c.label) + '</b><small>' +
        st.hit + ' of ' + st.of + ' ' + unit +
        (st.run > 1 ? ' \u00b7 <em>' + st.run + ' ' + one + ' run</em>' : '') +
        (st.best > st.run && st.best > 1 ? ' \u00b7 best ' + st.best : '') +
      '</small></div><div class="ar-cells">' + cells + '</div></div>';
  }

  /* The one thing on the right that is allowed to have an opinion. Compares
     the recent half of a commitment's window against the half before it, and
     only speaks when something has genuinely fallen off rather than merely
     being imperfect. */
  function areaSlipHTML(com, now){
    const slips = com.map(c => ({ c: c, s: commitStats(c, now) }))
      .filter(x => x.s.eOf >= 3 && x.s.eHit > 0 &&
        (x.s.rHit / x.s.rOf) < (x.s.eHit / x.s.eOf) - 0.25)
      .sort((p, q) => (p.s.rHit / p.s.rOf - p.s.eHit / p.s.eOf) -
                      (q.s.rHit / q.s.rOf - q.s.eHit / q.s.eOf));
    if (!slips.length) return '';
    const x = slips[0];
    const unit = x.c.per === 'day' ? 'days' : x.c.per === 'week' ? 'weeks' : x.c.per === 'fortnight' ? 'fortnights' : 'months';
    return '<div class="ar-slip"><b>' + esc(x.c.label) + '</b> has slipped. ' +
      x.s.rHit + ' of the last ' + x.s.rOf + ' ' + unit + ', where it was ' +
      x.s.eHit + ' of ' + x.s.eOf + ' before that.</div>';
  }

  function areaChartsHTML(cid, now, sid){
    let h = '';
    // Blocks belong to the whole area, so a part of it has no hours of its own.
    const days = sid ? [] : areaHours(cid, now);
    const total = days.reduce((t, x) => t + x.m, 0);
    if (total){
      const max = Math.max.apply(null, days.map(x => x.m));
      h += '<div class="ar-chart"><div class="ar-sl"><b>Hours blocked out</b>' +
        '<small>' + dur(total) + ' over seven days</small></div><div class="ar-bars">' +
        days.map(x => '<i class="' + (x.m ? '' : 'nil') + '" style="height:' +
          (x.m ? Math.max(8, Math.round(x.m / max * 100)) : 4) + '%"' +
          ' title="' + SD[x.d.getDay()] + ', ' + (x.m ? dur(x.m) : 'nothing') + '"></i>').join('') +
        '</div><div class="ar-xl">' + days.map(x => '<span>' + SD[x.d.getDay()].charAt(0) + '</span>').join('') +
        '</div></div>';
    }
    const wks = areaClosed(cid, now, sid);
    const closed = wks.reduce((t, x) => t + x.n, 0);
    if (closed){
      const max = Math.max.apply(null, wks.map(x => x.n));
      const nowW = wks[wks.length - 1].n, lastW = wks.length > 1 ? wks[wks.length - 2].n : 0;
      h += '<div class="ar-chart"><div class="ar-sl"><b>Closed per week</b>' +
        '<small>' + nowW + ' this week, ' + lastW + ' last</small></div><div class="ar-bars">' +
        wks.map(x => '<i class="' + (x.n ? '' : 'nil') + '" style="height:' +
          (x.n ? Math.max(8, Math.round(x.n / max * 100)) : 4) + '%"' +
          ' title="' + x.n + '"></i>').join('') + '</div></div>';
    }
    return h;
  }

  function areaWeight(cid, now){
    const tasks = areaTasks(cid, now);
    const com = areaCommitments(cid);
    const late = tasks.filter(x => x.late).length;
    const soon = tasks.filter(x => x.soon).length;
    const waiting = com.filter(c => c.per === 'day' && commitDue(c, now) && !commitOn(c, now)).length;
    return late * 100 + soon * 50 + waiting * 10 + tasks.length + com.length;
  }

  /* What has been written down for an area. A note says where it lives in its
     own editor, or is started from here and knows already. */
  const areaNotes = (cid, sid) => notesAll().filter(n => n.area === cid && !n.archived && !noteIsBlank(n) && inSub({ cat: cid, sub: n.sub }, sid))
    .sort((p, q) => (q.pinned ? 1 : 0) - (p.pinned ? 1 : 0) || String(q.updatedAt).localeCompare(String(p.updatedAt)));
  function subLine(cid, sid, now){
    const n = areaTasks(cid, now, sid).length, r = areaCommitments(cid, sid).length, w = areaNotes(cid, sid).length;
    return [n ? n + ' to do' : '', r ? r + ' on repeat' : '', w ? w + (w === 1 ? ' note' : ' notes') : ''].filter(Boolean).join(' \u00b7 ') || 'empty';
  }

  let areaSub = null;        // the part of the area being looked at, or all of it
  let subName = null;        // { cid, id } while one is being named; id '' is a new one
  const subForm = () => '<div class="ar-naming"><input id="ar_subname" type="text" maxlength="' + SUB_MAX + '" autocomplete="off" ' +
      'placeholder="' + (subName.id ? '' : 'Kids, school, recipes') + '" aria-label="Name of the sub area" value="' +
      esc((subsOf(subName.cid).find(s => s.id === subName.id) || {}).label || '') + '">' +
    '<button class="go" data-subsave>' + (subName.id ? 'Rename' : 'Add') + '</button><button class="ghost" data-subcancel>Cancel</button></div>';
  function subsBarHTML(cid, sid, now){
    if (subName && subName.cid === cid) return subForm();
    const subs = subsOf(cid);
    return '<div class="ar-subs" data-cid="' + esc(cid) + '">' + (subs.length ? '<button class="' + (sid ? '' : 'on') + '" data-arsub="" aria-pressed="' + !sid + '">All</button>' : '') +
      subs.map(s => {
        const n = areaTasks(cid, now, s.id).length + areaNotes(cid, s.id).length;
        return '<button class="' + (sid === s.id ? 'on' : '') + '" data-arsub="' + s.id + '" aria-pressed="' + (sid === s.id) + '">' + esc(s.label) + (n ? ' <i>' + n + '</i>' : '') + '</button>';
      }).join('') +
      '<button class="new" data-subname="' + esc(cid) + '|">+ Add a sub area</button></div>' +
      (sid ? '<p class="ar-subedit"><button class="linkish" data-subname="' + esc(cid) + '|' + sid + '">Rename</button> <button class="linkish" data-subdel="' + esc(cid) + '|' + sid + '">Remove</button> ' +
        '<button class="linkish" data-afown="' + esc(cid) + '|' + sid + '">Make it its own area</button></p>'
        : S.categories.length > 1 ? '<p class="ar-subedit"><button class="linkish" data-afmove="' + esc(cid) + '">Put this inside another area</button></p>' : '');
  }
  function subSave(){
    const el = document.getElementById('ar_subname'), name = ((el || {}).value || '').trim().replace(/\s+/g, ' ').slice(0, SUB_MAX);
    if (!subName) return;
    if (!name){ if (el) el.focus(); return; }
    let c = (S.categories || []).find(x => x.id === subName.cid);
    if (!c && subName.cid === '+family'){
      c = famMake();
    }
    if (c){
      const had = (c.subs || (c.subs = [])).find(s => s.id === subName.id), same = c.subs.find(s => s !== had && s.label.toLowerCase() === name.toLowerCase());
      if (had && !same) had.label = name;
      else if (!had){
        const s = same || { id: 'sb_' + uid8(), label: name };
        if (!same) c.subs.push(s);
        if (view === 'areas') areaSub = s.id;
      }
    }
    subName = null; clearDraft('ar_subname'); save(); render();
  }
  function subDrop(cid, sid){
    const c = (S.categories || []).find(x => x.id === cid), s = subsOf(cid).find(x => x.id === sid);
    if (!c || !s) return;
    markUndo(s.label + ' removed. What was in it stays in ' + c.label);
    c.subs = c.subs.filter(x => x.id !== sid);
    [S.tasks, S.habits, S.goals, S.notes].forEach(l => (l || []).forEach(x => { if (x && x.sub === sid) x.sub = null; }));
    if (areaSub === sid) areaSub = null;
    save(); render();
  }
  /* ---- areas as folders ----
     An area can be put inside another, and a sub area taken out again to stand
     on its own. Everything filed under it goes with it, blocks included, and
     carries the sub area's id, which is what makes the way back possible. */
  function refile(cid, to){
    [[S.tasks, 'cat'], [S.habits, 'cat', 'health'], [S.goals, 'cat', 'work'], [S.routines, 'cat'], [S.events, 'cat'], [S.countdowns, 'cat'], [S.notes, 'area']].forEach(l =>
      (l[0] || []).forEach(x => {
        if (!x) return;
        Object.keys(x.ex || {}).forEach(k => {
          const o = x.ex[k], go = o && o.cat === cid && to(o.sub || null);
          if (go){ o.cat = go[0]; o.sub = go[1]; }
        });
        if ((x[l[1]] || l[2]) !== cid) return;
        const go = to(x.sub || null);
        if (go){ x[l[1]] = go[0]; x.sub = go[1]; }
      }));
  }
  // A part by that name already there is the same part, not a second one.
  function subInto(c, label, id){
    const l = c.subs || (c.subs = []), had = l.find(s => s.label.trim().toLowerCase() === label.trim().toLowerCase());
    if (had) return had.id;
    const s = { id: id || 'sb_' + uid8(), label: label.trim().slice(0, SUB_MAX) };
    l.push(s); return s.id;
  }
  const areaById = id => (S.categories || []).find(c => c.id === id) || null;
  function areaInto(cid, to){
    const c = areaById(cid), d = areaById(to) || (to === '+family' ? famMake() : null);
    if (!c || !d || c === d) return null;
    const main = subInto(d, c.label), map = {};
    (c.subs || []).forEach(s => { map[s.id] = subInto(d, s.label, s.id); });
    refile(cid, sid => [d.id, map[sid] || main]);
    S.categories = S.categories.filter(x => x !== c);
    delete coach().tracks[cid];
    const was = 'area:' + cid, now = 'area:' + d.id, m = S.profile && S.profile.menu, h = S.profile && S.profile.home;
    if (m) ['order', 'off'].forEach(k => { if (m[k]) m[k] = m[k].filter(x => x !== was); });
    // A block of it on Home becomes a block of where it went, unless that is there.
    if (h) ['big', 'small'].forEach(k => {
      if (!Array.isArray(h[k])) return;
      const there = h[k].some(x => x && x[0] === now);
      h[k] = h[k].filter(x => !(there && x && x[0] === was)).map(x => x && x[0] === was ? [now].concat(x.slice(1)) : x);
    });
    return [d.id, main];
  }
  function subTo(cid, sid, to){
    const c = areaById(cid), s = subsOf(cid).find(x => x.id === sid);
    if (!c || !s || cid === to) return null;
    let d = areaById(to), nid = null;
    if (to === '+family' && !d) d = famMake();
    if (to === '+own'){ d = { id: 'c_' + uid8(), label: s.label, color: freshColor() }; S.categories.push(d); }
    else if (d) nid = subInto(d, s.label, s.id);
    if (!d) return null;
    refile(cid, x => x === sid ? [d.id, nid] : null);
    c.subs = c.subs.filter(x => x !== s);
    return [d.id, nid];
  }
  function famMake(){
    const c = { id: 'c_' + uid8(), label: famName(), color: freshColor() };
    S.categories.push(c); return c;
  }

  /* The question first, because undo is only there for a few seconds and this
     moves a whole part of somebody's life at once. to is '' while they are
     still choosing where. */
  let areaMove = null;       // { cid, to }
  const areaName = id => id === '+family' ? famName() : (areaById(id) || {}).label || '';
  function areaMoveHTML(){
    const c = areaById(areaMove.cid);
    if (!c) return '';
    const head = t => '<div class="modal-back" data-afclose></div><div class="modal af-modal"><div class="modal-h">' + t + '</div>';
    if (!areaMove.to)
      return head('Put ' + esc(c.label) + ' inside') + '<div class="af-list">' + S.categories.filter(x => x !== c).map(x =>
        '<button data-afto="' + esc(x.id) + '"><i class="hs-mark" style="--ac:' + catColor(x.id) + '">' + esc((x.label || '?').trim().charAt(0).toUpperCase()) + '</i>' + esc(x.label) + '</button>').join('') +
        '</div><div class="modal-actions"><span style="flex:1"></span><button class="ghost" data-afclose>Cancel</button></div></div>';
    const n = (l, k) => (l || []).filter(x => x && x[k] === c.id && !x.doneAt && !x.archived).length, d = areaName(areaMove.to);
    const has = [[n(S.tasks, 'cat'), 'task'], [n(S.habits, 'cat'), 'habit'], [n(S.goals, 'cat'), 'goal'], [n(S.notes, 'area'), 'note'], [n(S.events, 'cat'), 'calendar block'], [n(S.routines, 'cat'), 'routine'], [n(S.countdowns, 'cat'), 'countdown']]
      .filter(x => x[0]).map(x => x[0] + ' ' + x[1] + (x[0] === 1 ? '' : 's'));
    return head('Put ' + esc(c.label) + ' inside ' + esc(d) + '?') +
      '<p class="af-say">' + (has.length ? 'Everything in it comes too: ' + has.join(', ') + '.' : 'There is nothing in it yet.') +
        ((c.subs || []).length ? ' Its own sub areas (' + c.subs.map(s => esc(s.label)).join(', ') + ') will sit beside it in ' + esc(d) + '.' : '') + '</p>' +
      '<p class="setnote">It leaves the menu as a heading of its own and takes on the colour of ' + esc(d) + '. ' +
        (n(S.events, 'cat') ? 'Its calendar blocks keep offering only its own tasks. ' : '') + 'You can take it back out whenever you like.</p>' +
      '<div class="modal-actions"><span style="flex:1"></span><button class="ghost" data-afclose>Cancel</button><button class="go" data-afgo>Move it in</button></div></div>';
  }
  function areaMoveGo(){
    const m = areaMove, c = m && areaById(m.cid), said = c && c.label + ' is now inside ' + areaName(m.to);
    areaMove = null;
    if (!c){ render(); return; }
    markUndo(said); undoState.back = 'areas:' + m.cid;
    const at = areaInto(m.cid, m.to);
    save(); if (at) goRoom('areas:' + at.join('|')); else render();
  }
  function subMoveGo(cid, sid, to){
    const s = subsOf(cid).find(x => x.id === sid); if (!s) return;
    markUndo(to === '+own' ? s.label + ' is an area of its own' : s.label + ' is now inside ' + areaName(to));
    undoState.back = 'areas:' + cid + '|' + sid;
    const at = subTo(cid, sid, to);
    save(); if (at) goRoom('areas:' + at[0] + (at[1] ? '|' + at[1] : '')); else render();
  }

  /* Picking one up. A mouse just drags. A finger holds first, because a finger
     that moves straight away is scrolling, or sliding the menu shut. */
  let af = null;             // { cid, sid, label, x, y, pid, on, over, t, ghost }
  function afSource(t){
    const e = t && t.closest && t.closest('#ath-house [data-room^="area"], .ar-card[data-area], .ar-subs [data-arsub], .fm-tile[data-room]');
    if (!e) return null;
    const p = e.dataset.area ? [e.dataset.area] : e.dataset.arsub !== undefined ? [e.parentNode.dataset.cid, e.dataset.arsub]
      : e.dataset.room.indexOf(':') > 0 ? e.dataset.room.slice(e.dataset.room.indexOf(':') + 1).split('|') : [];
    const c = areaById(p[0]); if (!c || (e.dataset.arsub !== undefined && !p[1])) return null;
    const s = p[1] ? subsOf(c.id).find(x => x.id === p[1]) : null;
    return p[1] && !s ? null : { cid: c.id, sid: s ? s.id : '', label: s ? s.label : c.label };
  }
  function afTarget(x, y){
    const t = document.elementFromPoint(x, y); if (!t || !t.closest) return null;
    if (t.closest('#ath-drop')) return af.sid ? { to: '+own', el: t.closest('#ath-drop') } : null;
    const e = t.closest('#ath-house [data-room^="area:"], #ath-house [data-room="family"], .ar-card[data-area], .fm-subs'); if (!e) return null;
    const fa = famArea(), to = e.dataset.area || ((e.dataset.room || '').indexOf('area:') === 0 ? e.dataset.room.slice(5) : fa ? fa.id : '+family');
    return to === af.cid ? null : { to: to, el: e };
  }
  function afStart(){
    af.on = true; tugging = null;
    const g = document.createElement('div'); g.className = 'af-ghost'; g.textContent = af.label; shell.appendChild(g); af.ghost = g;
    if (af.sid){
      const d = document.createElement('div'); d.id = 'ath-drop'; d.textContent = 'Drop here to make it an area of its own'; shell.appendChild(d);
    }
    shell.classList.add('af-on');
    if (af.touch) buzz(12);
    afMove(af.x, af.y);
  }
  function afMove(x, y){
    af.x = x; af.y = y;
    af.ghost.style.transform = 'translate(' + (x + 12) + 'px,' + (y - (af.touch ? 62 : 14)) + 'px)';
    const hit = afTarget(x, y), old = shell.querySelector('.af-over');
    if (old && (!hit || old !== hit.el)) old.classList.remove('af-over');
    if (hit) hit.el.classList.add('af-over');
    af.over = hit ? hit.to : '';
    // A menu longer than the screen comes along.
    const h = houseEl();
    if (h && !h.hidden && h.scrollHeight > h.clientHeight + 4){
      const r = h.getBoundingClientRect();
      if (x < r.right) h.scrollTop += y < r.top + 50 ? -9 : y > r.bottom - 50 ? 9 : 0;
    }
  }
  function afEnd(drop){
    const d = af; af = null; if (!d) return;
    clearTimeout(d.t);
    if (!d.on) return;
    swallowNextClick();
    if (d.ghost) d.ghost.remove();
    const z = document.getElementById('ath-drop'); if (z) z.remove();
    shell.classList.remove('af-on');
    const o = shell.querySelector('.af-over'); if (o) o.classList.remove('af-over');
    if (!drop || !d.over) return;
    if (moreOpen){ moreOpen = false; houseSlide(0); }
    if (d.sid) subMoveGo(d.cid, d.sid, d.over);
    else { areaMove = { cid: d.cid, to: d.over }; render(); }
  }
  function afListen(){
    shell.addEventListener('pointerdown', e => {
      if (e.button || af || homeEdit) return;
      const s = afSource(e.target); if (!s) return;
      af = Object.assign(s, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, pid: e.pointerId, touch: e.pointerType === 'touch', on: false });
      if (af.touch) af.t = setTimeout(() => { if (af && !af.on) afStart(); }, 420);
    });
    shell.addEventListener('pointermove', e => {
      if (!af || e.pointerId !== af.pid) return;
      if (!af.on){
        const far = Math.hypot(e.clientX - af.x0, e.clientY - af.y0);
        if (af.touch){ if (far > 9) afEnd(false); return; }
        if (far < 7) return;
        afStart();
      }
      e.preventDefault(); afMove(e.clientX, e.clientY);
    });
    shell.addEventListener('pointerup', e => { if (af && e.pointerId === af.pid) afEnd(true); });
    shell.addEventListener('pointercancel', e => { if (af && e.pointerId === af.pid) afEnd(false); });
    // Once it is picked up the page must not scroll out from under it.
    shell.addEventListener('touchmove', e => { if (af && af.on && e.cancelable) e.preventDefault(); }, { passive: false });
    shell.addEventListener('contextmenu', e => { if (af && af.touch) e.preventDefault(); });
    shell.addEventListener('keydown', e => { if (e.key === 'Escape' && af && af.on){ e.stopPropagation(); afEnd(false); } }, true);
  }
  // The area that is the family, if there is one, so its parts can be reached
  // from the family room as well.
  function famArea(){
    const p = s => String(s || '').trim().toLowerCase(), all = S.categories || [];
    return all.find(c => p(c.label) === p(famName())) || all.find(c => p(c.label) === 'family') || null;
  }
  function famSubsHTML(now){
    const c = famArea(), cid = c ? c.id : '+family';
    return '<section class="fm-subs">' + hmHead('Inside', esc(famName())) +
      (subName && subName.cid === cid ? subForm() : '<div class="fm-tiles">' + subsOf(cid).map((s, i) =>
        '<button class="fm-tile t' + (i % 4) + '" data-room="areas:' + esc(cid) + '|' + s.id + '"><b>' + esc(s.label) + '</b><small>' + esc(subLine(cid, s.id, now)) + '</small></button>').join('') +
        '<button class="fm-tile add" data-subname="' + esc(cid) + '|"><b>+ Add a sub area</b><small>' + (subsOf(cid).length ? 'tasks and notes together' : 'like kids, school or recipes') + '</small></button></div>') + '</section>';
  }

  function areasView(now){
    const cats = S.categories || [];
    if (!cats.length) return '<p class="ai-intro">No areas yet. Add one in settings.</p>';
    const cid = cats.some(c => c.id === areaCat) ? areaCat
      : cats.slice().sort((x, y) => areaWeight(y.id, now) - areaWeight(x.id, now))[0].id;

    // Under its own heading it is that area's page, not a chooser.
    let h = soloArea() ? '' : '<div class="ar-cards">' + cats.map(c =>
      '<button class="ar-card' + (c.id === cid ? ' on' : '') + '" data-area="' + esc(c.id) + '"' +
      ' style="--ac:' + catColor(c.id) + '">' +
      '<span class="ar-mark">' + esc(String(c.label || '?').trim().charAt(0).toUpperCase()) + '</span>' +
      '<span class="ar-cn">' + esc(c.label) + '</span>' +
      '<span class="ar-cs">' + esc(areaPulse(c.id, now)) + '</span></button>').join('') + '</div>';

    const sid = subsOf(cid).some(s => s.id === areaSub) ? areaSub : null;
    const tasks = areaTasks(cid, now, sid);
    const needs = tasks.filter(x => x.late || x.soon);
    const rest = tasks.filter(x => !x.late && !x.soon);
    const com = areaCommitments(cid, sid);
    const daily = com.filter(c => c.per === 'day');
    const other = com.filter(c => c.per !== 'day');
    const goals = (S.goals || []).filter(g => g.cat === cid && inSub(g, sid));
    const where = sid ? subsOf(cid).find(s => s.id === sid).label : catOf(cid).label;
    // Looking at all of it, each thing says which part it is from.
    const part = x => sid ? '' : (subOf({ cat: cid, sub: x.sub }) || {}).label || '';
    const small = l => { const s = l.filter(Boolean).join(' \u00b7 '); return s ? '<em>' + esc(s) + '</em>' : ''; };

    const dk = dayKey(now);
    const taskRow = x => '<div class="ar-row' + (x.late ? ' late' : '') + '">' +
      '<button class="ar-tick" data-tasktoggle="' + x.tk.id + '|' + dk + '"' +
        ' aria-label="Tick off ' + esc(x.tk.title) + '"></button>' +
      '<button class="ar-t" data-taskedit="' + x.tk.id + '">' +
        '<span class="ar-n">' + esc(x.tk.title) + '</span>' +
        small([x.lab && x.lab.text, part(x.tk)]) + '</button>' + napBtn(x.tk.id, x.tk.title) + '</div>';

    /* Pips only for habits. The pip handler splits its attribute on colons and
       a repeating task's key is "t:" and an id, so a counted repeating task
       would tear its own key in half. They cannot be counted anyway. */
    const comRow = c => {
      const k = commitKeyOn(c, now);
      const off = !!c.nap && dk >= c.nap[0] && dk < c.nap[1];
      const due = !off && (c.per !== 'day' || commitDue(c, now));
      const on = commitOn(c, now);
      return '<div class="ar-row' + (on ? ' on' : '') + (due ? '' : ' na') + '">' +
        (c.target > 1 && c.kind === 'habit'
          ? '<button class="ar-tick" data-pip="' + c.key + ':' + c.target + ':' + k + '"' +
            ' aria-label="' + esc(c.label) + '"></button>'
          : '<button class="ar-tick" data-done="' + c.key + '|' + k + '"' +
            ' aria-label="' + esc(c.label) + '"></button>') +
        '<span class="ar-t"><span class="ar-n">' + esc(c.label) + '</span>' +
          small([off ? 'Snoozed until ' + napDay(c.nap[1]) : c.note && !due ? c.note + ', not today' : c.note, part(c)]) +
        '</span>' + (c.tk && !on ? napBtn(c.tk, c.label) : '') + '</div>';
    };

    /* The section is in the attribute rather than read back from areaCat when
       the button is pressed, so what she was looking at is what it is added
       to, whatever else has happened since. */
    let L = subsBarHTML(cid, sid, now) + '<div class="ar-add">' +
      '<input id="ar_title" type="text" autocomplete="off" placeholder="Add to ' +
        esc(where) + '\u2026">' +
      '<select id="ar_rep" aria-label="How often">' +
        [['once','One-off'],['daily','Every day'],['weekly','Every week'],['fortnightly','Every fortnight'],['monthly','Every month']]
          .map(r => '<option value="' + r[0] + '"' + (areaRep === r[0] ? ' selected' : '') + '>' +
            r[1] + '</option>').join('') +
      '</select>' +
      '<button class="go" data-aradd="' + esc(cid) + (sid ? '|' + sid : '') + '">Add</button></div>';
    let body = '';
    if (needs.length) body += '<h3 class="ar-h">Needs you</h3>' + needs.map(taskRow).join('');
    if (daily.length) body += '<h3 class="ar-h">Every day</h3>' + daily.map(comRow).join('');
    if (other.length) body += '<h3 class="ar-h">Every week or month</h3>' + other.map(comRow).join('');
    if (rest.length) body += '<h3 class="ar-h">The rest</h3>' + rest.map(taskRow).join('');
    if (goals.length) body += '<h3 class="ar-h">Goals</h3>' + goals.map(g =>
      '<div class="ar-row"><button class="ar-t wide" data-gotogoal="' + esc(g.id) + '">' +
      esc(g.title) + small([g.by && 'by ' + goalDate(g.by), part(g)]) + '</button></div>').join('');
    const words = areaNotes(cid, sid), upTo = sid ? words.length : 8;
    if (!body && !words.length) body = '<p class="ar-empty">Nothing in ' + esc(where) + ' yet. ' +
      'Add something above. Give it a cadence and it becomes one of the things ' +
      'this area is measured by.</p>';
    body += '<h3 class="ar-h">Notes</h3>' + words.slice(0, upTo).map(n => {
      const first = n.kind === 'list' ? (n.items || []).length + ' on the list' : n.title ? String(n.body || '').split('\n').map(s => s.trim()).find(Boolean) || '' : '';
      return '<div class="ar-row"><button class="ar-t wide" data-noteopen="' + esc(n.id) + '"><span class="ar-n">' + esc(noteHeadline(n) || 'A photo') + '</span>' +
        small([first.slice(0, 80), part(n)]) + '</button></div>';
    }).join('') + (words.length > upTo ? '<p class="ar-empty">And ' + (words.length - upTo) + ' more. Choose a sub area above to see them.</p>' : '') +
      '<button class="linkish ar-note" data-arnote="' + esc(cid) + (sid ? '|' + sid : '') + '">+ Add a note to ' + esc(where) + '</button>';

    L += body;

    let R = areaSlipHTML(com, now);
    R += com.map(c => areaStripHTML(c, cid, now)).join('');
    R += areaChartsHTML(cid, now, sid);
    if (!R) R = '<p class="ar-empty">Once this area has something that repeats, ' +
      'its run turns up here.</p>';

    return h + '<div class="ar-wrap" style="--ac:' + catColor(cid) + '">' +
      '<div class="ar-col do">' + L + '</div>' +
      '<div class="ar-col see">' + R + '</div></div>';
  }

  /* ==========================================================================
     The house

     Athena was an app with tabs. It is a house with rooms now: somewhere to
     arrive, a list of the parts down the side, and each part a screen of its
     own. menuItems is the one list both navigations are drawn from, the rail
     on a wide screen and the More sheet on a phone, so a heading cannot exist
     in one and be missing from the other.

     What is on it belongs to whoever is signed in. ROOMS are the headings
     everybody has, and every area of their life can be one too, so somebody's
     Business sits beside their Family without Athena having heard of either.

     A heading is not a view. Calendar is the week and the blocks, You is four
     screens, and an area is one page of a view they all share. roomNow and
     goRoom are the only two places that know that.
     ========================================================================== */
  const ROOMS = [
    ['home', 'Home'], ['day', 'Today'], ['calendar', 'Calendar'], ['tasks', 'Tasks'],
    ['you', 'You'], ['family', 'Family'],
    // Everybody's own areas go here, where they belong: with their people.
    ['vision', 'Vision board'], ['countdowns', 'Countdowns'], ['notes', 'Notes'], ['areas', 'All areas']
  ];
  const GROW_ROOMS = ['goals', 'habits', 'routines', 'commitments'];
  // These own the whole screen: no schedule beside them, no scratchpad, and
  // cards sitting straight on the page rather than on one big sheet.
  const AIRY = ['home', 'family', 'vision', 'countdowns'];
  const isAiry = () => AIRY.indexOf(view) >= 0;
  // On an area by way of its own heading, rather than looking across them all.
  let areaSolo = false;
  const soloArea = () => areaSolo && (S.categories || []).find(c => c.id === areaCat);

  /* S.profile.menu = { order:[ids], off:[ids] }, and nothing at all until
     somebody changes something. A heading missing from order is one that has
     turned up since, a new area usually, and it takes its ordinary place
     rather than waiting to be found. */
  function menuItems(){
    const m = (S.profile && S.profile.menu) || {}, order = m.order || [], off = m.off || [];
    const plain = s => String(s || '').trim().toLowerCase();
    // An area with the same name as a heading would be that heading twice.
    const twice = ['personal', 'you', 'home', 'family', plain(famName())];
    const heads = ROOMS.map(r => plain(r[1])).concat(plain(famName()));
    const all = [];
    ROOMS.forEach(r => {
      if (r[0] === 'vision') (S.categories || []).forEach(c => all.push({ id: 'area:' + c.id,
        label: heads.indexOf(plain(c.label)) >= 0 ? c.label + ' area' : c.label || 'Unnamed',
        icon: '<i class="hs-mark" style="--ac:' + catColor(c.id) + '">' + esc((c.label || '?').trim().charAt(0).toUpperCase()) + '</i>',
        off: twice.indexOf(plain(c.label)) >= 0 }));
      all.push({ id: r[0], label: r[0] === 'family' ? famName() : r[1], icon: ROOM_ICON[r[0]], off: r[0] === 'areas' });
    });
    all.forEach(x => { if (order.indexOf(x.id) >= 0) x.off = x.id !== 'home' && off.indexOf(x.id) >= 0; });
    const known = all.filter(x => order.indexOf(x.id) >= 0).sort((p, q) => order.indexOf(p.id) - order.indexOf(q.id));
    if (!known.length) return all;
    all.forEach((x, i) => {
      if (known.indexOf(x) >= 0) return;
      const before = all.slice(0, i).reverse().find(y => known.indexOf(y) >= 0);
      known.splice(before ? known.indexOf(before) + 1 : 0, 0, x);
    });
    return known;
  }

  const roomNow = () => view === 'day' ? (dayMode === 'week' || (paned() && pane === 'grid') ? 'calendar' : 'day')
    : view === 'blocks' ? 'calendar' : view === 'grow' ? 'you'
    : view === 'areas' ? (soloArea() ? 'area:' + areaCat : 'areas') : view;

  function goRoom(where){
    const cut = String(where).indexOf(':');
    const id = cut < 0 ? where : where.slice(0, cut);
    const arg = cut < 0 ? '' : where.slice(cut + 1);
    moreOpen = false; openDay = null; lastAdded = null; areaSolo = false; homeEdit = false; areaSub = null; subName = null;
    if (id === 'day'){
      // Walking into Today means today, not whichever Thursday was being
      // looked at the last time this room was open.
      view = 'day'; dayShift = 0; dayMode = 'today'; pane = 'today';
    } else if (id === 'calendar'){ view = 'day'; dayShift = 0; dayMode = 'week'; pane = 'grid'; }
    else if (id === 'you'){ view = 'grow'; openGoal = null; }
    else if (GROW_ROOMS.indexOf(id) >= 0){ view = 'grow'; growMode = id; openGoal = null; }
    else if (arg && (id === 'area' || id === 'areas')){ view = 'areas'; const p = arg.split('|'); areaCat = p[0]; areaSub = p[1] || null; areaSolo = true; }
    else view = id;
    if (typeof window !== 'undefined' && window.scrollTo) window.scrollTo(0, 0);
    render();
  }
  // Between the pages of the calendar. A phone has the day as one of them; a
  // wide screen has the day standing beside everything already.
  function calTab(id){
    openDay = null;
    if (id === 'blocks') view = 'blocks';
    else { view = 'day'; pane = 'grid'; dayMode = id === 'week' ? 'week' : 'today'; }
    render();
  }

  const RI = d => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  const NAP_ICON = RI('<circle cx="12" cy="13" r="6.800"/><path d="M12 9.200V13l2.600 1.700M3.800 7.200 7 4.500M20.200 7.200 17 4.500M7.300 18 5.600 20M16.700 18l1.700 2"/>');
  const ROOM_ICON = {
    home: RI('<path d="M4 11.2 12 4.5l8 6.7"/><path d="M6 9.8V19h12V9.8"/><path d="M10 19v-5h4v5"/>'),
    you: RI('<circle cx="12" cy="8" r="3.600"/><path d="M5 20c0-4 3-6.500 7-6.500s7 2.500 7 6.500"/>'),
    day: RI('<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/>'),
    calendar: RI('<rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/>'),
    tasks: RI('<path d="M4 7l1.6 1.6L8.5 5.7M4 16.5l1.6 1.6 2.9-2.9M12 7.5h8M12 17h8"/>'),
    blocks: RI('<rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="13" width="9" height="7" rx="2"/><rect x="16" y="13" width="4" height="7" rx="1.6"/>'),
    notes: RI('<path d="M6 4h9l4 4v12H6z"/><path d="M14.5 4v4.5H19M9 13h6M9 16.5h4"/>'),
    family: RI('<circle cx="8.5" cy="8.5" r="3"/><circle cx="16.5" cy="10" r="2.3"/><path d="M3 19c0-3.300 2.300-5.500 5.500-5.500S14 15.700 14 19M15.500 14.700c3-.4 5.200 1.300 5.500 4.300"/>'),
    areas: RI('<path d="M12 12V4a8 8 0 1 1-6.9 12z"/><path d="M12 12 5.1 16A8 8 0 0 1 12 4"/>'),
    goals: RI('<path d="M3 19 9.5 8l4 6.5L16 11l5 8z"/><path d="M9.5 8V4l3 1.2-3 1.2"/>'),
    habits: RI('<path d="M12 20c0-6 0-8 0-9M12 13c-4 0-6-2-6-6 4 0 6 2 6 6zM12 11c0-3.4 1.8-5.4 5.6-5.4C17.6 9.200 15.800 11 12 11z"/>'),
    routines: RI('<path d="M19 9a7.500 7.500 0 1 0 .5 5"/><path d="M19.500 4.500V9H15"/>'),
    commitments: RI('<path d="M12 20 5 13.200a4.300 4.300 0 0 1 6.100-6l.9.9.9-.9a4.300 4.300 0 0 1 6.100 6z"/>'),
    vision: RI('<rect x="4" y="5" width="16" height="14" rx="3"/><circle cx="9" cy="10" r="1.600"/><path d="m5 17 4.500-4 3 2.500 3-3L20 17"/>'),
    countdowns: RI('<path d="M7 4h10M7 20h10M8 4c0 5 8 6 8 11v5M16 4c0 5-8 6-8 11v5"/>')
  };

  // Whose house it is. Every account has its own, so it says so.
  const hqName = () => {
    const n = ((S.profile && S.profile.name) || '').trim();
    return n ? esc(n) + '\u2019s' : 'Athena';
  };

  /* The rail. Built here rather than written into index.html, because the
     service worker can hand a phone last week's page with this week's script,
     and a room list that depends on both arriving together would vanish. */
  function paintHouse(show){
    let el = document.getElementById('ath-house');
    if (!el){
      if (!show || shell === app) return;
      el = document.createElement('nav');
      el.id = 'ath-house'; el.className = 'ath-side house';
      el.setAttribute('aria-label', 'Rooms');
      shell.insertBefore(el, shell.firstChild);
    }
    const out = paned();
    if (!show && out && el.classList.contains('drawer')){ houseSlide(0); return; }
    el.classList.toggle('drawer', out);
    el.hidden = !show;
    if (!show || !out){ houseVeil(false); el.style.transform = ''; app.inert = false; }
    if (!show){ el.innerHTML = ''; return; }
    const items = menuItems(), fa = famArea();
    let here = roomNow();
    // The family area is off the menu while the family room is on it, so being
    // in one lights up the other rather than nothing.
    if (fa && here === 'area:' + fa.id && items.some(x => x.id === here && x.off)) here = 'family';
    // The parts of wherever this is, and only there: a menu, not a filing tree.
    const parts = x => {
      const cid = x.id === 'family' ? fa && fa.id : x.id.indexOf('area:') === 0 ? x.id.slice(5) : '';
      return here !== x.id || !cid ? '' : subsOf(cid).map(s => '<button class="hs-r hs-sub' + (view === 'areas' && areaSub === s.id ? ' on' : '') +
        '" data-room="areas:' + esc(cid) + '|' + s.id + '"><span>' + esc(s.label) + '</span></button>').join('');
    };
    const shown = items.filter(x => !x.off), rest = items.filter(x => x.off);
    // Standing in a hidden room, the menu opens far enough to say so.
    const open = menuRest || rest.some(x => x.id === here);
    const row = x => '<button class="hs-r' + (here === x.id ? ' on' : '') + '" data-room="' + esc(x.id) + '" title="' + esc(x.label) + '"' +
      (here === x.id ? ' aria-current="page"' : '') + '>' + x.icon + '<span>' + esc(x.label) + '</span></button>' + parts(x);
    /* Today carries three columns already. On a laptop a fourth full width one
       would squeeze all of them, so there the rail folds down to its icons and
       every other room gets the names. */
    el.classList.toggle('slim', !out && !soloRoom() && hasSched() && window.innerWidth < 1500);
    el.innerHTML = '<div class="hs-brand">' + HELM + '<b>' + hqName() + ' <em>HQ</em></b></div>' +
      // A phone has Ask under the thumb already.
      (out ? '' : '<button class="hs-ask" data-houseask title="Ask Athena">' + HELM + '<span>Ask Athena</span></button>') +
      '<div class="hs-g">' + shown.map(row).join('') + '</div>' +
      (rest.length && out ? '<div class="hs-g hs-rest"><h6>Not in your menu</h6>' + rest.map(row).join('') + '</div>' :
       rest.length ? '<div class="hs-g hs-rest"><button class="hs-r" data-mnrest aria-expanded="' + open + '" title="More">' + BB.more +
        '<span>' + (open ? 'Less' : 'More') + '</span></button>' + (open ? rest.map(row).join('') : '') + '</div>' : '') +
      '<div class="hs-g hs-foot">' +
        '<button class="hs-r" data-search title="Find anything">' + MAG + '<span>Find anything</span></button>' +
        '<button class="hs-r" data-mnopen title="Change this menu">' + MENU_ICON + '<span>Change this menu</span></button>' +
        '<button class="hs-r" data-settings title="Settings">' + COG + '<span>Settings</span></button></div>';
    if (out && !tugging) houseSlide(1);
  }

  /* ---- the menu on a phone ----
     The same rail, off the left of the screen until it is pulled in. It
     follows the finger rather than waiting for the end of a swipe, so it can
     be half opened, thought better of, and pushed back. Opening and closing
     never redraw the page behind it. */
  let tugging = null;        // { x, y, from, on, base, at, w, px, pt, v }
  let houseTimer = null, houseFrom = null;
  const houseEl = () => document.getElementById('ath-house');
  function houseVeil(on){
    let v = document.getElementById('ath-veil');
    if (!v){
      if (!on) return null;
      v = document.createElement('div');
      v.id = 'ath-veil'; v.setAttribute('data-moreclose', '');
      shell.appendChild(v);
    }
    v.hidden = !on;
    return v;
  }
  // How far out it is, from 0 to 1. `live` is a finger holding it there.
  function houseSlide(p, live){
    const el = houseEl(); if (!el || !el.classList.contains('drawer')) return;
    // Already away, or already on its way there.
    if (!p && !live && (el.hidden || houseTimer)) return;
    clearTimeout(houseTimer); houseTimer = null;
    const fresh = el.hidden || !el.style.transform;
    el.hidden = false;
    const v = houseVeil(true);
    const put = x => { el.style.transform = 'translateX(' + ((x - 1) * 104) + '%)'; v.style.opacity = x; };
    el.classList.toggle('held', !!live); v.classList.toggle('held', !!live);
    if (fresh && !live){ put(0); void el.offsetWidth; }
    put(p);
    if (live) return;
    // What is behind it is out of reach while it is out, for a screen reader
    // and a keyboard as much as for a finger.
    app.inert = !!p;
    if (p) return;
    houseTimer = setTimeout(() => {
      houseTimer = null;
      if (moreOpen || tugging) return;
      el.hidden = true; el.innerHTML = ''; el.style.transform = ''; houseVeil(false);
    }, 280);
  }
  function menuOut(){
    if (!paned()) return;
    moreOpen = true; paintHouse(true);
    const el = houseEl(), to = el && el.querySelector('.hs-r.on, .hs-r');
    if (to) to.focus({ preventScroll: true });
  }
  function menuIn(){
    if (!moreOpen) return;
    const el = houseEl(), had = el && el.contains(document.activeElement);
    moreOpen = false; houseSlide(0);
    const tab = had && app.querySelector('.tug');
    if (tab) tab.focus({ preventScroll: true });
  }
  // Is a rightward swipe starting here ours to take?
  function canTug(t, x){
    if (!app.querySelector('.tug') || app.querySelector('.modal, .modal-back, .pt-wrap') || homeEdit) return false;
    if (!t.closest || t.closest('input, textarea, select, [contenteditable], .dblk.picked')) return false;
    // On the calendar a swipe already turns the page, so there it is the edge.
    if (view === 'day' && inPane('grid') && x > 60) return false;
    // Something that scrolls sideways goes back to its own beginning first.
    for (let n = t; n && n !== shell; n = n.parentElement)
      if (n.scrollLeft > 0 && n.scrollWidth > n.clientWidth) return false;
    return true;
  }
  function tugListen(){
    shell.addEventListener('touchstart', e => {
      if (tugging && tugging.on) tugEnd(true);
      tugging = null;
      if (!paned() || e.touches.length !== 1) return;
      const f = e.touches[0];
      if (!moreOpen && !canTug(e.target, f.clientX)) return;
      tugging = { x: f.clientX, y: f.clientY, from: moreOpen ? 1 : 0, on: false };
    }, { passive: true });
    // Not passive: once the swipe is ours the page must not scroll under it.
    shell.addEventListener('touchmove', e => {
      const g = tugging; if (!g) return;
      if (e.touches.length !== 1){ tugEnd(true); return; }
      const f = e.touches[0], dx = f.clientX - g.x, dy = f.clientY - g.y;
      if (!g.on){
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        // Up or down is a scroll, the wrong way is nothing, and a finger that
        // has already picked something up is carrying it.
        if (Math.abs(dx) < Math.abs(dy) * 1.4 || (g.from ? dx > 0 : dx < 0) || !e.cancelable ||
            drag || ddrag || hwDrag || hwHeld){ tugging = null; return; }
        g.on = true; g.base = dx; g.at = g.from;
        if (!g.from) paintHouse(true);
        const el = houseEl(); if (!el){ tugging = null; return; }
        el.classList.add('drawer');
        g.w = el.offsetWidth || 280; g.px = f.clientX; g.pt = e.timeStamp; g.v = 0;
      }
      e.preventDefault();
      const dt = e.timeStamp - g.pt;
      if (dt > 0){ g.v = (f.clientX - g.px) / dt; g.px = f.clientX; g.pt = e.timeStamp; }
      g.at = Math.max(0, Math.min(1, g.from + (dx - g.base) / g.w));
      houseSlide(g.at, true);
    }, { passive: false });
    shell.addEventListener('touchend', e => { tugEnd(false, e.timeStamp); }, { passive: true });
    shell.addEventListener('touchcancel', () => { tugEnd(true); }, { passive: true });
  }
  function tugEnd(dropped, at){
    const g = tugging; tugging = null;
    if (!g || !g.on) return;
    // A flick counts however short it was. A finger that stopped first did not
    // flick, and then it is a matter of which side of half way it got to.
    const v = dropped || at - g.pt > 90 ? 0 : g.v;
    moreOpen = dropped ? !!g.from : v > 0.3 ? true : v < -0.3 ? false : g.at > 0.5;
    swallowNextClick();
    houseSlide(moreOpen ? 1 : 0);
  }
  const MENU_ICON = RI('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>');
  let menuRest = false, menuEdit = false;

  /* ---- changing the menu ----
     Every press saves. There is nothing here to get wrong that another press
     does not put right, so there is nothing to confirm. */
  function menuSave(items){
    if (!S.profile) S.profile = blank().profile;
    S.profile.menu = { order: items.map(x => x.id), off: items.filter(x => x.off).map(x => x.id) };
    save(); render();
  }
  function menuMove(id, by){
    const l = menuItems(), i = l.findIndex(x => x.id === id), j = i + by;
    if (i < 0 || j < 0 || j >= l.length) return;
    l.splice(j, 0, l.splice(i, 1)[0]); menuSave(l);
  }
  function menuFlip(id){
    const l = menuItems(), x = l.find(y => y.id === id);
    if (x && id !== 'home'){ x.off = !x.off; menuSave(l); }
  }
  /* The one least like any already in use. Unused is not enough: two different
     golds side by side in a menu are the same colour to anybody glancing. */
  function freshColor(){
    // By hue alone, because light mode settles every colour to one depth.
    const hue = h => {
      const [r, g, b] = [1, 3, 5].map(i => parseInt(String(h).slice(i, i + 2), 16) || 0);
      const hi = Math.max(r, g, b), d = hi - Math.min(r, g, b);
      return !d ? 0 : 60 * (hi === r ? ((g - b) / d + 6) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4);
    };
    const far = x => Math.min.apply(null, [360].concat(S.categories.map(c => {
      const n = Math.abs(hue(x) - hue(c.color)); return Math.min(n, 360 - n);
    })));
    return FAM_COLORS.slice().sort((x, y) => far(y) - far(x))[0];
  }
  // A new heading is a new area, so things can be put in it straight away.
  function menuAdd(){
    const el = document.getElementById('mn_new'), v = el ? el.value.trim().slice(0, 24) : '';
    if (!v) return;
    clearDraft('mn_new');
    const had = S.categories.find(c => c.label.trim().toLowerCase() === v.toLowerCase());
    const c = had || { id: 'c_' + uid8(), label: v, color: freshColor() };
    if (!had) S.categories.push(c);
    const l = menuItems(); l.find(x => x.id === 'area:' + c.id).off = false;
    menuSave(l);
    const again = document.getElementById('mn_new'); if (again) again.focus();
  }
  function menuEditorHTML(){
    const l = menuItems();
    return '<div class="modal-back" data-mnclose></div><div class="modal mn-modal"><div class="modal-h">Your menu</div>' +
      '<div class="mn-add"><input id="mn_new" type="text" maxlength="24" autocomplete="off" aria-label="New heading" placeholder="Business, Trips, Study\u2026">' +
        '<button class="go" data-mnadd>Add</button></div>' +
      '<p class="ai-howto">A heading you add is an area of its own, with its own tasks, habits and goals. You can rename or recolour it in Settings.</p>' +
      '<ul class="mn-list">' + l.map((x, i) => '<li class="' + (x.off ? 'off' : '') + '">' + x.icon + '<b>' + esc(x.label) + '</b>' +
        (x.id === 'home' ? '<small>Always there</small>' : '<button class="mn-flip" data-mnflip="' + esc(x.id) + '" aria-pressed="' + !x.off + '" aria-label="' +
          (x.off ? 'Show ' : 'Hide ') + esc(x.label) + '">' + (x.off ? 'Show' : 'Hide') + '</button>') +
        '<button id="mnu_' + esc(x.id) + '" class="mn-mv" data-mnup="' + esc(x.id) + '" aria-label="Move ' + esc(x.label) + ' up"' + (i ? '' : ' disabled') + '>\u2191</button>' +
        '<button id="mnd_' + esc(x.id) + '" class="mn-mv" data-mndown="' + esc(x.id) + '" aria-label="Move ' + esc(x.label) + ' down"' + (i < l.length - 1 ? '' : ' disabled') + '>\u2193</button></li>').join('') + '</ul>' +
      '<p class="ai-howto">Anything hidden is still there, ' + (paned() ? 'at the bottom of the menu' : 'under More') + '.</p>' +
      '<div class="modal-actions"><button class="ghost" data-mnreset>Put it back how it was</button><span style="flex:1"></span><button class="go" data-mnclose>Done</button></div></div>';
  }
  /* The schedule stands beside Today and nowhere else. It used to stand beside
     everything, and on every other page it was only something else to look at.
     Placing a task by dragging it is done from Today, where the day is. */
  const hasSched = () => view === 'day';
  const soloRoom = () => weekShown() || view === 'areas' || view === 'blocks' || isAiry();

  /* The name over the door. One word of it leans, always the word that matters,
     which is the whole of the trick those pretty planners are doing. */
  const ROOM_HEAD = {
    tasks: ['Everything', 'waiting'], calendar: ['Your', 'calendar'], blocks: ['The shape of your', 'week'], notes: ['Worth', 'keeping'],
    areas: ['The parts of your', 'life'], goals: ['What you are', 'climbing'], habits: ['Small things,', 'kept'],
    routines: ['How your day', 'runs'], commitments: ['What you', 'said'],
    vision: ['Vision', 'board'], countdowns: ['How many', 'sleeps']
  };
  function roomHeadHTML(sub, extra){
    const mine = view === 'areas' && soloArea();
    if (mine) return '<div class="rm-head"><div><h1><em>' + esc(mine.label) + '</em></h1></div></div>';
    const t = ROOM_HEAD[view === 'grow' ? growMode : view === 'blocks' ? 'blocks' : roomNow()];
    if (!t) return '';
    return '<div class="rm-head"><div><h1>' + t[0] + ' <em>' + t[1] + '</em></h1>' +
      (sub ? '<p>' + sub + '</p>' : '') + '</div>' + (extra || '') + '</div>';
  }

  /* ---------- countdowns ----------
     { id, title, date:'YYYY-MM-DD', yearly, cat, pic, createdAt }
     pic is the id of a photo on the vision board, so a trip can wear a picture
     of where it is going without the same photo being kept twice. */
  const cdAll = () => (S.countdowns || (S.countdowns = []));
  const cdFind = id => cdAll().find(c => c.id === id);
  let cdEdit = null, cdErr = '';

  /* The day it next lands on. A birthday is typed once with whatever year she
     has, often the year somebody was born, and rolls itself forward. The 29th
     of February lands on the 28th in a year that has not got one. */
  function cdNext(c, now){
    const today = dayKey(now);
    if (!c.yearly) return c.date;
    if (c.date >= today) return c.date;
    const p = c.date.split('-').map(Number);
    for (let y = now.getFullYear(); ; y++){
      const last = new Date(y, p[1], 0).getDate();
      const k = y + '-' + pad(p[1]) + '-' + pad(Math.min(p[2], last));
      if (k >= today) return k;
    }
  }
  const cdDays = (c, now) => daysBetween(dayKey(now), cdNext(c, now));
  // Hers, and the birthdays from the family room.
  const cdEvery = () => cdAll().concat(famBirthdays());
  const cdAhead = now => cdEvery().filter(c => cdDays(c, now) >= 0)
    .sort((a, b) => cdDays(a, now) - cdDays(b, now) || a.title.localeCompare(b.title));
  const cdGone = now => cdAll().filter(c => cdDays(c, now) < 0)
    .sort((a, b) => cdDays(b, now) - cdDays(a, now));

  // How many years it makes, for the ones where that is a thing to know.
  function cdYears(c, now){
    if (!c.yearly || c.noYear) return 0;
    return +cdNext(c, now).slice(0, 4) - +c.date.slice(0, 4);
  }

  function cdCardHTML(c, now, big){
    const n = cdDays(c, now), on = cdNext(c, now), d = parseDay(on), yrs = cdYears(c, now);
    const pic = c.pic && visFind(c.pic);
    return '<button class="cdn' + (big ? ' big' : '') + (pic ? ' haspic' : '') + (n === 0 ? ' now' : '') +
      '" data-cdopen="' + c.id + '" style="--ac:' + (c.col || catColor(c.cat)) + '">' +
      (pic ? picHTML(pic) : '') +
      '<span class="cdn-in">' +
      (n === 0 ? '<b class="cdn-n word">Today</b>' : n === 1 ? '<b class="cdn-n word">Tomorrow</b>'
        : '<b class="cdn-n">' + n + '</b><small>sleeps</small>') +
      '<span class="cdn-t">' + esc(c.title) + '</span>' +
      '<span class="cdn-d">' + DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + SHORT[d.getMonth()] +
        (yrs > 0 ? ' \u00b7 ' + (c.person ? 'turning ' + yrs : yrs + (yrs === 1 ? ' year' : ' years')) : '') + '</span></span></button>';
  }

  function countdownsView(now){
    const ahead = cdAhead(now), gone = cdGone(now);
    let h = roomHeadHTML('Trips, birthdays, the day the thing arrives.',
      '<button class="go" data-cdnew>Add a countdown</button>');
    h += ahead.length
      ? '<div class="cdn-grid">' + ahead.map(c => cdCardHTML(c, now, false)).join('') + '</div>'
      : '<div class="hm-card hm-blank lilac"><b>Nothing to look forward to yet.</b>' +
        '<p>Add the next trip, or a birthday. A birthday comes round again by itself every year.</p></div>';
    if (gone.length){
      h += '<h2>Been and gone</h2><div class="hm-card cdn-gone">' + gone.map(c =>
        '<div><button class="linkish" data-cdopen="' + c.id + '">' + esc(c.title) + '</button><span>' +
        goalDate(c.date) + '</span><button class="del" data-cddel="' + c.id + '" aria-label="Remove ' +
        esc(c.title) + '">\u00d7</button></div>').join('') + '</div>';
    }
    return h;
  }

  function cdOpen(c){
    cdErr = ''; ['cd_title', 'cd_date', 'cd_yearly', 'cd_cat'].forEach(clearDraft);
    cdEdit = c ? Object.assign({}, c)
      : { id: '', title: '', date: '', yearly: false, cat: (S.categories[0] || {}).id, pic: '' };
    render();
  }
  function cdClose(){
    cdEdit = null; cdErr = ''; ['cd_title', 'cd_date', 'cd_yearly', 'cd_cat'].forEach(clearDraft); render();
  }
  // What is on the form goes into the copy before anything redraws it.
  function cdSync(){
    const g = id => document.getElementById(id);
    if (!cdEdit || !g('cd_title')) return;
    cdEdit.title = g('cd_title').value; cdEdit.date = g('cd_date').value;
    cdEdit.yearly = g('cd_yearly').checked; cdEdit.cat = g('cd_cat').value;
  }
  function cdSave(){
    cdSync();
    const title = (cdEdit.title || '').trim().slice(0, 80);
    if (!title){ cdErr = 'Give it a name first.'; render(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cdEdit.date)){ cdErr = 'It needs a date to count to.'; render(); return; }
    const rec = { id: cdEdit.id || 'cd_' + uid8(), title: title, date: cdEdit.date, yearly: !!cdEdit.yearly,
      cat: cdEdit.cat, pic: cdEdit.pic || '', createdAt: cdEdit.createdAt || new Date().toISOString() };
    const at = cdAll().findIndex(c => c.id === rec.id);
    if (at >= 0) S.countdowns[at] = rec; else S.countdowns.push(rec);
    save(); cdClose();
  }
  function cdDelete(id){
    markUndo('Countdown removed');
    S.countdowns = cdAll().filter(c => c.id !== id);
    save(); cdClose();
  }
  function countdownEditorHTML(){
    const e = cdEdit, pics = visPics();
    return '<div class="modal-back" data-cdclose></div><div class="modal"><div class="modal-h">' +
      (e.id ? 'Change the countdown' : 'Counting down to') + '</div>' +
      '<label class="fld"><span>What is it</span><input id="cd_title" type="text" autocomplete="off" maxlength="80" ' +
        'placeholder="A trip, a birthday, the big day" value="' + esc(e.title) + '"></label>' +
      '<div class="fld two"><label><span>When</span><input id="cd_date" type="date" value="' + esc(e.date) + '"></label>' +
      '<label><span>Area</span><select id="cd_cat">' + S.categories.map(c =>
        '<option value="' + esc(c.id) + '"' + (c.id === e.cat ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('') +
        '</select></label></div>' +
      '<label class="fld chk"><input id="cd_yearly" type="checkbox"' + (e.yearly ? ' checked' : '') + '>' +
        '<span>Comes round every year, like a birthday</span></label>' +
      (pics.length ? '<div class="fld"><span>A picture for it</span><div class="cd-pics">' +
        '<button class="cd-pic none' + (e.pic ? '' : ' on') + '" data-cdpic="">None</button>' +
        pics.map(p => '<button class="cd-pic' + (e.pic === p.id ? ' on' : '') + '" data-cdpic="' + p.id + '" ' +
          'aria-label="' + esc(p.caption || 'A photo from your board') + '">' + picHTML(p) + '</button>').join('') +
        '</div></div>' : '') +
      (cdErr ? '<p class="ai-error">' + esc(cdErr) + '</p>' : '') +
      '<div class="modal-actions">' +
        (e.id ? '<button class="ghost danger" data-cddel="' + e.id + '">Remove</button>' : '') +
        '<span style="flex:1"></span><button class="ghost" data-cdclose>Cancel</button>' +
        '<button class="go" data-cdsave>Save</button></div></div>';
  }

  /* ---------- the vision board ----------
     A photo is { id, path, w, h, caption, fav, createdAt }. Words are
     { id, kind, text, by, tint, fav, createdAt }, where kind is a quote, a note
     or a single word. Anything that wants a picture asks visPics.
     The files live in the same private store as the note photos, under the same
     first folder, so the rules that stop anybody else reading those already
     cover these. The record holds the path and never a link. */
  const VISION_MAX = 60;
  const visAll = () => (S.vision || (S.vision = []));
  const visFind = id => visAll().find(p => p.id === id);
  const visPics = () => visAll().filter(p => !p.kind);
  let visEdit = null, visBusy = '', visErr = '';
  const visSweep = {};

  // The ones she has starred, then the newest, so the strip along the top of
  // Home is never empty while there is anything on the board at all.
  const visSort = l => l.slice().sort((a, b) =>
    (b.fav ? 1 : 0) - (a.fav ? 1 : 0) || String(b.createdAt).localeCompare(String(a.createdAt)));
  const visFront = n => visSort(visPics()).slice(0, n);

  /* A photo that has already been shown is written straight in. Everything here
     is redrawn on every tick, and going back through the link lookup each time
     made the whole strip blink whenever a habit was ticked underneath it. */
  function picHTML(p){
    const hit = imgUrls[p.path];
    return '<img alt="' + esc(p.caption || '') + '" data-imgpath="' + esc(p.path) + '"' +
      (hit && hit.exp > Date.now() && imgShown[p.path] ? ' data-loaded="1" src="' + esc(hit.url) + '"' : '') + '>';
  }

  async function visionAdd(files){
    visErr = '';
    const list = Array.prototype.slice.call(files || []).filter(f => /^image\//.test(f.type || '') ||
      /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp)$/i.test(f.name || ''));
    if (!list.length){ visErr = 'That did not look like a photo.'; render(); return; }
    if (!cloud || !session){
      visErr = 'Not signed in on this device, so there is nowhere safe to put a photo.'; render(); return;
    }
    const room = VISION_MAX - visPics().length;
    if (room <= 0){ visErr = 'The board holds ' + VISION_MAX + ' and it is full. Take one down first.'; render(); return; }
    const take = list.slice(0, room);
    for (let i = 0; i < take.length; i++){
      visBusy = take.length > 1 ? 'Putting up ' + (i + 1) + ' of ' + take.length + '\u2026' : 'Putting it up\u2026';
      render();
      try {
        const shrunk = await shrinkImage(take[i]);
        const id = 'vb_' + uid8();
        const path = session.user.id + '/vision/' + id + '.jpg';
        const { error } = await sb.storage.from('note-images')
          .upload(path, shrunk.blob, { contentType: 'image/jpeg', upsert: false });
        if (error) throw error;
        // Read S again here, not before the wait: a sync can have replaced it.
        visAll().push({ id: id, path: path, w: shrunk.w, h: shrunk.h, caption: '', fav: false,
          createdAt: new Date().toISOString() });
        save();
      } catch (e){
        const p = photoProblem(e);
        visErr = (p.plain ? p.plain + ' ' : '') + '[' + p.raw + '] \u00b7 v' + BUILD;
        logPhoto('vision upload failed: ' + p.raw);
        break;
      }
    }
    if (!visErr && list.length > room) visErr = 'Added ' + room + '. The board holds ' + VISION_MAX + '.';
    visBusy = ''; render();
  }

  function visDelete(id){
    const p = visFind(id);
    if (!p) return;
    markUndo(p.kind ? 'Taken down' : 'Photo taken down');
    S.vision = visAll().filter(x => x.id !== id);
    visEdit = null; visWords = null; clearDraft('vb_cap'); save(); render();
    if (!p.path) return;
    // The file waits for the undo bar to go. Undo puts the record back, and a
    // record pointing at a file that has been deleted is a hole in the board.
    // One clock per photo: down, undo, down, undo would otherwise leave the
    // first clock running, and it would fire inside the second undo's window.
    clearTimeout(visSweep[id]);
    visSweep[id] = setTimeout(() => {
      delete visSweep[id];
      if (visFind(id)) return;
      if (cloud && session) sb.storage.from('note-images').remove([p.path]).catch(() => {});
    }, 12000);
  }
  function visSaveCaption(){
    const p = visFind(visEdit), el = document.getElementById('vb_cap');
    if (p && el && p.caption !== el.value.trim()){ p.caption = el.value.trim().slice(0, 80); save(); }
    visEdit = null; clearDraft('vb_cap'); render();
  }

  /* Words on the board. Three kinds, because a line somebody else said, a line
     of your own and the one word for the year want to look different. */
  const VIS_KINDS = {
    quote: { name: 'Quote', max: 280, ask: 'The words', hint: 'Something you want to read every day' },
    note:  { name: 'Note',  max: 600, ask: 'The note',  hint: 'What it looks like when you get there' },
    word:  { name: 'Word',  max: 24,  ask: 'One word',  hint: 'Brave' }
  };
  const VIS_TINTS = ['blush', 'lilac', 'butter', 'mint'];
  let visWords = null;
  const visWordHTML = p => {
    const n = String(p.text || '').length;
    return '<span class="vb-w k-' + (VIS_KINDS[p.kind] ? p.kind : 'note') + ' ' + (VIS_TINTS.indexOf(p.tint) < 0 ? 'blush' : p.tint) + (n > 150 ? ' s' : n > 60 ? ' m' : '') + '">' +
      '<span class="vb-t">' + esc(p.text || '') + '</span>' + (p.by ? '<cite>' + esc(p.by) + '</cite>' : '') + '</span>';
  };
  const visTile = p => p.kind ? visWordHTML(p) : picHTML(p);
  const visSay = p => p.kind ? p.text : p.caption || '';
  const vwClear = () => ['vw_text', 'vw_by'].forEach(clearDraft);
  function visWordsOpen(kind, id){
    const p = id && visFind(id);
    vwClear();
    visWords = p ? { id: p.id, kind: p.kind, text: p.text || '', by: p.by || '', tint: p.tint || 'blush', fav: !!p.fav }
      : { id: '', kind: kind, text: '', by: '', tint: VIS_TINTS[(visAll().length - visPics().length) % VIS_TINTS.length], fav: false };
    render();
    const el = !p && document.getElementById('vw_text'); if (el) el.focus();
  }
  function visWordsSync(){
    const t = document.getElementById('vw_text'), b = document.getElementById('vw_by');
    if (visWords && t) visWords.text = t.value;
    if (visWords && b) visWords.by = b.value;
  }
  function visWordsSave(){
    visWordsSync();
    const e = visWords, k = e && VIS_KINDS[e.kind];
    if (!k) return;
    const text = e.text.trim().slice(0, k.max);
    if (!text){ const el = document.getElementById('vw_text'); if (el) el.focus(); return; }
    const was = e.id && visFind(e.id), p = was || { id: 'vb_' + uid8(), kind: e.kind, createdAt: new Date().toISOString() };
    p.text = text; p.by = e.kind === 'quote' ? e.by.trim().slice(0, 80) : ''; p.tint = e.tint; p.fav = e.fav;
    if (!was) visAll().push(p);
    visWords = null; vwClear(); save(); render();
  }
  function visWordsHTML(){
    const e = visWords, k = VIS_KINDS[e.kind];
    return '<div class="modal-back" data-vwclose></div><div class="modal vb-modal"><div class="modal-h">' + k.name + '</div>' +
      '<label class="fld"><span>' + k.ask + '</span>' + (e.kind === 'word'
        ? '<input id="vw_text" type="text" maxlength="' + k.max + '" autocomplete="off" placeholder="' + k.hint + '" value="' + esc(e.text) + '">'
        : '<textarea id="vw_text" rows="' + (e.kind === 'note' ? 6 : 4) + '" maxlength="' + k.max + '" placeholder="' + k.hint + '">' + esc(e.text) + '</textarea>') + '</label>' +
      (e.kind === 'quote' ? '<label class="fld"><span>Who said it, if you know</span><input id="vw_by" type="text" maxlength="80" autocomplete="off" value="' + esc(e.by) + '"></label>' : '') +
      '<div class="fld"><span>Colour</span><div class="vb-tints">' + VIS_TINTS.map(t => '<button class="' + t + (t === e.tint ? ' on' : '') + '" data-vwtint="' + t + '" aria-label="' + t + '" aria-pressed="' + (t === e.tint) + '"></button>').join('') + '</div></div>' +
      '<div class="modal-actions">' + (e.id ? '<button class="ghost danger" data-visdel="' + e.id + '">Take it down</button>' : '') +
        '<span style="flex:1"></span><button class="ghost" data-vwclose>Cancel</button><button class="go" data-vwsave>' + (e.id ? 'Save' : 'Put it up') + '</button></div></div>';
  }

  const visNote = () => (visBusy ? '<p class="vb-note">' + esc(visBusy) + '</p>' : '') +
    (visErr ? '<p class="ai-error">' + esc(visErr) + '</p>' : '');

  function visionView(){
    const all = visSort(visAll());
    let h = roomHeadHTML('The life you are building, where you can see it.',
      '<div class="vb-adds"><button class="go" data-visadd>Add photos</button>' + Object.keys(VIS_KINDS).map(k =>
        '<button class="ghost" data-visnew="' + k + '">+ ' + VIS_KINDS[k].name + '</button>').join('') + '</div>') + visNote();
    if (!all.length)
      return h + '<button class="hm-card hm-blank blush" data-visadd><b>An empty wall.</b>' +
        '<p>The trip, the kitchen, the person you are becoming. Choose a few photos, or start with a quote, a note or one word. They go up here, ' +
        'and your favourite photos sit along the top of Home every morning.</p></button>';
    return h + '<div class="vb-wall">' + all.map(p => (p.kind
      ? '<figure class="vb"><button class="vb-words" data-visopen="' + p.id + '">' + visWordHTML(p) + '</button>'
      : '<figure class="vb"><button class="vb-pic" data-visopen="' + p.id + '" style="aspect-ratio:' +
        (p.w || 4) + '/' + (p.h || 3) + '" aria-label="' + esc(p.caption || 'Open this photo') + '">' + picHTML(p) + '</button>') +
      '<button class="vb-fav' + (p.fav ? ' on' : '') + '" data-visfav="' + p.id + '" aria-pressed="' + !!p.fav + '" ' +
        'aria-label="' + (p.kind ? 'Keep at the front' : 'Keep on Home') + '" title="' + (p.kind ? 'Keep at the front' : 'Keep on Home') + '">' + ROOM_ICON.commitments + '</button>' +
      (p.caption ? '<figcaption>' + esc(p.caption) + '</figcaption>' : '') + '</figure>').join('') + '</div>';
  }
  function visionEditorHTML(){
    const p = visFind(visEdit);
    if (!p) return '';
    return '<div class="modal-back" data-visclose></div><div class="modal vb-modal">' +
      '<div class="vb-big">' + picHTML(p) + '</div>' +
      '<label class="fld"><span>What is it</span><input id="vb_cap" type="text" maxlength="80" autocomplete="off" ' +
        'placeholder="Lisbon in April" value="' + esc(p.caption || '') + '"></label>' +
      '<div class="modal-actions"><button class="ghost danger" data-visdel="' + p.id + '">Take it down</button>' +
        '<button class="ghost" data-visfav="' + p.id + '">' + (p.fav ? 'Off Home' : 'Keep on Home') + '</button>' +
        '<span style="flex:1"></span><button class="go" data-visclose>Done</button></div></div>';
  }

  /* ---------- the family room ----------
     Whoever this login wants to keep track of: children, a partner, parents,
     housemates, nobody at all. Athena never assumes which. Nothing is seeded,
     nothing is asked for, and Home says nothing about it until somebody has
     been added.

     It is one person's own picture of their people. It lives in their blob
     like everything else, so nobody added here is told, and nobody else can
     see it. A space two logins share is a different build: SPEC-people.md.

     S.family = {
       name,                                    // what the room is called
       people: [{ id, name, color, pic, bday:{ d, m, y }, facts:[{ k, v }] }],
       plans:  [{ id, title, who:[personId], start, end,
                  date, to,                     // one-off, or a run of days
                  rrule, skip:[] }],            // the shape an event uses
       list:   [{ id, text, doneAt }] }
     who empty means everyone. */
  const FAM_COLORS = ['#E2A9A9', '#C4A8CE', '#8DA9C4', '#9CC0A9', '#E0BE7E', '#D9A08C', '#A9A3D4', '#8FC1C1'];
  // Offered, never required, and never read by anything.
  const FAM_FACTS = ['Clothes size', 'Shoe size', 'Allergies', 'School or work', 'Doctor', 'Gift ideas'];
  function fam(){
    const f = S.family || (S.family = {});
    f.people = f.people || []; f.plans = f.plans || []; f.list = f.list || [];
    return f;
  }
  const famName = () => (fam().name || '').trim() || 'Family';
  const famPerson = id => fam().people.find(p => p.id === id);
  const famPlan = id => fam().plans.find(p => p.id === id);
  let famEdit = null;        // { kind:'person'|'plan'|'room', ... } a copy, until saved
  let famErr = '', famShift = 0;

  function famOn(pl, D){
    const dk = dayKey(D);
    if (pl.rrule) return occursOn(pl, D);
    return dk >= pl.date && dk <= (pl.to || pl.date);
  }
  const famPlansOn = (D, pid) => fam().plans
    .filter(pl => famOn(pl, D) && (pid === undefined || (pid ? pl.who.indexOf(pid) >= 0 : !pl.who.length)))
    .sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')) || a.title.localeCompare(b.title));
  const famWhen = pl => pl.start ? clockOf(pl.start) + (pl.end ? ' to ' + clockOf(pl.end) : '') : '';
  const famWho = pl => pl.who.length ? pl.who.map(famPerson).filter(Boolean).map(p => p.name).join(', ') : 'Everyone';

  /* A birthday is kept as a day and a month, with the year only if she knows
     it. It is worked out as a countdown each time rather than copied into the
     list, so correcting it here corrects it everywhere. 2000 stands in for a
     year nobody gave, because it is a leap year and the 29th has to survive. */
  const famBirthdays = () => fam().people.filter(p => p.bday).map(p => ({
    id: 'fb_' + p.id, person: p.id, title: p.name + '\u2019s birthday', yearly: true, noYear: !p.bday.y,
    date: (p.bday.y || 2000) + '-' + pad(p.bday.m) + '-' + pad(p.bday.d), col: tint(p.color), pic: p.pic || '' }));

  const famFace = p => {
    const pic = p.pic && visFind(p.pic);
    return '<span class="fm-face" style="--ac:' + tint(p.color) + '">' +
      (pic ? picHTML(pic) : esc(p.name.trim().charAt(0).toUpperCase())) + '</span>';
  };

  const famFaces = pl => pl.who.length ? pl.who.map(famPerson).filter(Boolean).slice(0, 3).map(famFace).join('')
    : '<span class="fm-face all">' + ROOM_ICON.family + '</span>';

  // One short line under a name: what they have on today, else what is coming.
  function famLine(p, now){
    const on = famPlansOn(now, p.id).concat(famPlansOn(now, ''));
    if (on.length) return on[0].title + (on[0].start ? ', ' + clockOf(on[0].start) : '') + (on.length > 1 ? ' +' + (on.length - 1) : '');
    const b = famBirthdays().find(x => x.person === p.id);
    const n = b ? cdDays(b, now) : 999;
    return n === 0 ? 'Birthday today' : n === 1 ? 'Birthday tomorrow' : n <= 60 ? 'Birthday in ' + n + ' sleeps' : 'Nothing on today';
  }

  function famListHTML(){
    const l = fam().list, done = l.filter(x => x.doneAt).length;
    return '<div class="fm-add"><input id="fml_text" type="text" maxlength="120" autocomplete="off" placeholder="Milk, permission slip, a present\u2026" aria-label="Add to the list">' +
      '<button class="go" data-fmlistadd>Add</button></div>' +
      (l.length ? '<ul class="fm-list">' + l.map(x => '<li class="' + (x.doneAt ? 'on' : '') + '">' +
          '<button class="ar-tick" data-fmlisttick="' + x.id + '" aria-label="' + (x.doneAt ? 'Put back ' : 'Tick off ') + esc(x.text) + '"></button>' +
          '<span>' + esc(x.text) + '</span><button class="del" data-fmlistdel="' + x.id + '" aria-label="Remove ' + esc(x.text) + '">\u00d7</button></li>').join('') + '</ul>'
        : '<p class="hm-calm">Nothing on it.</p>') +
      (done ? '<button class="linkish hm-more" data-fmlistclear>Clear ' + (done === 1 ? 'the one' : 'the ' + done) + ' ticked off</button>' : '');
  }

  function famWeekHTML(now){
    const people = fam().people, days = [], today = dayKey(now);
    for (let i = 0; i < 7; i++){ const d = parseDay(today); d.setDate(d.getDate() + famShift * 7 + i); days.push(d); }
    const chip = (pl, D) => '<button class="fm-plan" data-fmplan="' + pl.id + '|' + dayKey(D) + '"><b>' + esc(pl.title) + '</b>' +
      (pl.start ? '<small>' + famWhen(pl) + '</small>' : '') + '</button>';
    const rows = [{ id: '', name: 'Everyone' }].concat(people);
    const a = days[0], z = days[6];
    let h = '<section class="hm-card fm-week"><div class="hm-h"><h3>Who is <em>where</em></h3><small>' +
      a.getDate() + ' ' + SHORT[a.getMonth()] + ' to ' + z.getDate() + ' ' + SHORT[z.getMonth()] + '</small>' +
      '<span class="fm-nav"><button class="dnav" data-fmshift="-1" aria-label="Earlier week">\u2039</button>' +
      (famShift ? '<button class="linkish" data-fmshift="0">This week</button>' : '') +
      '<button class="dnav" data-fmshift="1" aria-label="Later week">\u203a</button></span></div>';
    if (panelsOn()){
      h += '<div class="fm-grid" role="table"><div class="fm-row head" role="row"><span role="columnheader"></span>' + days.map(d =>
        '<span role="columnheader" class="' + (dayKey(d) === today ? 'on' : '') + '">' + SD[d.getDay()] + ' <b>' + d.getDate() + '</b></span>').join('') + '</div>' +
        rows.map(p => '<div class="fm-row" role="row" style="--ac:' + (p.id ? tint(p.color) : 'var(--ghost)') + '"><span class="fm-who" role="rowheader">' +
          (p.id ? famFace(p) : '') + esc(p.name) + '</span>' + days.map(d => '<span class="fm-cell" role="cell">' +
            famPlansOn(d, p.id).map(pl => chip(pl, d)).join('') +
            '<button class="fm-plus" data-fmnew="' + p.id + '|' + dayKey(d) + '" aria-label="Add something for ' + esc(p.name) + ' on ' + DAYS[d.getDay()] + '">+</button></span>').join('') + '</div>').join('') + '</div>';
    } else {
      // Eight columns do not fit across a hand. The same week, a day at a time.
      h += '<div class="fm-days">' + days.map(d => {
        const on = famPlansOn(d);
        return '<div class="fm-day' + (dayKey(d) === today ? ' on' : '') + '"><div class="fm-dh"><b>' + (dayKey(d) === today ? 'Today' : DAYS[d.getDay()]) +
          '</b><span>' + d.getDate() + ' ' + SHORT[d.getMonth()] + '</span><button class="fm-plus" data-fmnew="|' + dayKey(d) + '" aria-label="Add something on ' + DAYS[d.getDay()] + '">+</button></div>' +
          on.map(pl => '<button class="fm-line" data-fmplan="' + pl.id + '|' + dayKey(d) + '"><span class="fm-faces">' +
            famFaces(pl) + '</span><span><b>' + esc(pl.title) + '</b><small>' +
            esc(famWho(pl)) + (pl.start ? ' \u00b7 ' + famWhen(pl) : '') + '</small></span></button>').join('') + '</div>';
      }).join('') + '</div>';
    }
    return h + '</section>';
  }

  /* Whether Ask Athena may read this room. Off until whoever owns the login
     turns it on, because the room is mostly about people who were never asked.
     On, a question carries names, birthdays, the open list and a fortnight of
     plans. The things to look up are not in here at all: that is where
     allergies and doctors go, and no answer is worth sending those. */
  const famAskOn = () => !!(S.profile && S.profile.famAsk === true);
  function famBrief(now){
    const f = fam();
    if (!famAskOn() || !(f.people.length || f.list.length)) return [];
    const L = ['', famName() + ' room (read only, you cannot change any of it). People: ' +
      (f.people.map(p => p.name).join(', ') || 'nobody yet') + '.'];
    famBirthdays().sort((a, b) => cdDays(a, now) - cdDays(b, now)).forEach(b => {
      const y = cdYears(b, now);
      L.push('  ' + b.title + ' ' + cdNext(b, now) + (y > 0 ? ', turning ' + y : ''));
    });
    L.push('Their plans for the next fourteen days. A day not listed has none:');
    for (let i = 0; i < 14; i++){
      const d = parseDay(dayKey(now)); d.setDate(d.getDate() + i);
      const on = famPlansOn(d);
      if (on.length) L.push('  ' + DAYS[d.getDay()] + ' ' + dayKey(d) + ': ' +
        on.map(pl => pl.title + (pl.start ? ' ' + famWhen(pl) : '') + ' [' + famWho(pl) + ']').join('; '));
    }
    const open = f.list.filter(x => !x.doneAt);
    if (open.length) L.push('On their list: ' + open.map(x => x.text).join('; '));
    // Capped, so a very full family cannot crowd out her own week.
    const s = L.join('\n');
    return [s.length > 3800 ? s.slice(0, 3800) + '\n  (there is more than this)' : s];
  }
  function famAskHTML(){
    const on = famAskOn();
    return '<section class="hm-card fm-ask"><label class="fld chk"><input type="checkbox" data-fmask' + (on ? ' checked' : '') + '>' +
      '<span><b>Let Ask Athena answer questions about this room</b></span></label><p>' + (on
        ? 'When you ask something, the names, birthdays, open list and next two weeks of plans in this room go with your question to the AI that answers it. '
        : 'Off, so Athena knows nothing about this room. Turn it on to ask things like who is picking up on Tuesday. ') +
      'The things you look up, like sizes, allergies and doctors, are never sent. Athena can read this room but not change it.</p></section>';
  }

  function familyView(now){
    const f = fam(), people = f.people, nm = famName();
    let h = '<div class="rm-head"><div><h1>' + (f.name ? '<em>' + esc(nm) + '</em>' : 'Your <em>family</em>') + '</h1>' +
      '<p>Kept by you. Nobody you add is told, and no other login can see it. <button class="linkish" data-fmroom>Rename this room</button></p></div>' +
      (people.length ? '<button class="go" data-fmnew="|' + dayKey(now) + '">Add a plan</button>' : '') + '</div>';
    if (!people.length)
      h += '<button class="hm-card hm-blank blush fm-first" data-fmperson=""><b>Who do you keep track of?</b>' +
        '<p>Children, a partner, a parent, the people you live with. Add one and you get a week showing who is where, ' +
        'birthdays that count themselves down, and somewhere to keep the things you always have to look up.</p>' +
        '<span class="fm-cta">Add someone</span></button>';
    else {
      h += '<div class="fm-people">' + people.map(p => '<button class="fm-card" data-fmperson="' + p.id + '" style="--ac:' + tint(p.color) + '">' +
          famFace(p) + '<b>' + esc(p.name) + '</b><small>' + esc(famLine(p, now)) + '</small></button>').join('') +
        '<button class="fm-card add" data-fmperson=""><span class="fm-face">+</span><b>Add someone</b></button></div>' + famWeekHTML(now);
    }
    h += famSubsHTML(now);
    const bd = famBirthdays().sort((a, b) => cdDays(a, now) - cdDays(b, now)).slice(0, 4);
    h += '<div class="hm-grid fm-two"><section class="hm-card">' + hmHead('The', 'list', '', f.list.filter(x => !x.doneAt).length || '') + famListHTML() + '</section>' +
      (bd.length ? '<section class="hm-card butter">' + hmHead('Next', 'birthdays', 'countdowns') + '<ul class="hm-next">' + bd.map(b => {
        const n = cdDays(b, now), y = cdYears(b, now);
        return '<li><i style="background:' + b.col + '"></i><b>' + esc(famPerson(b.person).name) + (y > 0 ? ', turning ' + y : '') + '</b><span>' +
          goalDate(cdNext(b, now)) + ' \u00b7 ' + (n === 0 ? 'today' : n === 1 ? 'tomorrow' : n + ' sleeps') + '</span></li>';
      }).join('') + '</ul></section>' : '') + '</div>';
    if (people.length || f.list.length) h += famAskHTML();
    return h;
  }

  // Home stays quiet until there is somebody in the room.

  /* ---- editing ---- */
  const famClear = () => Object.keys(drafts).filter(k => k.indexOf('fm_') === 0).forEach(clearDraft);
  function famOpen(e){ famErr = ''; famClear(); famEdit = e; render(); }
  const famClose = () => famOpen(null);
  function famOpenPerson(id){
    const p = id && famPerson(id), n = fam().people.length;
    famOpen(p ? Object.assign({ kind: 'person' }, JSON.parse(JSON.stringify(p)))
      : { kind: 'person', id: '', name: '', color: FAM_COLORS[n % FAM_COLORS.length], pic: '', bday: null, facts: [] });
  }
  function famOpenPlan(spec){
    const cut = spec.split('|'), pl = famPlan(cut[0]);
    if (pl){
      const r = pl.rrule;
      famOpen({ kind: 'plan', id: pl.id, on: cut[1], title: pl.title, who: pl.who.slice(), start: pl.start || '', end: pl.end || '',
        rep: !r ? (pl.to ? 'span' : 'once') : r.interval === 2 ? 'fortnightly' : 'weekly',
        date: r ? cut[1] : pl.date, to: pl.to || '', days: r ? r.weekdays.slice() : [parseDay(pl.date).getDay()] });
    } else {
      famOpen({ kind: 'plan', id: '', on: '', title: '', who: famPerson(cut[0]) ? [cut[0]] : [], start: '', end: '',
        rep: 'once', date: cut[1], to: '', days: [parseDay(cut[1]).getDay()] });
    }
  }
  /* What is on the form goes into the copy before anything redraws it, and the
     remembered keystrokes are dropped with it: the rows are numbered, so
     removing one would otherwise put its words into the next. */
  function famSync(){
    const e = famEdit, v = id => { const el = document.getElementById(id); return el ? el.value : ''; };
    if (!e || !document.getElementById('fm_name')) return;
    e.typed = v('fm_name').trim().slice(0, 60);
    if (e.kind === 'person'){
      e.name = e.typed;
      const d = +v('fm_bd'), m = +v('fm_bm'), y = +v('fm_by');
      e.bday = d || m || y ? { d: d, m: m, y: y || 0 } : null;
      e.facts = e.facts.map((x, i) => ({ k: v('fm_k' + i).slice(0, 40), v: v('fm_v' + i).slice(0, 200) }));
    } else if (e.kind === 'plan'){
      e.title = e.typed; e.rep = v('fm_rep'); e.date = v('fm_date') || e.date;
      if (document.getElementById('fm_to')) e.to = v('fm_to');
      e.start = v('fm_start'); e.end = v('fm_end');
    } else e.name = e.typed;
    famClear();
  }
  const famFail = msg => { famErr = msg; render(); };
  function famSave(){
    famSync();
    const e = famEdit, f = fam();
    if (e.kind === 'room'){ f.name = e.name.slice(0, 24); save(); famClose(); return; }
    if (e.kind === 'person'){
      if (!e.name) return famFail('Give them a name first.');
      const b = e.bday;
      if (b && (!b.d || !b.m)) return famFail('A birthday needs a day and a month. The year is up to you.');
      if (b && b.d > new Date(b.y || 2000, b.m, 0).getDate()) return famFail('There is no ' + ord(b.d) + ' of ' + MON[b.m - 1] + (b.y ? ' in ' + b.y : '') + '.');
      if (b && b.y && (b.y < 1900 || b.y > clock().getFullYear())) return famFail('That year does not look right. Leave it empty if you are not sure.');
      const rec = { id: e.id || 'fp_' + uid8(), name: e.name, color: e.color, pic: e.pic || '', bday: b,
        facts: e.facts.filter(x => x.k.trim() || x.v.trim()) };
      const at = f.people.findIndex(p => p.id === rec.id);
      if (at >= 0) f.people[at] = rec; else f.people.push(rec);
      save(); famClose(); return;
    }
    if (!e.title) return famFail('What is it called?');
    if (e.end && !e.start) return famFail('It has a finish but no start.');
    if (e.end && e.end <= e.start) return famFail('It finishes before it starts. For something overnight, choose several days.');
    const again = e.rep === 'weekly' || e.rep === 'fortnightly';
    if (again && !e.days.length) return famFail('Pick at least one day.');
    if (e.rep === 'span' && !(e.to > e.date)) return famFail('The last day has to come after the first.');
    const was = famPlan(e.id), old = was && was.rrule, every = e.rep === 'fortnightly' ? 2 : 1;
    const rec = { id: e.id || 'fl_' + uid8(), title: e.title, who: e.who.filter(famPerson), start: e.start, end: e.end,
      date: again ? '' : e.date, to: e.rep === 'span' ? e.to : '', skip: (again && was && was.skip) || [],
      // Correcting a name must not move a fortnight onto the other week, so an
      // unchanged pattern keeps the date it has always been counted from.
      rrule: !again ? null : { freq: 'weekly', interval: every, weekdays: e.days.slice().sort(), monthday: 1, until: null,
        from: old && old.interval === every && e.date === e.on ? old.from : weekKey(parseDay(e.date)) } };
    const at = f.plans.findIndex(p => p.id === rec.id);
    if (at >= 0) f.plans[at] = rec; else f.plans.push(rec);
    save(); famClose();
  }
  function famRemove(){
    const e = famEdit, f = fam();
    if (e.kind === 'person'){
      markUndo(e.name + ' removed');
      f.people = f.people.filter(p => p.id !== e.id);
      // A plan that was only theirs goes too. Left behind it would name nobody,
      // and naming nobody means everybody.
      f.plans = f.plans.filter(pl => !(pl.who.length === 1 && pl.who[0] === e.id));
      f.plans.forEach(pl => { pl.who = pl.who.filter(id => id !== e.id); });
    } else { markUndo('Plan removed'); f.plans = f.plans.filter(pl => pl.id !== e.id); }
    save(); famClose();
  }
  function famSkip(){
    const pl = famPlan(famEdit.id);
    if (!pl || !pl.rrule) return;
    markUndo('Skipped just that once');
    pl.skip = (pl.skip || []).concat(famEdit.on); save(); famClose();
  }
  // Somebody has to do the driving. Hands it to the ordinary event editor,
  // filled in, so it lands in the day only if she says so there.
  function famToDay(){
    famSync();
    const e = famEdit, who = e.who.map(famPerson).filter(Boolean).map(p => p.name).join(', ');
    famEdit = null; famClear();
    openEditor({ date: e.on || e.date, title: e.title + (who ? ' (' + who + ')' : '') });
    if (e.start){ editing.start = e.start; editing.end = e.end || fmtM(Math.min(1439, mins(e.start) + 60)); }
    if (e.rep === 'weekly' || e.rep === 'fortnightly'){ editing.repeat = e.rep; editing.weekdays = e.days.slice(); }
    render();
  }

  function familyEditorHTML(){
    const e = famEdit, opt = (v, l, on) => '<option value="' + v + '"' + (on ? ' selected' : '') + '>' + l + '</option>';
    let h = '<div class="modal-back" data-fmclose></div><div class="modal fm-modal"><div class="modal-h">';
    if (e.kind === 'room'){
      h += 'What do you call this room?</div><label class="fld"><span>Family, Household, My people, a surname</span>' +
        '<input id="fm_name" type="text" maxlength="24" autocomplete="off" placeholder="Family" value="' + esc(e.name) + '"></label>';
    } else if (e.kind === 'person'){
      const b = e.bday || {}, pics = visPics();
      h += (e.id ? esc(famPerson(e.id).name) : 'Add someone') + '</div>' +
        '<label class="fld"><span>Name</span><input id="fm_name" type="text" maxlength="60" autocomplete="off" placeholder="What you call them" value="' + esc(e.name) + '"></label>' +
        '<div class="fld"><span>Their colour</span><div class="fm-cols">' + FAM_COLORS.map((c, i) => '<button class="' + (c === e.color ? 'on' : '') +
          '" data-fmcol="' + c + '" style="background:' + tint(c) + '" aria-label="Colour ' + (i + 1) + '" aria-pressed="' + (c === e.color) + '"></button>').join('') + '</div></div>' +
        '<div class="fld"><span>Birthday, if you want it counted down</span><div class="fm-bd">' +
          '<select id="fm_bd" aria-label="Day">' + opt('', 'Day', !b.d) + Array.from({ length: 31 }, (_, i) => opt(i + 1, i + 1, b.d === i + 1)).join('') + '</select>' +
          '<select id="fm_bm" aria-label="Month">' + opt('', 'Month', !b.m) + MON.map((m, i) => opt(i + 1, m, b.m === i + 1)).join('') + '</select>' +
          '<input id="fm_by" type="number" inputmode="numeric" placeholder="Year" aria-label="Year, optional" value="' + (b.y || '') + '"></div></div>' +
        (pics.length ? '<div class="fld"><span>A photo from your board</span><div class="cd-pics"><button class="cd-pic' + (e.pic ? '' : ' on') + '" data-fmpic="">None</button>' +
          pics.map(p => '<button class="cd-pic' + (e.pic === p.id ? ' on' : '') + '" data-fmpic="' + p.id + '" aria-label="' + esc(p.caption || 'A photo') + '">' + picHTML(p) + '</button>').join('') + '</div></div>' : '') +
        '<div class="fld"><span>Things you always have to look up</span>' + e.facts.map((x, i) => '<div class="fm-fact">' +
          '<input id="fm_k' + i + '" type="text" maxlength="40" autocomplete="off" placeholder="What" aria-label="What" value="' + esc(x.k) + '">' +
          '<input id="fm_v' + i + '" type="text" maxlength="200" autocomplete="off" placeholder="The answer" aria-label="The answer" value="' + esc(x.v) + '">' +
          '<button class="del" data-fmfactdel="' + i + '" aria-label="Remove this line">\u00d7</button></div>').join('') +
        '<div class="fm-sugg">' + FAM_FACTS.filter(k => !e.facts.some(x => x.k === k)).map(k => '<button class="asktip" data-fmfact="' + k + '">+ ' + k + '</button>').join('') +
          '<button class="asktip" data-fmfact="">+ Something else</button></div></div>';
    } else {
      const again = e.rep === 'weekly' || e.rep === 'fortnightly';
      h += (e.id ? 'Change the plan' : 'Add a plan') + '</div>' +
        '<label class="fld"><span>What is on</span><input id="fm_name" type="text" maxlength="60" autocomplete="off" placeholder="Swimming, late shift, away for work" value="' + esc(e.title) + '"></label>' +
        '<div class="fld"><span>Who</span><div class="fm-pick"><button class="' + (e.who.length ? '' : 'on') + '" data-fmwho="" aria-pressed="' + !e.who.length + '">Everyone</button>' +
          fam().people.map(p => '<button class="' + (e.who.indexOf(p.id) >= 0 ? 'on' : '') + '" data-fmwho="' + p.id + '" aria-pressed="' + (e.who.indexOf(p.id) >= 0) + '" style="--ac:' + tint(p.color) + '">' + esc(p.name) + '</button>').join('') + '</div></div>' +
        '<div class="fld two"><label><span>How often</span><select id="fm_rep">' + [['once', 'Just the once'], ['span', 'Several days'], ['weekly', 'Every week'], ['fortnightly', 'Every second week']]
          .map(o => opt(o[0], o[1], o[0] === e.rep)).join('') + '</select></label>' +
        '<label><span>' + (e.rep === 'span' ? 'First day' : again ? 'Starting the week of' : 'Which day') + '</span><input id="fm_date" type="date" value="' + esc(e.date) + '"></label></div>' +
        (e.rep === 'span' ? '<label class="fld"><span>Last day</span><input id="fm_to" type="date" min="' + esc(e.date) + '" value="' + esc(e.to) + '"></label>' : '') +
        (again ? weekdayRowHTML(e.days, 'fmwd', 'fmwdall') : '') +
        '<div class="fld two"><label><span>From, if it has a time</span><input id="fm_start" type="time" value="' + esc(e.start) + '"></label>' +
        '<label><span>Until</span><input id="fm_end" type="time" value="' + esc(e.end) + '"></label></div>' +
        (e.id ? '<div class="fm-sugg"><button class="asktip" data-fmtoday>Copy it into my own day</button>' +
          (again ? '<button class="asktip" data-fmskip>Not on ' + goalDate(e.on) + '</button>' : '') + '</div>' : '');
    }
    return h + (famErr ? '<p class="ai-error">' + esc(famErr) + '</p>' : '') + '<div class="modal-actions">' +
      (e.id ? '<button class="ghost danger" data-fmdel>Remove</button>' : '') + '<span style="flex:1"></span>' +
      '<button class="ghost" data-fmclose>Cancel</button><button class="go" data-fmsave>Save</button></div></div>';
  }

  /* ---------- Home ----------
     Where you arrive. Nothing on it is new information: every card is a window
     into a room, and everything you would tick in that room ticks from here. */
  function homeNeeds(now){
    const today = dayKey(now);
    return openTasks(now).filter(tk => {
      if (tk.hold && tk.id !== justDone) return false;
      if (!tk.repeat) return !!tk.due && tk.due <= today;
      // A daily one, or one that named today. A plain weekly task has all week
      // and would sit here for seven days looking late.
      return taskAvailableOn(tk, now) && (tk.repeat.freq === 'daily' || !!repDays(tk) || !!repMonthday(tk));
    }).sort(taskSorter(now));
  }
  function homeAhead(now){
    const t = now.getHours() * 60 + now.getMinutes();
    return blocksForDate(now).filter(b => !b.allDay && b.s && mins(b.e) > t)
      .map(b => ({ s: mins(b.s), e: mins(b.e), t: b.t, col: catColor(b.c) }))
      .concat(meetingsOn(now).filter(m => !isBanner(m) && m.em > t)
        .map(m => ({ s: m.sm, e: m.em, t: m.ev.title || m.ev.subject || 'Busy', col: 'var(--meet)' })))
      .sort((a, b) => a.s - b.s || a.e - b.e);
  }
  // The goal with the nearest date that is still being climbed.
  const homeGoal = () => (S.goals || []).filter(g => !g.summitAt)
    .sort((a, b) => String(a.by || '9999').localeCompare(String(b.by || '9999')))[0];

  function homeWeekHTML(now){
    // Two behind, four ahead. Monday to Sunday would be a row of days already
    // gone by the time the weekend comes round.
    const mon = new Date(now), today = dayKey(now);
    mon.setDate(mon.getDate() - 2);
    let h = '<div class="hm-week">';
    for (let i = 0; i < 7; i++){
      const d = new Date(mon); d.setDate(mon.getDate() + i);
      const dk = dayKey(d), seen = {};
      blocksForDate(d).forEach(b => { if (b.c) seen[b.c] = 1; });
      const cats = Object.keys(seen).slice(0, 4);
      const cd = cdEvery().find(c => cdNext(c, now) === dk);
      h += '<button class="' + (dk === today ? 'on' : dk < today ? 'was' : '') + '" data-homeday="' + dk + '" ' +
        'aria-label="' + DAYS[d.getDay()] + ' ' + d.getDate() + (cd ? ', ' + esc(cd.title) : '') + '">' +
        '<small>' + SD[d.getDay()] + '</small><b>' + d.getDate() + '</b><span>' +
        (cd ? '<i class="star" title="' + esc(cd.title) + '">\u2665</i>'
            : cats.map(c => '<i style="background:' + catColor(c) + '"></i>').join('')) + '</span></button>';
    }
    return h + '</div>';
  }

  const hmHead = (title, lean, room, side) => '<div class="hm-h"><h3>' + title +
    (lean ? ' <em>' + lean + '</em>' : '') + '</h3>' + (side ? '<small>' + side + '</small>' : '') +
    (room ? '<button class="linkish" data-room="' + room + '">Open</button>' : '') + '</div>';

  /* ---------- Home, in blocks ----------
     S.profile.home = { big: [[id, w, h], ...], small: [...] }, and nothing at
     all until somebody moves something. Two layouts, because a block that is
     half of a laptop is not half of a phone. What is not in the list has been
     put away and waits in the tray.

     A height is a number of short rows rather than a number of squares, so a
     block can be made to fit what is in it instead of the nearest size up. */
  const HW_PULL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7l10 10M7 12V7h5M17 12v5h-5"/></svg>';
  const HW_ROW = 40, HW_GAP = 14, HW_TALL = 16;
  const HW_DOTS = '<svg viewBox="0 0 24 24" fill="currentColor">' + [[8, 6], [16, 6], [8, 12], [16, 12], [8, 18], [16, 18]].map(p =>
    '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="1.9"/>').join('') + '</svg>';
  const hwKey = () => paned() ? 'small' : 'big';
  const hwCols = () => paned() ? 2 : 4;
  let homeEdit = false, homePick = null, hwDrag = null, hwHold = null, hwHeld = false;

  /* id: [name, least wide on a laptop, least tall, tint, what it says].
     grow is for the ones that are a sentence or a row of buttons rather than a
     list: those are never shown shorter than what is in them. */
  function homeBlocks(){
    const all = {
      photos: { label: 'Photo strip', w: 2, h: 2, bare: 1, html: hwPhotos },
      hello: { label: 'Greeting', w: 2, h: 2, bare: 1, grow: 1, html: hwHello },
      week: { label: 'Your week', w: 2, h: 2, bare: 1, grow: 1, html: now => homeWeekHTML(now) },
      ask: { label: 'Ask Athena', w: 2, h: 2, bare: 1, grow: 1, html: (now, w, h) => '<div class="askbig' + (h < 3 ? ' slimask' : '') + '">' + askBarHTML() + '</div>' },
      rocks: { label: 'Rocks', w: 1, h: 3, grow: !!rockEdit, html: hwRocks },
      hard: { label: 'Must not miss', w: 2, h: 2, tint: 'warn', grow: 1, html: now => hardBannerHTML(now) },
      needs: { label: 'Needs you', w: 1, h: 2, html: hwNeeds },
      next: { label: 'What is next', w: 1, h: 2, tint: 'lilac', html: hwNext },
      habits: { label: 'Habits', w: 1, h: 2, tint: 'blush', html: hwHabits },
      family: { label: famName(), w: 1, h: 2, tint: 'mint', html: hwFamily },
      count: { label: 'Countdown', w: 1, h: 2, bare: 1, html: hwCount },
      climb: { label: 'The climb', w: 1, h: 2, html: hwClimb },
      scratch: { label: 'Scratchpad', w: 1, h: 3, grow: parkOpen !== null || parkEdit !== null, html: hwScratch },
      areas: { label: 'All your areas', w: 1, h: 2, bare: 1, html: hwAreas },
      quick: { label: 'Quick buttons', w: 1, h: 1, bare: 1, grow: 1, html: hwQuick },
      vision: { label: 'Vision board', w: 1, h: 2, bare: 1, html: hwVision },
      note: { label: 'Pinned note', w: 1, h: 2, tint: 'butter', html: hwNote },
      timer: { label: 'Focus timer', w: 1, h: 2, html: hwTimer }
    };
    // Both have a button of their own under the thumb on a phone.
    if (paned()){ delete all.ask; delete all.scratch; }
    const names = Object.keys(all).map(k => all[k].label.trim().toLowerCase());
    (S.categories || []).forEach(c => { all['area:' + c.id] = {
      label: names.indexOf(String(c.label || '').trim().toLowerCase()) >= 0 ? c.label + ' area' : c.label || 'Unnamed', w: 1, h: 2, ac: catColor(c.id),
      html: (now, w, h) => hwArea(c, now, h) }; });
    return all;
  }

  function homeStart(){
    // Nothing is given room for something that is not there yet.
    const pics = visFront(1).length ? 3 : 2, people = fam().people.length;
    return paned()
      ? [['photos', 2, pics], ['hello', 2, 2], ['week', 2, 2], ['rocks', 2, 5], ['hard', 2, 2], ['needs', 2, 6], ['next', 2, 3], ['habits', 2, 6],
         ['count', 2, 4], ['climb', 2, 5], ['areas', 2, 7], ['quick', 2, 2]].concat(people ? [['family', 2, 4]] : [])
      : [['photos', 4, pics], ['hello', 4, 2], ['week', 4, 2], ['ask', 4, 3], ['rocks', 2, 5], ['next', 1, 5], ['count', 1, 5],
         ['hard', 4, 2], ['needs', 2, 5], ['habits', 2, 5], ['climb', 2, 5]].concat(people ? [['scratch', 1, 5], ['family', 1, 5]] : [['scratch', 2, 5]], [ ['areas', 4, 3], ['quick', 4, 1]]);
  }

  /* What is on Home and how big. Read defensively: an area can be deleted, and
     a phone can be handed a layout saved by a newer version than its own. */
  function homeLayout(){
    if (hwDrag && hwDrag.list) return hwDrag.list;
    const kept = S.profile && S.profile.home && S.profile.home[hwKey()];
    const all = homeBlocks(), cols = hwCols(), seen = {};
    let from = Array.isArray(kept) ? kept : homeStart();
    // Saved before Must not miss was a block. Nobody has put it away, so it
    // goes in where it starts, just above what needs doing.
    if (from === kept && !((S.profile.home.v || {})[hwKey()] >= 2) && !kept.some(x => x && x[0] === 'hard')){
      const at = kept.findIndex(x => x && x[0] === 'needs'), i = at < 0 ? kept.length : at;
      from = kept.slice(0, i).concat([['hard', cols, 2]], kept.slice(i));
    }
    return from.filter(x => Array.isArray(x) && all[x[0]] && !seen[x[0]] && (seen[x[0]] = 1))
      .map(x => hwSized({ id: x[0], w: x[1], h: x[2] }, all, cols));
  }
  function hwSized(x, all, cols){
    const d = all[x.id], fit = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(n)) || lo));
    return { id: x.id, w: fit(x.w, Math.min(d.w, cols), cols), h: fit(x.h, d.h, HW_TALL) };
  }
  function homeSave(list){
    if (!S.profile) S.profile = blank().profile;
    const was = S.profile.home || {}, key = hwKey();
    S.profile.home = Object.assign({}, was, { [key]: list.map(x => [x.id, x.w, x.h]), v: Object.assign({}, was.v, { [key]: 2 }) });
    save(); render();
  }
  function hwOff(id){ if (homePick === id) homePick = null; homeSave(homeLayout().filter(x => x.id !== id)); }
  function hwOn(id){
    const all = homeBlocks(); if (!all[id]) return;
    if (paned()) homePick = id;
    const was = homeStart().find(x => x[0] === id) || [id, paned() || all[id].w > 1 ? 2 : 1, 4];
    homeSave(homeLayout().filter(x => x.id !== id).concat(hwSized({ id: id, w: was[1], h: was[2] }, all, hwCols())));
    hwFocus(id); hwShow();
  }
  // From the keyboard, or anything else that is not a drag.
  function hwNudge(id, by, dw, dh){
    const l = homeLayout(), i = l.findIndex(x => x.id === id); if (i < 0) return;
    if (by){ const j = i + by; if (j < 0 || j >= l.length) return; l.splice(j, 0, l.splice(i, 1)[0]); }
    else l[i] = hwSized({ id: id, w: l[i].w + dw, h: l[i].h + dh }, homeBlocks(), hwCols());
    homeSave(l); hwFocus(id);
  }
  const hwEl = id => document.getElementById('hw_' + id);
  function hwFocus(id){ const el = hwEl(id); if (el){ el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest' }); } }

  /* ---- one block, with buttons ----
     Pulling a corner is a fine way to size something with a mouse. With a
     thumb the corner is under the thumb, and a narrow block on the right has
     no screen left to be pulled into. So a tap picks a block, and what can be
     done to it is along the bottom in words. */
  function hwPick(id){ homePick = id; render(); hwShow(); }
  // How tall it is on the page, which for a sentence can be more than was asked.
  const hwRows = id => { const el = hwEl(id); return el ? Number(el.style.gridRow.replace(/\D/g, '')) || 0 : 0; };
  function hwSize(w, by){
    const l = homeLayout(), i = l.findIndex(x => x.id === homePick); if (i < 0) return;
    l[i] = hwSized({ id: homePick, w: w || l[i].w, h: by ? (hwRows(homePick) || l[i].h) + by : l[i].h }, homeBlocks(), hwCols());
    homeSave(l); hwShow(by > 0);
  }
  function hwShift(by){
    const l = homeLayout(), i = l.findIndex(x => x.id === homePick), j = i + by;
    if (i < 0 || j < 0 || j >= l.length) return;
    homeSave(hwMoved(l, i, j)); hwShow();
  }
  // Kept clear of the bar above it and the buttons below it.
  function hwShow(foot){
    const el = homePick && hwEl(homePick), top = app.querySelector('.hw-tools'), bar = app.querySelector('.hw-pick'); if (!el || !bar) return;
    const r = el.getBoundingClientRect(), lo = (top ? top.getBoundingClientRect().bottom : 0) + 10, hi = bar.getBoundingClientRect().top - 12;
    const up = r.top - lo, down = r.bottom - hi;
    const by = foot ? Math.max(0, down) : up < 0 ? up : down > 0 ? Math.min(down, up) : 0;
    if (by) window.scrollBy(0, by);
  }
  function hwPickHTML(all, list){
    const i = list.findIndex(x => x.id === homePick); if (i < 0) return '';
    const x = list[i], d = all[x.id], cols = hwCols(), least = Math.min(d.w, cols);
    const names = cols === 2 ? ['Half', 'Full'] : ['Quarter', 'Half', 'Three quarters', 'Full'];
    const b = (id, attr, word, off, on) => '<button id="hp_' + id + '" ' + attr + (off ? ' disabled' : '') + (on === undefined ? '' : ' aria-pressed="' + on + '"') + '>' + word + '</button>';
    return '<div class="hw-under"></div><div class="hw-pick" role="group" aria-label="' + esc(d.label) + '"><div class="hp-h"><b>' + esc(d.label) + '</b>' +
      '<button id="hp_shut" class="hp-shut" data-hwunpick aria-label="Close">\u00d7</button></div>' +
      '<div class="hp-r"><span>Width</span>' + names.map((n, k) => b('w' + (k + 1), 'data-hwwide="' + (k + 1) + '"', n, k + 1 < least, x.w === k + 1)).join('') + '</div>' +
      '<div class="hp-r"><span>Height</span>' + b('less', 'data-hwtall="-1"', 'Shorter', x.h <= d.h) + b('more', 'data-hwtall="1"', 'Taller', x.h >= HW_TALL) + '</div>' +
      '<div class="hp-r"><span>Move</span>' + b('up', 'data-hwshift="-1"', 'Up', !i) + b('down', 'data-hwshift="1"', 'Down', i === list.length - 1) +
        b('off', 'data-hwoff="' + esc(x.id) + '"', 'Put away') + '</div></div>';
  }

  /* ---- what each one says ----
     w and h are what it has been given. A list is always written out whole and
     cut to fit once it is on the page, because only the page knows how many
     lines "Finish the January content plan" takes. */
  const hwList = (items, rows, room, word) => '<div class="hw-fit" data-fit="' + items + '" data-word="' + (word || 'more') + '">' + rows + '</div>' +
    '<button class="linkish hw-more" data-room="' + esc(room) + '" hidden></button>';
  const hwCalm = t => '<p class="hm-calm">' + t + '</p>';

  function hwPhotos(){
    const pics = visFront(7);
    return pics.length
      ? '<div class="hm-strip">' + pics.map(p => '<button data-room="vision" aria-label="' + esc(p.caption || 'Your vision board') + '">' + picHTML(p) + '</button>').join('') + '</div>'
      : '<button class="hm-strip empty" data-visadd><span></span><span></span><span></span><span></span><b>Put your own photos here</b></button>';
  }
  function hwVision(now, w, h){
    const all = visSort(visAll());
    if (!all.length) return '<button class="hm-card hm-blank blush" data-visadd><b>Your vision board</b>' + (h < 4 ? '' : '<p>Choose a photo and it lives here.</p>') + '</button>';
    const n = Math.min(all.length, w * Math.max(1, Math.floor(h / 3)));
    // With room for only some of them, a different few come forward each day.
    const day = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);
    return '<div class="hw-wall" style="--n:' + Math.min(n, w) + '">' + Array.from({ length: n }, (_, i) => all[(day + i) % all.length]).map(p =>
      '<button data-room="vision" aria-label="' + esc(visSay(p) || 'Your vision board') + '">' + visTile(p) + '</button>').join('') + '</div>';
  }
  function homeTools(){
    return briefBtnHTML('cog spk') + (paned() ? '<button class="cog mag" data-search aria-label="Find anything">' + MAG + '</button>' +
      '<button class="cog" data-settings aria-label="Settings">' + COG + '</button>' : '');
  }
  function hwHello(now){
    const hr = now.getHours(), part = hr < 12 ? 'morning' : hr < 17 ? 'afternoon' : 'evening';
    const name = ((S.profile && S.profile.name) || '').trim();
    const doy = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);
    const known = knownLine(now), line = LINES[doy % LINES.length];
    return '<div class="hm-top"><div class="hm-hi"><h1>Good <em>' + part + (name ? ',' : '') + '</em>' +
      (name ? ' ' + esc(name) : '') + '</h1><p>' + DAYS[now.getDay()] + ' ' + now.getDate() + ' ' + MON[now.getMonth()] +
      ' \u00b7 ' + clockOf(pad(hr) + ':' + pad(now.getMinutes())) + '</p>' +
      '<p class="hm-line">' + esc(known || line.t) + (!known && line.by ? ' <cite>' + esc(line.by) + '</cite>' : '') + '</p></div>' +
      '<div class="hm-ring">' + dayProgressHTML() + '<div class="greetbtns">' + homeTools() + '</div></div></div>';
  }
  function hwRocks(now, w, h){
    const dk = dayKey(now), list = rocksOn(dk) || [];
    if (!list.length) return hmHead('Today\u2019s', 'rocks') + (morningPromptHTML(now) ||
      hwCalm('Nothing set yet.') + '<button class="linkish hw-do" data-mopen>Set the day</button>');
    if (rockEdit || (h >= 5 && w > 1)) return rocksHTML(now);
    // Too small for the whole card, so how it is going and what is left first.
    const kept = list.filter(r => rockDone(r, now)).length;
    const rows = list.map((r, i) => ({ r: r, i: i, on: rockDone(r, now) })).sort((p, q) => p.on - q.on || p.i - q.i);
    return hmHead('Today\u2019s', 'rocks', '', kept + ' of ' + list.length) + hwList('.rkrow', rows.map(x =>
      '<div class="rkrow' + (x.on ? ' done' : '') + (justDone === x.r.id ? ' just' : '') + '"><button class="rk-tick" data-rocktick="' + dk + '|' + x.i + '" aria-label="Tick off ' + esc(x.r.text) + '">' +
      (x.on ? TICK : x.i + 1) + '</button><button class="rk-t" data-rockedit="' + x.i + '"><b>' + esc(x.r.text) + '</b></button></div>').join(''), 'day');
  }
  const hwTask = (tk, now) => {
    const lab = tk.due && !tk.repeat ? dueLabel(tk.due, now, tk.dateType) : null, on = taskDone(tk, now);
    const sub = lab ? lab.text : tk.repeat ? repeatLabel(tk.repeat) : '';
    return '<div class="ar-row' + (lab && lab.late ? ' late' : '') + (on ? ' on' : '') + '" style="--ac:' + catColor(tk.cat) + '">' +
      '<button class="ar-tick" data-tasktoggle="' + tk.id + '|' + dayKey(now) + '" aria-label="Tick off ' + esc(tk.title) + '"></button>' +
      '<button class="ar-t" data-taskedit="' + tk.id + '"><span class="ar-n">' + esc(tk.title) + '</span>' + (sub ? '<em>' + esc(sub) + '</em>' : '') + '</button>' +
      (on ? '' : napBtn(tk.id, tk.title)) + '</div>';
  };
  function hwNeeds(now){
    const needs = homeNeeds(now);
    return hmHead('Needs', 'you', 'tasks', needs.length ? String(needs.length) : '') +
      (needs.length ? hwList('.ar-row', needs.map(tk => hwTask(tk, now)).join(''), 'tasks') : hwCalm('Nothing due and nothing overdue.'));
  }
  function hwNext(now){
    const ahead = homeAhead(now), t = now.getHours() * 60 + now.getMinutes();
    return hmHead('What is', 'next', 'day') + (ahead.length
      ? hwList('li', '<ul class="hm-next">' + ahead.map(x => '<li' + (x.s <= t ? ' class="now"' : '') + '><i style="background:' + x.col + '"></i><b>' + esc(x.t) + '</b><span>' +
          (x.s <= t ? 'until ' + clockOf(fmtM(x.e)) : clockOf(fmtM(x.s))) + '</span></li>').join('') + '</ul>', 'day')
      : hwCalm('Nothing else booked today.'));
  }
  function hwHabits(now){
    const loose = looseHabits(), daily = loose.filter(x => !x.w), weekly = loose.filter(x => x.w);
    if (!loose.length) return hmHead('Every', 'day', 'habits') + hwCalm('No habits yet.');
    const kept = daily.filter(x => isDone(x.id, dayKey(now), x.target)).length;
    return hmHead('Every', 'day', 'habits', daily.length ? kept + ' of ' + daily.length : '') +
      hwList('.chip, h4', (daily.length ? chipsHTML(now, false) : '') + (weekly.length ? '<h4>This week</h4>' + chipsHTML(now, true) : ''), 'habits');
  }
  function hwFamily(now){
    const f = fam(); if (!f.people.length) return '';
    const on = famPlansOn(now), left = f.list.filter(x => !x.doneAt).length;
    return hmHead(esc(famName()), 'today', 'family') + (on.length
      ? hwList('li', '<ul class="fm-today">' + on.map(pl => '<li><span class="fm-faces">' + famFaces(pl) + '</span><span><b>' + esc(pl.title) + '</b><small>' +
          esc(famWho(pl)) + (pl.start ? ' \u00b7 ' + famWhen(pl) : '') + '</small></span></li>').join('') + '</ul>', 'family')
      : hwCalm('Nobody has anything on.')) +
      (left ? '<button class="linkish hw-do" data-room="family">' + left + (left === 1 ? ' thing' : ' things') + ' on the list</button>' : '');
  }
  function hwCount(now, w, h){
    const c = cdAhead(now)[0];
    if (!c) return '<button class="hm-card hm-blank butter" data-cdnew><b>What are you looking forward to?</b>' + (h < 4 ? '' : '<p>Name it and Athena counts the sleeps.</p>') + '</button>';
    return h >= 4 ? cdCardHTML(c, now, w > 1 && h >= 5) : cdCardHTML(c, now, false).replace('class="cdn', 'class="cdn low');
  }
  function hwClimb(now, w, h){
    const g = homeGoal();
    if (!g) return hmHead('The', 'climb', 'goals') + hwCalm('No goal on the go.');
    const pct = Math.round(goalPct(g, now) * 100);
    return hmHead('The', 'climb', 'goals', pct + '%') + '<button class="hm-goal" data-gotogoal="' + g.id + '"><b' + (h < 4 ? ' class="one"' : '') + '>' + esc(g.title) + '</b>' +
      (h >= 4 ? climbHTML(g, now, w < 2) : '<span class="hw-bar"><i style="width:' + pct + '%;background:' + catColor(g.cat) + '"></i></span>') + '</button>';
  }
  function hwScratch(now, w, h){
    const said = parkHTML(dayKey(now), true);
    // Half way through sorting one, so the block grows rather than hiding it.
    return hmHead('Empty your', 'head') + (parkOpen !== null || parkEdit !== null ? said
      : '<div class="hw-park' + (h < 5 ? ' tight' : '') + '">' + hwList('.parked li', said, 'day') + '</div>');
  }
  const hwAreas = now => hwList('.hm-areas > button', '<div class="hm-areas">' + S.categories.map(x => '<button data-room="areas:' + esc(x.id) + '" style="--ac:' +
    catColor(x.id) + '"><b>' + esc(x.label) + '</b><small>' + esc(areaPulse(x.id, now)) + '</small></button>').join('') + '</div>', 'areas');
  function hwArea(c, now, h){
    // What today wants of it first, repeating ones included, then the rest.
    const today = homeNeeds(now).filter(tk => tk.cat === c.id);
    const l = today.concat(areaTasks(c.id, now).map(x => x.tk).filter(tk => today.indexOf(tk) < 0));
    return '<div class="hm-h"><h3>' + esc(c.label) + '</h3><button class="linkish" data-room="areas:' + esc(c.id) + '">Open</button></div>' +
      '<p class="hw-pulse">' + esc(areaPulse(c.id, now)) + '</p>' +
      (h >= 3 && l.length ? hwList('.ar-row', l.map(tk => hwTask(tk, now)).join(''), 'areas:' + c.id) : '');
  }
  function hwQuick(now){
    return '<div class="dayadd hm-do"><button data-mopen>Today\u2019s briefing</button>' + snapBtn('ai-btn') + '<button data-newon="' + dayKey(now) + '">+ New event</button>' +
      '<button class="ai-btn" data-aiopen>\u2726 Dump a list</button>' +
      '<button' + ((now.getHours() >= eveHour() && !tomorrowSorted()) ? ' class="go"' : '') + ' data-tomorrow>Wrap up the day</button></div>';
  }
  function hwNote(){
    const n = notesAll().find(x => x.pinned && !x.archived);
    if (!n) return hmHead('A pinned', 'note', 'notes') + hwCalm('Pin a note and it lives here.');
    const items = (n.items || []);
    return '<div class="hm-h"><h3>' + esc(n.title || 'Pinned note') + '</h3><button class="linkish" data-noteopen="' + esc(n.id) + '">Open</button></div>' +
      (n.kind === 'list'
        ? hwList('li', '<ul class="hw-tick">' + items.map(i => '<li class="' + (i.done ? 'done' : '') + '"><button data-noteitem="' + n.id + ':' + i.id + '" aria-label="' +
            (i.done ? 'Untick ' : 'Tick ') + esc(i.text) + '"><span class="mark">' + TICK + '</span></button><span>' + esc(i.text) + '</span></li>').join('') + '</ul>', 'notes')
        : '<div class="hw-words">' + esc(n.body || '') + '</div>');
  }
  function hwTimer(now, w, h){
    if (h >= 8) return timerHTML();
    const going = timerRunning(), left = timerLeft(), idle = !going && left === timer.mins * 60000;
    return '<div class="hw-clock"><b id="ath-face">' + timerFace(left) + '</b><button class="go" ' + (going ? 'data-timerpause>Pause' : 'data-timerstart>' + (idle ? 'Start' : 'Resume')) + '</button>' +
      (h > 2 && !going && !idle ? '<button class="linkish" data-timerreset>Reset</button>' : '') + '</div>';
  }

  function homeHTML(now){
    const all = homeBlocks(), list = homeLayout().slice();
    let h = slipHTML(now) + (wrapPromptHTML(now) || sessionPromptHTML(now)) + offerHTML(now) + visNote();
    // A clock that has been started is never somewhere you cannot see it, and
    // one that is paused still needs its Resume.
    if (!homeEdit && (timerRunning() || timerLeft() !== timer.mins * 60000) && !list.some(x => x.id === 'timer')) list.unshift({ id: 'timer', w: paned() ? 2 : 1, h: 3 });
    if (homeEdit) h += '<div class="hw-tools"><p><b>Your Home.</b> ' + (paned() ? 'Tap a block to resize it or move it. Your laptop has its own layout.'
        : 'Drag a block to move it, pull its corner to resize it. Your phone has its own layout.') + '</p>' +
      '<button class="ghost" data-hwtray>+ Add</button><button class="ghost" data-hwreset>Put it back</button><button class="go" data-hwdone>Done</button></div>';
    h += '<div class="hw-grid' + (homeEdit ? ' editing' : '') + '" style="--cols:' + hwCols() + '">' + list.map(x => {
      const d = all[x.id], said = d.html(now, x.w, x.h);
      if (!said && !homeEdit) return '';
      const tint = d.tint ? ' ' + d.tint : '';
      return '<section class="hw' + tint + (d.bare ? ' bare' : '') + (d.ac ? ' ac' : '') + (hwDrag && hwDrag.id === x.id ? ' up' : '') + (homeEdit && homePick === x.id ? ' picked' : '') + '" id="hw_' + esc(x.id) + '" data-hw="' + esc(x.id) + '"' +
        (d.grow ? ' data-grow' : '') + ' style="grid-column:span ' + x.w + ';grid-row:span ' + x.h + (d.ac ? ';--ac:' + d.ac : '') + '"' +
        (homeEdit ? ' tabindex="0" role="group" aria-label="' + esc(d.label) + ', ' + x.w + ' wide and ' + x.h + ' tall. Arrow keys move it, Shift and an arrow resizes it, Delete puts it away."' : '') + '>' +
        '<div class="hw-b"' + (homeEdit ? ' inert' : '') + '>' + (said || hwCalm(esc(d.label) + ' shows up here once there is something in it.')) + '</div>' +
        (homeEdit ? '<i class="hw-grip" aria-hidden="true">' + HW_DOTS + '</i><button class="hw-x" data-hwoff="' + esc(x.id) + '" aria-label="Put away ' + esc(d.label) + '">\u00d7</button><i class="hw-rz" aria-hidden="true">' + HW_PULL + '</i>' : '') +
        '</section>';
    }).join('') + '</div>';
    if (homeEdit){
      const away = Object.keys(all).filter(id => !list.some(x => x.id === id));
      h += '<div class="hw-tray" id="hw-tray"><h3>Put away</h3>' + (away.length
        ? '<div>' + away.map(id => '<button data-hwon="' + esc(id) + '">+ ' + esc(all[id].label) + '</button>').join('') + '</div>'
        : hwCalm('Everything is on Home.')) + '</div>' + hwPickHTML(all, list);
    } else {
      h += '<div class="hw-foot"><button class="ghost" data-hwedit>Edit Home</button>' +
        (list.some(x => x.id === 'hello') ? '' : '<span class="greetbtns">' + homeTools() + '</span>') + '</div>';
    }
    return h;
  }

  /* Once it is on the page. Anything that is a sentence is given the rows it
     needs; anything that is a list shows what fits and says how many did not.
     Everything is measured first and changed after, so it costs one layout. */
  function fitHome(){
    const grid = app.querySelector('.hw-grid'); if (!grid) return;
    grid.querySelectorAll('.hw[data-grow]').forEach(el => {
      const b = el.firstElementChild, spare = el.offsetHeight - b.clientHeight;
      const rows = Math.ceil((b.scrollHeight + spare + HW_GAP) / (HW_ROW + HW_GAP) - .02);
      const has = Number(el.style.gridRow.replace(/\D/g, '')) || 1;
      if (rows > has) el.style.gridRow = 'span ' + rows;
      // It is as short as what is in it already.
      const less = rows >= has && homeEdit && el.dataset.hw === homePick && document.getElementById('hp_less');
      if (less) less.disabled = true;
    });
    const jobs = [];
    grid.querySelectorAll('.hw-fit').forEach(f => {
      const more = f.nextElementSibling, box = f.getBoundingClientRect(), edge = f.closest('.hw-b').getBoundingClientRect().bottom;
      // Whatever sits under the list keeps its place.
      let under = 0; for (let n = more.nextElementSibling; n; n = n.nextElementSibling) under += n.offsetHeight + 8;
      const rows = Array.prototype.map.call(f.querySelectorAll(f.dataset.fit), el => ({ el: el, end: el.getBoundingClientRect().bottom, head: el.tagName === 'H4' }));
      jobs.push({ f: f, more: more, rows: rows, room: edge - under, top: box.top });
    });
    jobs.forEach(j => {
      const n = hwFits(j.rows, j.room); if (n === j.rows.length) return;
      j.rows.forEach((r, i) => { if (i >= n) r.el.hidden = true; });
      const left = j.rows.slice(n).filter(r => !r.head).length;
      j.more.textContent = n ? 'and ' + left + ' more' : 'See ' + (left === 1 ? 'it' : 'all ' + left); j.more.hidden = false;
    });
  }
  // How many rows to show in the room there is, leaving a line to say so.
  function hwFits(rows, room){
    if (!rows.length || rows[rows.length - 1].end <= room + 1) return rows.length;
    let n = 0; while (n < rows.length && rows[n].end <= room - 24) n++;
    while (n && rows[n - 1].head) n--;
    return n;
  }

  /* ---- moving and pulling ----
     The order in the list is the only position there is. Blocks flow, the way
     they do on a phone, so nothing can be dropped on top of anything. */
  const hwMoved = (list, from, to) => { const l = list.slice(); l.splice(to, 0, l.splice(from, 1)[0]); return l; };
  // Which way the finger is going: 1 for on down the page, -1 for back up it.
  function hwWay(d){
    const r = d.ref || (d.ref = { x: d.x0, y: d.sy }), dx = d.x - r.x, dy = d.y - r.y;
    if (Math.hypot(dx, dy) < 8) return d.dir || 0;
    d.ref = { x: d.x, y: d.y };
    return Math.sign(Math.abs(dy) >= Math.abs(dx) ? dy : dx);
  }
  const hwStill = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function hwStart(id){ if (view !== 'home') return; homeEdit = true; homePick = id || null; render(); hwShow(); }
  function hwStop(){ homeEdit = false; homePick = null; hwDrag = null; render(); }

  // The block under the finger follows it; the space it will land in stays put.
  function hwCarry(){
    const d = hwDrag, el = d && hwEl(d.id); if (!el || d.pull) return;
    const g = el.parentNode.getBoundingClientRect();
    el.style.transform = 'translate(' + Math.round(d.x - d.gx - g.left - el.offsetLeft) + 'px,' + Math.round(d.y - d.gy - g.top - el.offsetTop) + 'px)';
  }
  function hwOver(){
    const d = hwDrag, el = hwEl(d.id); if (!el) return;
    d.dir = hwWay(d);
    if (d.at && Math.hypot(d.x - d.at.x, d.y - d.at.y) < 18) return;
    const grid = el.parentNode, g = grid.getBoundingClientRect(), y = d.y - g.top;
    // Across the page it is the block that has to be over the other one, not
    // the finger: on a phone the finger is on the dots, away in the corner.
    const x = d.x - d.gx - g.left + el.offsetWidth / 2, all = el.offsetWidth > g.width - 4;
    const kids = Array.prototype.slice.call(grid.children);
    const hit = kids.find(k => k !== el && (all || (x > k.offsetLeft + k.offsetWidth * .08 && x < k.offsetLeft + k.offsetWidth * .92)) && y > k.offsetTop + 8 && y < k.offsetTop + k.offsetHeight - 8);
    if (!hit) return;
    const from = d.list.findIndex(o => o.id === d.id), to = d.list.findIndex(o => o.id === hit.dataset.hw);
    // Past a taller one, the finger is still over it once they have changed
    // places. Without this they would change straight back.
    if (from < 0 || to < 0 || (to - from) * d.dir <= 0) return;
    const was = kids.map(k => [k, k.offsetLeft, k.offsetTop]);
    d.list = hwMoved(d.list, from, to); d.at = { x: d.x, y: d.y };
    grid.insertBefore(el, from < to ? hit.nextSibling : hit);
    if (!hwStill()) was.forEach(o => {
      const dx = o[1] - o[0].offsetLeft, dy = o[2] - o[0].offsetTop;
      if (o[0] !== el && (dx || dy) && o[0].animate) o[0].animate([{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }], { duration: 190, easing: 'cubic-bezier(.2,.7,.3,1)' });
    });
  }
  function hwPull(){
    const d = hwDrag, el = hwEl(d.id); if (!el) return;
    const i = d.list.findIndex(o => o.id === d.id), cw = (el.parentNode.clientWidth + HW_GAP) / hwCols();
    const top = window.scrollY || 0, all = homeBlocks();
    // A phone has only the two widths, so a third of the way is asking for it.
    const over = (d.x - d.x0) / cw, wide = paned() ? Math.sign(over) * Math.floor(Math.abs(over) + .67) : Math.round(over);
    const next = hwSized({ id: d.id, w: d.w + wide, h: d.h + Math.round((d.y + top - d.y0) / (HW_ROW + HW_GAP)) }, all, hwCols());
    if (next.w === d.list[i].w && next.h === d.list[i].h) return;
    d.list = d.list.slice(); d.list[i] = next;
    // Only this block is redrawn, and never the corner being held. A phone can
    // lose track of a finger when what it landed on is taken off the page.
    el.style.gridColumn = 'span ' + next.w; el.style.gridRow = 'span ' + next.h;
    el.firstElementChild.innerHTML = all[d.id].html(clock(), next.w, next.h) || hwCalm(esc(all[d.id].label) + ' shows up here once there is something in it.');
    fitHome();
    if (el.querySelector('img[data-imgpath]')) hydrateImages();
  }
  // Held near the top or the bottom, the page comes along.
  function hwDrift(){
    const d = hwDrag; if (!d || !d.moved) return;
    const by = d.y < 110 && d.y < d.sy ? -9 : d.y > window.innerHeight - 110 && d.y > d.sy ? 9 : 0;
    if (by){ window.scrollBy(0, by); if (d.pull) hwPull(); else { hwOver(); hwCarry(); } }
    requestAnimationFrame(hwDrift);
  }
  function hwListen(){
    const letGo = () => { if (hwHold){ clearTimeout(hwHold.t); hwHold = null; } };
    shell.addEventListener('pointerdown', e => {
      if (view !== 'home' || !e.target.closest) return;
      const el = e.target.closest('.hw'); if (!el) return;
      if (!homeEdit){
        if (e.pointerType !== 'touch' || e.target.closest('input, textarea, select')) return;
        letGo();
        hwHold = { x: e.clientX, y: e.clientY, t: setTimeout(() => { hwHold = null; hwHeld = true; hwStart(el.dataset.hw); }, 600) };
        return;
      }
      if (e.button || hwDrag || e.target.closest('[data-hwoff]')) return;
      const pull = !!e.target.closest('.hw-rz');
      // A finger on the middle of a block is scrolling, so it has the dots.
      if (e.pointerType === 'touch' && !pull && !e.target.closest('.hw-grip')) return;
      e.preventDefault();
      const r = el.getBoundingClientRect(), cw = (el.parentNode.clientWidth + HW_GAP) / hwCols();
      hwDrag = { id: el.dataset.hw, pull: pull, pid: e.pointerId, list: homeLayout(), x: e.clientX, y: e.clientY, sy: e.clientY, x0: e.clientX, y0: e.clientY + (window.scrollY || 0),
        gx: e.clientX - r.left, gy: e.clientY - r.top, w: Math.round((el.offsetWidth + HW_GAP) / cw), h: Math.round((el.offsetHeight + HW_GAP) / (HW_ROW + HW_GAP)) };
      el.focus({ preventScroll: true });
      try { shell.setPointerCapture(e.pointerId); } catch(_){}
    });
    shell.addEventListener('pointermove', e => {
      if (hwHold && Math.hypot(e.clientX - hwHold.x, e.clientY - hwHold.y) > 9) letGo();
      const d = hwDrag; if (!d || e.pointerId !== d.pid) return;
      d.x = e.clientX; d.y = e.clientY;
      if (!d.moved){
        if (Math.hypot(d.x - d.x0, d.y + (window.scrollY || 0) - d.y0) < 5) return;
        d.moved = true; const el = hwEl(d.id), bar = app.querySelector('.hw-pick'); if (el) el.classList.add('up');
        if (bar) bar.hidden = true;
        requestAnimationFrame(hwDrift);
      }
      if (d.pull) hwPull(); else { hwOver(); hwCarry(); }
    });
    shell.addEventListener('pointerup', e => {
      letGo();
      // The finger that opened this is still coming up off the glass.
      if (hwHeld){ hwHeld = false; swallowNextClick(); }
      const d = hwDrag; if (!d || e.pointerId !== d.pid) return;
      hwDrag = null; if (!d.moved) return;
      swallowNextClick(); if (e.pointerType === 'touch' || paned()) homePick = d.id;
      homeSave(d.list); hwFocus(d.id); hwShow();
    });
    shell.addEventListener('pointercancel', e => { letGo(); hwHeld = false; if (hwDrag && e.pointerId === hwDrag.pid){ hwDrag = null; render(); } });
    shell.addEventListener('contextmenu', e => { if ((hwHold || hwHeld) && e.target.closest && e.target.closest('.hw')) e.preventDefault(); });
    shell.addEventListener('keydown', e => {
      if (!homeEdit || view !== 'home') return;
      if (e.key === 'Escape'){ if (app.querySelector('.modal')) return; if (hwDrag){ hwDrag = null; render(); } else if (homePick) hwPick(null); else hwStop(); return; }
      const el = e.target; if (!el.classList || !el.classList.contains('hw')) return;
      const id = el.dataset.hw, on = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (on){ e.preventDefault(); if (e.shiftKey) hwNudge(id, 0, on[0], on[1]); else hwNudge(id, on[0] || on[1], 0, 0); }
      else if (e.key === 'Delete' || e.key === 'Backspace'){ e.preventDefault(); hwOff(id); }
    });
  }

  /* ---------- tasks view ---------- */
  let showDone = false;

  function repeatLabel(rep){
    if (!rep) return '';
    if (rep.freq === 'daily') return 'Daily';
    if (rep.freq === 'monthly') return +rep.monthday >= 1 ? 'Monthly, ' + ord(+rep.monthday) : 'Monthly';
    const fort = isFortnightly(rep);
    const d = (rep.days || []).slice().sort();
    if (!d.length) return fort ? 'Fortnightly' : 'Weekly';
    const base = d.length === 7 ? 'every day'
      : (d.length === 5 && d.indexOf(0) === -1 && d.indexOf(6) === -1) ? 'weekdays'
      : (d.length === 2 && d.indexOf(0) !== -1 && d.indexOf(6) !== -1) ? 'weekends'
      : d.length === 1 ? 'every ' + DAYS[d[0]]
      : d.map(x => SD[x]).join(', ');
    if (fort) return 'Fortnightly, ' + base;
    return base.charAt(0).toUpperCase() + base.slice(1);
  }
  function dueLabel(due, d, type){
    const on = type === 'on';
    const diff = daysBetween(dayKey(d), due);
    if (diff < 0) return { text: Math.abs(diff) + (Math.abs(diff) === 1 ? ' day over' : ' days over'), late: true };
    if (diff === 0) return { text: on ? 'Today' : 'Due today', soon: true };
    if (diff === 1) return { text: on ? 'Tomorrow' : 'By tomorrow' };
    const x = parseDay(due);
    return { text: (on ? 'On ' : 'By ') + x.getDate() + ' ' + SHORT[x.getMonth()] };
  }

  /* A task is in one of three states and Athena has never named any of them.
     Floating: it has a category and no place, so it is offered in every block
     of that category. Placed: pinned to one block on one day. Held: kept out
     on purpose, waiting in the list. Knowing which is the difference between
     trusting the thing and checking up on it. */
  function taskWhere(tk, d){
    if (tk.at) return null;                    // an appointment already has its time
    if (tk.hold) return { cls: 'held', text: 'Held back' };
    if (pinLive(tk, d)){
      const ev = findEvent(tk.pin.b);
      const when = tk.pin.d === dayKey(d) ? '' : ', ' + goalDate(tk.pin.d);
      return { cls: 'placed', text: 'In ' + (ev ? ev.title : 'a block') + when };
    }
    if (!autofillOn()) return { cls: 'loose', text: 'Needs a block' };
    return { cls: 'loose', text: 'Any ' + (homeKey(tk).slice(-1) === '|' ? catOf(tk.cat).label : subOf(tk).label) + ' block' };
  }

  const napBtn = (id, title) => '<button class="nap" data-nap="' + id + '" aria-label="Snooze ' + esc(title) + '" title="Snooze">' + NAP_ICON + '</button>';

  function taskRow(tk, d, compact){
    const done = taskDone(tk, d), napping = !done && asleep(tk, clock());
    const col = catColor(tk.cat);
    const bits = [];
    if (napping) bits.push('<i class="tnap">Back ' + napDay(tk.snooze) + '</i>');
    if (tk.priority === 'high') bits.push('<i class="prio-high">High</i>');
    if (!compact) bits.push('<i class="tcat"><b style="background:'+col+'"></b>'+esc(catLine(tk))+'</i>');
    if (tk.due){ const dl = dueLabel(tk.due, d, tk.dateType); bits.push('<i class="'+(dl.late?'due-late':dl.soon?'due-soon':'')+'">'+esc(dl.text)+'</i>'); }
    if (tk.at) bits.push('<i class="tat">'+clockOf(tk.at)+'</i>');
    if (tk.img) bits.push('<i class="tshot">Photo</i>');
    if (tk.hard && hardOK(tk)) bits.push('<i class="thard">Closes '+clockOf(hardClose(tk))+'</i>');
    // Planned against actual, once there is an actual. This is the whole point
    // of tracking: the estimate stops being a guess nobody ever checks.
    const spent = spentEver('tk_' + tk.id);
    if (tk.mins && spent) bits.push('<i class="tspent'+(spent > tk.mins * 1.25 ? ' over' : '')+'">'+
      dur(spent)+' of '+dur(tk.mins)+'</i>');
    else if (spent) bits.push('<i class="tspent">'+dur(spent)+' spent</i>');
    else if (tk.mins) bits.push('<i class="tmins">'+dur(tk.mins)+'</i>');
    if (tk.repeat) bits.push('<i>'+repeatLabel(tk.repeat)+'</i>');
    // Not inside a block, where the row is already sitting in the answer.
    if (!compact && !done && !napping){
      const w = taskWhere(tk, d);
      if (w) bits.push('<i class="twhere '+w.cls+'">'+esc(w.text)+'</i>');
    }
    // Inside a block a row can be dragged: to another block, or back to the
    // pile to unplace it. On the Tasks screen it is an ordinary row.
    return '<div class="trow'+(done?' done':'')+(justDone===tk.id?' just':'')+
      (lastAdded===tk.id?' fresh':'')+'"'+
      (compact ? ' draggable="true" data-dragtask="'+tk.id+'"' : '')+'>'+
      '<button class="tcheck" data-tasktoggle="'+tk.id+'|'+dayKey(d)+'" aria-label="Mark done">'+
        '<span class="mark" style="'+(done ? 'background:'+col+';border-color:'+col : 'border-color:'+col)+'">'+TICK+'</span></button>'+
      '<button class="tmain" data-taskedit="'+tk.id+'">'+
        '<span class="tt">'+esc(tk.title)+'</span>'+
        (bits.length ? '<span class="tmeta">'+bits.join('')+'</span>' : '')+
      '</button>'+
      (compact || done ? '' : napping ? '<button class="linkish napwake" data-napwake="'+tk.id+'">Wake it</button>' : napBtn(tk.id, tk.title))+
      (compact ? '' : '<button class="del" data-deltask="'+tk.id+'" aria-label="Remove task">×</button>')+
      '</div>';
  }

  /* The receipt.
     Adding a task empties the box and puts the cursor back, which is right for
     dumping six things in a row and completely wrong as the only feedback you
     get. The task did save: it was sorted straight into Overdue or Coming up,
     often below the fold, so all you saw was the field going blank. That reads
     as a failure, so you type it again, and now you have two.
     This says what landed, where it went, and offers both ways out. */
  let lastAdded = null;

  // Which heading it has just gone under, so the answer to where did it go is
  // on screen rather than something to scroll for. Same order as the list
  // itself, because a receipt naming a group that is not there is worse than
  // no receipt.
  function taskGroupOf(tk, now){
    const today = dayKey(now);
    if (tk.due && tk.due < today) return 'Overdue';
    if (tk.due === today) return 'Today';
    if (tk.due) return 'Coming up';
    if (tk.repeat) return 'Repeating';
    return 'Anytime';
  }

  function addedHTML(){
    const tk = lastAdded && findTask(lastAdded);
    if (!tk) return '';
    const now = clock();
    const bits = [catLine(tk)];
    if (tk.due) bits.push(dueLabel(tk.due, now, tk.dateType).text);
    if (tk.at) bits.push('at ' + clockOf(tk.at));
    else if (tk.mins) bits.push(dur(tk.mins));
    if (tk.repeat) bits.push(repeatLabel(tk.repeat));
    if (tk.hard && hardOK(tk)) bits.push('closes ' + clockOf(hardClose(tk)));
    return '<div class="added">' +
      '<span class="ad-tick">' + TICK + '</span>' +
      '<span class="ad-t"><b>' + esc(tk.title) + '</b> added' +
      '<em>' + esc(bits.join(' \u00b7 ')) + '</em>' +
      '<em class="ad-where">Now in your list under <b>' + esc(taskGroupOf(tk, now)) + '</b></em></span>' +
      '<span class="ad-acts">' +
        '<button class="linkish" data-taskedit="' + tk.id + '">Change it</button>' +
        '<button class="linkish" data-undoadd="' + tk.id + '">Undo</button>' +
      '</span></div>';
  }

  function tasksView(now){
    const today = dayKey(now);
    const CATOPTS = catOpts();
    const open = openTasks(now).sort(taskSorter(now));

    // The single most useful thing to know about this screen, and the least
    // obvious: a task is not a to-do list entry that sits here waiting. It is
    // filed by category and turns up inside the matching block on the day.
    let h = '<div class="tasknote"><b>Tasks find their own way into your week.</b>'+
      '<span>Give a task a category and it appears inside the blocks that share it, ready to tick off, so you do it while you are already in that headspace. '+
      'Add how long it takes and Athena only puts it in a block with room for it. Nothing here needs scheduling by hand.</span></div>';

    // Tasks held back in the list. On a wide screen the To place panel shows
    // them; on a phone this is the only place they surface, so it carries the
    // same way to place them.
    const held = (S.tasks || []).filter(tk => tk.hold && placeable(tk) && !asleep(tk, now));
    if (held.length)
      h += '<div class="heldnote"><span><b>'+held.length+' task'+(held.length !== 1 ? 's' : '')+' waiting to be placed.</b> '+
        'They stay out of your blocks until you place them.</span>'+
        '<button class="go" data-placeheld>Place them for me</button></div>';

    h += '<div class="gform taskadd">'+
      '<input id="tk_title" type="text" placeholder="What needs doing?" autocomplete="off">'+
      addedHTML()+
      '<div class="frow">'+
        '<select id="tk_cat">'+CATOPTS+'</select>'+
        '<select id="tk_prio">'+PRIOS.map(p => "<option value='"+p[0]+"'"+(p[0]==='normal'?' selected':'')+">"+p[1]+"</option>").join('')+'</select>'+
      '</div>'+
      '<div class="frow">'+
        '<select id="tk_when">'+DATEKINDS.map(k => "<option value='"+k[0]+"'>"+k[1]+"</option>").join('')+'</select>'+
        '<input id="tk_due" type="date">'+
        '<input id="tk_at" type="time" aria-label="At a set time (optional)">'+
      '</div>'+
      '<div class="frow">'+
        '<select id="tk_rep">'+['once','daily','weekly','fortnightly','monthly'].map(r =>
          "<option value='"+r+"'"+(addRep===r?' selected':'')+">"+
          ({once:'One-off',daily:'Daily',weekly:'Weekly',fortnightly:'Fortnightly',monthly:'Monthly'})[r]+"</option>").join('')+'</select>'+
        '<select id="tk_mins">'+MINOPTS.map(o => "<option value='"+o[0]+"'>"+o[1]+"</option>").join('')+'</select>'+
      '</div>'+
      (addRep === 'weekly' || addRep === 'fortnightly'
        ? weekdayRowHTML(addDays, 'awd', 'awdall') +
          '<small class="gform-hint">' + (addDays.length
            ? 'It will turn up on those days only, and each one is its own tick.'
            : 'Pick the days, or leave them and it repeats once a ' +
              (addRep === 'fortnightly' ? 'fortnight, starting the week you add it, or the week it is due.' : 'week.')) + '</small>'
        : '')+
      '<label class="fld chk taskhard"><input id="tk_hard" type="checkbox">'+
        '<span>Must not miss</span></label>'+
      '<button class="go" data-addtask>Add task</button>'+
      '<small class="gform-hint">Only the name is required. "Due by" stays on your list until it is done; "Do on" only turns up that day. '+
      'Add a time and it stops queueing inside a block and takes its own place in the day, like an appointment.</small></div>';

    h += '<div class="dayadd" style="margin-top:14px"><button class="ai-btn" data-aiopen>✦ Dump a list with your AI</button></div>';

    const groups = [
      ['Overdue',   open.filter(t => t.due && t.due < today)],
      ['Today',     open.filter(t => t.due === today)],
      ['Coming up', open.filter(t => t.due && t.due > today)],
      ['Repeating', open.filter(t => !t.due && t.repeat)],
      ['Anytime',   open.filter(t => !t.due && !t.repeat)]
    ];
    const any = groups.some(g => g[1].length);
    const naps = (S.tasks || []).filter(tk => !taskDone(tk, now) && asleep(tk, now))
      .sort((p, q) => p.snooze < q.snooze ? -1 : p.snooze > q.snooze ? 1 : 0);
    if (!any && naps.length) h += '<p class="park-empty">Nothing waiting. What you snoozed is below.</p>';
    else if (!any){
      h += '<p class="park-empty">No tasks yet. Dump anything on your mind above. A name is enough, and it\'ll show up in the block that matches its category.</p>';
    }
    groups.forEach(g => {
      if (!g[1].length) return;
      h += '<h2>'+g[0]+' <span class="tcount">'+g[1].length+'</span></h2>';
      h += '<div class="tlist">' + g[1].map(tk => taskRow(tk, now)).join('') + '</div>';
    });

    if (naps.length){
      h += '<h2><button class="linkish" data-togglenaps>' + (showNaps ? 'Hide' : 'Show') + ' snoozed (' + naps.length + ')</button></h2>';
      if (showNaps) h += '<div class="tlist">' + naps.map(tk => taskRow(tk, now)).join('') + '</div>';
    }
    const doneList = (S.tasks || []).filter(tk => taskDone(tk, now));
    if (doneList.length){
      h += '<h2><button class="linkish" data-toggledone>'+(showDone ? 'Hide' : 'Show')+' completed ('+doneList.length+')</button></h2>';
      if (showDone) h += '<div class="tlist">' + doneList.map(tk => taskRow(tk, now)).join('') + '</div>';
    }
    return h;
  }

  /* ---------- must not miss ----------
     A high priority task matters. This is for the other thing: the ones where
     missing the moment is the end of it. A claim form, a lodgement, a form the
     school wants back, tickets going on sale. There is no doing it late.

     This exists because a claim form sat correctly listed in Athena all day and
     Athena never said a word, and that cost real money. Everything here follows
     from one rule: it must not need you to open the app. It needs a closing
     time rather than a date, because a portal shuts at an hour and not at
     midnight, and it needs to chase rather than mention. */
  const HARD_BY = '17:00';
  // A repeat has no single deadline to close, and a date is the whole point.
  const hardOK = tk => !!(tk && tk.due && !tk.repeat);
  const hardClose = tk => tk.by || HARD_BY;
  const hardTasks = () => (S.tasks || []).filter(tk => tk.hard && hardOK(tk) && !tk.doneAt);

  function hardCloseAt(tk){
    const d = parseDay(tk.due);
    d.setHours(+String(hardClose(tk)).slice(0, 2) || 0, +String(hardClose(tk)).slice(3, 5) || 0, 0, 0);
    return d;
  }
  function leftText(ms){
    const m = Math.floor(ms / 60000);
    if (m < 1) return 'minutes';
    if (m < 60) return m + ' min';
    const h = Math.floor(m / 60), r = m % 60;
    if (h < 24) return h + 'h' + (r ? ' ' + r + 'm' : '');
    const d = Math.round(h / 24);
    return d + (d === 1 ? ' day' : ' days');
  }

  /* The banner. Only what is closing now, closing tomorrow, or already gone.
     A deadline five days out belongs in your list, not shouting at the top of
     the screen, or the top of the screen stops meaning anything. */
  function hardBannerHTML(now){
    const all = hardTasks().filter(tk => !asleep(tk, now));
    if (!all.length) return '';
    const t = now.getTime(), today = dayKey(now);
    const gone = [], live = [], next = [];
    all.forEach(tk => {
      const at = hardCloseAt(tk).getTime();
      if (at <= t) gone.push(tk);
      else if (tk.due === today) live.push(tk);
      else if (daysBetween(today, tk.due) === 1) next.push(tk);
    });
    if (!gone.length && !live.length && !next.length) return '';
    live.sort((a, b) => hardCloseAt(a) - hardCloseAt(b));
    gone.sort((a, b) => hardCloseAt(b) - hardCloseAt(a));

    const tick = tk => '<button class="hb-tick" data-tasktoggle="' + tk.id + '|' + today + '" ' +
      'aria-label="Tick off ' + esc(tk.title) + '">' + TICK + '</button>';

    let h = '<div class="hardbar"><div class="hb-h">Must not miss</div>';

    gone.forEach(tk => {
      const closed = hardCloseAt(tk);
      h += '<div class="hb-row gone">' + tick(tk) +
        '<span class="hb-t"><b>' + esc(tk.title) + '</b>' +
        '<em>Closed ' + clockOf(hardClose(tk)) + ', ' + goalDate(tk.due) + '</em></span>' +
        '<button class="hb-drop" data-hardstop="' + tk.id + '">Stop chasing</button></div>';
    });
    live.forEach(tk => {
      const ms = hardCloseAt(tk) - t;
      const urgent = ms <= 3600000;
      h += '<div class="hb-row' + (urgent ? ' urgent' : '') + '">' + tick(tk) +
        '<span class="hb-t"><b>' + esc(tk.title) + '</b>' +
        '<em>Closes ' + clockOf(hardClose(tk)) + ' today, ' + leftText(ms) + ' left</em></span></div>';
    });
    next.forEach(tk => {
      h += '<div class="hb-row soon">' + tick(tk) +
        '<span class="hb-t"><b>' + esc(tk.title) + '</b>' +
        '<em>Tomorrow, closes ' + clockOf(hardClose(tk)) + '</em></span></div>';
    });
    return h + '</div>';
  }

  /* When to say something. Five times, not one, and worked backwards from the
     hour it shuts rather than forwards from when you happened to add it.
     Anything landing before seven in the morning is dropped, and two that land
     in the same minute collapse into the more urgent one. */
  function hardMoments(tk){
    const out = [];
    const closeM = mins(hardClose(tk));
    const clk = clockOf(hardClose(tk));
    const day = parseDay(tk.due);
    const at = (base, m) => { const x = new Date(base); x.setHours(0, 0, 0, 0); x.setMinutes(m); return x; };
    const eve = new Date(day); eve.setDate(eve.getDate() - 1);

    const byTime = {};
    const put = (when, title, body) => { byTime[when.getTime()] = { at: when, title: title, body: body }; };

    put(at(eve, 19 * 60), tk.title, 'Tomorrow, and it closes at ' + clk + '.');
    // In order of rising urgency, because a later put replaces an earlier one
    // that fell on the same minute, and the later ones are the ones that matter.
    [[8 * 60, tk.title, 'Today. It closes at ' + clk + '.'],
     [closeM - 240, tk.title, 'Closes at ' + clk + ', about four hours.'],
     [closeM - 60, 'One hour: ' + tk.title, 'Closes at ' + clk + '.'],
     [closeM - 15, 'Last call: ' + tk.title, 'Closes at ' + clk + '.']
    ].forEach(row => {
      const m = row[0];
      if (m < 7 * 60 || m >= closeM) return;
      put(at(day, m), row[1], row[2]);
    });

    Object.keys(byTime).forEach(k => {
      const r = byTime[k];
      out.push({ at: r.at, kind: 'deadline', tag: 'd:' + tk.id,
        title: r.title, body: r.body, url: './', urgent: true });
    });
    return out;
  }

  /* ---------- the snooze sheet ----------
     One tap for the usual answers. Anything it is going to do to a date is
     said here, before it happens, rather than found out next week. */
  let napFor = null, napErr = '', showNaps = false;
  function napOpen(id){
    // From inside the editor, what was typed there is kept first.
    if (taskEdit){ commitTask(); if (taskEdit) return; }
    napFor = findTask(id) ? id : null; napErr = '';
    clearDraft('nap_date'); clearDraft('nap_move'); render();
  }
  function napSet(until){
    const tk = findTask(napFor), today = dayKey(clock());
    if (!tk){ napFor = null; render(); return; }
    const cap = napCap(tk, today), move = !!(document.getElementById('nap_move') || {}).checked;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until || '') || until <= today){ napErr = 'Choose a day after today.'; render(); return; }
    if (cap && until > cap){ napErr = 'This one closes ' + napDay(cap) + ', so it has to be back by then.'; render(); return; }
    markUndo('Snoozed until ' + napDay(until));
    napPut(tk, until, move);
    napFor = null; clearDraft('nap_date'); clearDraft('nap_move'); save(); render();
  }
  function napHTML(){
    const tk = findTask(napFor);
    if (!tk) return '';
    const now = clock(), today = dayKey(now), cap = napCap(tk, today), hard = tk.hard && hardOK(tk);
    const btn = (label, k, big) => '<button class="' + (big ? 'nap-big' : 'nap-day') + '" data-napto="' + k + '"' + (cap && k > cap ? ' disabled' : '') + '>' +
      '<b>' + label + '</b><small>' + (big ? napDay(k) : SD[parseDay(k).getDay()] + ' ' + parseDay(k).getDate()) + '</small></button>';
    let h = '<div class="modal-back" data-napclose></div><div class="modal nap-modal"><div class="modal-h">Snooze</div>' +
      '<p class="nap-what">' + esc(tk.title) + '</p>';
    if (cap === today)
      return h + '<p class="setnote">This one closes today, so there is no snoozing it.</p>' +
        '<div class="modal-actions"><span style="flex:1"></span><button class="go" data-napclose>Close</button></div></div>';
    h += '<div class="nap-row">' + btn('A day', napTo(1, 'd'), 1) + btn('A week', napTo(1, 'w'), 1) + btn('A month', napTo(1, 'm'), 1) + '</div>' +
      '<div class="fld"><span>Or a few days</span><div class="nap-row few">' + [2, 3, 4, 5, 6].map(n => btn(n + ' days', napTo(n, 'd'))).join('') + '</div></div>' +
      '<div class="fld"><span>Or until a day you choose</span><div class="nap-date"><input id="nap_date" type="date" aria-label="Snooze until" min="' + napTo(1, 'd') + '"' +
        (cap ? ' max="' + cap + '"' : '') + '><button class="ghost" data-napgo>Snooze</button></div></div>';
    if (cap) h += '<p class="setnote">Must not miss, and it closes ' + napDay(cap) + '. It can only sleep until then.</p>';
    else if (!tk.repeat && !hard && tk.due && tk.dateType === 'on') h += '<p class="setnote">Its date moves with it.</p>';
    else if (!tk.repeat && !hard && tk.due) h += '<label class="fld chk"><input id="nap_move" type="checkbox"><span>Move the due date too</span></label>' +
      '<p class="setnote">It is due ' + napDay(tk.due) + '. If that is a real deadline, leave this off and it will come back showing how late it is.</p>';
    else if (tk.repeat) h += '<p class="setnote">It repeats, so it skips until then and carries on as before. The days in between do not count as missed.</p>';
    if (napErr) h += '<p class="ai-error">' + esc(napErr) + '</p>';
    return h + '<div class="modal-actions">' + (asleep(tk, now) ? '<button class="ghost" data-napwake="' + tk.id + '">Wake it now</button>' : '') +
      '<span style="flex:1"></span><button class="ghost" data-napclose>Cancel</button></div></div>';
  }

  /* ---------- task editor ---------- */
  let taskEdit = null;
  function openTaskEditor(id){
    const tk = findTask(id); if (!tk) return;
    clearModalDrafts();
    // `at` matters here: the editor writes back every field it shows, so a time
    // left out of this copy comes back as blank and is saved over the real one.
    taskEdit = { id: tk.id, title: tk.title, note: tk.note || '', cat: catKey(tk),
      priority: tk.priority || 'normal', due: tk.due || '',
      dateType: tk.dateType || 'by', mins: tk.mins || 0, at: tk.at || '',
      repeat: repWord(tk.repeat),
      days: (tk.repeat && tk.repeat.days) ? tk.repeat.days.slice() : [],
      monthday: (tk.repeat && +tk.repeat.monthday >= 1) ? +tk.repeat.monthday : 0,
      hard: !!tk.hard, by: tk.by || HARD_BY };
    render();
  }
  /* Only ever a path into the bucket, and the bucket is signed per read, so
     an old render cannot leak a URL that still works. hydrateImages does the
     signing, the same as it does for a note. */
  const billShotHTML = tk => (tk && tk.img)
    ? '<div class="billshot"><img data-imgpath="' + esc(tk.img) + '" alt="The photo of this"></div>'
    : '';

  function taskEditorHTML(){
    const e = taskEdit;
    const CATOPTS = catOpts(e.cat);
    const REPS = [['once','One-off'],['daily','Daily'],['weekly','Weekly'],['fortnightly','Fortnightly'],['monthly','Monthly']];
    // Athena can estimate five minutes, and the dropdown only offers ten
    // presets. Without this the estimate is silently thrown away the moment
    // the editor is saved, because the select has no option to hold it.
    const MOPTS = (e.mins > 0 && !MINOPTS.some(o => o[0] === e.mins))
      ? MINOPTS.concat([[e.mins, dur(e.mins)]]).sort((a, b) => a[0] - b[0])
      : MINOPTS;
    let h = '<div class="modal-back" data-closetask></div><div class="modal"><div class="modal-h">'+
      (e.fromPark != null ? 'From your thought' : 'Edit task')+'</div>';
    h += billShotHTML(findTask(e.id));
    if (e.guessed) h += '<p class="ai-intro">Athena has filled this in from what you wrote. '+
      (e.appt ? 'Check the day and the time first.' : 'Change anything it got wrong.')+' Then save.</p>';
    else if (e.fromPark != null) h += '<p class="ai-intro">'+
      (e.appt ? 'Athena could not find a time in that, so it has guessed one. Set the day and the time, then save.'
              : 'Fill in whatever matters, then save.')+' Cancelling puts the thought back.</p>';
    h += '<label class="fld"><span>Task</span><input id="te_title" type="text" value="'+esc(e.title)+'" autocomplete="off"></label>';
    h += '<label class="fld"><span>Note</span><input id="te_note" type="text" placeholder="Optional" value="'+esc(e.note)+'" autocomplete="off"></label>';
    h += '<label class="fld"><span>Category</span><select id="te_cat">'+CATOPTS+'</select></label>';
    h += '<div class="fld two">'+
      '<label><span>Priority</span><select id="te_prio">'+PRIOS.map(p=>"<option value='"+p[0]+"'"+(p[0]===e.priority?' selected':'')+">"+p[1]+"</option>").join('')+'</select></label>'+
      '<label><span>Repeat</span><select id="te_rep">'+REPS.map(r=>"<option value='"+r[0]+"'"+(r[0]===e.repeat?' selected':'')+">"+r[1]+"</option>").join('')+'</select></label></div>';
    if (e.repeat === 'weekly' || e.repeat === 'fortnightly'){
      h += weekdayRowHTML(e.days, 'twd', 'twdall');
      h += '<small class="gform-hint">'+(e.days.length
        ? 'It will only turn up on those days, and each one is its own tick.'
        : 'Pick none and it means once a ' + (e.repeat === 'fortnightly' ? 'fortnight' : 'week') +
          ', on whichever day you get to it.')+'</small>';
    }
    if (e.repeat === 'monthly'){
      h += '<label class="fld"><span>Day of the month</span>'+
        '<input id="te_monthday" type="number" min="0" max="31" placeholder="Any day" value="'+(e.monthday || '')+'"></label>';
      h += '<small class="gform-hint">'+(e.monthday
        ? 'It turns up on the '+ord(e.monthday)+' and stays until the month is out, so missing the day does not cost you the month. A month that is too short uses its last day.'
        : 'Leave it empty and it means once a month, whenever you get to it.')+'</small>';
    }
    h += '<div class="fld two">'+
      '<label><span>Date means</span><select id="te_when">'+DATEKINDS.map(k=>"<option value='"+k[0]+"'"+(k[0]===e.dateType?' selected':'')+">"+k[1]+"</option>").join('')+'</select></label>'+
      '<label><span>Date (optional)</span><input id="te_due" type="date" value="'+esc(e.due)+'"></label></div>';
    h += '<div class="fld two">'+
      '<label><span>At a set time</span><input id="te_at" type="time" value="'+esc(e.at || '')+'"></label>'+
      '<label><span>How long will it take?</span><select id="te_mins">'+MOPTS.map(o=>"<option value='"+o[0]+"'"+(o[0]===e.mins?' selected':'')+">"+o[1]+"</option>").join('')+'</select></label></div>';
    h += '<small class="gform-hint">A time turns this into an appointment: it takes its own place in the day instead of waiting inside a block. Leave it blank and Athena decides when to offer it.</small>';
    h += '<label class="fld chk" style="margin-top:10px"><input id="te_hard" data-hardedit type="checkbox"'+(e.hard ? ' checked' : '')+'>'+
      '<span>Must not miss</span></label>';
    if (e.hard)
      h += '<label class="fld"><span>Closes at</span><select id="te_by">'+hourOpts(e.by)+'</select></label>';
    h += '<small class="gform-hint">For the ones where missing the moment is the end of it. Athena chases these through the day rather than mentioning them once, '+
      'and they sit at the top of your day until they are done. Needs a date, and cannot repeat.</small>';
    const lying = findTask(e.id);
    if (lying && e.fromPark == null) h += '<div class="te-nap">' + (asleep(lying, clock())
      ? '<span>' + NAP_ICON + 'Snoozed until ' + napDay(lying.snooze) + '</span><button class="ghost" data-napwake="' + e.id + '">Wake it now</button>'
      : '<button class="ghost" data-nap="' + e.id + '">' + NAP_ICON + 'Snooze it</button>') + '</div>';
    h += '<div class="modal-actions"><button class="del" data-deltask="'+e.id+'">Delete</button>'+
      '<span style="flex:1"></span><button class="ghost" data-closetask>Cancel</button>'+
      '<button class="go" data-savetask>Save</button></div></div>';
    return h;
  }
  // Read the whole editor back into state before redrawing it, or everything
  // typed since it opened is lost the moment a control that redraws is used.
  function syncTaskEditor(){
    if (!taskEdit) return;
    const g = id => document.getElementById(id);
    [['te_title','title'],['te_note','note'],['te_cat','cat'],['te_prio','priority'],
     ['te_rep','repeat'],['te_when','dateType'],['te_due','due'],['te_at','at'],['te_by','by']
    ].forEach(p => { const el = g(p[0]); if (el) taskEdit[p[1]] = el.value; });
    const mn = g('te_mins'); if (mn) taskEdit.mins = +mn.value || 0;
    const md = g('te_monthday'); if (md) taskEdit.monthday = Math.max(0, Math.min(31, Math.round(+md.value || 0)));
    if (!taskEdit.days) taskEdit.days = [];
  }

  function commitTask(){
    const g = id => document.getElementById(id);
    const tk = findTask(taskEdit.id);
    if (!tk){ taskEdit = null; render(); return; }
    const title = (g('te_title') || {}).value || '';
    if (!title.trim()){ if (g('te_title')) g('te_title').focus(); return; }
    const wasDue = tk.due || null;
    tk.title = title.trim().slice(0,140);
    tk.note = (((g('te_note') || {}).value) || '').trim().slice(0,200);
    Object.assign(tk, catPick((g('te_cat') || {}).value, tk.cat));
    tk.priority = (g('te_prio') || {}).value || 'normal';
    tk.due = (g('te_due') || {}).value || null;
    tk.dateType = (g('te_when') || {}).value || 'by';
    tk.mins = +((g('te_mins') || {}).value || 0) || null;
    const rep = (g('te_rep') || {}).value || 'once';
    const mdv = Math.max(0, Math.min(31, Math.round(+((g('te_monthday') || {}).value) || 0)));
    // A fortnightly task that was already fortnightly keeps its week. Saving
    // a new title must not move it to the other one.
    const was = tk.repeat;
    tk.repeat = repeatFrom(rep, taskEdit.days, mdv, tk.due);
    if (isFortnightly(tk.repeat) && isFortnightly(was) && was.anchor) tk.repeat.anchor = was.anchor;
    tk.at = normaliseAt((g('te_at') || {}).value, tk);
    // The flag only means anything with a date and without a repeat, so it
    // comes off by itself rather than sitting there quietly doing nothing.
    tk.hard = !!((g('te_hard') || {}).checked) && hardOK(tk);
    if (tk.hard) tk.by = (g('te_by') || {}).value || HARD_BY; else delete tk.by;
    // A new date is a new decision about when, so it is awake again. And one
    // that has just become a deadline cannot go on sleeping past it.
    if ((tk.due || null) !== wasDue && asleep(tk, clock())) napWake(tk);
    const cap = napCap(tk, dayKey(clock()));
    if (cap && tk.snooze > cap) tk.snooze = cap;
    // The thought stays parked until the task it became is actually saved.
    const fp = taskEdit.fromPark;
    if (fp != null && S.parked && S.parked[fp]) S.parked.splice(fp, 1);
    taskEdit = null; clearModalDrafts(); save(); render();
  }

  /* ==========================================================================
     Desktop panels.
     A phone gets one column, exactly as before. A wide screen puts the
     scratchpad beside the day instead of underneath it, and a big one moves the
     timer to the other side so the main column sits in the middle. Nothing here
     is a new place to look: it is the same scratchpad, just always to hand.
     ========================================================================== */
  const SIDE_ONE = 1000, SIDE_TWO = 1180;
  const panelsOn = () => typeof window !== 'undefined' && window.innerWidth >= SIDE_ONE;
  const twoPanels = () => typeof window !== 'undefined' && window.innerWidth >= SIDE_TWO;

  /* ---- the focus timer ----
     Deliberately does not know what you are working on. It is a clock, and a
     clock that is wrong about your intentions is worse than one that keeps
     quiet. The length is yours to pick, because twenty five minutes is somebody
     else's idea of a work session. */
  const TIMER_KEY = 'athena:timer';
  const TIMER_MINS = [5, 10, 15, 25, 45, 60];
  // target is the id of whatever the time is being spent on, or '' for nothing
  // in particular. Kept on the device with the rest of the timer, while the
  // minutes it produces go into the account.
  let timer = { mins: 25, endsAt: null, leftMs: 25 * 60000, done: 0, doneOn: '', target: '', startedAt: null };
  // Opened by hand, for this visit only. Not stored: a timer you unfolded on
  // Tuesday should not still be taking up the day on Thursday.
  let timerOpen = null;      // null until she opens or puts it away herself
  let timerTick = null;

  /* ---- what things actually took ----
     Every estimate in Athena is a guess until something checks it. Time is
     logged against the block or task it was spent on, so the guesses can be
     held up against the truth. */
  const spentAll = () => (S.spent || (S.spent = {}));
  function logTime(ref, m){
    if (!ref || m < 1) return;
    const dk = dayKey(clock());
    const day = spentAll()[dk] || (spentAll()[dk] = {});
    day[ref] = (day[ref] || 0) + m;
    save();
  }
  const spentOnDay = (ref, dk) => ((spentAll()[dk] || {})[ref] || 0);
  function spentEver(ref){
    let n = 0;
    Object.keys(spentAll()).forEach(dk => { n += (spentAll()[dk][ref] || 0); });
    return n;
  }
  // Everything spent on a given day, as { ref: minutes }.
  const spentDay = dk => spentAll()[dk] || {};

  function timerLoad(){
    try { const raw = lsGet(TIMER_KEY); if (raw) timer = Object.assign(timer, JSON.parse(raw)); } catch(_){}
    const today = dayKey(clock());
    if (timer.doneOn !== today){ timer.done = 0; timer.doneOn = today; }
    if (timerRunning() && timerLeft() <= 0){ timer.endsAt = null; timer.leftMs = timer.mins * 60000; }
  }
  const timerSave = () => { try { lsSet(TIMER_KEY, JSON.stringify(timer)); } catch(_){} };
  const timerRunning = () => !!timer.endsAt;
  const timerLeft = () => timer.endsAt ? Math.max(0, timer.endsAt - Date.now()) : Math.max(0, timer.leftMs);
  const timerFace = ms => { const s = Math.ceil(ms / 1000); return pad(Math.floor(s / 60)) + ':' + pad(s % 60); };

  /* The clock as a ring that empties, with the digits inside it. Fifteen
     minutes left of twenty five reads instantly as a shape and not at all as
     a number, which is the whole reason for drawing it.

     The arc is its own element so the tick can move it without a render. A
     render a second would fight anything being typed anywhere else on the
     page, which is why the digits were done this way already. */
  const TMR_R = 52, TMR_C = 2 * Math.PI * TMR_R;
  const timerOffset = (leftMs, totalMs) => {
    const gone = totalMs > 0 ? Math.min(1, Math.max(0, 1 - leftMs / totalMs)) : 0;
    return (TMR_C * gone).toFixed(1);
  };
  function timerRingHTML(leftMs, totalMs){
    return '<div class="tmr-ring">' +
      '<svg viewBox="0 0 120 120" aria-hidden="true">' +
        '<circle class="trbg" cx="60" cy="60" r="' + TMR_R + '"></circle>' +
        '<circle class="trfg" id="ath-arc" cx="60" cy="60" r="' + TMR_R + '" ' +
          'stroke-dasharray="' + TMR_C.toFixed(1) + '" ' +
          'stroke-dashoffset="' + timerOffset(leftMs, totalMs) + '"></circle>' +
      '</svg>' +
      '<div class="tmr-face" id="ath-face">' + timerFace(leftMs) + '</div>' +
      '</div>';
  }

  // Bank whatever has actually elapsed since the clock last started, then stop
  // counting. Called from every way a timer can stop, so no minute is counted
  // twice and none is lost.
  function timerBank(){
    if (!timer.startedAt) return 0;
    const m = Math.round((Date.now() - timer.startedAt) / 60000);
    timer.startedAt = null;
    if (m >= 1 && timer.target) logTime(timer.target, m);
    return m;
  }
  // Wherever the clock is actually drawn. In the rail on a wide screen, in
  // the day on a phone, in a block on Home, and repainting the wrong one leaves
  // the buttons showing the state before you pressed them.
  const timerPaint = () => { if (twoPanels() && view !== 'home') paintPanels(); else render(); };

  function timerStart(){
    timer.endsAt = Date.now() + (timer.leftMs > 0 ? timer.leftMs : timer.mins * 60000);
    timer.startedAt = Date.now();
    timerSave(); timerLoop(); timerPaint(); timerNudgeSet();
  }
  function timerPause(){
    timerBank();
    timer.leftMs = timerLeft(); timer.endsAt = null;
    clearInterval(timerTick); timerSave(); timerPaint(); timerNudgeClear();
  }
  function timerReset(mins){
    timerBank();
    if (mins) timer.mins = mins;
    timer.endsAt = null; timer.leftMs = timer.mins * 60000;
    clearInterval(timerTick); timerSave(); timerPaint(); timerNudgeClear();
  }
  function timerFinish(){
    timerBank();
    timer.endsAt = null; timer.leftMs = timer.mins * 60000;
    timer.done = (timer.done || 0) + 1; timer.doneOn = dayKey(clock());
    timerSave();
    try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch(_){}
    markJustDone('timer', 'timer');
    timerPaint(); timerNudgeClear();
  }
  function timerLoop(){
    clearInterval(timerTick);
    if (!timerRunning()) return;
    // Only the digits are rewritten each second. A full render every second
    // would fight anything being typed anywhere else on the page.
    timerTick = setInterval(() => {
      const left = timerLeft();
      const face = document.getElementById('ath-face');
      if (face) face.textContent = timerFace(left);
      const arc = document.getElementById('ath-arc');
      if (arc) arc.setAttribute('stroke-dashoffset', timerOffset(left, timer.mins * 60000));
      if (left <= 0){ clearInterval(timerTick); timerFinish(); }
    }, 250);
  }

  // What the clock could be counting for. The block you are in comes first,
  // because nine times in ten that is the answer.
  function timerTargets(){
    const now = clock(), vd = viewDate(), dk = dayKey(vd);
    const t = dayKey(now) === dk ? (now.getHours() * 60 + now.getMinutes()) : -1;
    const out = [];
    blocksForDate(vd).filter(b => !b.allDay).forEach(b => {
      const id = b.task ? 'tk_' + b.task.id : (b.routine ? 'ro_' + b.routine.id : b.id);
      out.push({ id: id, label: b.t, live: t >= mins(b.s) && t < mins(b.e) });
    });
    openTasks(vd).filter(tk => taskAvailableOn(tk, vd)).slice(0, 12).forEach(tk => {
      if (out.some(o => o.id === 'tk_' + tk.id)) return;
      out.push({ id: 'tk_' + tk.id, label: tk.title });
    });
    return out;
  }

  /* What the clock is actually doing, for anyone who has not met the method.
     It sits behind a question mark on the panel rather than as text nobody
     reads twice, and it is honest about where Athena departs from the recipe
     instead of pretending to follow it. */
  let pomoOpen = false;
  // Which explainer is open, if any: 'rocks' | 'habits' | 'beliefs'.
  let whyOpen = '';

  function whyPanel(title, intro, steps, foot, footTitle){
    let h = '<div class="modal-back" data-whyclose></div>';
    h += '<div class="modal sit"><div class="modal-h">' + esc(title) + '</div>';
    h += '<p class="ai-intro">' + intro + '</p>';
    h += '<div class="pomo">';
    steps.forEach((s, i) => {
      h += '<div class="pomo-s"><span class="pomo-n">' + (i + 1) + '</span>' +
        '<div><b>' + esc(s[0]) + '</b><p>' + s[1] + '</p></div></div>';
    });
    h += '</div>';
    if (foot){
      h += '<div class="rvbar-h">' + esc(footTitle || 'Where Athena differs') + '</div>';
      h += '<p class="setnote">' + foot + '</p>';
    }
    h += '<div class="modal-actions"><span style="flex:1"></span>' +
      '<button class="go" data-whyclose>Close</button></div>';
    return h + '</div>';
  }

  function rocksWhyHTML(){
    return whyPanel('Why three rocks',
      'The jar is Stephen Covey\u2019s. Fill it with sand and pebbles first and the big rocks ' +
      'will not go in afterwards. Put the big rocks in first and the sand pours in around them.',
      [
        ['Three, not ten', 'Three is small enough to actually hold in your head all day, and ' +
          'big enough that a day with all three done was a good day. A list of ten is a list. ' +
          'Three is a decision.'],
        ['Decided in the morning', 'Before the day has opinions. The whole point is that the ' +
          'choosing happens while you are calm, so that four o\u2019clock does not get to choose ' +
          'for you when you are tired and out of time.'],
        ['If it happens, today was good', 'That is the test. Not whether it was urgent, not ' +
          'whether somebody asked for it. Whether its happening would make the day count.'],
        ['The sand still gets in', 'Everything else still exists and still gets done. It just ' +
          'fits around the rocks rather than crowding them out.']
      ],
      'The jar on your day is the real one: a stone for each rock you set, filling from the ' +
      'bottom as you tick them. Two rocks is a two stone jar, so it is never showing you a ' +
      'gap you did not create. And Athena pins a rock that is a task into the block it belongs ' +
      'to, so it has somewhere to actually happen rather than just sitting at the top looking ' +
      'important.');
  }

  function habitsWhyHTML(){
    return whyPanel('How the habits work',
      'Most of this is James Clear\u2019s, from Atomic Habits. The useful part of that book is ' +
      'not the encouragement, it is a handful of specific rules about what to do on a bad day.',
      [
        ['Never miss twice', 'One missed day is an accident. Two is the start of being somebody ' +
          'who does not do this. So Athena says nothing after one, and speaks up after two. ' +
          'That is the only moment it pushes you about a habit.'],
        ['Go for the floor, not the thing', 'When you have missed, it does not ask for the whole ' +
          'habit. It asks for <b>just once, however badly</b>. A floor you can clear on your ' +
          'worst day is what keeps the run alive, and the run is the thing that is actually ' +
          'doing the work.'],
        ['Every action is a vote', 'Clear\u2019s line is that each one is a vote for the kind of ' +
          'person you are becoming. Athena counts them literally: habits kept and rocks carried ' +
          'are votes, tallied per side of your life.'],
        ['Systems over goals', 'You do not rise to the level of your goals, you fall to the ' +
          'level of your systems. Which is why the day is built out of blocks and habits ' +
          'rather than a list of intentions.']
      ],
      'The streak is drawn as the last fourteen days rather than a single number, because ' +
      'one number cannot tell the difference between a bad fortnight and a bad Tuesday. ' +
      'And you can set your own floor per habit, since <i>just once</i> means something ' +
      'different for a run than it does for a glass of water.');
  }

  function beliefsHTML(){
    let h = '<div class="modal-back" data-whyclose></div>';
    h += '<div class="modal sit"><div class="modal-h">What Athena believes</div>';
    h += '<p class="ai-intro">Three ideas, from three people, and one thread running through ' +
      'all of them. None of it is original and all of it is credited here, because a nudge ' +
      'is easier to obey when you know where it came from.</p>';
    h += '<div class="pomo">';
    BELIEFS.forEach(x => {
      h += '<div class="belief"><b>' + esc(x[0]) + '</b><em>' + esc(x[1]) + '</em>' +
        '<p>' + esc(x[2]) + ' <button class="linkish" data-why="' + x[3] +
        '">More on this</button></p></div>';
    });
    h += '</div>';
    h += '<div class="rvbar-h">The thread</div>';
    h += '<p class="setnote">' + BELIEF_THREAD + ' Covey decides the day before the day starts. Clear ' +
      'decides who you are and what the worst acceptable version of a habit is, before the ' +
      'bad day arrives. Cirillo decides the next twenty five minutes, so there is nothing ' +
      'left to negotiate once the clock is running.</p>';
    h += '<p class="setnote">Athena is built the same way, which is why it is so insistent ' +
      'about not moving things on its own. The evening wrap-up makes you answer for every ' +
      'leftover rather than quietly rolling it over. Clearing the park asks before it cuts. ' +
      'When two devices disagree it refuses to pick and asks you. The app is not trying to ' +
      'remember things for you. It is trying to hold you to what you decided when you were ' +
      'thinking clearly.</p>';
    h += '<div class="modal-actions"><span style="flex:1"></span>' +
      '<button class="go" data-whyclose>Close</button></div>';
    return h + '</div>';
  }

  function pomodoroHTML(){
    let h = '<div class="modal-back" data-pomoclose></div>';
    h += '<div class="modal sit"><div class="modal-h">Why twenty five minutes</div>';
    h += '<p class="ai-intro">The clock is the Pomodoro technique, named after the tomato shaped ' +
      'kitchen timer Francesco Cirillo used as a student in the late eighties.</p>';
    h += '<div class="pomo">';
    [
      ['Pick one thing', 'Not a list. One. The clock asks you what it is counting for, and that ' +
        'question is half the method.'],
      ['Work until it rings', 'No email, no quick look at something else. If a thought arrives, ' +
        'park it and carry on. Interrupting the run is the only way to fail at this.'],
      ['Then stop, properly', 'Five minutes away from it. Stand up, look out a window. The break ' +
        'is not a reward for the work, it is part of how the next one stays sharp.'],
      ['Four rounds, then a longer one', 'After four, take twenty or thirty. This is the bit ' +
        'everybody skips and the bit that makes it last all afternoon.']
    ].forEach((s, i) => {
      h += '<div class="pomo-s"><span class="pomo-n">' + (i + 1) + '</span>' +
        '<div><b>' + esc(s[0]) + '</b><p>' + esc(s[1]) + '</p></div></div>';
    });
    h += '</div>';
    h += '<p class="ai-howto">The point is not the twenty five. It is that a short fixed ' +
      'commitment is far easier to start than an open ended one, and starting is the part ' +
      'you are actually struggling with.</p>';
    h += '<div class="rvbar-h">Where Athena differs</div>';
    h += '<p class="setnote">You pick the length, because twenty five is somebody else\u2019s idea ' +
      'of a work session and yours might be ten or forty five. And the minutes are logged against ' +
      'whatever you told the clock you were doing, so your estimates can be held up against ' +
      'the truth later.</p>';
    h += '<div class="modal-actions"><button class="ghost" data-pomoclose>Close</button>' +
      '<span style="flex:1"></span>' +
      '<button class="go" data-pomoset>Set it to 25 and start</button></div>';
    return h + '</div>';
  }

  /* Four rounds then a longer break is the half of the method everybody
     skips, and it is impossible to skip something you cannot see. The dots
     are the sessions finished today, in fours, so the moment to take twenty
     minutes rather than five announces itself. */
  function timerDotsHTML(){
    const done = (timer.doneOn === dayKey(clock())) ? (timer.done || 0) : 0;
    const inSet = done % 4, sets = Math.floor(done / 4);
    let dots = '';
    for (let i = 0; i < 4; i++) dots += '<i class="' + (i < inSet ? 'on' : '') + '"></i>';
    const word = !done ? 'No rounds yet today'
      : inSet === 0 ? done + ' done \u00b7 take the long break'
      : done + ' done today';
    return '<div class="tmr-dots" title="' + esc(word) + '">' + dots +
      (sets ? '<b>\u00d7' + sets + '</b>' : '') +
      '<span>' + esc(word) + '</span></div>';
  }

  const BB = {
    today:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
             'stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/>' +
             '<path d="M8.5 12.2l2.4 2.4 4.6-5"/></svg>',
    grid:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
             'stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="16" rx="3"/>' +
             '<path d="M3.5 9.5h17M8 3v3M16 3v3"/></svg>',
    capture: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
             'stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l1-4.2L15.2 5.6a2 2 0 012.8 0l.4.4a2 2 0 010 2.8L8.2 19 4 20z"/></svg>',
    more:    '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.7"/>' +
             '<circle cx="12" cy="12" r="1.7"/><circle cx="18.5" cy="12" r="1.7"/></svg>'
  };
  // Home took Today's place at the front. Everything Today asks to be ticked
  // is on Home, and Today itself is the second room in the menu.
  const PANES = [['home','Home'], ['grid','Calendar'], ['ask','Ask'], ['capture','Capture']];

  /* Where a thumb already is. The row along the top said where you could go
     and showed nothing; this says the same in the place your hand is anyway,
     and gives the top of the screen back to the thing you came to look at. */
  const snapBtn = cls => '<button class="' + cls + '" data-snap>Snap a bill</button>';
  const snapInputHTML = () =>
    '<input id="snapfile" type="file" accept="image/*" capture="environment" hidden>' +
    // No capture on this one. A bill is in front of you and an invitation is
    // already on your phone, so this one should open the roll, not the lens.
    '<input id="askfile" type="file" accept="image/*" hidden>' +
    '<input id="visionfile" type="file" accept="image/*" multiple hidden>';

  function bottomBarHTML(){
    if (!paned()) return '';
    const onDay = view === 'day';
    let h = '<nav class="bbar" aria-label="Athena">';
    PANES.forEach(p => {
      const lit = p[0] === 'home' ? view === 'home' : (onDay && pane === p[0]) || (p[0] === 'grid' && view === 'blocks');
      h += '<button class="bb' + (lit ? ' on' : '') + '" data-pane="' + p[0] + '"' +
        (lit ? ' aria-current="page"' : '') + '>' +
        (p[0] === 'ask' ? HELM : p[0] === 'home' ? ROOM_ICON.home : BB[p[0]]) + '<span>' + p[1] + '</span></button>';
    });
    // A swipe nobody can see is a swipe nobody finds, so the menu leaves an
    // edge showing. It is also the way in for anyone who cannot swipe.
    return h + '</nav><button class="tug" data-moreopen aria-label="Open the menu"><i></i></button>';
  }

  function timerHTML(){
    const left = timerLeft(), running = timerRunning();
    const idle = !running && left === timer.mins * 60000;
    const targets = timerTargets();
    // Default to whatever is happening now, but only while nothing is running,
    // so the clock never quietly changes what it is counting mid-session.
    if (!running && !timer.target){
      const live = targets.find(x => x.live);
      if (live) timer.target = live.id;
    }
    // Folded when nothing is running, on a phone: a clock reading 25:00 and a
    // row of buttons is a lot of a small screen to spend on a thing you are
    // not currently doing, and the one control that matters is Start. In a
    // column of its own there is room, and the fold was costing the ring,
    // which is the part worth looking at. Her own choice beats both.
    const open = running || !idle ||
      (timerOpen == null ? twoPanels() : timerOpen);
    let h = '<div class="panel tmr'+(running ? ' going' : '')+(open ? '' : ' folded')+
      (justDone === 'timer' ? ' just' : '')+'">';
    h += '<div class="panel-h">Focus' +
      '<button class="pomo-q" data-pomo aria-label="How the focus timer works" ' +
      'title="How the focus timer works">?</button></div>';
    if (!open){
      h += '<div class="tmr-fold">' +
        '<button class="go" data-timeropen>Start ' + timer.mins + ' minutes</button>' +
        timerDotsHTML() + '</div></div>';
      return h;
    }
    h += timerRingHTML(left, timer.mins * 60000);
    h += '<select class="tmr-on" id="tmr_on" data-timertarget'+(running ? ' disabled' : '')+'>'+
      '<option value="">Nothing in particular</option>'+
      targets.map(x => '<option value="'+esc(x.id)+'"'+(timer.target === x.id ? ' selected' : '')+'>'+
        esc(x.label)+(x.live ? ' · now' : '')+'</option>').join('')+
      '</select>';
    h += '<div class="tmr-mins">'+TIMER_MINS.map(mn =>
      '<button class="'+(timer.mins === mn ? 'on' : '')+'" data-timerset="'+mn+'">'+mn+'</button>').join('')+
      '<span>min</span></div>';
    h += '<div class="tmr-act">'+
      (running ? '<button class="go" data-timerpause>Pause</button>'
               : '<button class="go" data-timerstart>'+(idle ? 'Start' : 'Resume')+'</button>')+
      (idle ? '' : '<button class="ghost" data-timerreset>Reset</button>')+
      '</div>';
    const today = dayKey(clock());
    const spentToday = Object.keys(spentDay(today)).reduce((a, k) => a + spentDay(today)[k], 0);
    h += timerDotsHTML();
    h += '<div class="tmr-done">'+
      (spentToday ? dur(spentToday)+' tracked today' : 'Nothing tracked yet today')+
      (idle && !running ? ' · <button class="linkish" data-timerfold>put it away</button>' : '')+
      '</div>';
    h += '</div>';
    return h;
  }

  /* The pile still to be given a place. Rows are draggable, which is a desktop
     affordance and deliberately so: touch has no equivalent, so on a phone a
     task is placed by opening it and setting a time, which works everywhere. */
  /* Tasks with nowhere to land: their category has no block today, and none
     is coming before they are due. All-day blocks count as somewhere. A goal
     step and a timed task do not: neither collects a queue, so neither is a
     place a task can land. */
  function homelessTasks(vd){
    const soon = upcomingHomes(vd), blocked = {};
    blocksForDate(vd).forEach(b => { if (!b.step && !b.task) blocked[blockKey(b)] = 1; });
    return openTasks(vd).filter(tk => {
      // taskAtOn rather than tk.at: an appointment whose day has been and gone
      // has no slot today, so it is back to needing somewhere to go.
      if (taskAtOn(tk, vd) || blocked[homeKey(tk)] || !taskAvailableOn(tk, vd)) return false;
      const next = (soon[homeKey(tk)] || [])[0];
      // Overdue falls out of this on its own: a block tomorrow is not "in
      // time" for something that was due yesterday.
      return !(next && (!tk.due || next <= tk.due));
    }).sort(taskSorter(vd));
  }

  function placePanelHTML(vd){
    const list = unplacedTasks(vd);
    let h = '<div class="panel place"><div class="panel-h">To place'+
      (list.length ? '<b>'+list.length+'</b>' : '')+'</div>';
    if (!list.length){
      h += '<p class="park-empty">Nothing waiting. Everything for this day has a time or a block.</p>';
    } else {
      h += '<div class="plist">' + list.map(tk => {
        const bits = [];
        if (tk.priority === 'high') bits.push('High');
        if (tk.due){ const dl = dueLabel(tk.due, vd, tk.dateType); bits.push(dl.text); }
        if (tk.mins) bits.push(dur(tk.mins));
        // Tickable from here too. Something overdue whose category has no block
        // today shows in this panel and nowhere else, so without a tick there
        // would be no way to finish it short of opening the editor.
        const col = catColor(tk.cat);
        return '<div class="ptask" draggable="true" data-dragtask="'+tk.id+'">'+
          '<button class="ptick" data-tasktoggle="'+tk.id+'|'+dayKey(vd)+'" aria-label="Tick off '+esc(tk.title)+'">'+
            '<span class="mark" style="border-color:'+col+'">'+TICK+'</span></button>'+
          '<button class="pt" data-taskedit="'+tk.id+'"><b>'+esc(tk.title)+'</b>'+
          (bits.length ? '<em>'+esc(bits.join(' · '))+'</em>' : '')+'</button></div>';
      }).join('') + '</div>';
      h += '<p class="place-hint">Drag one onto a block to do it then, or onto empty time to fix a slot.</p>';
    }
    // Said here rather than over on the day, because this is where the tasks
    // it is about actually are and where the thing that fixes it belongs.
    const stuck = homelessTasks(vd);
    if (stuck.length){
      const names = {};
      stuck.forEach(tk => { const c = S.categories.find(x => x.id === tk.cat); names[c ? c.label : 'Other'] = 1; });
      const many = stuck.length !== 1;
      h += '<div class="homeless"><div class="homeless-h">'+
        '<b>'+stuck.length+' with nowhere to go</b>'+
        '<span>Nothing scheduled for '+esc(Object.keys(names).join(', '))+' between now and when '+
        (many ? 'these are' : 'this is')+' due.</span></div>'+
        '<button class="linkish" data-newon="'+dayKey(vd)+'">Add a block for today</button></div>';
    }
    return h + '</div>';
  }

  // Panels live outside #soft-app, so they survive its re-renders and are
  // painted separately. Cleared entirely when the screen is too narrow, or when
  // the main column is showing something that owns the whole screen.
  function paintPanels(){
    const L = document.getElementById('ath-left'), R = document.getElementById('ath-right');
    if (!L || !R) return;
    const busy = loadFailed || bootBroken || ob || needsOnboarding() || (cloud && !session);
    if (panelsOn() || busy) moreOpen = false;
    paintHouse(!busy && (panelsOn() || moreOpen || !!(tugging && tugging.on)));
    // Seven days side by side is a different job from one day, and it needs
    // the whole screen to be readable or draggable at all. A section is the
    // other one: two columns of it squeezed into the middle third of the
    // screen is one column of it twice.
    const solo = soloRoom();
    if (shell.classList) shell.classList.toggle('solo', solo && panelsOn() && !busy);
    if (!panelsOn() || busy || solo){
      if (shell.classList) shell.classList.remove('nosched');
      L.hidden = R.hidden = true; L.innerHTML = R.innerHTML = '';
      return;
    }
    const vd = viewDate(), dk = dayKey(vd), now = clock();

    // Left: the schedule. The date strip belongs to it rather than to whatever
    // you happen to be looking at, so it is asked for anyway.
    const sched = hasSched();
    if (shell.classList) shell.classList.toggle('nosched', !sched);
    L.hidden = !sched;
    L.innerHTML = sched ? '<div class="sched">' + dateNav(vd, now, true) +
      dayRail(vd, now, 'grid') + '</div>' : '';

    // Right: capture, and what you have just clicked on. The scratchpad is
    // first because emptying your head into it is the thing you do without
    // being prompted, and a box you have to go looking for is a box you use
    // once. A block's contents jump above it when there is a block picked,
    // because that one is an answer to something you just did and has to be
    // where you are already looking.
    if (!twoPanels()){
      R.hidden = true; R.innerHTML = '';
      return;
    }
    // What is in a block, and what could be dropped on one, are about the
    // schedule. Without it beside them they point at nothing.
    if (!sched){
      R.hidden = false;
      R.innerHTML = timerHTML() + '<div class="panel"><div class="panel-h">Scratchpad</div>' + parkHTML(dk, true) + '</div>';
      return;
    }
    const det = dayDetailHTML(vd, now, upcomingHomes(vd));
    // Athena offering to do something, directly above the panel it would do
    // it to. Today only: an offer about open time is about the open time you
    // actually have, not a Thursday you are looking at.
    const offer = dayKey(vd) === dayKey(now) ? offerHTML(now) : '';
    R.hidden = false;
    R.innerHTML =
      timerHTML() +
      (det ? '<div class="panel blk"><div class="panel-h">In this block</div>' + det + '</div>' : '') +
      '<div class="panel"><div class="panel-h">Scratchpad</div>' + parkHTML(dk, true) + '</div>' +
      offer +
      placePanelHTML(vd);
  }

  /* ---------- how long a thought has been sitting there ----------
     Park is where the vision quietly failed. A thought went in with nothing
     but its text, nothing ever looked at it again, and a box that holds three
     things looks exactly like a box that holds ninety. A brain you can empty
     into something is only useful if the something gives it back.

     So a thought is dated when it is parked, and anything that has sat for a
     week gets said out loud. Not deleted, not nagged about item by item:
     counted, once, with a way in.

     Thoughts parked before any of this existed have no date at all. They are
     stamped the first time Athena sees them, which is a small lie about when
     they arrived and the only honest option available: guessing a date would
     be a bigger one. They say 'from before' rather than claiming an age. */
  const PARK_STALE = 7;
  // Midnight to midnight, not midnight to now. Measured against the clock,
  // anything parked after lunch aged a day early and a thought from Tuesday
  // called itself a week old on the following Monday afternoon.
  const parkAge = p => {
    if (!p || !p.at) return null;                 // never counted
    const then = new Date(p.at + 'T00:00'); then.setHours(0, 0, 0, 0);
    const now = clock(); now.setHours(0, 0, 0, 0);
    const d = Math.round((now - then) / 86400000);
    return d < 0 ? 0 : d;
  };
  const parkStale = p => { const n = parkAge(p); return n !== null && n >= PARK_STALE; };

  // Stamp anything that predates the counting, once, so it starts ageing from
  // the day Athena first noticed it rather than never.
  function parkStamp(){
    let touched = 0;
    (S.parked || []).forEach(p => {
      if (!p.at){ p.at = dayKey(clock()); p.before = true; touched++; }
    });
    return touched;
  }


  function parkAgeWords(p){
    const n = parkAge(p);
    if (n === null) return '';
    if (p.before) return 'parked before Athena started counting';
    if (n === 0) return 'parked today';
    if (n === 1) return 'parked yesterday';
    if (n < 14) return 'parked ' + n + ' days ago';
    if (n < 60) return 'parked ' + Math.round(n / 7) + ' weeks ago';
    return 'parked ' + Math.round(n / 30) + ' months ago';
  }


  /* Dumping a thought and anything still waiting for a place, which is two of
     the three things Chanel said she opens Athena for on a phone. No dragging
     here: that has never worked on a touch screen, so a task waiting for a
     time is opened and given one. */
  function captureHTML(vd){
    // Named, because the bar lighting up is not quite enough to land on a
    // bare text box and know what it is for.
    let h = '<div class="dayadd snaprow">' + snapBtn('ai-btn big') + '</div>';
    h += '<h2 class="dayhab-h">Scratchpad</h2>' + parkHTML(dayKey(vd));
    const list = unplacedTasks(vd);
    h += '<h2 class="dayhab-h">To place' + (list.length ? ' <b>' + list.length + '</b>' : '') + '</h2>';
    h += list.length
      ? '<div class="tlist">' + list.map(tk => taskRow(tk, vd, true)).join('') + '</div>'
      : '<p class="park-empty">Nothing waiting. Everything for this day has a time or a block.</p>';
    h += '<div class="dayadd"><button class="ai-btn" data-aiopen>\u2726 Dump a list</button></div>';
    return h;
  }

  function parkHTML(dk, inPanel){
    let h = '<div class="park'+(inPanel ? ' inpanel' : '')+'"><div class="park-row">'+
      '<input id="sk" type="text" placeholder="Park a stray thought…" autocomplete="off">'+
      '<button data-park>Park</button></div>';
    // A parked thought is not always a calendar entry. It might be a job, a
    // thing to keep, or something at a fixed time, and the arrow used to assume
    // one of those four. Asking takes one tap and gets it right every time.
    // The oldest float up. A thought that has been ignored for three weeks is
    // not helped by sitting under the one you had this morning.
    const order = (S.parked||[]).map((p, i) => ({ p, i }))
      .sort((x, y) => (parkStale(y.p) ? 1 : 0) - (parkStale(x.p) ? 1 : 0) ||
                      String(x.p.at || '').localeCompare(String(y.p.at || '')));
    h += (S.parked||[]).length
      ? '<ul class="parked">'+order.map(({ p, i }) => {
          const open = parkOpen === i;
          if (parkEdit === i)
            return '<li class="editing"><input id="pk_edit" type="text" value="'+esc(p.t)+'" autocomplete="off">'+
              '<button class="parkdo on" data-parksave="'+i+'" aria-label="Save">✓</button>'+
              '<button data-parkcancel aria-label="Cancel">×</button></li>';
          return '<li class="'+(open ? 'open ' : '')+(parkStale(p) ? 'stale' : '')+'">'+
            '<button class="parktext" data-parkedit="'+i+'">'+esc(p.t)+
              (parkStale(p) ? '<em class="parkage">'+esc(parkAgeWords(p))+'</em>' : '')+'</button>'+
          (parkBusy === i ? '<em class="parkwait">reading it\u2026</em>' : '')+
          '<button class="parkdo'+(open ? ' on' : '')+'" data-parkopen="'+i+'" aria-label="Turn this into something" title="Turn this into something">'+(open ? '×' : '→')+'</button>'+
          '<button data-unpark="'+i+'" aria-label="Remove">×</button>'+
          (open ? '<div class="parkinto">'+
            '<button data-parkinto="task|'+i+'|'+dk+'">Task</button>'+
            '<button data-parkinto="appt|'+i+'|'+dk+'">Appointment</button>'+
            '<button data-parkinto="note|'+i+'|'+dk+'">Note</button>'+
            '<button data-parkinto="block|'+i+'|'+dk+'">Block</button>'+
            '</div>' : '')+
          '</li>';
        }).join('')+'</ul>'
      : '<p class="park-empty">Nothing here yet. When something pops into your head mid-task, leave it here and come back to it later.</p>';
    h += '</div>';
    return h;
  }

  /* ---------- event editor (create / edit / delete) ---------- */
  function openEditor(opts){
    // opts: { id?, date? }  — editing an event, and/or a default date for a new one
    clearModalDrafts();
    const dk = opts.date || dayKey(clock());
    if (opts.id){
      const e = findEvent(opts.id);
      if (!e) return;
      const r = e.rrule;
      editing = {
        id: e.id, date: dk,
        title: e.title, note: e.note || '', cat: catKey(e), allDay: !!e.allDay,
        start: e.start || '09:00', end: e.end || '10:00',
        repeat: !r ? 'once' : (r.freq === 'daily' ? 'daily' : r.freq === 'monthly' ? 'monthly' : (r.interval === 2 ? 'fortnightly' : (r.weekdays && r.weekdays.length === 5 && r.weekdays.indexOf(0)===-1 && r.weekdays.indexOf(6)===-1 ? 'weekdays' : 'weekly'))),
        weekdays: (r && r.weekdays) ? r.weekdays.slice() : [parseDay(dk).getDay()],
        onceDate: (!r ? (e.date || dk) : dk),
        monthday: (r && r.monthday) || parseDay(dk).getDate()
      };
    } else {
      const D = parseDay(dk);
      editing = {
        id: null, date: dk,
        title: opts.title || '', note: opts.note || '',
        cat: opts.cat || (S.categories[0]||{}).id, allDay: false,
        start: '09:00', end: '10:00',
        repeat: 'once', weekdays: [D.getDay()], onceDate: dk, monthday: D.getDate(),
        fromParked: (opts.fromParked == null ? null : opts.fromParked)
      };
    }
    render();
  }
  function editorHTML(){
    const ed = editing;
    const CATOPTS = catOpts(ed.cat);
    const REPEATS = [['once','Once'],['daily','Every day'],['weekdays','Weekdays'],['weekly','Weekly'],['fortnightly','Fortnightly'],['monthly','Monthly']];
    const WD = [[1,'M'],[2,'T'],[3,'W'],[4,'T'],[5,'F'],[6,'S'],[0,'S']];
    let h = '<div class="modal-back" data-closeeditor></div>';
    h += '<div class="modal"><div class="modal-h">'+(ed.id?'Edit event':'New event')+'</div>';
    h += '<label class="fld"><span>What</span><input id="e_title" type="text" placeholder="Name it" value="'+esc(ed.title)+'" autocomplete="off"></label>';
    h += '<label class="fld"><span>Note</span><input id="e_note" type="text" placeholder="Optional detail" value="'+esc(ed.note)+'" autocomplete="off"></label>';
    h += '<label class="fld"><span>Category</span><select id="e_cat">'+CATOPTS+'</select></label>';
    h += '<small class="gform-hint">This decides what turns up inside the block, not just its colour: tasks of the same category queue here, ready to tick off.</small>';
    h += '<label class="fld chk"><input id="e_allday" type="checkbox"'+(ed.allDay?' checked':'')+'><span>All day</span></label>';
    if (!ed.allDay){
      h += '<div class="fld two"><label><span>Start</span><input id="e_start" type="time" value="'+ed.start+'"></label>'+
        '<label><span>End</span><input id="e_end" type="time" value="'+ed.end+'"></label></div>';
    }
    h += '<label class="fld"><span>Repeat</span><select id="e_repeat">'+
      REPEATS.map(r=>"<option value='"+r[0]+"'"+(r[0]===ed.repeat?' selected':'')+">"+r[1]+"</option>").join('')+'</select></label>';
    if (ed.repeat === 'once'){
      h += '<label class="fld"><span>On</span><input id="e_date" type="date" value="'+ed.onceDate+'"></label>';
    } else if (ed.repeat === 'weekly' || ed.repeat === 'fortnightly'){
      h += '<div class="fld"><span>On</span><div class="wdrow">'+
        WD.map(w=>'<button type="button" class="wdbtn'+(ed.weekdays.indexOf(w[0])!==-1?' on':'')+'" data-wd="'+w[0]+'">'+w[1]+'</button>').join('')+
        '</div></div>';
    } else if (ed.repeat === 'monthly'){
      h += '<label class="fld"><span>Day of month</span><input id="e_monthday" type="number" min="1" max="31" value="'+ed.monthday+'"></label>';
    }
    h += '<div class="modal-actions">';
    if (ed.id) h += '<button class="del" data-delevent="'+ed.id+'">Delete</button>';
    h += '<span style="flex:1"></span><button class="ghost" data-closeeditor>Cancel</button>'+
      '<button class="go" data-saveevent>Save</button></div>';
    h += '</div>';
    return h;
  }
  // Pull current form values into `editing` before a re-render or save.
  function syncEditor(){
    if (!editing) return;
    const g = id => document.getElementById(id);
    if (g('e_title')) editing.title = g('e_title').value;
    if (g('e_note'))  editing.note  = g('e_note').value;
    if (g('e_cat'))   editing.cat   = g('e_cat').value;
    if (g('e_allday')) editing.allDay = g('e_allday').checked;
    if (g('e_start')) editing.start = g('e_start').value;
    if (g('e_end'))   editing.end   = g('e_end').value;
    if (g('e_repeat')) editing.repeat = g('e_repeat').value;
    if (g('e_date'))  editing.onceDate = g('e_date').value;
    if (g('e_monthday')) editing.monthday = +g('e_monthday').value || 1;
  }
  function commitEvent(){
    syncEditor();
    const ed = editing;
    if (!ed.title.trim()){ const i = document.getElementById('e_title'); if (i) i.focus(); return; }
    let rrule = null, date = null;
    const from = ed.repeat === 'once' ? ed.onceDate : weekKey(parseDay(ed.onceDate || ed.date));
    if (ed.repeat === 'once'){ date = ed.onceDate; }
    else if (ed.repeat === 'daily'){ rrule = { freq:'daily', interval:1, from: ed.date }; }
    else if (ed.repeat === 'weekdays'){ rrule = { freq:'weekly', interval:1, weekdays:[1,2,3,4,5], from: weekKey(parseDay(ed.date)) }; }
    else if (ed.repeat === 'weekly' || ed.repeat === 'fortnightly'){
      const wds = ed.weekdays.length ? ed.weekdays.slice().sort() : [parseDay(ed.date).getDay()];
      rrule = { freq:'weekly', interval: ed.repeat==='fortnightly'?2:1, weekdays: wds, from: weekKey(parseDay(ed.date)) };
    }
    else if (ed.repeat === 'monthly'){ rrule = { freq:'monthly', interval:1, monthday: ed.monthday, from: ed.date }; }

    const into = catPick(ed.cat);
    const base = {
      title: ed.title.trim().slice(0,120),
      note: ed.note.trim().slice(0,200),
      cat: into.cat, sub: into.sub,
      allDay: ed.allDay,
      start: ed.allDay ? null : (ed.start || '09:00'),
      end: ed.allDay ? null : (ed.end || '10:00'),
      rrule, date
    };
    if (ed.id){
      const e = findEvent(ed.id);
      if (e) Object.assign(e, base);   // keep ex/skip
    } else {
      S.events.push(Object.assign({ id:'ev_'+uid8(), ex:{}, skip:[] }, base));
      // scheduled straight from a parked thought? clear it off the list
      if (ed.fromParked != null && S.parked && S.parked[ed.fromParked]) S.parked.splice(ed.fromParked, 1);
    }
    editing = null;
    clearModalDrafts();
    save(); render();
  }

  /* ==========================================================================
     Paint & render
     ========================================================================== */
  const drafts = {};
  function keepDrafts(){
    // A file input is never a draft. Browsers refuse to have its value written
    // back, so remembering one turns the next render into an exception.
    const keep = e => {
      if (!e.target.id || e.target.type === 'file') return;
      drafts[e.target.id] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    };
    /* Pasted. Only into the ask box, so pasting a photo into the scratchpad
       or a note goes on doing what it did. A paste carrying both text and an
       image leaves the text alone and takes the image as well, which is what
       copying a message out of a chat usually produces. */
    shell.addEventListener('paste', e => {
      const t = e.target;
      if (!t || t.id !== 'ask_q') return;
      const items = (e.clipboardData && e.clipboardData.items) || [];
      for (let i = 0; i < items.length; i++){
        if (items[i].kind !== 'file') continue;
        const f = items[i].getAsFile();
        if (f && /^image\//.test(f.type || '')){ askShotTake(f); return; }
      }
    });

    /* Dropped on the box. preventDefault on dragover is the whole reason a
       drop ever fires; without it the browser just opens the file. */
    shell.addEventListener('dragover', e => {
      const t = e.target;
      if (t && (t.id === 'ask_q' || (t.closest && t.closest('.askbar')))) e.preventDefault();
    });
    shell.addEventListener('drop', e => {
      const t = e.target;
      if (!t || (t.id !== 'ask_q' && !(t.closest && t.closest('.askbar')))) return;
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f && /^image\//.test(f.type || '')){ e.preventDefault(); askShotTake(f); }
    });

    shell.addEventListener('change', e => {
      if (e.target && e.target.id === 'visionfile'){
        // Copied out first. The list belongs to the input and empties with it.
        const picked = Array.prototype.slice.call(e.target.files || []);
        e.target.value = '';
        visionAdd(picked);
        return;
      }
      if (e.target && e.target.id === 'askfile'){
        const f = e.target.files && e.target.files[0];
        e.target.value = '';          // so the same picture twice still fires
        askShotTake(f);
        return;
      }
      if (e.target && e.target.dataset && e.target.dataset.mswrite !== undefined){
        if (!S.profile) S.profile = blank().profile;
        S.profile.msWrite = e.target.value || '';
        calNeedsWrite = false; save(); render();
        return;
      }
      if (e.target && e.target.id === 'snapfile'){
        const f = e.target.files && e.target.files[0];
        e.target.value = '';          // so the same photo twice still fires
        readSnap(f);
      }
    });
    shell.addEventListener('input',  keep);
    shell.addEventListener('change', keep);
    // Capture, and once: it has to run before any handler that might speak,
    // and it costs nothing after the first time.
    shell.addEventListener('pointerdown', voiceUnlock, { capture: true });
    /* The screen going away mid sentence. say() cannot help here: the
       utterance is already with the engine, and the tour's timer is already
       set. Both have to be stopped from the outside. */
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return;
      speakStop();
      musStop();
      earStop();
      if (tour){ tour.playing = false; clearTimeout(tour.timer); render(); }
      if (point){ clearTimeout(point.timer); }
    });
    // Safari on iOS does not always report hidden when the phone locks, but
    // it does fire this, and a tour left talking in a pocket is worse than
    // one that stopped a moment early.
    window.addEventListener('pagehide', () => { speakStop(); musStop(); earStop(); });
    // The spotlight is positioned in viewport coordinates, so a scroll or a
    // rotation moves the thing it is pointing at out from under it.
    const repoint = () => { if (point){ pointMeasure(); render(); } };
    window.addEventListener('resize', repoint);
    window.addEventListener('scroll', repoint, { passive: true });
    if (voiceCan() && typeof window.speechSynthesis.addEventListener === 'function'){
      window.speechSynthesis.addEventListener('voiceschanged', () => {
        if (settingsOpen && voiceOn()) render();
      });
    }
    shell.addEventListener('keydown', voiceUnlock, { capture: true });
    // Six digits in means they are done typing, or the phone has just autofilled
    // the code from the email. Making them reach for a button after that is a
    // small insult, so submit it.
    shell.addEventListener('input', e => {
      if (e.target.id !== 'auth_code' || authBusy) return;
      // Whatever arrives, keep the digits and nothing else. Pasting a code out
      // of an email brings spaces with it often enough to matter.
      const digits = e.target.value.replace(/\D/g, '').slice(0, CODE_MAX);
      if (digits !== e.target.value){
        const end = e.target.selectionStart >= e.target.value.length;
        e.target.value = digits;
        if (end) try { e.target.setSelectionRange(digits.length, digits.length); } catch(_){}
      }
      drafts['auth_code'] = digits;
      // Since the length is not ours to know, send it once you have stopped
      // typing rather than the instant it looks long enough. A pasted code
      // goes straight away; a typed one waits for the pause at the end.
      clearTimeout(codeTimer);
      if (digits.length >= CODE_MIN)
        codeTimer = setTimeout(() => { if (!authBusy) verifyCode(); }, 700);
    });
    /* ---- placing a task by dragging it ----
       Desktop only, and honestly so: HTML5 drag has no touch equivalent, so a
       phone places a task by opening it and setting a time, which works
       everywhere. Where it lands decides what it means. Empty time fixes a
       slot; a block means "do it during that", with no minute attached. */
    let dragTask = null;
    shell.addEventListener('dragstart', e => {
      const row = e.target.closest && e.target.closest('[data-dragtask]');
      if (!row) return;
      dragTask = row.dataset.dragtask;
      try { e.dataTransfer.setData('text/plain', dragTask); e.dataTransfer.effectAllowed = 'move'; } catch(_){}
      document.body.classList.add('dragging-task');
    });
    shell.addEventListener('dragend', () => {
      dragTask = null;
      document.body.classList.remove('dragging-task');
      shell.querySelectorAll('.dropping').forEach(el => el.classList.remove('dropping'));
    });
    shell.addEventListener('dragover', e => {
      if (!dragTask) return;
      const zone = e.target.closest && e.target.closest('.dblk, .dcol, .place');
      if (!zone) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch(_){}
      const mark = zone.classList.contains('place') ? null : zone;
      shell.querySelectorAll('.dropping').forEach(el => { if (el !== mark) el.classList.remove('dropping'); });
      if (mark) mark.classList.add('dropping');
    });
    shell.addEventListener('drop', e => {
      if (!dragTask) return;
      const zone = e.target.closest && e.target.closest('.dblk, .dcol, .place');
      if (!zone) return;
      e.preventDefault();
      const tk = findTask(dragTask);
      dragTask = null;
      document.body.classList.remove('dragging-task');
      shell.querySelectorAll('.dropping').forEach(el => el.classList.remove('dropping'));
      if (!tk) return;
      const vd = viewDate(), dk = dayKey(vd);

      if (zone.classList.contains('place')){
        // Dragged back to the pile: it has no place again, and it is held there
        // so autofill does not immediately pour it back into a block.
        tk.at = null; tk.pin = null; tk.hold = true;
        save(); render(); return;
      }
      if (zone.classList.contains('dblk')){
        const id = zone.dataset.blockid;
        const b = blocksForDate(vd).find(x => String(x.uid || x.id) === id);
        // Only a real block can hold a task. A goal step, an appointment or a
        // routine is not a container, so dropping on one does nothing.
        if (!b || b.step || b.task || b.routine) return;
        tk.at = null; tk.hold = false;
        tk.pin = { b: b.id, d: dk };
        openDayBlock = String(b.uid || b.id);
        save(); render(); return;
      }
      // Empty time: fix a slot, snapped to the quarter hour.
      const box = zone.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientY - box.top) / box.height));
      const m = Math.round((DS + frac * SPAN) / 15) * 15;
      tk.pin = null; tk.hold = false;
      tk.due = dk; tk.dateType = 'on';
      tk.at = fmtM(Math.min(DE - 15, Math.max(DS, m)));
      if (!tk.mins) tk.mins = 30;
      save(); render();
    });

    /* Paste and drop, for the laptop. On a phone the picker is the whole story,
       but at a desk a screenshot lives on the clipboard and a photo lives in a
       folder, and making someone save one out and pick it back up is silly.

       Paste only counts while a note is open, so it can never be ambiguous
       about where the picture is meant to land. A drop onto the board, where
       there is no open note, makes a new one and holds it open to be titled. */
    document.addEventListener('paste', e => {
      if (!noteEdit) return;
      const items = (e.clipboardData && e.clipboardData.items) || [];
      const files = [];
      for (let i = 0; i < items.length; i++){
        if (items[i].type && items[i].type.indexOf('image/') === 0){
          const f = items[i].getAsFile();
          if (f) files.push(f);
        }
      }
      if (!files.length) return;              // ordinary text paste: leave it alone
      e.preventDefault();
      noteSync();
      addNoteImages(files);
    });

    const dropOK = () => !!noteEdit || view === 'notes';
    const carriesFiles = dt => dt && Array.prototype.indexOf.call(dt.types || [], 'Files') !== -1;
    let dragOn = false;
    const setDrag = on => {
      if (dragOn === on) return;
      dragOn = on;
      app.classList.toggle('dropping', on);
    };
    window.addEventListener('dragover', e => {
      if (!dropOK() || !carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDrag(true);
    });
    // relatedTarget is null when the pointer leaves the window entirely.
    window.addEventListener('dragleave', e => { if (!e.relatedTarget) setDrag(false); });
    window.addEventListener('drop', e => {
      if (!dropOK() || !carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      setDrag(false);
      const files = e.dataTransfer.files;
      if (!Array.prototype.some.call(files || [], f => /^image\//.test(f.type || ''))) return;
      if (noteEdit){ noteSync(); addNoteImages(files); return; }
      if (!cloud || !session){ alert('Photos need an account, so they can be stored safely and reach your other devices. Sign in first.'); return; }
      const n = newNote('text');
      noteEdit = n; save(); render();
      addNoteImages(files, n);
    });

    // A routine's name and time edit in place, saved as you go, with no render
    // in between so the cursor stays where you put it.
    shell.addEventListener('input', e => {
      const id = e.target.dataset && (e.target.dataset.rname || e.target.dataset.rtime);
      if (!id) return;
      const r = routinesAll().find(x => x.id === id);
      if (!r) return;
      if (e.target.dataset.rname) r.name = e.target.value.slice(0, 60);
      else if (e.target.value) r.time = e.target.value;
      save();
    });

    // The category is a select, so it reports on change rather than on input.
    shell.addEventListener('change', e => {
      if (e.target.id === 'rs_file'){
        const f = e.target.files && e.target.files[0];
        e.target.value = '';           // so picking the same file twice still fires
        restoreFromFile(f);
        return;
      }
    });

    shell.addEventListener('change', e => {
      const rc = e.target.dataset && e.target.dataset.rcat;
      if (!rc) return;
      const r = routinesAll().find(x => x.id === rc);
      if (r){ r.cat = e.target.value; save(); render(); }
    });

    // The acknowledgement on the reset panel. A checkbox reports on change,
    // never on click, which is the trap the session day dropdown fell into.
    shell.addEventListener('change', e => {
      if (!resetting || !e.target.dataset || !('resetack' in e.target.dataset)) return;
      resetting.ack = !!e.target.checked;
      render();
    });

    shell.addEventListener('change', e => {
      const key = e.target.dataset && e.target.dataset.tmday;
      if (!key) return;
      // Move on its own is only an intention. It becomes an answer, and the
      // row leaves, once there is a day on it.
      if (e.target.value) tmrw[key] = 'day:' + e.target.value; else delete tmrw[key];
      render();
    });

    shell.addEventListener('change', e => {
      if (e.target.id === 's_ticks'){
        setVoice('ticks', !!e.target.checked);
        // Played back on the way on, so the switch demonstrates itself.
        if (e.target.checked) tingPlay('habit');
        render(); return;
      }
      if (e.target.id === 's_voiceon'){ setVoice('on', !!e.target.checked); speakStop(); render(); return; }
      // Redraw first, then speak. say() happens to render when it works, and
      // leaning on that meant a voice the engine refuses left the panel showing
      // the old choice with none of the notes that go with the new one.
      if (e.target.id === 's_voicename'){
        setVoice('name', e.target.value); render(); say(voiceTryWords(), 'try'); return;
      }
      if (e.target.id === 's_voicerate'){ setVoice('rate', +e.target.value || 1); render(); return; }
      if (e.target.id === 's_voicepitch'){ setVoice('pitch', +e.target.value || 1); render(); return; }
      if (e.target.id === 's_offers'){
        if (!S.profile) S.profile = blank().profile;
        S.profile.offers = !!e.target.checked;
        save(); render(); return;
      }
      if (e.target.id === 's_music'){
        setVoice('music', !!e.target.checked);
        if (!e.target.checked) musStop(); else if (tour || point) musStart();
        render(); return;
      }
    });

    // A slider is judged while it moves. Speaking on every pixel would be
    // chaos, so this waits for the moment it is let go of.
    shell.addEventListener('input', e => {
      const which = e.target.id === 's_voicerate' ? 'rate'
        : e.target.id === 's_voicepitch' ? 'pitch' : '';
      if (!which) return;
      setVoice(which, +e.target.value || 1);
      clearTimeout(rateTimer);
      rateTimer = setTimeout(() => { render(); say(voiceTryWords(), 'try'); }, 450);
    });

    shell.addEventListener('change', e => {
      if (e.target.id !== 's_tz') return;
      tzSet(e.target.value);
    });

    shell.addEventListener('change', e => {
      if (e.target.id !== 'tmr_on') return;
      timer.target = e.target.value;
      timerSave();
    });

    // Changing a category in the assistant's preview, one task or all of them.
    // Choosing one clears the "guessed" mark: a person has now decided.
    shell.addEventListener('change', e => {
      if (!aiPreview || !e.target.dataset) return;
      const one = e.target.dataset.aicat;
      const all = e.target.hasAttribute('data-aicatall');
      if (one == null && !all) return;
      const tks = aiPreview.tasks || [];
      if (all){
        if (!e.target.value) return;
        tks.forEach(x => { x.cat = e.target.value; x.catGuessed = false; });
      } else {
        const x = tks[+one];
        if (x){ x.cat = e.target.value; x.catGuessed = false; }
      }
      render();
    });

    // Picking a photo. noteSync first, or whatever was being typed is lost to
    // the re-render that follows the upload.
    shell.addEventListener('change', e => {
      if (!goalAI || !e.target.dataset || e.target.dataset.gpick == null) return;
      goalAI.pick[e.target.dataset.gpick] = !!e.target.checked;
    });
  /* Images on the clipboard, if that is all there is. getAsFile is the only
     way to reach them and it has to be called synchronously inside the
     event, so the list is built before anything else happens. */
    function pastedImages(e){
      const cd = e.clipboardData || (typeof window !== 'undefined' && window.clipboardData);
      if (!cd) return [];
      // Words beat pictures. Copying from a web page brings both, and losing
      // the words to keep a stray logo is the worst version of this.
      let text = '';
      try { text = cd.getData('text/plain') || ''; } catch(_){ text = ''; }
      if (text.trim()) return [];
      const out = [];
      const items = cd.items || [];
      for (let i = 0; i < items.length; i++){
        const it = items[i];
        if (it && it.kind === 'file' && /^image\//.test(it.type || '')){
          const f = it.getAsFile();
          if (f) out.push(f);
        }
      }
      // Safari hands them over as files rather than items on some versions.
      if (!out.length && cd.files && cd.files.length){
        for (let i = 0; i < cd.files.length; i++){
          if (/^image\//.test(cd.files[i].type || '')) out.push(cd.files[i]);
        }
      }
      return out;
    }

    /* Into the quick box on the notes screen, or into a note already open.
       Anywhere else a paste is somebody's business and not mine. */
    shell.addEventListener('paste', e => {
      const id = e.target && e.target.id;
      const inQuick = id === 'nt_quick';
      const inNote = (id === 'ne_body' || id === 'ne_title') && noteEdit;
      if (!inQuick && !inNote) return;
      const pics = pastedImages(e);
      if (!pics.length) return;              // an ordinary paste, left alone
      e.preventDefault();
      if (!cloud || !session){
        /* imgError is only ever drawn inside the note editor, and pasting from
           the quick box happens before there is one, so setting it there puts
           the message nowhere at all. The Photo button has the same problem
           and answers it the same way. */
        const words = 'Photos need an account, so they are stored safely and reach your ' +
          'other devices. Sign in first.';
        if (inNote){ imgError = words; render(); } else alert(words);
        return;
      }
      if (inNote){ noteSync(); addNoteImages(pics, noteEdit); return; }
      /* From the quick box there is no note yet, so one is made the same way
         the Photo button makes one, carrying whatever had been typed as its
         title. A pasted screenshot with a line of context above it is the
         whole point of this. */
      const box = document.getElementById('nt_quick');
      const typed = ((box && box.value) || '').trim();
      const n = newNoteHere('text');
      if (typed) n.title = typed.slice(0, 140);
      clearDraft('nt_quick');
      noteEdit = n; save(); render();
      addNoteImages(pics, n);
    });

    shell.addEventListener('change', e => {
      if (e.target.id !== 'ne_file') return;
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f){ noteSync(); addNoteImage(f); }
    });
    // Notes filter as you type. Re-rendering blows the field away, so put the
    // cursor back exactly where it was afterwards.
    // Times and lead times take effect where they are changed. Leaving them
    // to be read when Settings closes would mean a nudge quietly kept its old
    // time for anyone who navigated away instead of tapping Done.
    shell.addEventListener('change', e => {
      // The session day is a select like the times beside it, so it belongs
      // here rather than in the click handler, where it would only ever have
      // reported the value it had before you picked one.
      const sd = e.target && e.target.dataset && e.target.dataset.sitday;
      if (sd){ setSessionWhen(sd, 'day', e.target.value); render(); return; }
      // Shoving a block to a better hour, today only. The length goes with it
      // and the repeat is left exactly as it was.
      const mv = e.target && e.target.dataset && e.target.dataset.mvblock;
      if (mv){
        const ev = findEvent(mv), dk = dayKey(clock());
        if (ev){
          const o = (ev.ex && ev.ex[dk]) || {};
          const was = o.start != null ? o.start : ev.start;
          const len = mins(o.end != null ? o.end : ev.end) - mins(was);
          const s = e.target.value;
          ev.ex = ev.ex || {};
          ev.ex[dk] = Object.assign({}, ev.ex[dk], { start: s, end: fmtM(Math.min(1439, mins(s) + len)) });
          save();
        }
        render(); return;
      }
      // The fields below it depend on how often, so this one does redraw.
      if (e.target && e.target.id === 'fm_rep' && famEdit){ famSync(); render(); return; }
      const ds = (e.target && e.target.dataset) || {};
      if (ds.rwblock){ setRockHome(whenTarget(ds.rwblock), e.target.value); return; }
      // Not re-rendered: the field she is typing in is the field that would be
      // thrown away and rebuilt, and the value is read again when she commits.
      if (ds.rwtime !== undefined && rockOwn){
        const v = String(e.target.value || '');
        if (/^\d{1,2}:\d{2}$/.test(v)) rockOwn.s = mins(v);
        return;
      }
      if (ds.rwmins !== undefined && rockOwn){
        rockOwn.mins = Math.max(5, +e.target.value || 45);
        return;
      }
      const k = e.target && e.target.dataset && e.target.dataset.nudgeval;
      if (!k) return;
      if (k.indexOf('sit_') === 0){ setSessionWhen(k.slice(4), 'time', e.target.value); render(); return; }
      setNudge(k, k === 'lead' ? +e.target.value : e.target.value);
    });
    shell.addEventListener('input', e => {
      if (e.target.id !== 'gs_q') return;
      searchQ = e.target.value;
      const p = e.target.selectionStart;
      render();
      const el = document.getElementById('gs_q');
      if (el){ el.focus(); try { el.setSelectionRange(p, p); } catch(_){} }
    });
    shell.addEventListener('input', e => {
      if (e.target.id !== 'tg_name' || !tagEdit) return;
      tagEdit.name = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = document.getElementById('tg_name');
      if (el){ el.focus(); try { el.setSelectionRange(pos, pos); } catch(_){} }
    });
    shell.addEventListener('input', e => {
      if (e.target.id !== 'ne_tag') return;
      tagDraft = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = document.getElementById('ne_tag');
      if (el){ el.focus(); try { el.setSelectionRange(pos, pos); } catch(_){} }
    });
    shell.addEventListener('input', e => {
      if (e.target.id !== 'nt_search') return;
      noteSearch = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = document.getElementById('nt_search');
      if (el){ el.focus(); try { el.setSelectionRange(pos, pos); } catch(_){} }
    });
  }
  const clearDraft = id => {
    delete drafts[id];
    if (typeof document === 'undefined') return;
    const el = document.getElementById(id);
    // Only things that hold typed text. A select's value is a choice rather
    // than a draft, and a checkbox and a file input cannot be blanked this way.
    if (!el || el.tagName === 'SELECT') return;
    if (el.type === 'file' || el.type === 'checkbox') return;
    try { el.value = ''; } catch(_){}
  };
  const MODAL_IDS = ['e_title','e_note','e_cat','e_allday','e_start','e_end','e_repeat','e_date','e_monthday','s_name',
    'te_title','te_note','te_cat','te_prio','te_rep','te_due','te_when','te_mins','te_at','te_monthday','tk_when','tk_mins',
    'ne_title','ne_body','ne_area','he_cat','ne_tag','ne_newfolder','ne_newin','ne_newitem','rk_edit','wr_head','s_tz','s_voicename','s_wxplace'];
  const clearModalDrafts = () => { MODAL_IDS.forEach(clearDraft); tagDraft = ''; newFolder = null; };

  function paint(h){
    // A modal keeps its own scroll, and innerHTML throws it away. Every tap on
    // a switch halfway down Settings used to fling you back to the top, which
    // reads exactly like the tap did nothing. Only restored onto the same
    // modal, so opening a different one still starts at the beginning.
    const oldModal = app.querySelector('.modal');
    const modKey = oldModal ? oldModal.className : '';
    const modTop = oldModal ? oldModal.scrollTop : 0;
    const ae = document.activeElement;
    const focusId = (ae && ae.id) ? ae.id : null;
    let caret = null;
    try { caret = (ae && ae.selectionStart != null) ? ae.selectionStart : null; } catch(_){}
    const sy = (typeof window !== 'undefined' && window.scrollY) || 0;
    const oldTh = document.querySelector('.askthread');
    const thAt = oldTh ? oldTh.scrollTop : 0;
    const thEnd = oldTh ? (oldTh.scrollHeight - oldTh.clientHeight - thAt < 40) : true;
    app.innerHTML = h;
    // Panels are redrawn before drafts and focus are put back, so a half-typed
    // thought in the scratchpad panel survives a render like any other field.
    paintPanels();
    Object.keys(drafts).forEach(id => {
      const el = document.getElementById(id);
      if (!el || el.type === 'file') return;      // belt and braces: see keepDrafts
      if (el.type === 'checkbox') el.checked = drafts[id]; else el.value = drafts[id];
    });
    if (focusId){
      const el = document.getElementById(focusId);
      if (el){ el.focus(); if (caret != null && el.setSelectionRange){ try { el.setSelectionRange(caret, caret); } catch(_){} } }
    }
    if (modTop){
      const m2 = app.querySelector('.modal');
      if (m2 && m2.className === modKey) m2.scrollTop = modTop;
    }
    const th = document.querySelector('.askthread');
    if (th) th.scrollTop = thEnd ? th.scrollHeight : thAt;
    if (typeof window !== 'undefined' && window.scrollTo && sy) window.scrollTo(0, sy);
    fitHome();
    if (app.querySelector('img[data-imgpath]')) hydrateImages();
    sweepRing();
    watchPickbar();
  }

  // The phone's pick bar points down at the block's detail, so once the detail
  // is on screen the bar has nothing left to say and gets out of the way.
  let pickObs = null;
  function watchPickbar(){
    if (pickObs){ pickObs.disconnect(); pickObs = null; }
    const bar = app.querySelector('.pickbar'), det = shell.querySelector('.ddet');
    if (!bar || !det || typeof IntersectionObserver === 'undefined') return;
    pickObs = new IntersectionObserver(es => { bar.classList.toggle('away', es[0].isIntersecting); });
    pickObs.observe(det);
  }

  // Prev / next / back-to-today for the Day and Week views.
  function dateNav(vd, now, anyway){
    // Only the calendar is tied to a date. Blocks, tasks, habits and goals are
    // not, so they get no date strip at all — unless it is sitting above the
    // schedule in its own column, where it is the calendar's strip and not the
    // view's, and the view it happens to be beside is none of its business.
    if (view !== 'day' && !anyway) return '';
    const step = weekShown() ? (phoneGrid() ? 3 : 7) : 1;
    let label, rel = '';
    if (!weekShown()){
      const diff = daysBetween(dayKey(now), dayKey(vd));
      rel = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday' : '';
      label = DAYS[vd.getDay()] + ' ' + vd.getDate() + ' ' + SHORT[vd.getMonth()];
    } else {
      if (phoneGrid()){
        const end = new Date(vd); end.setDate(vd.getDate() + 2);
        const dd = daysBetween(dayKey(now), dayKey(vd));
        rel = dd === 0 ? 'Next three days' : '';
        label = vd.getDate() + ' ' + SHORT[vd.getMonth()] + ' to ' + end.getDate() + ' ' + SHORT[end.getMonth()];
      } else {
        const mon = parseDay(weekKey(vd));
        const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
        const wdiff = Math.round(daysBetween(weekKey(now), weekKey(vd)) / 7);
        rel = wdiff === 0 ? 'This week' : wdiff === 1 ? 'Next week' : wdiff === -1 ? 'Last week' : '';
        label = mon.getDate() + ' ' + SHORT[mon.getMonth()] + ' – ' + sun.getDate() + ' ' + SHORT[sun.getMonth()];
      }
    }
    let h = '<div class="datenav">';
    h += '<button class="dnav" data-shift="'+(-step)+'" aria-label="Previous">‹</button>';
    h += '<span class="dnlabel"><b>'+esc(label)+'</b>'+(rel ? '<small>'+rel+'</small>' : '')+'</span>';
    h += '<button class="dnav" data-shift="'+step+'" aria-label="Next">›</button>';
    if (dayShift !== 0) h += '<button class="dntoday" data-today>'+(weekShown() ? 'This week' : 'Today')+'</button>';
    h += '</div>';
    return h;
  }

  function loadFailedHTML(){
    return '<div class="ob"><div class="ob-mark">' + MOON + '</div>'+
      '<h1>'+(bootBroken ? 'Athena did not load properly' : 'Could not reach your data')+'</h1>'+
      '<p class="ob-sub">'+(bootBroken
        ? 'Part of Athena is missing on this device, so it cannot reach your account. This is almost always a bad copy cached here, and getting the latest version fixes it. Nothing has been changed or lost.'
        : 'Athena could not load your account just now, so it is not showing anything rather than risk showing you the wrong thing. Nothing has been changed or lost.')+'</p>'+
      '<div class="errdetail"><b>What went wrong</b><span>'+esc(bootBroken ? whyNoAccount() : (loadError || 'unknown'))+'</span></div>'+
      '<div class="ob-actions"><button class="ghost" data-export>Download a backup</button><span style="flex:1"></span>'+
      (bootBroken ? '<button class="go" data-forceupdate>Get the latest version</button>'
                  : '<button class="go" data-retryload>Try again</button>')+'</div>'+
      '<button class="linkish ob-skip" data-worklocal>Carry on with this device for now</button>'+
      '<div class="buildline">Version '+BUILD+(session ? ' · signed in as '+esc(session.user.email || '') : ' · not signed in')+'</div></div>';
  }

  /* Shown when the cloud refused a write. Both copies still exist at this
     point and neither is going anywhere until she says which one she wants,
     because guessing is what caused the bug this guards against. */
  function clashHTML(){
    return '<div class="clash">' +
      '<b>This was changed on another device</b>' +
      '<span>Your other device saved something while this screen was open, so Athena has not ' +
      'written over it. Nothing is lost either way yet.</span>' +
      '<div class="clash-acts">' +
        '<button class="go" data-clashtake>Take the other version</button>' +
        '<button class="ghost" data-clashkeep>Keep what is on this screen</button>' +
      '</div></div>';
  }

  let renderBroke = false;
  function render(){
    try {
      drawEverything();
      if (renderBroke){ renderBroke = false; const el = document.getElementById('ath-rerr'); if (el) el.remove(); }
    } catch(e){
      renderBroke = true;
      if (typeof console !== 'undefined') console.error('Athena could not draw the screen:', e);
      showRenderError(e);
    }
  }

  function showRenderError(e){
    if (typeof document === 'undefined') return;
    let el = document.getElementById('ath-rerr');
    if (!el){
      el = document.createElement('div');
      el.id = 'ath-rerr';
      document.body.appendChild(el);
    }
    el.textContent = '';
    const b = document.createElement('b');
    b.textContent = 'Athena could not draw that.';
    const p = document.createElement('span');
    // The message itself, because a report that says something went wrong and
    // nothing else cannot be acted on by anybody.
    p.textContent = 'Your data is safe and nothing has been lost. ' +
      ((e && e.message) ? e.message : String(e));
    const btn = document.createElement('button');
    btn.textContent = 'Reload';
    btn.addEventListener('click', () => location.reload());
    el.appendChild(b); el.appendChild(p); el.appendChild(btn);
  }

  function drawEverything(){
    // Before anything is measured. S is replaced by loading, restoring,
    // undoing and resetting, and this is the one line all four pass through.
    dayWindow();
    if ((loadFailed || bootBroken) && !workLocal){ app.classList.remove('wide', 'airy'); paint(loadFailedHTML()); return; }
    // `ob` is also set when someone reruns setup from Settings, which is why
    // this is not gated on needsOnboarding alone.
    if (ob || needsOnboarding()){
      app.classList.remove('wide', 'airy');
      paint(onboardingHTML() + (undoState
        ? '<div class="undobar"><span>' + esc(undoState.label) + '</span>' +
          '<button data-undo>Undo</button></div>'
        : ''));
      return;
    }
    const now = clock();
    const vd = viewDate();
    const hr = now.getHours();
    // Above the greeting, because everything under it may be about to change.
    const clashBar = clash ? clashHTML() : '';
    const greet = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
    const name = (S.profile && S.profile.name) ? ', ' + esc(S.profile.name) : '';
    const doy = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);
    let h = '';

    h += clashBar;
    // On a phone this is Today's own header rather than a lid on all four
    // tabs: the same 241 pixels, four times over, saying nothing new.
    if (view === 'day' && inPane('today') && !weekShown()){
    // The daily drawing now sits with the greeting where it belongs, and the
    // settings control is a cog that looks like what it does.
    h += '<div class="greet"><div class="gtxt"><h1>'+greet+name+
      (function(){
        const ph = moonPhase(now);
        return (hr >= 20 || hr < 5 || moonNotable(ph))
          ? '<span class="namemotif moon">' + moonSVG(ph) + '</span>'
          : '<span class="namemotif" aria-hidden="true">' + MOTIFS[doy % MOTIFS.length] + '</span>';
      })()+'</h1>'+
      '<p>'+DAYS[now.getDay()]+' '+now.getDate()+' '+MON[now.getMonth()]+' · '+
      clockOf(pad(now.getHours())+':'+pad(now.getMinutes()))+'</p></div>'+
      '<div class="greetbtns">'+
        briefBtnHTML('cog spk')+
        '<button class="cog mag" data-search aria-label="Find anything">'+MAG+'</button>'+
        '<button class="cog" data-settings aria-label="Settings">'+COG+'</button>'+
      '</div></div>';
    // Its own line, directly under the name. Beside the name there is no room
    // on a phone for words big enough to say what it is counting, and a ring
    // with no words is a decoration.
    h += dayProgressHTML();
    // Something true beats something wise. The aphorism is the fallback.
    const known = knownLine(now);
    if (known){
      h += '<div class="quote knows"><p>'+esc(known)+'</p></div>';
    } else {
      const line = LINES[doy % LINES.length];
      h += '<div class="quote"><p>'+esc(line.t)+'</p>'+
        (line.by ? '<cite>'+esc(line.by)+'</cite>' : '')+'</div>';
    }
    }

    else if ((view !== 'day' || weekShown() || pane === 'grid') && !isAiry() && !(view === 'grow' && openGoal)) h += roomHeadHTML();

    /* The pages inside a heading. Blocks went back in with the week, at
       Chanel's ask: both are the shape of her time, and one is only the other
       with the dates left off. */
    const tabs = (attr, list, on) => '<div class="seg sub">' + list.map(m =>
      '<button data-' + attr + '="' + m[0] + '"' + (m[0] === on ? ' class="on" aria-current="page"' : '') + '>' + m[1] + '</button>').join('') + '</div>';
    const inCal = roomNow() === 'calendar';
    const seg =
      (inCal ? tabs('caltab', (paned() ? [['day','Day']] : []).concat([['week','Week'],['blocks','Blocks']]),
        view === 'blocks' ? 'blocks' : weekShown() ? 'week' : 'day') : '')+
      (view === 'grow' && !(growMode === 'goals' && openGoal)
        ? tabs('growmode', [['goals','Goals'],['habits','Habits'],['routines','Routines'],['commitments','Commitments']], growMode) : '')+
      (weekShown() && canGrid() ? '<button class="expand" data-expand="1">'+(expanded?'Collapse to strips':'Expand to full grid')+'</button>' : '')+
      (weekShown() && !canGrid() ? '<button class="expand" data-weekmode="1">'+(weekMode==='days'?'See all 7 days':'See 3 days')+'</button>' : '');
    if (seg) h += '<div class="segrow">' + seg + '</div>';
    app.classList.toggle('wide', weekShown() && gridShown());
    // Room at the foot of the page for the bar that is fixed over it.
    app.classList.toggle('hasbar', paned());
    app.classList.toggle('airy', isAiry());

    if (paned() && inPane('grid')) h += dateNav(vd, now);
    // Above the ask box, above the day, above everything. A deadline that is
    // filed neatly among eleven other things is a deadline you will miss.
    if (view === 'day' && inPane('today')) h += hardBannerHTML(now);
    // Only on today. A check-in about a Thursday you are merely looking at is
    // not a check-in.
    if (view === 'day' && inPane('today') && !weekShown() && dayKey(vd) === dayKey(now)){
      // What today is for, above what today merely contains.
      h += rocksHTML(now);
      /* One at a time. All three could be due at once, and three cards of
         being asked for something, stacked, is not three times as useful: it
         is a queue presented as a pile, and it pushes the day itself off the
         bottom of the screen. Most pressing first, the rest once that one has
         been dealt with, which is the order somebody would answer them in
         anyway. */
      const asks = [wrapPromptHTML(now), morningPromptHTML(now), sessionPromptHTML(now)];
      h += asks.find(x => x) || '';
      // No side panel on a phone, so the clock has lived only on a laptop.
      // A focus timer you cannot reach from the thing that is distracting you
      // is not much of a focus timer.
      if (!twoPanels() && (panelsOn() || timerRunning())) h += timerHTML();
      // Today's check is off the day for now, at Chanel's ask: it turned up
      // unexplained and she was not sure what it was for. Nothing is lost by
      // it going. The commitments themselves are still under Grow, with the
      // same three answers on each, and the morning check-in still counts the
      // ones that have come due. Put this line back to have it again.
      // h += dailyCheckHTML(now);
    }
    // In the middle, above everything it can change. On a wide screen that is
    // every view, because the middle is the working column and the assistant
    // works on whatever is in it. On a phone it is the Day only, and a button
    // elsewhere, where a line would be asking about a week you cannot see.
    if (isAiry()) { /* Home puts it where it wants it; a board has no use for it. */ }
    else if (!paned()) h += '<div class="askbig">' + askBarHTML() + '</div>';
    else if (inPane('ask')) h += '<div class="askbig asktab">' + askBarHTML() + '</div>';

    if (view === 'day'){
      if (weekShown())      h += weekView(vd, now);
      else if (!paned())    h += dayRail(vd, now, 'page');
      // Today is what the day asks of you: what is on offer, the habits, the
      // shape of it, what has nowhere to go. Day is the grid you tick blocks
      // off on. The split is the one dayRail could already make.
      else if (pane === 'today')   h += dayRail(vd, now, 'page');
      else if (pane === 'grid')    h += dayRail(vd, now, 'grid');
      else if (pane === 'capture') h += captureHTML(vd);
    }
    else if (view === 'home') h += homeHTML(now);
    else if (view === 'family') h += familyView(now);
    else if (view === 'vision') h += visionView();
    else if (view === 'countdowns') h += countdownsView(now);
    else if (view === 'blocks') h += blocksManagerHTML(now);
    else if (view === 'tasks')  h += tasksView(now);
    else if (view === 'areas')  h += areasView(now);
    else if (view === 'grow')   h += growMode === 'goals' ? goalsView(now)
                                   : growMode === 'routines' ? routinesView(now)
                                   : growMode === 'commitments' ? commitmentsView(now)
                                   : habitsView(now);
    else if (view === 'notes')  h += notesView(now);

    // Parked thoughts live under the Day view, unless a wide screen has taken
    // them into a panel, where they are always to hand.
    if (view === 'day' && !twoPanels() && !paned()){ h += parkHTML(dayKey(vd)); }

    // One banner, in order of how much it matters. Stacking three warnings that
    // all mean "not syncing" just teaches people to ignore the strip.
    if (loadFailed)
      h += '<div class="savewarn">Working on this device only. Athena cannot reach your account, so your changes are being kept here and nothing is being overwritten. '+
        '<button class="linkish" data-retryload>Try connecting again</button></div>';
    else if (!ok)
      h += '<div class="savewarn">Not saving to your account right now. Recent changes are only on this device.</div>';
    // Running with no account at all is the failure that hides itself, because
    // the app looks perfectly healthy while nothing leaves the device.
    else if (!cloud || !session)
      h += '<div class="savewarn">Not signed in, so nothing is syncing. This device is saving on its own. Open Settings to fix it.</div>';
    const savedLine = loadFailed ? 'Saved on this device. Not syncing.'
      : !ok ? 'Not saving right now.'
      : (cloud && session) ? 'Synced to your account. Saves as you go, on every device.'
      : 'Everything saves as you go, on this device.';
    // On every page, so "which one have you got?" can be answered from any phone.
    h += '<footer>'+savedLine+'<span class="ver">Version '+BUILD+'</span></footer>';

    if (celebrate) h += '<div class="celebrate"><span>'+esc(celebrate)+'</span></div>';
    if (undoState) h += '<div class="undobar"><span>'+esc(undoState.label)+'</span><button data-undo>Undo</button></div>';
    if (editing) h += editorHTML();
    if (taskEdit) h += taskEditorHTML();
    if (areaMove) h += areaMoveHTML();
    if (tidy) h += tidyHTML();
    if (habEdit) h += habitEditorHTML();
    if (cdEdit) h += countdownEditorHTML();
    if (visEdit) h += visionEditorHTML();
    if (visWords) h += visWordsHTML();
    if (famEdit) h += familyEditorHTML();
    if (menuEdit) h += menuEditorHTML();
    if (noteEdit) h += noteEditorHTML();
    if (morning) h += morningHTML(now);
    else if (placing) h += placingHTML(now);
    if (napFor) h += napHTML();
    if (sitting) h += sessionHTML(now);
    if (askChanges) h += askChangesHTML();
    if (tomorrowOpen) h += tomorrowHTML();
    if (searchOpen) h += searchHTML();
    if (settingsOpen) h += settingsHTML();
    if (aiOpen) h += aiHTML();
    if (goalAI) h += goalAIHTML();
    // Last of the overlays on purpose. It is always opened from Settings, and
    // every modal shares one z-index, so whichever is written last is the one
    // on top. Drawn any earlier and the confirmation sits behind the panel
    // that opened it, invisible.
    if (restoring) h += restoreHTML();
    // And this one after that again, because it is opened from Settings too
    // and must not end up behind the panel that opened it.
    if (resetting) h += resetHTML();
    if (pomoOpen) h += pomodoroHTML();
    if (whyOpen === 'rocks')   h += rocksWhyHTML();
    if (whyOpen === 'habits')  h += habitsWhyHTML();
    if (whyOpen === 'beliefs') h += beliefsHTML();
    if (tour) h += tourHTML();
    if (askOpen) h += askSheetHTML();
    if (point) h += pointHTML();
    if (calWriteBusy) h += '<div class="celebrate"><span>' + esc(calWriteBusy) + '</span></div>';
    if (calWriteErr) h += '<div class="undobar readerr"><span>' + esc(calWriteErr) + '</span>' +
      '<button data-calwclear>Close</button></div>';
    if (readBusy) h += '<div class="celebrate"><span>' + esc(readBusy) + '</span></div>';
    if (readErr) h += '<div class="undobar readerr"><span>' + esc(readErr) + '</span>' +
      '<button data-readclear>Close</button></div>';
    if (readFound) h += readCardHTML();
    h += snapInputHTML();
    h += bottomBarHTML();

    paint(h);
  }

  // Sign-in needs three things in place: the config, the Supabase library, and a
  // session. Saying which one is missing is the difference between a fix and a
  // fortnight of guessing, and it costs a line of text.
  function whyNoAccount(){
    const boot = (window.ATHENA_BOOT_ERRORS || []).join('; ');
    const bits = [];
    if (!CFG) bits.push('the Supabase settings did not load (supabase-config.js)');
    if (!(window.supabase && window.supabase.createClient)) bits.push('the sign-in library did not load or would not run (vendor/supabase.js)');
    if (CFG && window.supabase && !sb) bits.push('the sign-in client could not be created');
    if (cloud && !session) bits.push('no active session on this device');
    if (!bits.length) bits.push('unknown');
    return bits.join('. ') + (boot ? '. Errors: ' + boot : '') + '.';
  }

  // A nudge can ask for a particular screen. The flag is taken off the
  // address straight away, so a reload later in the evening does not reopen
  // a screen that was dealt with hours ago.
  /* Read the day, then ask the question, then listen. One utterance rather
     than two, because a pause between them sounds like she has finished. */
  function morningAloud(){
    if (unattended()) return;
    const said = spokenBrief(clock()) +
      (earCan() ? ' Does anything need changing?' : '');
    if (!say(said, 'brief')) return;
    if (!earCan()) return;
    earChat = true;
    earSoon();
    render();
  }

  function consumeNudge(){
    if (typeof location === 'undefined') return;
    if (/[?&]n=morning/.test(location.search)){
      try { history.replaceState({}, '', location.pathname); } catch(_){}
      openMorning(clock());
      // Arriving from the nudge is a tap, which is the gesture both the
      // speaker and the microphone need, so this is the one moment Athena
      // can start a conversation rather than wait to be asked.
      if (voiceOn() && voiceCan()) setTimeout(morningAloud, 500);
      return;
    }
    if (!/[?&]n=tomorrow/.test(location.search)) return;
    openWrap();
    try { history.replaceState({}, '', location.pathname); } catch(_){}
    render();
  }

  /* ---------- getting your data out, and getting unstuck ----------
     Athena had no way to take a copy of your own data, which makes every "did I
     just lose that?" moment worse than it needs to be. This writes the whole
     blob to a file, so a device can be backed up before anything is changed on
     it. forceUpdate() tears out the offline cache and the service worker, which
     is what frees a device still serving a build from before sign-in existed. */
  function exportBackup(){
    try {
      const stamp = dayKey(clock());
      const blob = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'athena-backup-' + stamp + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch(_){ alert('Could not save the file. Try from a browser tab rather than the installed app.'); }
  }

  // An app added to the home screen keeps its own storage, separate from the
  // browser it was added from. Fixing the browser does nothing for the icon on
  // the home screen, and the icon has no address bar to type a fresh URL into,
  // so a device stuck on a bad cached copy had no way out from the inside.
  // This gives it one: ask the server what the current build is and, if this
  // copy is not it, clear everything out and reload. Once per launch, so a
  // failure cannot become a reload loop.
  async function updateIfStale(){
    try {
      const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) return;
      const v = await r.json();
      if (!v || !v.build || v.build === BUILD) return;
      if (sessionStorage.getItem('athena:updating') === v.build) return;
      sessionStorage.setItem('athena:updating', v.build);
      await forceUpdate();
    } catch(_){ /* offline, or no version file: carry on with what we have */ }
  }

  async function forceUpdate(){
    try {
      if (window.caches) (await caches.keys()).forEach(k => caches.delete(k));
      if (navigator.serviceWorker){
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
    } catch(_){}
    // Cache-busted so nothing in front of us can answer from a stale copy.
    location.replace(location.origin + location.pathname + '?fresh=' + Date.now());
  }

  /* ---------- one box ----------
     Athena's help used to be behind three different doors: a brain dump
     importer, a goal coach, and nothing at all for the questions you actually
     ask a planner, which are "what should I be doing" and "when am I free".
     This is one line you can type anything into.

     Three things can come back. Something new to add, which goes through the
     preview that already exists. An answer, which changes nothing. Or a set of
     changes to what is already there, which arrive as tick boxes and land only
     when you say so. Nothing the model sends is trusted: every change is
     matched to a real id and dropped if Athena cannot actually carry it out. */
  // The box answered once and then the conversation was over, so "move it to
  // Thursday instead" had nothing to refer to. It keeps the thread now, and
  // sends it, which is the only way "it" and "that one" can mean anything.
  // Capped, because the week brief is already the long part of the request.
  const ASK_TURNS = 12;
  let askBusy = false, askErr = '', askChanges = null, askPick = {}, askSaid = '';

  /* What is waiting to go with the next question. One at a time: two would
     need a way of saying which is which, and nothing anybody wants to do
     here needs two. url is an object URL for the thumbnail, and is let go of
     the moment it stops being shown. */
  let askShot = null;

  function askShotDrop(){
    if (askShot && askShot.url){ try { URL.revokeObjectURL(askShot.url); } catch(_){} }
    askShot = null;
  }

  async function askShotTake(file){
    if (!file || !/^image\//.test(file.type || '')) return;
    askShotDrop();
    askErr = '';
    try {
      // The same shrink a note photo gets: 1600 on the long edge, which is
      // plenty to read an invitation and small enough to send.
      const sh = await shrinkImage(file);
      askShot = { blob: sh.blob, w: sh.w, h: sh.h, url: URL.createObjectURL(sh.blob) };
    } catch(_){
      askErr = 'That picture could not be read. Try a screenshot of it instead.';
    }
    render();
  }
  let askThread = [];
  function askSay(who, text){
    if (!text) return;
    // She has had an answer, so the explanation has done its job.
    if (who === 'athena' && S.profile && !S.profile.askUsed){ S.profile.askUsed = true; save(); }
    askThread.push({ who: who, text: String(text) });
    if (who === 'athena') say(text, 'ask');
    while (askThread.length > ASK_TURNS) askThread.shift();
  }
  const askHistory = () => askThread.map(t =>
    (t.who === 'you' ? 'They said: ' : 'You replied: ') + t.text).join('\n');

  /* The week, with ids, so a question can be answered about the real thing and
     a change can point at exactly one of them. This is the biggest thing Athena
     sends anywhere, and it is the reason the box can be useful at all. */
  function weekBrief(){
    const now = clock();
    const L = [];
    const cat = id => { const c = (S.categories || []).find(x => x.id === id); return c ? c.label : 'none'; };
    L.push('Their categories: ' + (S.categories || []).map(c => c.label).join(', ') + '.');
    L.push('Today is ' + dayKey(now) + ', a ' + DAYS[now.getDay()] +
      ', and the time is ' + clockOf(pad(now.getHours()) + ':' + pad(now.getMinutes())) + '.');

    L.push('');
    L.push('The next seven days. Each block is written as: id, name, time, category.');
    for (let i = 0; i < 7; i++){
      const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + i);
      const bl = blocksForDate(d);
      const line = DAYS[d.getDay()] + ' ' + dayKey(d) + ': ';
      if (!bl.length){ L.push(line + 'nothing scheduled'); continue; }
      L.push(line + bl.map(b => {
        const id = b.routine ? b.routine.id : b.step ? b.step.sid : b.task ? b.task.id : b.id;
        const when = b.allDay ? 'all day' : clockOf(b.s) + ' to ' + clockOf(b.e);
        const what = b.routine ? ' (a routine)' : b.step ? ' (a goal step)' : b.task ? ' (a task with a time)' : '';
        return id + ' ' + b.t + ' ' + when + ' [' + cat(b.c) + ']' + what;
      }).join('; '));
    }

    if (cal.events.length){
      L.push('');
      L.push('Hours already taken by their calendar. Times only: the subjects and the people');
      L.push('are deliberately not sent, so do not guess at them or ask what a meeting is.');
      L.push('Treat these as immovable, and plan around them.');
      for (let i = 0; i < 7; i++){
        const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + i);
        const ms = meetingsOn(d);
        const timed = ms.filter(m => !isBanner(m));
        const allday = ms.length - timed.length;
        if (!ms.length) continue;
        const bits = timed.map(m => clockOf(fmtM(m.sm)) + ' to ' + clockOf(fmtM(Math.min(m.em, DE))));
        if (allday) bits.push(allday + ' thing' + (allday !== 1 ? 's' : '') + ' on all day');
        L.push('  ' + DAYS[d.getDay()] + ' ' + dayKey(d) + ': ' + bits.join(', '));
      }
    }

    const open = (S.tasks || []).filter(tk => !tk.doneAt).slice(0, 40);
    L.push('');
    L.push(open.length ? 'Tasks not done yet:' : 'No open tasks.');
    open.forEach(tk => {
      const bits = [cat(tk.cat)];
      if (tk.due) bits.push((tk.dateType === 'on' ? 'do on ' : 'due by ') + tk.due);
      if (tk.mins) bits.push(tk.mins + ' min');
      if (tk.priority && tk.priority !== 'normal') bits.push(tk.priority + ' priority');
      if (tk.repeat) bits.push('repeats ' + repWord(tk.repeat));
      if (tk.at) bits.push('at ' + tk.at);
      if (subOf(tk)) bits.push('filed under ' + subOf(tk).label);
      if (asleep(tk, now)) bits.push('snoozed until ' + tk.snooze);
      L.push('  ' + tk.id + ' ' + tk.title + ' [' + bits.join(', ') + ']');
    });

    /* Not the family room, unless its own switch says so. Everything it is
       allowed to say comes from famBrief and nowhere else. */
    famBrief(now).forEach(x => L.push(x));
    const counting = cdAhead(now).filter(c => !c.person);
    if (counting.length){
      L.push('');
      L.push('Counting down to (read only, you cannot change these):');
      counting.slice(0, 12).forEach(c => L.push('  ' + c.title + ' on ' + cdNext(c, now) + ', ' + cdDays(c, now) + ' days away'));
    }
    if ((S.goals || []).length){
      L.push('');
      L.push('Goals:');
      (S.goals || []).forEach(g => {
        L.push('  ' + g.id + ' ' + g.title + (g.by ? ' by ' + g.by : '') + ' [' + cat(g.cat) + ']');
        (g.steps || []).forEach(st => L.push('    step ' + st.id + ' ' + st.label + ' (' + st.freq + ')'));
      });
    }
    if (routinesAll().length){
      L.push('');
      L.push('Routines:');
      routinesAll().forEach(r => L.push('  ' + r.id + ' ' + r.name + ' at ' + (r.time || 'no time') +
        ' [' + cat(r.cat) + ']'));
    }
    if ((S.habits || []).length){
      L.push('');
      L.push('Habits:');
      (S.habits || []).forEach(hb => L.push('  ' + hb.id + ' ' + hb.label + ' [' + cat(hb.cat) +
        (hb.target > 1 ? ', ' + hb.target + ' times a day' : '') + ']'));
    }

    // What the week actually cost, which is the only way to answer "where did
    // my week go" with something other than a guess.
    const wk = weekKey(now), byCat = {};
    Object.keys(spentAll()).forEach(dk => {
      if (weekKey(parseDay(dk)) !== wk) return;
      const day = spentAll()[dk];
      Object.keys(day).forEach(ref => {
        let c = null;
        if (ref.indexOf('tk_') === 0){ const t = findTask(ref.slice(3)); c = t && t.cat; }
        else if (ref.indexOf('ro_') === 0){ const r = routinesAll().find(x => x.id === ref.slice(3)); c = r && r.cat; }
        else { const ev = findEvent(ref); c = ev && ev.cat; }
        byCat[c || 'other'] = (byCat[c || 'other'] || 0) + day[ref];
      });
    });
    const keys = Object.keys(byCat);
    if (keys.length){
      L.push('');
      L.push('Time actually tracked this week: ' + keys.map(k => cat(k) + ' ' + dur(byCat[k])).join(', ') + '.');
    }
    return L.join('\n');
  }

  /* Turning what came back into something Athena can actually do, or into
     nothing at all. Anything that names a thing that is not there, or asks for
     a change that does not apply to that kind of thing, is dropped here rather
     than half applied later. */
  // The model's own one-line reason rides along with whatever Athena decided
  // it could safely do, so the tick box says both what will happen and why.
  function prepChange(c){
    const out = prepChangeOne(c);
    if (out) out.why = String((c && c.why) || '').slice(0, 140);
    return out;
  }
  function prepChangeOne(c){
    if (!c || !c.id || !c.action) return null;
    const id = String(c.id).trim();
    const act = String(c.action);
    const okDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
    const okTime = t => /^\d{2}:\d{2}$/.test(String(t || ''));

    if (c.target === 'task'){
      const tk = findTask(id);
      if (!tk) return null;
      if (act === 'setdue' || act === 'move'){
        if (!okDate(c.date)) return null;
        return { kind:'task', id, act:'setdue', date:c.date, name:tk.title,
          line:'Move "' + tk.title + '" to ' + goalDate(c.date) };
      }
      if (act === 'setminutes'){
        const m = Math.round(+c.minutes || 0);
        if (m < 1 || m > 600) return null;
        return { kind:'task', id, act:'setminutes', minutes:m, name:tk.title,
          line:'Give "' + tk.title + '" ' + dur(m) };
      }
      if (act === 'snooze'){
        const today = dayKey(clock()), cap = napCap(tk, today);
        if (!okDate(c.date) || c.date <= today || (cap && c.date > cap)) return null;
        return { kind:'task', id, act:'snooze', date:c.date, name:tk.title,
          line:'Snooze "' + tk.title + '" until ' + napDay(c.date) };
      }
      if (act === 'setpriority'){
        if (['high','normal','low'].indexOf(c.priority) === -1) return null;
        return { kind:'task', id, act:'setpriority', priority:c.priority, name:tk.title,
          line:'Make "' + tk.title + '" ' + c.priority + ' priority' };
      }
      if (act === 'recategorise'){
        const cid = matchCatInfo(c.category);
        if (cid.guessed) return null;
        return { kind:'task', id, act:'recategorise', cat:cid.id, name:tk.title,
          line:'File "' + tk.title + '" under ' + c.category };
      }
      /* Giving a task a time is what the overdue offer has always asked for
         and never had a way to say. Without it the model reached for "add",
         which is how two of everything ended up on the list. */
      if (act === 'settime'){
        if (!okTime(c.start)) return null;
        const on = okDate(c.date) ? c.date : dayKey(clock());
        return { kind:'task', id, act:'settime', at:c.start, date:on, name:tk.title,
          line:'Put "' + tk.title + '" at ' + clockOf(c.start) +
            (on === dayKey(clock()) ? ' today' : ' on ' + goalDate(on)) };
      }
      if (act === 'cleartime'){
        if (!tk.at) return null;
        return { kind:'task', id, act:'cleartime', name:tk.title,
          line:'Take the time off "' + tk.title + '", so it floats into any ' +
            esc((catOf(tk.cat) || {}).label || 'matching') + ' block again' };
      }
      if (act === 'rename' && c.title) return { kind:'task', id, act:'rename', title:String(c.title).slice(0,140),
        name:tk.title, line:'Rename "' + tk.title + '" to "' + c.title + '"' };
      if (act === 'done') return { kind:'task', id, act:'done', name:tk.title, line:'Tick off "' + tk.title + '"' };
      if (act === 'delete') return { kind:'task', id, act:'delete', name:tk.title, line:'Delete the task "' + tk.title + '"' };
      return null;
    }

    if (c.target === 'event'){
      const ev = findEvent(id);
      if (!ev) return null;
      if (act === 'move'){
        if (!okDate(c.date)) return null;
        return { kind:'event', id, act:'move', date:c.date, name:ev.title,
          line: ev.rrule
            ? 'Put "' + ev.title + '" on ' + goalDate(c.date) + ' as a one-off, leaving the repeat alone'
            : 'Move "' + ev.title + '" to ' + goalDate(c.date) };
      }
      if (act === 'retime'){
        if (!okTime(c.start)) return null;
        const end = okTime(c.end) ? c.end : fmtM(mins(c.start) + (mins(ev.end || '10:00') - mins(ev.start || '09:00')));
        if (mins(end) <= mins(c.start)) return null;
        return { kind:'event', id, act:'retime', start:c.start, end, name:ev.title,
          line:'Move "' + ev.title + '" to ' + clockOf(c.start) + ' to ' + clockOf(end) +
            (ev.rrule ? ', from now on' : '') };
      }
      if (act === 'skip'){
        if (!okDate(c.date)) return null;
        return { kind:'event', id, act:'skip', date:c.date, name:ev.title,
          line:'Skip "' + ev.title + '" on ' + goalDate(c.date) };
      }
      if (act === 'rename' && c.title) return { kind:'event', id, act:'rename', title:String(c.title).slice(0,120),
        name:ev.title, line:'Rename "' + ev.title + '" to "' + c.title + '"' };
      if (act === 'recategorise'){
        const cid = matchCatInfo(c.category);
        if (cid.guessed) return null;
        return { kind:'event', id, act:'recategorise', cat:cid.id, name:ev.title,
          line:'File "' + ev.title + '" under ' + c.category };
      }
      if (act === 'delete') return { kind:'event', id, act:'delete', name:ev.title,
        line:'Delete "' + ev.title + '" and every time it repeats' };
      return null;
    }

    if (c.target === 'routine'){
      const r = routinesAll().find(x => x.id === id);
      if (!r) return null;
      if (act === 'retime' && okTime(c.start))
        return { kind:'routine', id, act:'retime', start:c.start, name:r.name,
          line:'Move the ' + r.name + ' routine to ' + clockOf(c.start) };
      if (act === 'rename' && c.title) return { kind:'routine', id, act:'rename', title:String(c.title).slice(0,80),
        name:r.name, line:'Rename the ' + r.name + ' routine to "' + c.title + '"' };
      if (act === 'delete') return { kind:'routine', id, act:'delete', name:r.name,
        line:'Delete the ' + r.name + ' routine' };
      return null;
    }

    if (c.target === 'goal'){
      const g = (S.goals || []).find(x => x.id === id);
      if (!g) return null;
      if (act === 'setdue' || act === 'move'){
        if (!okDate(c.date)) return null;
        return { kind:'goal', id, act:'setdue', date:c.date, name:g.title,
          line:'Move the date on "' + g.title + '" to ' + goalDate(c.date) };
      }
      if (act === 'rename' && c.title) return { kind:'goal', id, act:'rename', title:String(c.title).slice(0,120),
        name:g.title, line:'Rename "' + g.title + '" to "' + c.title + '"' };
      if (act === 'delete') return { kind:'goal', id, act:'delete', name:g.title,
        line:'Delete the goal "' + g.title + '"' };
      return null;
    }

    if (c.target === 'habit'){
      const hb = (S.habits || []).find(x => x.id === id);
      if (!hb) return null;
      if (act === 'rename' && c.title) return { kind:'habit', id, act:'rename', title:String(c.title).slice(0,80),
        name:hb.label, line:'Rename the habit "' + hb.label + '" to "' + c.title + '"' };
      if (act === 'delete') return { kind:'habit', id, act:'delete', name:hb.label,
        line:'Delete the habit "' + hb.label + '"' };
      return null;
    }
    return null;
  }

  async function askAthena(){
    const q = ((document.getElementById('ask_q') || {}).value || '').trim();
    if (!q && !askShot){ const i = document.getElementById('ask_q'); if (i) i.focus(); return; }
    if (!cloud || !session){ askErr = 'Sign in first to ask Athena anything.'; render(); return; }
    askBusy = true; askErr = ''; askChanges = null; askSaid = q;
    const history = askHistory();
    // Taken now and let go of now, so a second question cannot quietly carry
    // the first one's picture.
    const shot = askShot;
    askShot = null;
    askSay('you', q || 'What is this?');
    clearDraft('ask_q');
    const box = document.getElementById('ask_q'); if (box) box.value = '';
    render();
    try {
      const { data } = await sb.auth.getSession();
      const token = data && data.session ? data.session.access_token : '';
      const data64 = shot ? await b64(shot.blob) : '';
      if (shot && shot.url){ try { URL.revokeObjectURL(shot.url); } catch(_){} }
      const r = await fetch(api('ai'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          mode: 'ask', ask: q, week: weekBrief(), chat: history,
          image: data64, media: data64 ? 'image/jpeg' : '',
          categories: S.categories.map(c => c.label).join(', '),
          today: dayKey(clock())
        })
      });
      let j = {};
      try { j = await r.json(); } catch(_){}
      askBusy = false;
      if (!r.ok){ askErr = (j && j.error) || 'That did not work. Try again in a moment.'; render(); return; }
      let out = {};
      try { out = JSON.parse(j.text); } catch(_){ askErr = 'Athena replied in a shape Athena did not understand.'; render(); return; }

      if (out.intent === 'change'){
        const list = (out.changes || []).map(prepChange).filter(Boolean);
        if (list.length){
          askChanges = list; askPick = {};
          list.forEach((_, i) => { askPick[i] = true; });
          askSay('athena', out.reply || 'Here is what I would change.');
        } else {
          // Everything it proposed was for something that is not there, or was
          // something Athena has no way to do. Saying so beats a blank screen.
          askSay('athena', (out.reply ? out.reply + ' ' : '') +
            'Athena could not turn that into a change it is sure about, so nothing has been touched.');
        }
      } else if (out.intent === 'answer'){
        askSay('athena', out.reply || 'Athena had nothing to say to that.');
      } else {
        askSay('athena', out.reply || 'Here is what I understood.');
        askSaid = '';
        aiOpen = true; aiManual = false;
        aiBuildPreview(j.text);
        return;
      }
      render();
    } catch(e){
      askBusy = false;
      askErr = 'Could not reach Athena just now. Check your connection.';
      render();
    }
  }

  function askApply(){
    if (!askChanges) return;
    const chosen = askChanges.filter((_, i) => askPick[i]);
    if (!chosen.length){ askChanges = null; askSay('you', 'Left everything as it was.'); render(); return; }
    markUndo('Athena made ' + chosen.length + ' change' + (chosen.length !== 1 ? 's' : ''));
    const tmk = c => c.date;
    chosen.forEach(c => {
      if (c.kind === 'task'){
        const tk = findTask(c.id);
        if (!tk) return;
        if (c.act === 'setdue' || c.act === 'settime') napWake(tk);
        if (c.act === 'snooze') napPut(tk, c.date, false);
        else if (c.act === 'setdue'){ tk.due = c.date; tk.pin = null; tk.hold = false; }
        else if (c.act === 'settime'){
          // A task with a time is an appointment: it stops queueing inside a
          // block and takes its own place in the day, which is what being
          // placed means. normaliseAt is what the editor uses for the same
          // field, so a time set here behaves like one typed in by hand.
          tk.at = normaliseAt(c.at, tk);
          if (c.date) tk.due = c.date;
          tk.pin = null; tk.hold = false;
        }
        else if (c.act === 'cleartime'){ tk.at = null; tk.hold = false; }
        else if (c.act === 'setminutes') tk.mins = c.minutes;
        else if (c.act === 'setpriority') tk.priority = c.priority;
        else if (c.act === 'recategorise'){ tk.cat = c.cat; tk.pin = null; }
        else if (c.act === 'rename') tk.title = c.title;
        else if (c.act === 'done') tk.doneAt = dayKey(clock());
        else if (c.act === 'delete') S.tasks = (S.tasks || []).filter(x => x.id !== c.id);
      } else if (c.kind === 'event'){
        const ev = findEvent(c.id);
        if (!ev) return;
        if (c.act === 'move'){
          // A repeating block cannot be moved to a day it does not repeat on,
          // so that day gets a copy and the repeat carries on as it was.
          if (!ev.rrule) ev.date = c.date;
          else S.events.push({ id:'ev_'+uid8(), title:ev.title, note:ev.note || '', cat:ev.cat, sub:ev.sub || null,
            allDay:!!ev.allDay, start:ev.start, end:ev.end, rrule:null, date:c.date, ex:{}, skip:[] });
        }
        else if (c.act === 'retime'){ ev.start = c.start; ev.end = c.end; ev.allDay = false; }
        else if (c.act === 'skip'){ ev.skip = (ev.skip || []).concat([c.date]); }
        else if (c.act === 'rename') ev.title = c.title;
        else if (c.act === 'recategorise') ev.cat = c.cat;
        else if (c.act === 'delete') S.events = (S.events || []).filter(x => x.id !== c.id);
      } else if (c.kind === 'routine'){
        const r = routinesAll().find(x => x.id === c.id);
        if (!r) return;
        if (c.act === 'retime') r.time = c.start;
        else if (c.act === 'rename') r.name = c.title;
        else if (c.act === 'delete') S.routines = routinesAll().filter(x => x.id !== c.id);
      } else if (c.kind === 'goal'){
        const g = (S.goals || []).find(x => x.id === c.id);
        if (!g) return;
        if (c.act === 'setdue') g.by = c.date;
        else if (c.act === 'rename') g.title = c.title;
        else if (c.act === 'delete') S.goals = (S.goals || []).filter(x => x.id !== c.id);
      } else if (c.kind === 'habit'){
        const hb = (S.habits || []).find(x => x.id === c.id);
        if (!hb) return;
        if (c.act === 'rename') hb.label = c.title;
        else if (c.act === 'delete') S.habits = (S.habits || []).filter(x => x.id !== c.id);
      }
    });
    announce(chosen.length + ' change' + (chosen.length !== 1 ? 's' : '') + ' made');
    // Said out loud in the thread, so a follow-up knows it actually happened
    // rather than only that it was offered.
    askSay('you', 'Made those changes: ' + chosen.map(c => c.line).join('; ') + '.');
    askChanges = null; askPick = {}; askSaid = '';
    save(); render();
  }

  /* What is worth asking right now, in the order it is worth asking. Each
     line is a real sentence somebody would say, not a command phrased to
     suit the parser, because the parser copes and people do not. */
  function askSuggest(now){
    const out = [];
    const b = dayBrief(now);
    const hr = now.getHours();
    const rocks = rocksOn(dayKey(now));
    let loose = [];
    try { loose = unplacedTasks(now).filter(placeable); } catch(_){ loose = []; }

    if (b.late.length) out.push(b.late.length === 1
      ? 'Find a slot for my overdue task'
      : 'Find slots for my ' + b.late.length + ' overdue tasks');
    if (!rocks && hr < 14) out.push('Help me choose three rocks for today');
    if (loose.length >= 3) out.push('Where should my ' + loose.length + ' unplaced tasks go?');
    if (b.closing.length) out.push('What must I not miss today?');
    if (hr >= 16) out.push('Set tomorrow up for me');
    if (!b.ahead.length && hr < 16) out.push('My day is empty, what should I put in it?');
    // Always worth having, and last, so a week with something urgent in it
    // leads with the urgent thing.
    out.push('How does the rest of my week look?');
    out.push('Where is my time actually going?');
    return out.slice(0, 3);
  }

  let askOpen = false;        // the sheet, on views that have no room for a bar

  function askSheetHTML(){
    let h = '<div class="modal-back" data-askclosesheet></div>';
    h += '<div class="modal ask-sheet"><div class="modal-h askhead">' + HELM + 'Ask Athena</div>';
    h += '<p class="ai-intro">Asked from anywhere, always about your week. ' +
      'Nothing changes until you agree to it.</p>';
    h += askBarHTML();
    h += '<div class="modal-actions"><span style="flex:1"></span>' +
      '<button class="go" data-askclosesheet>Close</button></div>';
    return h + '</div>';
  }

  // Not on the day, where the bar is already sitting in the open, and not on
  // any screen wide enough for the bar to be on every view.
  function askFabHTML(){
    if (panelsOn() || view === 'day' || askOpen || askChanges) return '';
    return '<button class="askfab" data-askopen aria-label="Ask Athena">' +
      HELM + '<span>Ask</span></button>';
  }

  /* Open unless it has been shut. The default lives here rather than in the
     stored value, so a section can change its mind later without having to
     rewrite what everybody already has. */
  const FOLD_SHUT = { shape: true };          // folded until opened
  const folds = () => (S.profile && S.profile.folds) || {};
  function folded(key){
    const f = folds();
    return (key in f) ? !!f[key] : !!FOLD_SHUT[key];
  }
  function foldToggle(key){
    if (!S.profile) S.profile = blank().profile;
    const f = Object.assign({}, folds());
    f[key] = !folded(key);
    S.profile.folds = f;
    save(); render();
  }

  /* A heading that is also the control. The summary is what the section says
     when it is shut, so closing it loses the detail and never the fact. */
  function foldHTML(key, title, summary, body, extra){
    const shut = folded(key);
    return '<div class="fold' + (shut ? ' shut' : '') + '">' +
      '<button class="fold-h" data-fold="' + esc(key) + '" aria-expanded="' + (!shut) + '">' +
      '<span class="fold-t">' + title + '</span>' +
      (shut && summary ? '<span class="fold-s">' + summary + '</span>' : '') +
      '<i class="fold-c" aria-hidden="true"></i></button>' +
      (extra || '') +
      (shut ? '' : '<div class="fold-b">' + body + '</div>') + '</div>';
  }

  function askBarHTML(){
    let h = '<div class="asklabel">' + HELM + '<span>Ask Athena</span></div>';
    if (askThread.length && !askChanges){
      h += '<div class="asktop"><button class="linkish askclear" data-askclear>' +
        'Start again</button></div>';
      h += '<div class="askthread">';
      askThread.forEach(t => {
        h += '<div class="asay '+(t.who === 'you' ? 'me' : 'her')+'"><p>'+esc(t.text)+'</p></div>';
      });
      if (askBusy) h += '<div class="asay her thinking"><p>Thinking…</p></div>';
      h += '</div>';
    }
    if (askShot){
      h += '<div class="askshot">' +
        '<img src="' + esc(askShot.url) + '" alt="The picture you attached">' +
        '<span>Attached. Ask about it, or just press Ask.</span>' +
        '<button class="del" data-askshotx aria-label="Take the picture off">\u00d7</button></div>';
    }
    h += '<div class="askbar">'+
      '<input id="ask_q" type="text" placeholder="Anything about your week…" autocomplete="off"'+
      (askBusy ? ' disabled' : '')+'>'+
      '<button class="askmic askclip" data-askclip aria-label="Attach a picture" ' +
        'title="Attach a picture">' + CLIP + '</button>'+
      (earCan()
        ? '<button class="askmic' + (earState === 'listening' ? ' hearing' : '') +
          (earChat && earState !== 'listening' ? ' waiting' : '') + '" data-askmic ' +
          'aria-label="' + (earChat ? 'Stop listening' : 'Talk to Athena') + '" ' +
          'title="' + (earChat ? 'Stop listening' : 'Talk to Athena') + '">' + MIC + '</button>'
        : '')+
      '<button class="go" data-askgo'+(askBusy ? ' disabled' : '')+'>'+(askBusy ? '…' : 'Ask')+'</button>'+
      '</div>';
    if (earState === 'listening'){
      h += '<p class="askear"><i></i>' +
        (earHeard ? esc(earHeard) : 'Listening\u2026') + '</p>';
    } else if (earChat){
      h += '<p class="askear quiet"><i></i>Your turn in a moment\u2026</p>';
    } else {
      const tips = (!askThread.length && !askChanges && !askBusy) ? askSuggest(clock()) : [];
      if (tips.length){
        h += '<div class="asktips">' + tips.map(t =>
          '<button class="asktip" data-asktip="' + esc(t) + '">' + esc(t) + '</button>').join('') +
          '</div>';
      }
      // Explained once. After the first real answer it is sixty pixels of
      // something already understood.
      if (!(S.profile && S.profile.askUsed))
        h += '<p class="askhint">Or tell it to move things around, add something, or paste in a ' +
          'head full of things. Nothing changes until you say so.' +
          (earCan() ? ' The microphone works too.' : '') + '</p>';
    }
    if (earErr) h += '<div class="savewarn">'+esc(earErr)+'</div>';
    if (askErr) h += '<div class="savewarn">'+esc(askErr)+'</div>';
    return h;
  }

  function askChangesHTML(){
    let h = '<div class="modal-back" data-askclear></div>';
    h += '<div class="modal ask"><div class="modal-h">Athena would change this</div>';
    if (askSaid) h += '<p class="ai-intro">You said: <b>'+esc(askSaid)+'</b></p>';
    const last = askThread[askThread.length - 1];
    if (last && last.who === 'athena') h += '<p class="askreply-in">'+esc(last.text)+'</p>';
    h += askChanges.map((c, i) =>
      '<label class="gpick"><input type="checkbox" data-askpick="'+i+'"'+(askPick[i] ? ' checked' : '')+'>'+
      '<span class="gpk"><b>'+esc(c.line)+'</b>'+(c.why ? '<em>'+esc(c.why)+'</em>' : '')+'</span></label>').join('');
    h += '<p class="ai-howto">Untick anything you would rather keep. Undo will still be there afterwards.' +
      (earChat ? ' Or just say <b>yes</b> or <b>no</b>.' : '') + '</p>';
    h += '<div class="modal-actions"><button class="ghost" data-askclear>Change nothing</button>'+
      '<span style="flex:1"></span><button class="go" data-askapply>Make these changes</button></div>';
    return h + '</div>';
  }

  /* ---------- nudges ----------
     Athena had no way to reach you. The focus timer buzzed, which does nothing
     once a phone is locked, and everything else waited politely to be opened.
     A planner you have to remember to look at is doing half its job.

     How this works, because it is worth being able to read it back in a year.
     The browser is the only part of Athena that understands a week, so the
     browser decides what to say and when: it writes the next seven days of
     nudges, already worded, into a queue table. A job in Supabase wakes once a
     minute, takes whatever has come due, and hands it to /api/push to encrypt
     and send. Nothing on the server works anything out. That is deliberate.
     The alternative, teaching the server about blocks and repeats and
     exceptions, means two copies of the hardest logic in the app, and the copy
     nobody looks at is the one that goes wrong.

     The cost of this design, stated plainly: if nobody opens Athena for seven
     days the queue runs dry and the nudges stop until somebody does. */
  const NUDGE_DAYS = 7;
  // What the add form is currently set to. Not stored anywhere: it is the
  // shape of the thing being typed, and it resets once the task is added.
  let addRep = 'once', addDays = [];

  const DEV_KEY = 'athena:device';
  let pushState = 'unknown';   // unknown | unsupported | homescreen | blocked | off | busy | on
  let pushErr = '';

  const nudgeDefaults = () => ({
    timer: true, blocks: true, lead: 5, deadlines: true,
    morning: true, morningAt: '07:00',
    evening: true, eveningAt: '20:00',
    quietFrom: '22:00', quietTo: '06:30'
  });
  const nudges = () => Object.assign(nudgeDefaults(), (S.profile && S.profile.nudges) || {});
  function setNudge(k, v){
    if (!S.profile) S.profile = blank().profile;
    S.profile.nudges = Object.assign(nudgeDefaults(), S.profile.nudges || {});
    S.profile.nudges[k] = v;
    save(); pushQueueSync(true);
  }

  // A device, not a browser session. Keyed on this, a phone that renews its
  // subscription replaces its own row instead of leaving a dead one behind.
  function deviceId(){
    let d = lsGet(DEV_KEY);
    if (!d){ d = 'dv_' + uid8() + uid8(); lsSet(DEV_KEY, d); }
    return d;
  }

  const pushSupported = () => typeof window !== 'undefined' && typeof navigator !== 'undefined' &&
    'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
  const onIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent || '') ||
    (/Mac/.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1);
  const installed = () => !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    !!navigator.standalone;

  // The key the browser needs to subscribe. Fetched rather than written into
  // the app, so it can be changed in one place and never appears in the repo.
  async function pushKey(){
    const r = await fetch(api('push'), { cache: 'no-store' });
    if (!r.ok) throw new Error('Athena could not fetch its push key, so nudges are not set up on the server yet.');
    const j = await r.json();
    if (!j || !j.key) throw new Error('The push key came back empty.');
    return j.key;
  }
  function b64ToBytes(s){
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function pushCheck(){
    if (!pushSupported()){ pushState = 'unsupported'; return; }
    // Apple only allows this for an app that has been added to the home
    // screen. Saying so is the difference between a broken button and an
    // instruction, so it is its own state rather than a failure.
    if (onIOS() && !installed()){ pushState = 'homescreen'; return; }
    if (Notification.permission === 'denied'){ pushState = 'blocked'; return; }
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub && Notification.permission === 'granted'){
        pushState = 'on';
        pushRemember(sub);            // keep seen_at fresh so the tidy-up leaves it alone
        pushQueueSync(true);
      } else pushState = 'off';
    } catch(_){ pushState = 'off'; }
  }

  async function pushRemember(sub){
    if (!cloud || !session || !sub) return;
    const j = sub.toJSON ? sub.toJSON() : null;
    if (!j || !j.keys) return;
    try {
      await sb.from('push_subs').upsert({
        user_id: session.user.id, device: deviceId(),
        endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth,
        seen_at: new Date().toISOString()
      });
    } catch(_){ /* a nudge that cannot be registered is not worth an error screen */ }
  }

  async function pushEnable(){
    pushErr = ''; pushState = 'busy'; render();
    try {
      if (!cloud || !session) throw new Error('Sign in first, so your nudges know where to find you.');
      const perm = await Notification.requestPermission();
      if (perm !== 'granted'){ pushState = perm === 'denied' ? 'blocked' : 'off'; render(); return; }
      const key = await pushKey();
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
      await pushRemember(sub);
      pushState = 'on';
      await queueWrite(true);
      render();
    } catch(e){
      pushState = 'off'; pushErr = (e && e.message) || String(e); render();
    }
  }

  async function pushDisable(){
    pushState = 'busy'; render();
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
    } catch(_){}
    try {
      if (cloud && session)
        await sb.from('push_subs').delete().eq('user_id', session.user.id).eq('device', deviceId());
    } catch(_){}
    pushState = 'off'; pushErr = ''; render();
  }

  /* ---- what to say, and when ----
     Everything here is worked out in the browser because everything here needs
     to know what a block is. */
  function inQuiet(n, at){
    const m = at.getHours() * 60 + at.getMinutes();
    const a = mins(n.quietFrom), b = mins(n.quietTo);
    if (a === b) return false;
    return a < b ? (m >= a && m < b) : (m >= a || m < b);
  }

  function nudgeMoments(){
    const n = nudges();
    const out = [];
    const soon = Date.now() + 60000;     // no point queueing something for a minute from now
    const at = (d, hhmm) => {
      const x = new Date(d);
      x.setHours(+String(hhmm).slice(0, 2) || 0, +String(hhmm).slice(3, 5) || 0, 0, 0);
      return x;
    };
    for (let i = 0; i < NUDGE_DAYS; i++){
      const d = clock(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + i);
      const dk = dayKey(d);
      const blocks = blocksForDate(d).filter(b => !b.allDay);

      if (n.morning){
        const real = blocks.filter(b => !b.step && !b.task);
        const first = real[0];
        const late = (S.tasks || []).filter(tk => !tk.repeat && !tk.doneAt && tk.due && tk.due < dk && !asleep(tk, parseDay(dk))).length;
        const bits = [real.length ? real.length + ' block' + (real.length !== 1 ? 's' : '') : 'Nothing scheduled'];
        if (first) bits.push('first is ' + first.t + ' at ' + clockOf(first.s));
        if (late) bits.push(late + ' overdue');
        out.push({ at: at(d, n.morningAt), kind: 'morning', tag: 'm:' + dk,
          title: 'Your briefing is ready', body: bits.join(', ') + '.', url: './?n=morning' });
      }

      if (n.blocks) blocks.forEach(b => {
        // A goal step and a timed task are already their own reminder, and a
        // routine announces itself by being the thing you are doing.
        if (b.step || b.task) return;
        const when = at(d, b.s);
        when.setMinutes(when.getMinutes() - (+n.lead || 5));
        // Not while you are in a meeting. A buzz mid client review is worse
        // than no buzz, and this one is only ever telling you about a block
        // that is still going to be there afterwards. Must-not-miss deadlines
        // are a different matter and are never silenced.
        if (busyAt(d, when.getHours() * 60 + when.getMinutes())) return;
        let waiting = 0;
        try { waiting = tasksForBlock(b, d).length; } catch(_){ waiting = 0; }
        out.push({ at: when, kind: 'block', tag: 'b:' + (b.uid || b.id),
          title: b.t,
          body: 'Starts at ' + clockOf(b.s) + (waiting ? ' · ' + waiting + ' waiting in it' : ''),
          url: './' });
      });

      if (n.evening){
        out.push({ at: at(d, n.eveningAt), kind: 'evening', tag: 'e:' + dk,
          title: 'Your evening wrap-up is ready',
          body: 'Five minutes now and tomorrow is already decided.',
          url: './?n=tomorrow' });
      }
    }
    // Must not miss is chased rather than mentioned, and is the one kind that
    // is worth saying five times. Outside the per-day loop because it belongs
    // to a task and its closing hour, not to a day's shape.
    if (n.deadlines) hardTasks().forEach(tk => {
      out.push.apply(out, hardMoments(tk));
    });

    // Each reading becomes the moment it lands on. Unpinned this is the same
    // Date it already was, so nothing about an ordinary account changes.
    const tz = pinnedTZ();
    out.forEach(m => { m.fire = instantOfWall(m.at, tz); });
    const far = Date.now() + NUDGE_DAYS * 86400000;
    // Quiet hours only silence the nudges Athena chose the time for. A morning
    // or evening time you picked yourself is a request, and dropping it because
    // it happens to fall inside your own quiet hours would just look broken.
    // The window is compared against real moments; inQuiet still reads the wall
    // clock, because quiet hours are hours of your evening, not of UTC.
    return out.filter(m => m.fire.getTime() > soon && m.fire.getTime() < far &&
      !(m.kind === 'block' && inQuiet(n, m.at)));
  }

  /* ---- keeping the queue honest ----
     The whole future is rewritten rather than patched. Working out which single
     row a change affects means knowing exactly how a block, a repeat and an
     exception interact, which is the thing this design exists to avoid doing
     twice. A hash stops it writing when nothing has actually moved. */
  let qHash = '', qTimer = null, qBusy = false;
  function pushQueueSync(force){
    clearTimeout(qTimer);
    qTimer = setTimeout(() => { queueWrite(force); }, 4000);
  }
  async function queueWrite(force){
    if (qBusy || pushState !== 'on' || !cloud || !session) return;
    let moments;
    try { moments = nudgeMoments(); } catch(_){ return; }
    const rows = moments.map(m => ({
      user_id: session.user.id,
      fire_at: m.fire.toISOString(),
      kind: m.kind,
      title: String(m.title || 'Athena').slice(0, 120),
      body: String(m.body || '').slice(0, 300),
      tag: String(m.tag || 'athena').slice(0, 60),
      url: m.url || './',
      urgent: !!m.urgent
    }));
    const h = JSON.stringify(rows.map(r => r.fire_at + '|' + r.tag + '|' + r.title + '|' + r.body));
    if (!force && h === qHash) return;
    qBusy = true;
    try {
      // The timer's own row is left alone: it belongs to a clock that is
      // running right now, not to the shape of the week.
      await sb.from('push_queue').delete()
        .eq('user_id', session.user.id).is('sent_at', null)
        .neq('kind', 'timer').gt('fire_at', new Date().toISOString());
      if (rows.length){
        let r = await sb.from('push_queue').insert(rows);
        // The urgent column arrives with a later line of SQL. Until it has
        // been run, send the rows without it rather than sending nothing at
        // all, which is what one unknown column would otherwise cause.
        if (r.error) r = await sb.from('push_queue').insert(rows.map(x => {
          const c = Object.assign({}, x); delete c.urgent; return c;
        }));
        if (r.error) throw r.error;
      }
      qHash = h;
    } catch(_){ qHash = ''; }
    finally { qBusy = false; }
  }

  // The focus timer rides the same rails, so it can still reach you when the
  // phone is in your pocket, which is exactly where it usually is.
  async function timerNudgeClear(){
    if (!cloud || !session) return;
    try {
      await sb.from('push_queue').delete()
        .eq('user_id', session.user.id).eq('kind', 'timer').is('sent_at', null);
    } catch(_){}
  }
  async function timerNudgeSet(){
    if (!cloud || !session) return;
    await timerNudgeClear();
    if (pushState !== 'on' || !nudges().timer || !timerRunning()) return;
    try {
      await sb.from('push_queue').insert([{
        user_id: session.user.id, fire_at: new Date(timer.endsAt).toISOString(),
        kind: 'timer', title: 'Time', body: timer.mins + ' minutes up.', tag: 'timer', url: './'
      }]);
    } catch(_){}
  }

  const LEADS = [[2,'2 minutes before'], [5,'5 minutes before'], [10,'10 minutes before'], [15,'15 minutes before']];
  const HOURS = (() => { const o = []; for (let h = 0; h < 24; h++){ o.push(pad(h)+':00'); o.push(pad(h)+':30'); } return o; })();
  const hourOpts = (sel) => HOURS.map(t => '<option value="'+t+'"'+(t === sel ? ' selected' : '')+'>'+clockOf(t)+'</option>').join('');

  // How many of her blocks a proposed window would stop drawing. Anything
  // wholly outside it is not hidden politely, it simply is not rendered, so
  // the number has to be said out loud before the change is made.
  function blocksOutside(s, e){
    const seen = {};
    for (let i = 0; i < 7; i++){
      const d = clock(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + i);
      blocksForDate(d).forEach(b => {
        if (b.allDay) return;
        const bs = mins(b.s), be = mins(b.e);
        // Keyed on the block, not the occurrence. uid carries the date for a
        // repeating one, so keying on that listed Wind down seven times.
        if (be <= s || bs >= e) seen[b.id] = b.t;
      });
    }
    return Object.keys(seen).map(k => seen[k]);
  }

  /* ---------- what you are not willing to trade ----------
     Values on a poster change nothing. They are worth having in here for one
     moment only: when the week does not fit and something has to go. That is
     the one time a value is a question rather than a statement, and it is the
     only place Athena raises them.

     So they sit silent all week. No score, no weekly values report, nothing
     to keep up with. They appear when the arithmetic says the week is over
     full, and they appear as a question about what goes. */
  const VALUES_MAX = 5;
  const values = () => ((S.profile || {}).values || []);

  function valuesHTML(){
    const v = values();
    if (!v.length) return '';
    return '<div class="vals">' +
      '<p class="vals-q">Whatever goes, it should not be the thing that serves these.</p>' +
      '<ul class="vals-l">' + v.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' +
      '</div>';
  }

  function valuesSettingsHTML(){
    const v = values();
    let h = '<div class="modal-h" style="margin-top:8px">What you will not trade</div>';
    h += '<p class="setnote">Three or four things you are not willing to give up. Athena keeps quiet ' +
      'about them all week and raises them at the one moment they are useful: when the week does not ' +
      'fit and you are deciding what goes. One per line.</p>';
    h += '<div class="fld"><textarea id="s_values" rows="' + Math.max(3, Math.min(VALUES_MAX, v.length + 1)) + '" ' +
      'placeholder="Being present at dinner&#10;Doing what I said I would do&#10;Work I would put my name to">' +
      esc(v.join('\n')) + '</textarea></div>';
    return h;
  }

  function dayHoursSettingsHTML(){
    const p = S.profile || {};
    const from = p.dayStart || DAY_FROM, to = p.dayEnd || DAY_TO;
    let h = '<div class="modal-h" style="margin-top:8px">Your hours</div>';
    h += '<p class="setnote">The stretch of the day Athena draws. Blocks outside it are still there, ' +
      'they are simply not on the grid, so pick the hours you actually live in rather than the ones ' +
      'you are awake for.</p>';
    h += '<div class="fld two">' +
      '<label><span>Day starts</span><select id="s_daystart">' + hourOpts(from) + '</select></label>' +
      '<label><span>Day ends</span><select id="s_dayend">' + hourOpts(to) + '</select></label></div>';
    const out = blocksOutside(mins(from), mins(to));
    if (out.length){
      const one = out.length === 1;
      h += '<div class="savewarn">' +
        (one ? 'One of your blocks falls' : out.length + ' of your blocks fall') +
        ' outside these hours and ' + (one ? 'is' : 'are') + ' not being drawn: ' +
        esc(out.slice(0, 4).join(', ')) + (out.length > 4 ? ', and more' : '') + '.</div>';
    }
    if (dayHoursErr) h += '<div class="errdetail"><b>Not saved</b><span>' + esc(dayHoursErr) + '</span></div>';
    return h;
  }

  /* Every zone the browser knows, with what each one currently reads, worked
     out once. Four hundred odd Intl formatters is a noticeable pause, and the
     list does not change while you are looking at it. */
  const TZ_FEW = ['UTC','Australia/Perth','Australia/Adelaide','Australia/Brisbane',
    'Australia/Sydney','Pacific/Auckland','Asia/Singapore','Asia/Tokyo','Asia/Kolkata',
    'Asia/Dubai','Europe/London','Europe/Paris','Europe/Berlin','America/New_York',
    'America/Chicago','America/Denver','America/Los_Angeles','America/Sao_Paulo',
    'Africa/Johannesburg'];
  let tzCache = null;
  function tzChoices(){
    if (tzCache) return tzCache;
    let all = [];
    try { all = Intl.supportedValuesOf('timeZone') || []; } catch(_){ all = []; }
    if (!all.length) all = TZ_FEW.slice();
    const now = Date.now();
    tzCache = all.map(id => {
      let off = 0;
      // To the nearest minute: the instant carries milliseconds and the wall
      // clock does not, so the raw difference is a few thousandths short of a
      // whole offset and prints as +7:59.994 rather than +8.
      try { off = Math.round(tzOffsetMs(now, id) / 60000); } catch(_){ return null; }
      return { id: id, off: off, label: id.replace(/_/g, ' ') + '  (' + tzLabel(off) + ')' };
    }).filter(Boolean).sort((x, y) => x.off - y.off || (x.id < y.id ? -1 : 1));
    return tzCache;
  }
  // +8, -3:30, and plain UTC for the one that is neither ahead nor behind.
  function tzLabel(offMin){
    if (!offMin) return 'UTC';
    const s = offMin < 0 ? '-' : '+', m = Math.abs(offMin);
    const hh = Math.floor(m / 60), mm = m % 60;
    return 'UTC' + s + hh + (mm ? ':' + pad(mm) : '');
  }
  // What the clock reads right now wherever that is, which is the only check
  // anybody can actually make at a glance.
  function tzReads(tz){
    try {
      const w = wallIn(new Date(), tz);
      return clockOf(pad(w.getHours()) + ':' + pad(w.getMinutes()));
    } catch(_){ return ''; }
  }

  let rateTimer = null;
  // Long enough to judge a voice by, and it says what it is for.
  const voiceTryWords = () => 'Hello' +
    ((S.profile && S.profile.name) ? ', ' + S.profile.name : '') +
    '. This is the voice Athena will read your day in.';

  function voiceSettingsHTML(){
    let h = '<div class="modal-h" style="margin-top:8px">Athena out loud</div>';
    h += '<label class="fld chk"><input id="s_ticks" type="checkbox"' +
      (voicePrefs().ticks !== false ? ' checked' : '') + '>' +
      '<span>A sound when you tick something off</span></label>';
    h += '<p class="setnote">Quiet, and it climbs while you are on a run of them. ' +
      'Silent when Athena is not the window you are looking at.</p>';
    if (!voiceCan()){
      h += '<p class="setnote">This browser cannot speak, so there is nothing to turn on here. ' +
        'Every other browser on the same device probably can.</p>';
      return h;
    }
    const p = voicePrefs();
    h += '<label class="fld chk"><input id="s_voiceon" type="checkbox"' + (p.on ? ' checked' : '') + '>' +
      '<span>Let Athena read things to you</span></label>';
    h += '<p class="setnote">A speaker appears beside your name and in the morning check-in, and ' +
      'reads your day: what is left of it, what is overdue, and what your rocks are. Answers from ' +
      '<b>Ask Athena</b> read themselves as they arrive. Nothing ever speaks on its own.</p>';
    if (!p.on) return h;
    const list = voiceList();
    if (!list.length){
      h += '<div class="savewarn">No voices are installed on this device yet. ' +
        'Athena will use whatever it is given once there is one.</div>';
    } else {
      const cur = voicePick();
      const opt = v => '<option value="' + esc(v.name) + '"' +
        (cur && v.name === cur.name ? ' selected' : '') + '>' + esc(v.name) + '</option>';
      const groups = voiceGroups();
      h += '<label class="fld"><span>Which voice</span><select id="s_voicename">' +
        (groups.length === 1
          ? groups[0].voices.map(opt).join('')
          : groups.map(g => '<optgroup label="' + esc(g.label) + '">' +
              g.voices.map(opt).join('') + '</optgroup>').join('')) +
        '</select></label>';
      /* Voices are per device and the choice syncs, so a voice installed on
         the phone is a name this laptop has never heard of. It falls back on
         its own, which is right, but doing it in silence leaves somebody
         wondering why Athena sounds like somebody else today. */
      const want = p.name;
      if (want && cur && cur.name !== want){
        h += '<div class=\"savewarn\">You chose <b>' + esc(want) + '</b>, which is not installed ' +
          'on this device. Athena is using <b>' + esc(cur.name) + '</b> here instead. Installing ' +
          'that voice on this device, or picking another, will settle it.</div>';
      }
      if (voiceIsForeign()){
        h += '<p class="setnote">That voice speaks ' + esc(langName(langOf(cur))) +
          '. Given English, it will read the words with ' + esc(langName(langOf(cur))) +
          ' pronunciation, which is the nearest thing to an accent any device voice ' +
          'can do. Some engines carry it off and some turn it to mush, so judge it ' +
          'with <b>Try it</b> before you rely on it.</p>';
      }
    }
    h += '<div class="fld two">' +
      '<label><span>Pace \u00b7 ' + esc(voiceRateWords(+p.rate || 1)) + '</span>' +
      '<input id="s_voicerate" type="range" min="0.6" max="1.4" step="0.02" value="' +
      (+p.rate || 1) + '"></label>' +
      '<label><span>Tone \u00b7 ' + esc(voicePitchWords(+p.pitch || 1)) + '</span>' +
      '<input id="s_voicepitch" type="range" min="0.7" max="1.3" step="0.02" value="' +
      (+p.pitch || 1) + '"></label></div>';
    h += '<div class="vrow"><button class="ghost" data-voicetry>' +
      (speaking === 'try' ? 'Stop' : 'Try it') + '</button>' +
      '<button class="linkish" data-voicecalm>Set it back to calm</button></div>';
    if (musCan()){
      h += '<label class="fld chk"><input id="s_music" type="checkbox"' +
        (p.music !== false ? ' checked' : '') + '><span>Quiet music during the tours</span></label>';
      h += '<p class="setnote">Played rather than downloaded: a handful of soft notes, ' +
        'never the same twice, which drop under Athena\u2019s voice while she is talking. ' +
        'Only during the two tours, never while you are working.</p>';
    }
    // Said plainly, because somebody will otherwise conclude it is broken.
    h += '<p class="setnote">These are the voices already on this device, so Athena sounds a ' +
      'little different on your phone than on your laptop, and a device with one voice offers ' +
      'one. More can be installed: on Windows through Settings, Time &amp; language, Language ' +
      '&amp; region; on an iPhone through Settings, Accessibility, Spoken Content, Voices. ' +
      'Anything you add turns up in this list. Browsers also refuse to make any sound until you ' +
      'have tapped the page once, which is why nothing speaks the instant Athena opens.</p>';
    return h;
  }
  const voiceRateWords = r =>
    r < 0.78 ? 'Slow' : r < 0.97 ? 'Unhurried' : r < 1.12 ? 'Normal' : r < 1.3 ? 'Brisk' : 'Fast';
  const voicePitchWords = p =>
    p < 0.82 ? 'Low' : p < 0.97 ? 'Warm' : p < 1.1 ? 'Normal' : p < 1.22 ? 'Bright' : 'High';

  function tzSettingsHTML(){
    const dev = deviceTZ(), pin = pinnedTZ(), using = appTZ();
    let h = '<div class="modal-h" style="margin-top:8px">Time zone</div>';
    h += '<p class="setnote">Athena reads the clock on whatever you open it on, which is right ' +
      'almost always. Pin a zone if this device is set wrong, or if you use Athena on two ' +
      'devices in different places and want your day to mean the same thing on both.</p>';
    const reads = tzReads(using);
    h += '<div class="tznow"><b>' + esc(using.replace(/_/g, ' ')) + '</b>' +
      '<span>' + (reads ? 'It is ' + esc(reads) + ' there now' : 'Zone not recognised here') +
      ' \u00b7 ' + (pin ? 'pinned' : 'from this device') + '</span></div>';
    // A pin that disagrees with the device is the thing that goes quietly
    // wrong, so it is the thing said loudest.
    if (pin && pin !== dev){
      h += '<div class="savewarn">This device says <b>' + esc(dev.replace(/_/g, ' ')) + '</b>, ' +
        'where it is ' + esc(tzReads(dev)) + '. Athena is using the pinned zone instead, so every ' +
        'day, nudge and streak here follows ' + esc(pin.replace(/_/g, ' ')) + '.</div>';
    }
    const opts = tzChoices().map(z =>
      '<option value="' + esc(z.id) + '"' + (z.id === using ? ' selected' : '') + '>' +
      esc(z.label) + '</option>').join('');
    h += '<label class="fld"><span>Use this zone</span>' +
      '<select id="s_tz">' + opts + '</select></label>';
    if (pin){
      h += '<button class="ghost" data-tzdevice>Follow this device again</button>';
      h += '<p class="setnote">Back to reading the clock on whatever you open Athena on, ' +
        'which means it keeps up by itself when you travel.</p>';
    }
    return h;
  }

  /* One way in, so the nudge queue and the calendar cache can never be left
     holding times worked out under the old zone. Both are rebuilt rather than
     adjusted: every fire time in the queue has moved, and reasoning about
     which ones is more work than simply writing them again. */
  function tzSet(tz){
    const next = (tz && tz !== deviceTZ() && tzValid(tz)) ? tz : '';
    if (((S.profile || {}).tzPin || '') === next) return;
    S.profile.tzPin = next;
    S.profile.timezone = appTZ();
    clearDraft('s_tz');
    cal.events = []; cal.at = 0; calStash();
    save(); render();
    try { pushQueueSync(true); } catch(_){}
  }

  /* --- the pictures --- */
  // Borrowed classes where they are self contained, hand built where the real
  // one needs a whole day grid around it to make sense.
  const tourCats = () => {
    const cs = (S.categories || []);
    const pick = n => (cs[n % (cs.length || 1)] || { color: '#9CC0A9', label: 'Life' });
    return [pick(0), pick(1), pick(2)];
  };

  const T_DAY_FROM = 7 * 60, T_DAY_TO = 21 * 60;      // the rail runs 7am to 9pm
  function artDay(){
    const c = tourCats();
    const span = T_DAY_TO - T_DAY_FROM;
    const pc = m => ((m - T_DAY_FROM) / span) * 100;
    const bl = [
      { t: 'Work',   s: 9 * 60,          e: 13 * 60,      col: c[0] },
      { t: 'Gym',    s: 14 * 60,         e: 15 * 60,      col: c[2] },
      { t: 'Family', s: 17 * 60,         e: 20 * 60,      col: c[1] }
    ];
    return '<div class="t-day">' +
      '<div class="t-hours"><span>7am</span><span>9pm</span></div>' +
      '<div class="t-rail">' + bl.map((b, i) => {
        const w = pc(b.e) - pc(b.s);
        /* Two thresholds, because a name and a time need different amounts of
           room and a block with both crammed in reads worse than one with
           neither. Under the first, a short block is simply a block, which is
           what the real day grid does too. */
        const named = w > 14, timed = w > 24;
        return '<div class="t-blk in" style="left:' + pc(b.s).toFixed(1) + '%;width:' + w.toFixed(1) +
          '%;background:' + tint(b.col.color) + ';animation-delay:' + (i * 0.22) + 's">' +
          (named ? '<b>' + esc(b.t) + '</b>' : '') +
          (timed ? '<em>' + clockOf(fmtM(b.s)) + '</em>' : '') + '</div>';
      }).join('') + '</div></div>';
  }

  function artCats(){
    return '<div class="t-cats">' + (S.categories || []).slice(0, 5).map((c, i) =>
      '<span class="t-cat" style="--cc:' + tint(c.color) + ';animation-delay:' + (i * 0.1) + 's">' +
      '<i></i>' + esc(c.label) + '</span>').join('') + '</div>';
  }

  // A task with no time of its own, arriving in the block that shares its
  // colour. The one idea the whole app rests on, so it gets a picture.
  function artMatch(){
    const c = tourCats()[0];
    return '<div class="t-match">' +
      '<div class="t-task"><i style="background:' + tint(c.color) + '"></i>' +
      '<span>Draft the proposal<em>30 min \u00b7 ' + esc(c.label) + '</em></span></div>' +
      '<div class="t-arrow">\u2193</div>' +
      '<div class="t-blk t-into" style="background:' + tint(c.color) + '">' +
      '<b>' + esc(c.label) + '</b><em>9am to 1pm</em></div></div>';
  }

  function artRocks(done){
    const rs = ['Finish the proposal', 'Walk before dark', 'Ring Mum'];
    return '<div class="t-rocks"><div class="t-rklist">' + rs.map((t, i) =>
      '<div class="t-rk' + (i < done ? ' done' : '') + '">' +
      '<span class="t-rkn">' + (i < done ? TICK : (i + 1)) + '</span>' + esc(t) + '</div>').join('') +
      '</div>' + jarHTML(3, done, false) + '</div>';
  }

  function artRun(){
    // Eleven kept, two missed, today still open: a fortnight that has had a
    // wobble, which is the only kind worth drawing.
    const cells = ['kept','kept','kept','kept','miss','kept','kept','kept','kept',
                   'kept','kept','miss','kept','open'];
    return '<div class="t-run"><div class="hrun">' + cells.map((c, i) =>
      '<i class="' + c + '" style="animation-delay:' + (i * 0.05) + 's"></i>').join('') + '</div>' +
      '<p class="hrun-w">11 of the last 13 kept.</p></div>';
  }

  function artSlip(){
    const cells = ['kept','kept','kept','kept','kept','kept','kept','kept',
                   'kept','kept','kept','miss','miss','open'];
    return '<div class="slip t-slip"><div class="hrun">' + cells.map(c =>
      '<i class="' + c + '"></i>').join('') + '</div>' +
      '<p class="hrun-w">11 of the last 13 kept, then the last 2.</p>' +
      '<p><b>Move your body</b>, 2 days missed. Do not go for the whole thing. ' +
      'Go for <b>just once, however badly</b>, now.</p>' +
      '<span class="t-fakego">Do the small version</span></div>';
  }

  function artGoal(){
    const c = tourCats()[2];
    return '<div class="t-goal"><b>Run 10km without walking</b><em>by March</em>' +
      '<div class="t-line">' + ['3km','5km','8km','10km'].map((m, i) =>
        '<span class="t-ms' + (i < 2 ? ' done' : '') + '" style="--cc:' + tint(c.color) +
        ';animation-delay:' + (i * 0.12) + 's"><i></i>' + m + '</span>').join('') + '</div>' +
      '<p>Runs on Tuesday and Saturday, already in your week.</p></div>';
  }

  function artDump(){
    const c = tourCats();
    const rows = [['Book the dentist', c[2]], ['Proposal for a client', c[0]], ['Nan\u2019s birthday', c[1]]];
    return '<div class="t-dump"><div class="t-ask">book dentist, client proposal, ' +
      'nan\u2019s birthday sometime this month\u2026</div>' +
      '<div class="t-arrow">\u2193</div>' + rows.map((r, i) =>
        '<div class="t-task t-mini" style="animation-delay:' + (0.2 + i * 0.18) + 's">' +
        '<i style="background:' + tint(r[1].color) + '"></i>' +
        '<span>' + esc(r[0]) + '</span><em>' + esc(r[1].label) + '</em></div>').join('') + '</div>';
  }

  function artMark(){ return '<div class="t-mark">' + MOON + '</div>'; }

  /* --- what it says --- */
  /* caption is what is on screen and carries the scene alone. say is what is
     read out, and is allowed to be longer than anybody wants to read. */
  const TOUR = [
    { art: artMark, cap: 'Athena is a week you design, then live inside.',
      say: 'Athena is not a list. It is a week you design on purpose and then live inside. ' +
           'Here is how the pieces fit together. About two minutes.' },
    { art: artDay, cap: 'Blocks are the shape of your day.',
      say: 'Blocks are the shape of your day. Work from nine to one. The gym at five. ' +
           'They repeat, or they happen once. Nothing else in here makes much sense until ' +
           'the shape is there.' },
    { art: artCats, cap: 'Everything carries a category.',
      say: 'Every single thing in Athena carries a category. Work, family, health, whatever ' +
           'your life is actually made of. The colour is not decoration. It is the part that ' +
           'does the matching.' },
    { art: artMatch, cap: 'A task has no time. It finds its block.',
      say: 'A task has no time of its own. Give it a category and it turns up inside the ' +
           'block that shares it, so you do it while you are already in that headspace. ' +
           'That is the trick the whole app rests on.' },
    { art: () => artRocks(0), cap: 'Three rocks, chosen in the morning.',
      say: 'Each morning Athena asks for three rocks. Three things that, if they happen, ' +
           'today was a good day. Not ten. Three is small enough to hold in your head all ' +
           'day and big enough to be worth holding.' },
    { art: () => artRocks(3), cap: 'The jar fills as you tick them.',
      say: 'The jar is Stephen Covey\u2019s. Big rocks go in first, or the sand fills it and ' +
           'they never fit. Tick one off and a stone settles in. Three stones is a day that ' +
           'counted.' },
    { art: artRun, cap: 'Habits are drawn as a fortnight.',
      say: 'Habits are the small daily things. Athena draws the last fourteen days rather ' +
           'than one number, because a single number cannot tell the difference between a ' +
           'bad fortnight and a bad Tuesday.' },
    { art: artSlip, cap: 'Miss twice, and Athena speaks up.',
      say: 'One missed day is an accident. Two is the start of being someone who does not ' +
           'do this. So Athena says nothing after one, and in the evening after two it asks ' +
           'for the smallest version. Just once, however badly. The run survives, and the ' +
           'run is the thing doing the work.' },
    { art: artGoal, cap: 'Goals break into steps that land in your week.',
      say: 'A goal is something bigger with a date on it. Athena breaks it into milestones ' +
           'and small repeating steps, and puts those steps into the week you already have, ' +
           'rather than leaving them on a list to be admired.' },
    { art: artDump, cap: 'Empty your head into it.',
      say: 'And when your head is full, tap Ask Athena and pour the lot in. It sorts the mess ' +
           'into tasks, gives each one a category and a size, and drops them into the blocks ' +
           'where they belong. You approve every single thing before it lands.' },
    { art: artMark, cap: 'That is the whole of it.',
      say: 'That is the whole of it. Nothing in Athena moves on its own. It is not trying to ' +
           'remember your life for you, it is trying to hold you to what you decided when ' +
           'you were thinking clearly. Now go and build your week.' }
  ];

  /* Each one names what it needs. `find` returning nothing drops the step
     rather than pointing at the middle of the screen and hoping. */
  const POINTS = [
    { sel: '#ath-house, .bbar',  t: 'The rooms',
      p: 'Home is where you arrive. Every other part of your life has a room of its own, ' +
         'and this is how you walk between them.' },
    { sel: '.tug',          t: 'The rest of them',
      p: 'Swipe to the right and the whole menu slides out from this side. Swipe it back ' +
         'when you are done, or tap this little tab if that is easier.' },
    { sel: '.hprog',        t: 'How today is going',
      p: 'Blocks and habits kept, out of what today asked for. Tasks are left out on ' +
         'purpose: an open list never empties, and a ring that cannot fill is a telling off.' },
    { sel: '.rocks, .sp-rocks', t: 'Your three rocks',
      p: 'Set them in the morning and they sit here all day. The jar fills as you tick them.' },
    { sel: '.dayhab-h',     t: 'Habits',
      p: 'Tap one to tick it. Miss twice and Athena will ask you in the evening for the ' +
         'smallest possible version rather than the whole thing.' },
    { sel: '.askbar',       t: 'Ask Athena',
      p: 'A question, an instruction, or a head full of things pasted in at once. ' +
         'It shows you what it would do and changes nothing until you agree.' },
    { sel: '.tmr, [data-pomo]', t: 'The focus timer',
      p: 'Twenty five minutes on one thing. It asks what it is counting for, and that ' +
         'question is half of why it works.' },
    { sel: '[data-search]',  t: 'Find anything',
      p: 'One box across blocks, tasks, notes and goals, for when you know you wrote ' +
         'it down somewhere.' },
    { sel: '[data-settings]', t: 'And everything else',
      p: 'Your categories, your hours, nudges, the voice, and this tour again whenever ' +
         'you want it.' }
  ];

  // null when not running. { i, steps, rect }
  let point = null;

  const pointAt = sel => {
    if (typeof document === 'undefined') return null;
    // Present in the markup but collapsed or scrolled off a hidden panel is
    // the same as absent, for this purpose.
    return Array.from(document.querySelectorAll(sel)).find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    }) || null;
  };

  function pointOpen(){
    speakStop();
    const steps = POINTS.filter(s => pointAt(s.sel));
    if (!steps.length) return;          // nothing on screen worth pointing at
    tour = null;
    musStart();
    point = { i: 0, steps: steps };
    settingsOpen = false;
    render();
    pointShow();
  }
  function pointClose(){ point = null; speakStop(); musStop(); render(); }

  /* Bring the target into view, then measure, then draw. In that order: a
     rectangle measured before the scroll finishes is a hole in the wrong
     place, which is the one way this can look broken rather than merely
     imperfect. */
  function pointShow(){
    if (!point) return;
    const st = point.steps[point.i];
    const el = st && pointAt(st.sel);
    if (!el){ pointStep(1); return; }
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch(_){ el.scrollIntoView(); }
    say(st.t + '. ' + st.p, 'point');
    pointSettle(0, null);
  }
  /* Two readings that agree mean the scroll has finished. About a second and
     a half of patience, after which it draws wherever things have got to,
     because a stale spotlight beats none at all. */
  function pointSettle(n, was){
    if (!point) return;
    clearTimeout(point.timer);
    pointMeasure();
    const now = point.rect ? Math.round(point.rect.top) + ':' + Math.round(point.rect.left) : '';
    if ((was !== null && now === was) || n > 18){ render(); return; }
    if (n === 0) render();        // draw something immediately, then correct it
    point.timer = setTimeout(() => pointSettle(n + 1, now), 80);
  }

  function pointMeasure(){
    if (!point) return;
    const st = point.steps[point.i];
    const el = st && pointAt(st.sel);
    point.rect = el ? el.getBoundingClientRect() : null;
  }
  function pointStep(by){
    if (!point) return;
    const n = point.i + by;
    if (n < 0) return;
    if (n >= point.steps.length){ pointClose(); return; }
    point.i = n; point.rect = null; render(); pointShow();
  }

  /* The spotlight is four panels around the target rather than a cut-out,
     because a box-shadow hole cannot be clicked through and four divs leave
     the real control sitting in the open, where it can be tapped. */
  function pointHTML(){
    const st = point.steps[point.i];
    const r = point.rect;
    const pad = 8;
    let h = '<div class="pt-wrap">';
    if (r){
      const top = Math.max(0, r.top - pad), left = Math.max(0, r.left - pad);
      const right = r.right + pad, bottom = r.bottom + pad;
      h += '<div class="pt-sh" style="top:0;left:0;right:0;height:' + top + 'px"></div>';
      h += '<div class="pt-sh" style="top:' + bottom + 'px;left:0;right:0;bottom:0"></div>';
      h += '<div class="pt-sh" style="top:' + top + 'px;height:' + (bottom - top) +
        'px;left:0;width:' + left + 'px"></div>';
      h += '<div class="pt-sh" style="top:' + top + 'px;height:' + (bottom - top) +
        'px;left:' + right + 'px;right:0"></div>';
      h += '<div class="pt-ring" style="top:' + top + 'px;left:' + left + 'px;width:' +
        (right - left) + 'px;height:' + (bottom - top) + 'px"></div>';
    } else {
      h += '<div class="pt-sh" style="inset:0"></div>';
    }
    // Above or below the target, whichever has room. A card that covers the
    // thing it is describing is worse than no card.
    const below = !r || r.top < 240;
    const style = r
      ? (below ? 'top:' + (r.bottom + 18) + 'px' : 'bottom:' + (window.innerHeight - r.top + 18) + 'px')
      : 'top:50%';
    h += '<div class="pt-card" style="' + style + '">' +
      '<b>' + esc(st.t) + '</b><p>' + esc(st.p) + '</p>' +
      '<div class="pt-bar"><span class="pt-n">' + (point.i + 1) + ' of ' + point.steps.length + '</span>' +
      '<span style="flex:1"></span>' +
      (point.i ? '<button class="ghost" data-pointback>Back</button>' : '') +
      '<button class="go" data-pointnext>' +
      (point.i >= point.steps.length - 1 ? 'Done' : 'Next') + '</button></div>' +
      '<button class="linkish pt-skip" data-pointclose>Close</button></div>';
    return h + '</div>';
  }

  // null when it is not running. { i, playing, timer }
  let tour = null;

  const TOUR_PER_WORD = 230;          // faster than speech, slower than skimming
  const TOUR_MIN = 5000, TOUR_MAX = 11000;
  const tourWords = sc => String(sc.say || sc.cap || '').trim().split(/\s+/).length;
  const tourHold = sc => Math.max(TOUR_MIN, Math.min(TOUR_MAX, tourWords(sc) * TOUR_PER_WORD));

  function tourOpen(){
    speakStop();
    musStart();
    tour = { i: 0, playing: true, timer: null };
    settingsOpen = false;
    render();
    tourRun();
  }
  function tourClose(){
    if (tour) clearTimeout(tour.timer);
    tour = null;
    speakStop();
    // Not when it is handing over to the pointer tour, which is about to ask
    // for it again: stopping and restarting is an audible seam.
    if (!point) musStop();
    render();
  }

  /* Start whatever the current scene does, and arrange for the next one.
     say() returns false when the voice is off or the engine refuses, and
     that false is the whole reason this works in silence: the timer takes
     over without anything else needing to know. */
  function tourRun(){
    if (!tour) return;
    clearTimeout(tour.timer);
    const sc = TOUR[tour.i];
    if (!sc || !tour.playing) return;
    const spoke = say(sc.say, 'tour');
    if (spoke){
      // Advance when the sentence finishes rather than on a clock, so the
      // pictures and the voice cannot drift apart over eleven scenes.
      tourWatch();
    } else {
      tour.timer = setTimeout(tourNext, tourHold(sc));
    }
  }

  /* There is no reliable 'utterance ended' to hang this on once a render has
     replaced the DOM underneath it, so this watches the engine instead. It
     is a poll, which is not elegant, and it is three lines rather than a
     web of callbacks that have to survive every redraw. */
  function tourWatch(){
    if (!tour || !tour.playing) return;
    clearTimeout(tour.timer);
    tour.timer = setTimeout(() => {
      if (!tour || !tour.playing) return;
      if (voiceCan() && window.speechSynthesis.speaking) return tourWatch();
      tourNext();
    }, 400);
  }

  function tourNext(){
    if (!tour) return;
    if (tour.i >= TOUR.length - 1){ tourClose(); return; }
    tour.i++; render(); tourRun();
  }
  function tourStep(by){
    if (!tour) return;
    const n = Math.max(0, Math.min(TOUR.length - 1, tour.i + by));
    // Reaching for Back means you have stopped watching and started reading.
    tour.i = n; tour.playing = false;
    clearTimeout(tour.timer); speakStop();
    render();
  }
  function tourPlay(){
    if (!tour) return;
    tour.playing = !tour.playing;
    clearTimeout(tour.timer); speakStop();
    render();
    if (tour.playing) tourRun();
  }

  function tourHTML(){
    const sc = TOUR[tour.i] || TOUR[0];
    const last = tour.i >= TOUR.length - 1;
    let h = '<div class="modal-back tour-back" data-tourclose></div>';
    h += '<div class="modal tour">';
    h += '<div class="t-stage" key="' + tour.i + '">' + sc.art() + '</div>';
    h += '<p class="t-cap">' + esc(sc.cap) + '</p>';
    // Dots rather than a bar: eleven is few enough to count, and a dot you
    // can tap is a chapter mark.
    h += '<div class="t-dots">' + TOUR.map((_, i) =>
      '<button class="t-dot' + (i === tour.i ? ' on' : '') + (i < tour.i ? ' seen' : '') +
      '" data-tourgo="' + i + '" aria-label="Part ' + (i + 1) + '"></button>').join('') + '</div>';
    h += '<div class="t-bar">' +
      '<button class="ghost" data-tourback' + (tour.i ? '' : ' disabled') + '>Back</button>' +
      '<button class="ghost t-play" data-tourplay>' + (tour.playing ? 'Pause' : 'Play') + '</button>' +
      (musCan() ? '<button class="ghost t-mute" data-tourmute aria-label="' +
        (mus ? 'Turn the music off' : 'Turn the music on') + '" title="' +
        (mus ? 'Music off' : 'Music on') + '">' + (mus ? NOTE_ON : NOTE_OFF) + '</button>' : '') +
      '<span style="flex:1"></span>' +
      '<button class="go" data-tournext>' + (last ? 'Done' : 'Next') + '</button>' +
      '</div>';
    h += '<button class="linkish t-skip" data-' + (last ? 'point' : 'tourclose') + '>' +
      (last ? 'Now show me where everything is' : 'Skip the tour') + '</button>';
    if (!voiceOn() && voiceCan())
      h += '<p class="t-quiet">Athena can read this out loud. Settings, Athena out loud.</p>';
    return h + '</div>';
  }

  function identitySettingsHTML(){
    let h = '<div class="modal-h" style="margin-top:8px">Who you are becoming</div>';
    h += '<p class="setnote">A goal is something you hit once. This is the person the habits are for, ' +
      'and every small thing you keep is a vote for being them. Leave either one blank and Athena ' +
      'will not mention it.</p>';
    ['work', 'life'].forEach(t => {
      h += '<label class="fld"><span>' + esc(trackName(t)) + '</span>' +
        '<input id="id_' + t + '" type="text" value="' + esc(identityOf(t)) + '" autocomplete="off" ' +
        'placeholder="' + esc(t === 'work' ? 'someone who finishes what she starts' : 'someone who looks after herself first') + '"></label>';
    });
    return h;
  }

  function calSettingsHTML(){
    let h = '<div class="modal-h" style="margin-top:8px">Calendar</div>';
    if (!cloud || !session){
      h += '<p class="setnote">Sign in to connect a calendar. The connection is kept with your account, not on this device, ' +
        'so it follows you to your phone.</p>';
      return h;
    }
    if (!cal.accounts.length){
      h += '<p class="setnote">Athena can read your Outlook or Microsoft 365 calendar and show your meetings alongside your day, ' +
        'so what you plan fits around what is already booked. You can connect your work and your personal account, both at once.</p>';
      h += '<p class="setnote">Athena reads your calendar. It can also add things to it, but only ever to a ' +
        'separate calendar of its own called <b>Athena</b>, which it makes the first time it needs one. ' +
        'It cannot change or delete anything you or anyone else put in your real calendar, because it is not ' +
        'able to reach them. Nothing is ever added without you asking for it, nothing is sent to anybody, ' +
        'and your email is never opened.</p>';
    } else {
      h += '<div class="callist">';
      cal.accounts.forEach(ac => {
        h += '<div class="calrow"><span class="calwho">' + esc(ac.label) + '</span>' +
          '<button class="linkish" data-calforget="' + esc(ac.id) + '">Disconnect</button></div>';
      });
      h += '</div>';
      // With more than one connected, which one Athena adds to has to be
      // said out loud. Guessing is how a work block lands in a personal
      // calendar, and the server refuses to guess for the same reason.
      if (cal.accounts.length > 1){
        const picked = (S.profile && S.profile.msWrite) || '';
        h += '<label class="fld"><span>Athena adds to</span><select data-mswrite>' +
          '<option value=""' + (picked ? '' : ' selected') + '>Nothing, for now</option>' +
          cal.accounts.map(ac => '<option value="' + esc(ac.id) + '"' +
            (String(ac.id) === String(picked) ? ' selected' : '') + '>' + esc(ac.label) + '</option>').join('') +
          '</select></label>';
      }
      h += '<p class="setnote">Athena adds only to a calendar of its own called <b>Athena</b>, and only when you ' +
        'ask it to on a particular block. It cannot touch anything else in there. Untick that calendar in ' +
        'Outlook and everything Athena has added disappears with it.</p>';
      if (calNeedsWrite)
        h += '<div class="errdetail"><b>Athena cannot add anything yet</b><span>This calendar was connected ' +
          'before Athena could add to one, so it only has permission to read. Connect it again below and ' +
          'Microsoft will ask you about adding this time.</span></div>';
      const n = cal.events.length;
      h += '<p class="setnote">' + (n ? n + ' thing' + (n === 1 ? '' : 's') + ' in the next week' : 'Nothing in the next week') +
        (cal.at ? ', read ' + agoWords(cal.at) : '') + '. ' +
        'Athena looks again on its own, and Refresh is there for when you have just moved something.</p>';
    }
    if (cal.err) h += '<div class="errdetail"><b>That did not work</b><span>' + esc(cal.err) + '</span></div>';
    h += '<div class="datalist">';
    h += '<button class="ghost" data-calconnect' + (cal.busy ? ' disabled' : '') + '>' +
      (cal.busy ? 'Working\u2026' : (cal.accounts.length ? 'Connect another calendar' : 'Connect a calendar')) + '</button>';
    if (cal.accounts.length)
      h += '<button class="ghost" data-calrefresh' + (cal.busy ? ' disabled' : '') + '>Refresh now</button>';
    h += '</div>';
    return h;
  }

  // Plain words for how long ago, because "read 14:22" makes you do the sum.
  function agoWords(at){
    const m = Math.round((Date.now() - at) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + ' minute' + (m === 1 ? '' : 's') + ' ago';
    const hrs = Math.round(m / 60);
    if (hrs < 24) return hrs + ' hour' + (hrs === 1 ? '' : 's') + ' ago';
    const d = Math.round(hrs / 24);
    return d + ' day' + (d === 1 ? '' : 's') + ' ago';
  }

  function nudgeSettingsHTML(){
    const n = nudges();
    let h = '<div class="modal-h" style="margin-top:8px">Nudges</div>';

    if (pushState === 'unsupported'){
      h += '<p class="setnote">This browser cannot send notifications. Athena works exactly the same without them.</p>';
      return h;
    }
    if (pushState === 'homescreen'){
      h += '<p class="setnote">On an iPhone or iPad, notifications only work once Athena is on your home screen. ' +
        'Tap the share button in Safari, choose <b>Add to Home Screen</b>, then open Athena from there and come back here.</p>';
      return h;
    }
    if (pushState === 'blocked'){
      h += '<p class="setnote">Notifications are blocked for Athena in this browser’s own settings. ' +
        'Allow them there and this will come back to life.</p>';
      return h;
    }
    if (pushState !== 'on'){
      h += '<p class="setnote">Athena can reach you when it is closed: the focus timer finishing, a block about to start, ' +
        'and a quiet word morning and evening. You choose which, and you can turn any of them off again.</p>';
      if (pushErr) h += '<div class="errdetail"><b>That did not work</b><span>'+esc(pushErr)+'</span></div>';
      h += '<button class="go" data-pushon'+(pushState === 'busy' ? ' disabled' : '')+'>'+
        (pushState === 'busy' ? 'Asking…' : 'Turn on nudges on this device')+'</button>';
      return h;
    }

    h += '<p class="setnote">Nudges are on for this device. What they say is shared across all your devices; ' +
      'whether this one buzzes is decided here.</p>';
    const chk = (k, label) => '<label class="fld chk"><input type="checkbox" data-nudge="'+k+'"'+(n[k] ? ' checked' : '')+'>'+
      '<span>'+label+'</span></label>';
    h += chk('deadlines', 'Must not miss, chased through the day');
    h += chk('timer', 'Focus timer finished');
    h += chk('blocks', 'A block is about to start');
    if (n.blocks)
      h += '<label class="fld"><span>How much warning</span><select data-nudgeval="lead">'+
        LEADS.map(l => '<option value="'+l[0]+'"'+(+n.lead === l[0] ? ' selected' : '')+'>'+l[1]+'</option>').join('')+
        '</select></label>';
    h += chk('morning', 'Morning: today at a glance');
    if (n.morning)
      h += '<label class="fld"><span>Morning time</span><select data-nudgeval="morningAt">'+hourOpts(n.morningAt)+'</select></label>';
    h += chk('evening', 'Evening: your wrap-up');
    if (n.evening)
      h += '<label class="fld"><span>Evening time</span><select data-nudgeval="eveningAt">'+hourOpts(n.eveningAt)+'</select></label>';
    h += '<div class="fld two"><label><span>Quiet from</span><select data-nudgeval="quietFrom">'+hourOpts(n.quietFrom)+'</select></label>'+
      '<label><span>Quiet until</span><select data-nudgeval="quietTo">'+hourOpts(n.quietTo)+'</select></label></div>';
    h += '<p class="setnote">Quiet hours hold back block reminders. The morning and evening ones keep the times you set above, ' +
      'because you chose those yourself.</p>';
    h += '<button class="ghost" data-pushoff>Turn off on this device</button>';
    return h;
  }

  /* ---------- finding things ----------
     Athena keeps a year of your thinking and had exactly one search box, inside
     Notes. Everything else could only be found by remembering where you put it,
     which stops being possible somewhere around the two hundredth task. This
     looks in every place at once: tasks, blocks, goals and the steps and
     milestones inside them, routines, habits, notes and parked thoughts.

     The matching is deliberately plain. Every word you type has to appear
     somewhere in the thing, so "gym mon" finds the Monday gym block and nothing
     else. Fuzzy matching guesses, and a guess that hides the thing you know is
     there is worse than having no search at all. */
  let searchOpen = false, searchQ = '', searchOld = false;

  function openSearch(){
    searchOpen = true; searchQ = ''; searchOld = false; clearDraft('gs_q');
    render();
    const el = document.getElementById('gs_q');
    if (el) el.focus();
  }

  // Everything a thing could be called, flattened into one lowercase line.
  const hayOf = bits => bits.filter(Boolean).join(' ').toLowerCase();
  const catName = id => { const c = (S.categories || []).find(x => x.id === id); return c ? c.label : ''; };

  // The next day this event happens, so a result can take you somewhere real.
  // A one-off in the past has no next day, and says so by giving back its own.
  function nextOn(ev){
    const D = clock(); D.setHours(0, 0, 0, 0);
    for (let i = 0; i < 400; i++){
      if (occursOn(ev, D)) return dayKey(D);
      D.setDate(D.getDate() + 1);
    }
    return ev.date || null;
  }

  function searchResults(){
    const words = searchQ.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return null;
    const hit = function(){
      const s = hayOf(Array.prototype.slice.call(arguments));
      return words.every(w => s.indexOf(w) !== -1);
    };
    const groups = [];
    const add = (label, rows) => { if (rows.length) groups.push({ label: label, rows: rows }); };

    const tasks = [];
    (S.tasks || []).forEach(tk => {
      const done = !!tk.doneAt;
      if (done && !searchOld) return;
      if (!hit(tk.title, tk.note, catName(tk.cat), (subOf(tk) || {}).label)) return;
      tasks.push({ act: 'task:' + tk.id, c: tk.cat, t: tk.title, sub: tk.note || '',
        meta: done ? 'Done' + (tk.doneAt ? ' ' + goalDate(tk.doneAt) : '')
          : asleep(tk, clock()) ? 'Snoozed until ' + goalDate(tk.snooze)
          : tk.due ? ((tk.dateType === 'on' ? 'On ' : 'By ') + goalDate(tk.due))
          : tk.repeat ? 'Repeating' : 'Anytime' });
    });
    add('Tasks', tasks);

    const blocks = [];
    (S.events || []).forEach(ev => {
      if (!hit(ev.title, ev.note, catName(ev.cat))) return;
      blocks.push({ act: 'event:' + ev.id, c: ev.cat, t: ev.title, sub: ev.note || '', meta: aiWhen(ev) });
    });
    add('Blocks and events', blocks);

    const goals = [];
    (S.goals || []).forEach(g => {
      // A step or a milestone counts as finding its goal. You remember the
      // piece far more often than you remember what you called the whole thing.
      const step = (g.steps || []).find(st => hit(st.label));
      const ms = goalMs(g).find(x => hit(x.label));
      if (!hit(g.title, catName(g.cat)) && !step && !ms) return;
      goals.push({ act: 'goal:' + g.id, c: g.cat, t: g.title,
        sub: step ? step.label : ms ? ms.label : '',
        meta: g.by ? 'By ' + goalDate(g.by) : '' });
    });
    add('Goals', goals);

    add(famName(), fam().people.filter(p => hit(p.name) || p.facts.some(x => hit(x.k, x.v))).map(p => {
      const x = p.facts.find(y => hit(y.k, y.v));
      return { act: 'person:' + p.id, c: '', t: p.name, sub: x ? x.k + ': ' + x.v : '', meta: '' };
    }));
    add('Countdowns', cdAll().filter(c => hit(c.title)).map(c => ({ act: 'countdown:' + c.id, c: c.cat, t: c.title,
      sub: '', meta: goalDate(cdNext(c, clock())) })));

    const routines = [];
    routinesAll().forEach(r => {
      if (!hit(r.name, catName(r.cat))) return;
      routines.push({ act: 'routine:' + r.id, c: r.cat, t: r.name,
        meta: r.time ? clockOf(r.time) : 'No time set' });
    });
    add('Routines', routines);

    const habits = [];
    (S.habits || []).forEach(hb => {
      if (!hit(hb.label, catName(hb.cat))) return;
      habits.push({ act: 'habit:' + hb.id, c: hb.cat, t: hb.label,
        meta: hb.target > 1 ? hb.target + ' times a day' : 'Every day' });
    });
    add('Habits', habits);

    const notes = [];
    notesAll().forEach(n => {
      if (n.archived && !searchOld) return;
      const items = (n.items || []).map(i => i.text).join(' ');
      if (!hit(n.title, n.body, items, noteTags(n).join(' '))) return;
      const body = (n.body || items || '').replace(/\s+/g, ' ').trim();
      notes.push({ act: 'note:' + n.id, c: '', t: n.title || 'Untitled note',
        sub: body.slice(0, 90),
        meta: [n.archived ? 'Archived' : '', noteTags(n).join(' · ')].filter(Boolean).join(' · ') });
    });
    add('Notes', notes);

    const parked = [];
    (S.parked || []).forEach((p, i) => {
      if (!hit(p.t)) return;
      parked.push({ act: 'park:' + i, c: '', t: p.t, meta: 'Parked' });
    });
    add('Parked thoughts', parked);

    return groups;
  }

  function searchRowHTML(r){
    return '<button class="sres" data-sgo="' + esc(r.act) + '">' +
      (r.c ? '<span class="cd" style="background:' + catColor(r.c) + '"></span>' : '<span class="cd none"></span>') +
      '<span class="st">' + esc(r.t) + (r.sub ? '<small>' + esc(r.sub) + '</small>' : '') + '</span>' +
      (r.meta ? '<span class="sm">' + esc(r.meta) + '</span>' : '') + '</button>';
  }

  function searchHTML(){
    let h = '<div class="modal-back" data-closesearch></div>';
    h += '<div class="modal find"><div class="modal-h">Find anything</div>';
    h += '<div class="findbar"><input id="gs_q" type="search" placeholder="Search everything…" ' +
      'autocomplete="off" autocapitalize="off" spellcheck="false" value="' + esc(searchQ) + '"></div>';
    const groups = searchResults();
    if (!groups){
      h += '<p class="park-empty">Tasks, blocks, goals, routines, habits, notes and anything parked. ' +
        'Type a word or two.</p>';
    } else {
      const total = groups.reduce((a, g) => a + g.rows.length, 0);
      if (!total){
        h += '<p class="park-empty">Nothing matches &ldquo;' + esc(searchQ.trim()) + '&rdquo;' +
          (searchOld ? '.' : ', at least not among the things still open.') + '</p>';
      }
      groups.forEach(g => {
        h += '<h2 class="sgrp">' + g.label + ' <span class="tcount">' + g.rows.length + '</span></h2>';
        // Six is enough to recognise what you were after. Past that the answer
        // is a better search, not a longer list.
        h += g.rows.slice(0, 6).map(searchRowHTML).join('');
        if (g.rows.length > 6)
          h += '<p class="smore">and ' + (g.rows.length - 6) + ' more. Add another word to narrow it.</p>';
      });
    }
    h += '<label class="fld chk sold"><input id="gs_old" type="checkbox" data-solddone' + (searchOld ? ' checked' : '') + '>' +
      '<span>Include finished and archived things</span></label>';
    h += '<div class="modal-actions"><span style="flex:1"></span><button class="go" data-closesearch>Close</button></div>';
    return h + '</div>';
  }

  // Taking you to the thing. Each kind lands where you can actually act on it:
  // a task opens its editor, a block lands on the next day it happens and is
  // picked out on the grid, a goal opens its page.
  function searchGo(act){
    const kind = act.slice(0, act.indexOf(':'));
    const id = act.slice(act.indexOf(':') + 1);
    searchOpen = false; clearDraft('gs_q');
    if (kind === 'task'){ openTaskEditor(id); return; }
    if (kind === 'event'){
      const ev = findEvent(id);
      const dk = ev && nextOn(ev);
      // A block on the grid is keyed by event and date together, not by the
      // event alone: the same event is a different block on every day it runs.
      if (dk){ dayShift = daysBetween(dayKey(clock()), dk); openDayBlock = ev.id + '@' + dk; }
      view = 'day'; dayMode = 'today'; render(); return;
    }
    if (kind === 'goal'){ view = 'grow'; growMode = 'goals'; openGoal = id; render(); return; }
    if (kind === 'person'){ view = 'family'; famOpenPerson(id); return; }
    if (kind === 'countdown'){ view = 'countdowns'; cdOpen(cdFind(id)); return; }
    if (kind === 'routine'){ view = 'grow'; growMode = 'routines'; render(); return; }
    if (kind === 'habit'){ view = 'grow'; growMode = 'habits'; render(); return; }
    if (kind === 'note'){ noteEdit = findNote(id) || null; imgError = ''; render(); return; }
    if (kind === 'park'){ view = 'day'; dayShift = 0; parkOpen = +id; render(); return; }
    render();
  }

  /* ---------- getting it back ----------
     Athena could hand you a backup and never read one. A file you can download
     and never restore is not a backup, it is a souvenir.

     Two ways back. A file you saved yourself, and a week of daily snapshots
     taken automatically on the first time you open Athena each day, which means
     they hold the state as it was before you touched anything that day. So
     "put it back to how it was yesterday" is a real answer rather than a wish.

     Nothing is replaced without showing you what is in it first, side by side
     with what you have now, and the whole restore goes under one undo. */
  const SNAP_KEY = 'athena:snapped';
  let restoring = null;     // { from, when, data, error }
  let snaps = null;         // the list, once fetched
  let snapBusy = false, snapErr = '';

  // What is in a copy of the planner, in the terms you would recognise.
  function countOf(d){
    const c = (d && d.coach) || {};
    const notes = ((c.notes || {}).work || []).length + ((c.notes || {}).life || []).length;
    // Plural here on purpose. The restore table pairs these rows by index and
    // uses one side's label to name the row, so a label that changed with the
    // count would read "1 routine" above a column saying 7. Anywhere a single
    // count is shown on its own does its own singularising.
    return [
      ['blocks', (d.events || []).length],
      ['tasks', (d.tasks || []).length],
      ['goals', (d.goals || []).length],
      ['habits', (d.habits || []).length],
      ['routines', (d.routines || []).length],
      ['notes', (d.notes || []).length],
      ['commitments', (c.commitments || []).length],
      ['things Athena noticed', notes],
      ['days of history', Object.keys(d.completions || {}).length]
    ];
  }
  // The least a file has to have before Athena will treat it as one of its own.
  const looksLikeAthena = d => !!(d && typeof d === 'object' && !Array.isArray(d) &&
    Array.isArray(d.categories) && (Array.isArray(d.events) || Array.isArray(d.tasks)));

  /* ---- the daily snapshot ----
     Written once a day, on the way in, which is why it holds the morning's
     state rather than whatever happened afterwards. */
  async function snapToday(){
    if (!cloud || !session || !cloudLoaded) return;
    const today = dayKey(clock());
    if (lsGet(SNAP_KEY) === today) return;
    if (!(S.categories || []).length) return;       // never snapshot an empty start
    try {
      const r = await sb.from('snapshots').upsert({
        user_id: session.user.id, taken_on: today, data: JSON.parse(JSON.stringify(S))
      });
      if (r.error) return;                          // no table yet: quietly do nothing
      lsSet(SNAP_KEY, today);
      const cut = clock(); cut.setDate(cut.getDate() - 7);
      await sb.from('snapshots').delete().eq('user_id', session.user.id).lt('taken_on', dayKey(cut));
    } catch(_){}
  }

  async function snapFetchList(){
    if (!cloud || !session){ snapErr = 'Snapshots need an account. A file still works.'; render(); return; }
    snapBusy = true; snapErr = ''; render();
    try {
      const { data, error } = await sb.from('snapshots')
        .select('taken_on, created_at').eq('user_id', session.user.id)
        .order('taken_on', { ascending: false }).limit(10);
      if (error) throw error;
      snaps = data || [];
      if (!snaps.length) snapErr = 'No snapshots yet. The first one is taken next time you open Athena on a new day.';
    } catch(e){
      snaps = [];
      snapErr = 'Could not read your snapshots. If this is the first time, the snapshots table may not have been created yet.';
    }
    snapBusy = false; render();
  }

  async function snapOpen(takenOn){
    snapBusy = true; snapErr = ''; render();
    try {
      const { data, error } = await sb.from('snapshots')
        .select('data').eq('user_id', session.user.id).eq('taken_on', takenOn).maybeSingle();
      if (error || !data) throw error || new Error('gone');
      restoring = { from: 'snapshot', when: takenOn, data: data.data };
    } catch(e){ snapErr = 'Could not open that snapshot.'; }
    snapBusy = false; render();
  }

  /* ---- a file you saved yourself ---- */
  function restoreFromFile(file){
    if (!file) return;
    const rd = new FileReader();
    rd.onload = () => {
      let d = null;
      try { d = JSON.parse(String(rd.result)); } catch(_){ d = null; }
      if (!looksLikeAthena(d)){
        snapErr = 'That does not look like an Athena backup. It should be the file the Download button gives you, ending in .json.';
        render(); return;
      }
      snapErr = '';
      restoring = { from: 'file', when: file.name, data: d };
      render();
    };
    rd.onerror = () => { snapErr = 'Could not read that file.'; render(); };
    rd.readAsText(file);
  }

  /* ---- the bit where you look before you leap ---- */
  function restoreHTML(){
    const r = restoring;
    const now = countOf(S), then = countOf(r.data);
    let h = '<div class="modal-back" data-rsclose></div>';
    h += '<div class="modal sit"><div class="modal-h">Put this back?</div>';
    h += '<p class="ai-intro">' + (r.from === 'file'
      ? 'From the file <b>' + esc(r.when) + '</b>.'
      : 'How things were on the morning of <b>' + esc(goalDate(r.when)) + '</b>.') +
      ' Everything you have now is replaced by this. It goes under one undo, so it is not the end of the world either way.</p>';
    h += '<div class="rstab"><div class="rsrow rshead"><span></span><span>Now</span><span>This copy</span></div>';
    then.forEach((row, i) => {
      const a = now[i] ? now[i][1] : 0, b = row[1];
      h += '<div class="rsrow' + (a !== b ? ' diff' : '') + '"><span>' + esc(row[0]) + '</span>' +
        '<span>' + a + '</span><span>' + b + '</span></div>';
    });
    h += '</div>';
    const gone = then.reduce((acc, row, i) => acc + Math.max(0, (now[i] ? now[i][1] : 0) - row[1]), 0);
    if (gone) h += '<p class="ai-howto">That is ' + gone + ' thing' + (gone !== 1 ? 's' : '') +
      ' you have now which this copy does not. They go.</p>';
    h += '<div class="modal-actions"><button class="ghost" data-rsclose>Leave it alone</button>' +
      '<span style="flex:1"></span><button class="go" data-rsgo>Put it back</button></div>';
    return h + '</div>';
  }

  function applyRestore(){
    if (!restoring) return;
    const d = restoring.data;
    markUndo('Restored from ' + (restoring.from === 'file' ? 'a file' : goalDate(restoring.when)));
    S = Object.assign(blank(), d);
    if (!S.profile) S.profile = blank().profile;
    if (!S.categories || !S.categories.length) S.categories = DEFAULT_CATS.map(c => Object.assign({}, c));
    restoring = null; snaps = null;
    applyTheme();
    announce('Put back. Undo is there if that was wrong.');
    save(); render();
  }

  function diagHTML(){
    const S0 = S || {};
    const notes = S0.notes || [];
    const withPics = notes.filter(n => n && (n.images || []).length);
    const pics = withPics.reduce((t, n) => t + n.images.length, 0);
    const row = (k, v) => '<div class="dgrow"><span>' + esc(k) + '</span><b>' + esc(String(v)) + '</b></div>';
    let h = '<div class="diag">';
    h += row('Version', BUILD);
    h += row('Signed in', (cloud && session) ? ('yes, ' + ((session.user && session.user.email) || 'no address')) : 'NO');
    h += row('Read your account at startup', cloudLoaded ? (loadFailed ? 'NO' : 'yes') : 'NO');
    h += row('Last save to your account', ok ? 'worked' : 'FAILED');
    h += row('A save is waiting', savePending ? 'yes' : 'no');
    h += row('Two devices disagreeing', clash ? 'YES' : 'no');
    h += row('Knows the copy it holds', lastRemoteAt ? 'yes' : 'NO');
    const rk = (S0.coach && S0.coach.rocks) || {};
    const today = dayKey(clock());
    const y = clock(); y.setDate(y.getDate() - 1);
    h += row('Rocks set for today', (rk[today] || []).length + (rk[today] ? '' : ' (none set)'));
    h += row('Rocks set yesterday', (rk[dayKey(y)] || []).length);
    h += row('Days that have rocks on them', Object.keys(rk).length);
    const tasks = S0.tasks || [];
    const reps = tasks.filter(t => t && t.repeat);
    const pinTZ = pinnedTZ();
    h += row('Time zone', appTZ() + (pinTZ ? ' (pinned)' : ' (from this device)'));
    if (pinTZ && pinTZ !== deviceTZ()) h += row('This device says', deviceTZ());
    h += row('Tasks', tasks.length);
    h += row('Tasks set to repeat', reps.length);
    h += row('Notes', notes.length);
    h += row('Old note folders still to sort', (S0.folders || []).length);
    h += row('Notes with a photo on them', withPics.length);
    h += row('Photos recorded in all', pics);
    if (pics) h += row('Most recent photo', withPics[withPics.length - 1].images.slice(-1)[0].path);
    h += row('Last photo going in', imgError || 'nothing to report');
    h += row('Last photo coming back', imgReadError || 'nothing to report');
    h += row('Last trouble reading your account', loadError || 'nothing to report');
    h += '</div>';
    // Spelled out rather than counted: which fields a repeating task carries
    // is the whole question when one will not come back.
    h += '<div class="diag plog">';
    h += '<div class="dgrow"><span>Every task set to repeat</span></div>';
    h += reps.length
      ? reps.map(t => {
          const r = t.repeat || {};
          const parts = [r.freq ? repWord(r) : '?'];
          if ((r.days || []).length) parts.push('days ' + r.days.join(','));
          if (r.monthday) parts.push('on the ' + r.monthday);
          parts.push(t.due ? (t.dateType === 'on' ? 'do on ' : 'due by ') + t.due : 'no date');
          if (t.at) parts.push('at ' + t.at);
          if (t.doneAt) parts.push('ONE-OFF TICK STILL ON IT: ' + t.doneAt);
          if (t.hold) parts.push('held');
          if (t.pin) parts.push('pinned to ' + t.pin.b + ' on ' + t.pin.d);
          return '<div class="dgrow"><b>' + esc(t.title) + '</b><b>' + esc(parts.join(' \u00b7 ')) + '</b></div>';
        }).join('')
      : '<div class="dgrow"><b>None. Every task you have is a one-off.</b></div>';
    h += '</div>';

    h += '<div class="diag plog">';
    h += '<div class="dgrow"><span>What the photos have done</span></div>';
    h += photoLog.length
      ? photoLog.slice().reverse().map(l => '<div class="dgrow"><b>' + esc(l) + '</b></div>').join('')
      : '<div class="dgrow"><b>Nothing recorded yet. Try adding a photo, then look again.</b></div>';
    h += '</div>';
    if (photoLog.length) h += '<div class="dayadd" style="margin-top:10px">' +
      '<button data-plogclear>Clear this log</button></div>';
    h += '<p class="setnote">Nothing here leaves your device. Screenshot it and send it over if ' +
      'something is not behaving.</p>';
    return h;
  }

  function restoreSettingsHTML(){
    // The three sit in a list of their own. A button shrinks to fit its words
    // and a label does not, so left alone they came out three different
    // widths, which looks like a mistake because it is one.
    let h = '<div class="datalist">';
    h += '<button class="ghost" data-tour>Show me around Athena</button>';
    h += '<button class="ghost" data-point>Point out where things are</button>';
    h += '<button class="ghost" data-why="beliefs">What Athena believes</button>';
    h += '<button class="ghost" data-export>Download a backup</button>';
    h += '<button class="ghost" data-diag>' + (diagOpen ? 'Hide the details' : 'Something is wrong, show me the details') + '</button>';
    h += '<label class="ghost filebtn">Restore from a file' +
      '<input id="rs_file" type="file" accept="application/json,.json"></label>';
    h += '<button class="ghost" data-snaplist'+(snapBusy ? ' disabled' : '')+'>'+
      (snapBusy ? 'Looking…' : 'Restore to an earlier day')+'</button>';
    h += '</div>';
    if (diagOpen) h += diagHTML();
    if (snapErr) h += '<p class="setnote">'+esc(snapErr)+'</p>';
    if (snaps && snaps.length){
      h += '<div class="snaplist">' + snaps.map(s =>
        '<button class="snaprow" data-snapopen="'+esc(s.taken_on)+'">'+
        '<span>'+esc(goalDate(s.taken_on))+'</span>'+
        '<em>'+(s.taken_on === dayKey(clock()) ? 'this morning' : 'that morning')+'</em></button>').join('') + '</div>';
    }
    h += '<p class="setnote">A snapshot is taken the first time you open Athena each day, so it holds things as they were before that day started. The last seven are kept. Nothing is replaced without showing you what is in it first.</p>';
    // Underneath the two that can save you, and looking like what it is.
    h += '<div class="datalist" style="margin-top:14px">' +
      '<button class="ghost danger" data-resetopen>Start again from scratch</button></div>';
    return h;
  }

  /* ---------- starting again ----------
     The one button in Athena that throws work away on purpose, so it is built
     to be hard to press by accident and easy to survive pressing.

     It says what will go, counted, before it goes. It offers the backup in
     the same breath rather than expecting you to have thought of it. It needs
     a deliberate acknowledgement, not just a second tap in the same spot.

     And the snapshots are deliberately left alone. They live with the account
     rather than in the data, so a reset does not touch them, which means
     Restore to an earlier day still reaches this morning for the next seven
     days. That is the difference between a reset you can regret and one you
     cannot. */
  let resetting = null;   // { ack: bool } while the confirmation is open

  function resetHTML(){
    // One of something is not "1 routines". Every label here is a plural
    // whose first word carries the s, so dropping it is enough and there is
    // no list of exceptions to keep in step.
    const one = lab => lab.replace(/^(\w+?)s\b/, '$1');
    const rows = countOf(S).filter(r => r[1] > 0)
      .map(r => [r[1] === 1 ? one(r[0]) : r[0], r[1]]);
    let h = '<div class="modal-back" data-resetclose></div>';
    h += '<div class="modal sit"><div class="modal-h">Start again from scratch</div>';
    h += '<p class="setnote">Everything below is deleted, on every device you are signed in on. ' +
      'Then Athena walks you through setup as though it were the first time.</p>';
    if (rows.length){
      h += '<div class="rvgrid">' + rows.map(r =>
        '<div><b>' + r[1] + '</b><span>' + esc(r[0]) + '</span></div>').join('') + '</div>';
    } else {
      h += '<p class="setnote">There is nothing in here yet, so this will not lose you anything.</p>';
    }
    h += '<p class="setnote"><b>What stays:</b> your account, your connected calendars, ' +
      'and your snapshots. Athena takes one each morning and keeps the last seven, so ' +
      '<b>Restore to an earlier day</b> can still bring this morning back for a week. ' +
      'That is your way out if you change your mind after the undo has gone.</p>';
    h += '<div class="datalist"><button class="ghost" data-export>Download a backup first</button></div>';
    h += '<label class="fld chk"><input type="checkbox" data-resetack' + (resetting.ack ? ' checked' : '') + '>' +
      '<span>I know this cannot be undone once the undo has gone</span></label>';
    h += '<div class="modal-actions"><button class="ghost" data-resetclose>Keep everything</button>' +
      '<span style="flex:1"></span>' +
      '<button class="del-go" data-resetgo' + (resetting.ack ? '' : ' disabled') + '>Delete it all</button></div>';
    return h + '</div>';
  }

  function doReset(){
    if (!resetting || !resetting.ack) return;
    // markUndo first, so the undo bar covers this like anything else.
    // It is not the real safety net, the snapshots are, but it catches the
    // moment of immediate regret that a confirmation dialog cannot.
    markUndo('Everything cleared');
    S = blank();
    resetting = null;
    settingsOpen = false;
    clearModalDrafts();
    announce('Athena cleared, starting again');
    // After announce, not before: announce takes the undo bar over to say its
    // piece and resets the clock while it does, so a longer window set any
    // earlier is quietly thrown away. Longer because setup fills the screen
    // and taking in what you have just done takes longer than reading a toast.
    clearTimeout(undoTimer);
    undoTimer = setTimeout(() => { undoState = null; render(); }, 30000);
    // onboarding lets itself in: no events and not onboarded is exactly the
    // state a brand new account is in, and render already watches for it.
    save(); render();
  }

  /* ---------- settings (name + categories) ---------- */
  let settingsOpen = false;
  function settingsHTML(){
    let h = '<div class="modal-back" data-closesettings></div>';
    h += '<div class="modal"><div class="modal-h">Settings</div>';
    h += '<label class="fld"><span>Your name</span><input id="s_name" type="text" placeholder="What should Athena call you?" value="'+esc((S.profile&&S.profile.name)||'')+'" autocomplete="off"></label>';
    const th = themeChoice();
    h += '<div class="fld"><span>Appearance</span><div class="themerow">'+
      [['dark','Dark'],['light','Light'],['system','Match device']].map(t =>
        '<button class="themebtn'+(th===t[0]?' on':'')+'" data-settheme="'+t[0]+'">'+t[1]+'</button>').join('')+
      '</div></div>';
    h += '<div class="modal-h" style="margin-top:8px">Areas</div>';
    h += '<p class="setnote">An area is a part of your life. Everything in Athena carries one: blocks, tasks, habits, goals and routines. '+
      'It is also what does the matching, because a task has no time of its own and turns up in whichever blocks share its area.</p>';
    h += '<div class="catlist">';
    S.categories.forEach(c => {
      h += '<div class="catrow">'+
        '<input type="color" data-catcolor="'+c.id+'" value="'+c.color+'">'+
        '<input type="text" data-catlabel="'+c.id+'" value="'+esc(c.label)+'" autocomplete="off">'+
        (S.categories.length > 1 ? '<button class="del" data-delcat="'+c.id+'" aria-label="Remove">×</button>' : '<span style="width:22px"></span>')+
        '</div><div class="subrow">' + (c.subs || []).map(s => '<span><input type="text" data-sublabel="' + c.id + '|' + s.id + '" value="' + esc(s.label) + '" maxlength="' + SUB_MAX + '" autocomplete="off" aria-label="Sub area of ' + esc(c.label) + '">' +
          '<button class="del" data-subdel="' + c.id + '|' + s.id + '" aria-label="Remove ' + esc(s.label) + '">\u00d7</button></span>').join('') +
        '<button class="linkish" data-addsub="' + c.id + '">+ Sub area</button></div>';
    });
    h += '</div>';
    h += '<button class="go" data-addcat>+ Add area</button> <button class="linkish" data-mnopen>Choose which are in the menu</button>';
    h += '<div class="modal-h" style="margin-top:8px">Your week</div>';
    h += '<label class="fld chk"><input id="s_autofill" type="checkbox" data-autofill'+(autofillOn()?' checked':'')+'>'+
      '<span>Fill blocks with matching tasks</span></label>';
    h += '<p class="setnote">On, a block offers everything of its category. Off, blocks stay empty until you put something in them. '+
      'Either way you can drag a task onto a block or a time on a wide screen.</p>';
    h += '<button class="ghost" data-obrerun>Walk me through setup again</button>';
    h += '<p class="setnote">The same questions as the first time, filled in with what you have now. '+
      'Change the hours, add a category, and Athena shows you exactly what it would move before anything happens.</p>';
    h += dayHoursSettingsHTML();
    h += tzSettingsHTML();
    h += identitySettingsHTML();
    h += valuesSettingsHTML();
    h += calSettingsHTML();
    h += trackSettingsHTML();
    h += nudgeSettingsHTML();
    h += wxSettingsHTML();
    h += voiceSettingsHTML();
    h += '<div class="modal-h" style="margin-top:8px">Account</div>';
    if (cloud && session){
      h += '<div class="acctrow"><span class="acctmail">'+esc(session.user.email || 'Signed in')+'</span>'+
        '<button class="ghost" data-signout>Sign out</button></div>';
    } else {
      // No account means nothing is syncing. Say so where it cannot be missed:
      // a silent local-only mode is indistinguishable from a working app.
      h += '<div class="savewarn">This device is not signed in to an account. '+
        'Everything is saved here only, and nothing is syncing.</div>';
      h += '<div class="errdetail"><b>Why</b><span>'+esc(whyNoAccount())+'</span></div>';
      h += '<button class="ghost" data-forceupdate>Get the latest version</button>';
    }
    h += '<div class="modal-h" style="margin-top:8px">Your data</div>';
    h += restoreSettingsHTML();
    h += '<div class="buildline">Version '+BUILD+'</div>';
    h += '<div class="modal-actions"><span style="flex:1"></span><button class="go" data-closesettings>Done</button></div>';
    h += '</div>';
    return h;
  }

  /* ---------- Ask your AI — bring-your-own-assistant import ----------
     No connection to any AI: Athena hands the user a prompt, they paste the
     assistant's JSON reply back, and we preview then merge it (add-only). */
  let aiOpen = false, aiStep = 'input', aiPreview = null, aiError = '';

  function aiPrompt(){
    const cats = S.categories.map(c => c.label).join(' | ');
    return [
      'Reply with ONLY a JSON object in this exact shape, with no other words:',
      '{',
      '  "events": [ { "title": "", "category": "'+cats+'", "start": "HH:MM", "end": "HH:MM", "repeat": "once|daily|weekdays|weekly|fortnightly|monthly", "weekdays": [0,1,2,3,4,5,6], "date": "YYYY-MM-DD", "note": "" } ],',
      '  "tasks":  [ { "title": "", "category": "'+cats+'", "priority": "high|normal|low", "due": "YYYY-MM-DD", "dateType": "by|on", "minutes": 30, "at": "HH:MM", "repeat": "once|daily|weekly|fortnightly|monthly", "note": "" } ],',
      '  "habits": [ { "label": "", "category": "'+cats+'", "timesPerDay": 1 } ],',
      '  "goals":  [ { "title": "", "targetDate": "YYYY-MM-DD", "category": "'+cats+'", "steps": [ { "label": "", "freq": "daily|weekly|monthly" } ] } ]',
      '}',
      'Events are things with a time. Tasks are things to get done. Give each a category and priority. "due", "repeat" and "minutes" are optional.',
      'dateType says what the date means: "on" if it must happen that day, "by" if it just has to be finished by then. Default to "by".',
      'minutes is a rough estimate of how long the task takes, so it can be fitted into a block.',
      'at is only for a task that must happen at a set time, like an appointment. Leave it out otherwise.',
      'Rules: weekdays are 0=Sun … 6=Sat. Use "date" only when repeat is "once". Omit "start"/"end" for an all-day item. Skip any field you don\'t need. Today is '+dayKey(clock())+'.',
      'Here is what I want: '
    ].join('\n');
  }

  // Also says whether it had to guess. Falling back to the first category is a
  // reasonable default, but doing it silently is how an entire import ends up
  // filed under Work without anyone being told.
  const matchCatInfo = (name) => {
    const n = String(name || '').trim().toLowerCase();
    const c = n ? S.categories.find(x => x.label.toLowerCase() === n || x.id === n) : null;
    return c ? { id: c.id, guessed: false } : { id: (S.categories[0] || {}).id, guessed: true };
  };
  const matchCat = name => matchCatInfo(name).id;

  function aiImportEvent(spec){
    const todayK = dayKey(clock());
    const cat = matchCat(spec.category);
    const allDay = !spec.start;
    const rep = String(spec.repeat || 'weekly');
    const wds = Array.isArray(spec.weekdays) && spec.weekdays.length
      ? spec.weekdays.map(Number).filter(n => n >= 0 && n <= 6) : null;
    let rrule = null, date = null;
    if (rep === 'once') date = spec.date || todayK;
    else if (rep === 'daily') rrule = { freq:'daily', interval:1, from:todayK };
    else if (rep === 'weekdays') rrule = { freq:'weekly', interval:1, weekdays:[1,2,3,4,5], from:weekKey(clock()) };
    else if (rep === 'monthly') rrule = { freq:'monthly', interval:1, monthday:(spec.monthday || (spec.date ? parseDay(spec.date).getDate() : clock().getDate())), from:todayK };
    else rrule = { freq:'weekly', interval:(rep === 'fortnightly' ? 2 : 1), weekdays:(wds || [clock().getDay()]), from:weekKey(clock()) };
    return {
      id:'ev_'+uid8(), title:String(spec.title).slice(0,120), note:String(spec.note || '').slice(0,200),
      cat, allDay, start: allDay ? null : String(spec.start),
      end: allDay ? null : String(spec.end || fmtM(mins(String(spec.start)) + 60)),
      rrule, date, ex:{}, skip:[]
    };
  }

  function aiParse(text){
    let t = String(text || '').trim();
    const a = t.indexOf('{'), b = t.lastIndexOf('}');   // tolerate code fences / stray prose
    if (a !== -1 && b !== -1 && b > a) t = t.slice(a, b + 1);
    return JSON.parse(t);
  }

  function aiWhen(ev){
    const time = ev.allDay ? 'All day' : clockOf(ev.start);
    if (!ev.rrule){ const x = parseDay(ev.date); return x.getDate()+' '+SHORT[x.getMonth()]+' · '+time; }
    const r = ev.rrule;
    if (r.freq === 'daily') return 'Daily · '+time;
    if (r.freq === 'monthly') return 'Monthly · '+time;
    // Read it the way a person would, not as a list of seven day names.
    const wd = (r.weekdays || []).slice().sort();
    const has = d => wd.indexOf(d) !== -1;
    let days;
    if (wd.length === 7) days = 'Every day';
    else if (wd.length === 5 && !has(0) && !has(6)) days = 'Weekdays';
    else if (wd.length === 2 && has(0) && has(6)) days = 'Weekends';
    else days = wd.map(d => SD[d]).join(' & ');
    return (r.interval === 2 ? 'Fortnightly, ' : '') + days + ' · ' + time;
  }

  function aiBuildPreview(rawOverride){
    const raw = rawOverride != null ? rawOverride : ((document.getElementById('ai_paste') || {}).value || '');
    let obj;
    try { obj = aiParse(raw); }
    catch(e){ aiError = "That didn't look like valid JSON. Paste the whole reply, or ask your AI to send JSON only."; render(); return; }
    const events = (Array.isArray(obj.events) ? obj.events : []).filter(e => e && e.title).map(aiImportEvent);
    const tasks = (Array.isArray(obj.tasks) ? obj.tasks : []).filter(x => x && x.title).map(x => {
      const rep = String(x.repeat || 'once');
      const out = {
        id:'tk_'+uid8(), title:String(x.title).slice(0,140), note:String(x.note || '').slice(0,200),
        cat: matchCatInfo(x.category).id,
        catGuessed: matchCatInfo(x.category).guessed,     // for the preview only, never saved
        priority: (['high','normal','low'].indexOf(x.priority) >= 0 ? x.priority : 'normal'),
        due: (typeof x.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.due)) ? x.due : null,
        dateType: (x.dateType === 'on' ? 'on' : 'by'),
        mins: (typeof x.minutes === 'number' && x.minutes > 0) ? Math.min(600, Math.round(x.minutes)) : null,
        repeat: repeatFrom(rep, specDays(x), specMonthday(x),
          (typeof x.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.due)) ? x.due : ''),
        at: null, createdAt: new Date().toISOString(), doneAt: null
      };
      out.at = normaliseAt(typeof x.at === 'string' ? x.at : '', out);
      return out;
    });
    const habits = (Array.isArray(obj.habits) ? obj.habits : []).filter(h => h && h.label).map(h => ({
      id:'hb_'+uid8(), label:String(h.label).slice(0,80), cat:matchCat(h.category),
      target: Math.max(1, Math.min(6, parseInt(h.timesPerDay, 10) || 1))
    }));
    const goals = (Array.isArray(obj.goals) ? obj.goals : []).filter(g => g && g.title).map(g => ({
      id:'g_'+uid8(), title:String(g.title).slice(0,120), by:(g.targetDate || ''), cat:matchCat(g.category),
      steps:(Array.isArray(g.steps) ? g.steps : []).filter(s => s && s.label).map(s => ({
        id:'st_'+uid8(), label:String(s.label).slice(0,120),
        freq:(['daily','weekly','monthly'].indexOf(s.freq) >= 0 ? s.freq : 'weekly')
      }))
    }));
    if (!events.length && !tasks.length && !habits.length && !goals.length){
      aiError = "I couldn't find any events, tasks, habits or goals in that reply. Check it and try again."; render(); return;
    }
    aiPreview = { events, tasks, habits, goals }; aiError = ''; aiStep = 'preview'; render();
  }

  // mode: 'place' fills blocks by length, 'list' holds the tasks back until
  // they are placed, '' is for an import with nothing to place.
  /* Already on the list, open, and not the one being edited. Case and
     surrounding space ignored, because "Claim licence rebates" and "Claim
     Licence rebates" are not two jobs. */
  const sameTitle = s => String(s || '').trim().toLowerCase();
  function alreadyOpen(title){
    const t = sameTitle(title);
    if (!t) return null;
    return (S.tasks || []).find(x => !x.doneAt && sameTitle(x.title) === t) || null;
  }

  /* Which of the proposed tasks Athena already has. Worked out when the
     preview is drawn and again when it is applied, rather than remembered,
     because a task can be ticked off or added between the two. */
  function previewDupes(){
    const out = [];
    ((aiPreview && aiPreview.tasks) || []).forEach((tk, i) => {
      const hit = alreadyOpen(tk.title);
      if (hit) out.push({ i: i, tk: tk, had: hit });
    });
    return out;
  }
  // Set only by pressing the link, and cleared with the preview.
  let aiDupesToo = false;

  function aiApply(mode){
    if (!aiPreview) return;
    markUndo('Added from your assistant');        // snapshot first, so undo takes back the lot
    S.tasks = S.tasks || [];
    // Checked here and not only in the preview: this is the line every add
    // goes through, so this is the line that has to hold.
    const skip = aiDupesToo ? [] : previewDupes().map(d => d.i);
    const tasks = (aiPreview.tasks || [])
      .filter((tk, i) => skip.indexOf(i) < 0)
      .map(tk => { const c = Object.assign({}, tk); delete c.catGuessed; return c; });
    S.events.push.apply(S.events, aiPreview.events);
    S.tasks.push.apply(S.tasks, tasks);
    S.habits.push.apply(S.habits, aiPreview.habits);
    S.goals.push.apply(S.goals, aiPreview.goals);
    const pile = tasks.filter(placeable);
    if (mode === 'place' && pile.length) announce(placedSummary(placeByCapacity(pile, clock())));
    else if (mode === 'list' && pile.length){
      pile.forEach(tk => { tk.hold = true; });
      announce(pile.length + ' task' + (pile.length !== 1 ? 's' : '') + ' added to your list, waiting to be placed');
    } else announce('Added from your assistant');
    if (skip.length) announce(skip.length === 1
      ? 'One was already on your list, so it was left alone'
      : skip.length + ' were already on your list, so they were left alone');
    aiOpen = false; aiPreview = null; aiStep = 'input'; aiError = ''; aiDupesToo = false;
    clearDraft('ai_paste');
    view = 'day';
    save(); render();
  }

  function dupeWas(tk){
    const bits = ['already on your list'];
    if (tk.due) bits.push((tk.dateType === 'on' ? 'on ' : 'by ') + goalDate(tk.due));
    if (tk.at) bits.push('at ' + clockOf(tk.at));
    if (tk.doneAt) bits.push('done');
    return bits.join(' \u00b7 ');
  }

  function aiPreviewHTML(){
    const p = aiPreview;
    const grp = (label, rows) => rows.length ? '<div class="ai-group"><div class="ai-glabel">'+label+'</div>'+rows.join('')+'</div>' : '';
    const niceBy = k => { const x = parseDay(k); return x.getDate()+' '+SHORT[x.getMonth()]; };
    let h = '';
    h += grp(p.events.length+' event'+(p.events.length !== 1 ? 's' : ''), p.events.map(e =>
      '<div class="ai-row"><span class="cd" style="background:'+catColor(e.cat)+'"></span>'+
      '<span class="pt">'+esc(e.title)+(e.note ? '<small>'+esc(e.note)+'</small>' : '')+'</span>'+
      '<span class="when">'+esc(aiWhen(e))+'</span></div>'));
    // Tasks get a category you can change before anything lands, because the
    // category decides which blocks a task goes into, and a wrong one sends it
    // somewhere it does not belong. Anything Athena had to guess is marked.
    const dupes = previewDupes();
    if (dupes.length && !aiDupesToo){
      h += '<div class="ai-group ai-dupes"><div class="ai-glabel">' +
        (dupes.length === 1 ? 'One is already on your list' :
          dupes.length + ' are already on your list') + '</div>';
      h += dupes.map(d => '<div class="ai-row"><span class="cd" style="background:' +
        catColor(d.had.cat) + '"></span><span class="pt">' + esc(d.tk.title) +
        '<small>' + esc(dupeWas(d.had)) + '</small></span></div>').join('');
      h += '<p class="ai-guess">' + (dupes.length === 1 ? 'It will not be' : 'They will not be') +
        ' added again. ' +
        '<button class="linkish" data-aidupes>Add ' + (dupes.length === 1 ? 'it' : 'them') +
        ' anyway</button></p></div>';
    }
    const tks = (p.tasks || []).filter((tk, i) =>
      aiDupesToo || dupes.every(d => d.i !== i));
    if (tks.length){
      const opts = sel => S.categories.map(c =>
        '<option value="'+c.id+'"'+(c.id === sel ? ' selected' : '')+'>'+esc(c.label)+'</option>').join('');
      const guessed = tks.filter(x => x.catGuessed).length;
      const total = totalMins(tks);
      let g = '<div class="ai-group"><div class="ai-glabel"><span>'+tks.length+' task'+(tks.length !== 1 ? 's' : '')+
        (total ? ' · '+dur(total) : '')+'</span>'+
        (tks.length > 1 ? '<label class="ai-setall">All to <select data-aicatall><option value="">choose</option>'+opts('')+'</select></label>' : '')+
        '</div>';
      if (guessed)
        g += '<p class="ai-guess">'+(guessed === tks.length
          ? 'None of these came back with a category you use, so Athena guessed.'
          : guessed+' of these came back without a category you use, so Athena guessed. They are marked.')+
          ' Worth a check before they land.</p>';
      g += tks.map((x, i) => '<div class="ai-row ai-trow'+(x.catGuessed ? ' guessed' : '')+'">'+
        '<span class="cd" style="background:'+catColor(x.cat)+'"></span>'+
        '<span class="pt">'+esc(x.title)+
          '<small>'+esc((x.due ? (x.dateType === 'on' ? 'on ' : 'by ')+niceBy(x.due) : (x.repeat ? repeatLabel(x.repeat) : 'anytime')) +
          (x.mins ? ' · '+dur(x.mins) : ' · no estimate')+(x.priority === 'high' ? ' · high priority' : ''))+'</small></span>'+
        '<select class="ai-cat" data-aicat="'+i+'" aria-label="Category for '+esc(x.title)+'">'+opts(x.cat)+'</select></div>').join('');
      h += g + '</div>';
    }
    h += grp(p.habits.length+' habit'+(p.habits.length !== 1 ? 's' : ''), p.habits.map(x =>
      '<div class="ai-row"><span class="cd" style="background:'+catColor(x.cat)+'"></span>'+
      '<span class="pt">'+esc(x.label)+'</span><span class="when">'+(x.target > 1 ? x.target+'× daily' : 'daily')+'</span></div>'));
    h += grp(p.goals.length+' goal'+(p.goals.length !== 1 ? 's' : ''), p.goals.map(g =>
      '<div class="ai-row"><span class="cd" style="background:'+catColor(g.cat)+'"></span>'+
      '<span class="pt">'+esc(g.title)+(g.steps.length ? '<small>'+g.steps.length+' step'+(g.steps.length !== 1 ? 's' : '')+'</small>' : '')+'</span>'+
      '<span class="when">'+(g.by ? 'by '+niceBy(g.by) : 'no date')+'</span></div>'));
    return h;
  }

  // Athena's own assistant: send the request to /api/ai and go straight to the
  // preview. Falls back to the manual flow if it is unavailable.
  let aiBusy = false, aiManual = false;
  async function aiAskAthena(){
    const ask = (((document.getElementById('ai_ask') || {}).value) || '').trim();
    if (!ask){ const i = document.getElementById('ai_ask'); if (i) i.focus(); return; }
    if (!cloud || !session){ aiError = 'Sign in first to use the built-in assistant.'; render(); return; }
    aiBusy = true; aiError = ''; render();
    try {
      const { data } = await sb.auth.getSession();
      const token = data && data.session ? data.session.access_token : '';
      const r = await fetch(api('ai'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          ask: ask,
          categories: S.categories.map(c => c.label).join(', '),
          today: dayKey(clock())
        })
      });
      let j = {};
      try { j = await r.json(); } catch(_){}
      aiBusy = false;
      if (!r.ok){
        aiError = (j && j.error) || 'That did not work. Try again, or use your own assistant below.';
        render(); return;
      }
      aiBuildPreview(j.text);
    } catch(e){
      aiBusy = false;
      aiError = 'Could not reach the assistant. Check your connection, or use your own assistant below.';
      render();
    }
  }

  // Open the user's assistant with the whole prompt (schema plus their request)
  // already filled in, so they never have to copy anything on the way out.
  function aiLaunch(which){
    const ask = ((document.getElementById('ai_ask') || {}).value || '').trim();
    const full = aiPrompt() + ask;
    const enc = encodeURIComponent(full);
    const url = which === 'claude'
      ? 'https://claude.ai/new?q=' + enc
      : 'https://chatgpt.com/?q=' + enc;
    if (S.profile){ S.profile.preferredAI = which; save(); }   // remember for next time
    try { window.open(url, '_blank', 'noopener'); }
    catch(_){ aiError = 'Could not open your assistant. Copy the prompt instead.'; render(); }
  }
  // Read the reply straight off the clipboard and go straight to the preview.
  async function aiPasteClip(){
    try {
      const txt = await navigator.clipboard.readText();
      if (!txt || !txt.trim()){ aiError = 'The clipboard looks empty. Copy your assistant\'s reply first.'; render(); return; }
      const ta = document.getElementById('ai_paste');
      if (ta) ta.value = txt;
      drafts['ai_paste'] = txt;
      aiBuildPreview();
    } catch(e){
      aiError = 'This browser wouldn\'t let me read the clipboard. Paste into the box instead.';
      render();
    }
  }

  function aiHTML(){
    let h = '<div class="modal-back" data-aiclose></div><div class="modal"><div class="modal-h">Ask your AI</div>';
    if (aiStep === 'preview' && aiPreview){
      h += '<p class="ai-intro">Here\'s what your assistant suggests. Nothing is added until you tap the button.</p>';
      h += aiPreviewHTML();
      // With tasks to place, the choice matters, so it is asked rather than
      // assumed: fill the blocks by length, or keep them out until placed.
      const pile = (aiPreview.tasks || []).filter(placeable);
      if (pile.length)
        h += '<p class="ai-howto"><b>Place them for me</b> puts each task in the earliest block of its category with room for it, '+
          'most urgent first, and moves on to the next block when one is full. <b>Add to my list</b> keeps them out of your blocks '+
          'until you place them yourself.</p>';
      h += '<div class="modal-actions"><button class="ghost" data-aiback>Back</button><span style="flex:1"></span>'+
        (pile.length
          ? '<button class="ghost" data-aiapply="list">Add to my list</button><button class="go" data-aiapply="place">Place them for me</button>'
          : '<button class="go" data-aiapply="">Add to my week</button>')+'</div>';
    } else {
      h += '<p class="ai-intro">Say it in plain words. Athena sorts it into events, tasks, habits and goals for you to approve.</p>';
      h += '<label class="fld"><span>What should Athena add?</span>'+
        '<textarea id="ai_ask" rows="3" placeholder="e.g. chase the invoice, book the dentist, and a weekly SEO check on Fridays"></textarea></label>';
      h += '<button class="go ai-primary" data-aiask'+(aiBusy ? ' disabled' : '')+'>'+
        (aiBusy ? 'Thinking…' : 'Ask Athena')+'</button>';
      if (aiError) h += '<p class="ai-error">'+esc(aiError)+'</p>';

      h += '<button class="linkish ai-alt" data-aimanual>'+
        (aiManual ? 'Hide the manual way' : 'Or use your own assistant')+'</button>';
      if (aiManual){
        const pref = (S.profile && S.profile.preferredAI) || 'chatgpt';
        const launch = [['chatgpt','ChatGPT'], ['claude','Claude']];
        launch.sort((a,b) => (a[0] === pref ? -1 : 0) - (b[0] === pref ? -1 : 0));
        h += '<div class="ai-manual">';
        h += '<div class="ai-launch">' + launch.map((l,i) =>
          '<button class="'+(i===0?'go':'ghost')+'" data-ailaunch="'+l[0]+'">Open in '+l[1]+'</button>').join('') + '</div>';
        h += '<button class="linkish ai-alt" data-aicopy>Using something else? Copy the prompt</button>';
        h += '<label class="fld"><span>Then paste the reply back</span>'+
          '<textarea id="ai_paste" rows="4" placeholder="Paste what your assistant gave you…"></textarea></label>';
        h += '<button class="ghost ai-clip" data-aipasteclip>Paste from clipboard and preview</button>';
        h += '<div class="modal-actions" style="margin-top:10px"><span style="flex:1"></span><button class="go" data-aipreview>Preview</button></div>';
        h += '</div>';
      }
      h += '<div class="modal-actions"><button class="ghost" data-aiclose>Cancel</button><span style="flex:1"></span></div>';
    }
    h += '</div>';
    return h;
  }

  /* ==========================================================================
     Events / interaction
     ========================================================================== */

  // ----- desktop drag in the expanded grid: resize + vertical (time) move -----
  // GSPAN used to be a copy of SPAN taken once at load. The window moves now,
  // so it has to be read when the drag happens, not when the file did.
  const GH = 680, GORDER = [1,2,3,4,5,6,0];
  /* ---- moving and resizing on the day grid ----
     The week grid has had this all along; the day grid was read-only for shape,
     which made it the odd one out. Same idea, simpler geometry: one column, so
     only the time changes, never the day.

     A repeating block is changed for this day only, exactly as the week does
     it. Nudging Tuesday's focus block later should not move every Tuesday for
     the rest of the year. */
  let ddrag = null;
  const snap15 = m => Math.round(m / 15) * 15;

  shell.addEventListener('pointerdown', e => {
    if (view !== 'day' || weekShown() || editing || aiOpen || noteEdit || taskEdit || ob) return;
    const el = e.target.closest && e.target.closest('.dblk');
    if (!el || e.target.closest('.dtick')) return;      // ticking is not dragging
    // A finger on a block is usually a finger scrolling the day. On a touch
    // screen a block only moves once it has been tapped and outlined; every
    // other block lets the page scroll. A mouse cannot be mistaken for a
    // scroll, so it moves any block straight away.
    if (e.pointerType === 'touch' && !el.classList.contains('picked')) return;
    const col = shell.querySelector('.dcol'); if (!col) return;
    const vd = viewDate();
    const b = blocksForDate(vd).find(x => String(x.uid || x.id) === el.dataset.blockid);
    if (!b || b.step) return;                           // a goal step is not yours to move here
    e.preventDefault();
    ddrag = {
      el: el, b: b, dk: dayKey(vd), y0: e.clientY,
      s: mins(b.s), e: mins(b.e), h: col.getBoundingClientRect().height,
      resize: !!(e.target.classList && e.target.classList.contains('drz')),
      moved: false
    };
    ddrag.newS = ddrag.s; ddrag.newE = ddrag.e;
    // The pointer is only captured once this turns out to be a move. Capturing
    // it on the press re-aims the click at the block's outer box, where nothing
    // listens, and that is how clicking a block quietly stopped opening it.
    ddrag.pid = e.pointerId;
  });

  shell.addEventListener('pointermove', e => {
    if (!ddrag) return;
    const dy = e.clientY - ddrag.y0;
    if (!ddrag.moved && Math.abs(dy) < 4) return;
    if (!ddrag.moved){ try { ddrag.el.setPointerCapture(ddrag.pid); } catch(_){} }
    ddrag.moved = true;
    const dm = snap15(dy / ddrag.h * SPAN);
    if (ddrag.resize){
      ddrag.newE = Math.min(DE, Math.max(ddrag.s + 15, ddrag.e + dm));
    } else {
      const len = ddrag.e - ddrag.s;
      ddrag.newS = Math.min(DE - len, Math.max(DS, ddrag.s + dm));
      ddrag.newE = ddrag.newS + len;
    }
    const px = m => (m - DS) / SPAN * ddrag.h;
    ddrag.el.style.top = px(ddrag.newS) + 'px';
    ddrag.el.style.height = Math.max(22, px(ddrag.newE) - px(ddrag.newS) - 2) + 'px';
    ddrag.el.classList.add('dragging');
  });

  shell.addEventListener('pointerup', () => {
    if (!ddrag) return;
    const d = ddrag; ddrag = null;
    if (!d.moved) return;
    const s = fmtM(d.newS), en = fmtM(d.newE);
    const b = d.b;
    if (b.task){
      // An appointment is a task with a time, so moving it is setting that time.
      const tk = findTask(b.task.id);
      if (tk){ tk.at = s; tk.mins = Math.max(5, d.newE - d.newS); }
    } else if (b.routine){
      const r = routinesAll().find(x => x.id === b.routine.id);
      if (r) r.time = s;
    } else {
      const ev = findEvent(b.id);
      // This day only, like the week grid. A nudge is not a decision about
      // every other Tuesday.
      if (ev){ ev.ex = ev.ex || {}; ev.ex[d.dk] = Object.assign({}, ev.ex[d.dk], { start: s, end: en }); }
    }
    swallowNextClick(); save(); render();
  });
  // If the browser takes the gesture back (a scroll after all), put the block
  // back where it was rather than leave it stranded half way.
  shell.addEventListener('pointercancel', () => { if (ddrag){ ddrag = null; render(); } });

  let drag = null;
  /* Set by a gesture whose trailing click should not count, and read once by
     the click handler. A timestamp rather than a flag, because the click it
     is waiting for does not always arrive: see the note above pointerup. */
  let noClickAt = 0;
  const swallowNextClick = () => { noClickAt = Date.now(); };
  const clickWasOurs = () => {
    if (!noClickAt) return false;
    const mine = Date.now() - noClickAt < 400;
    noClickAt = 0;
    return mine;
  };
  // A fresh gesture means the previous one's click is never coming. Capture,
  // so it runs before the drag handlers below rather than after them.
  shell.addEventListener('pointerdown', () => { noClickAt = 0; }, true);
  shell.addEventListener('pointerdown', e => {
    // weekShown(), not view === 'week'. The week lives inside the Day tab now,
    // and this check quietly stopped matching when that changed, which killed
    // dragging in the week grid with nothing to say so.
    if (!weekShown() || !expanded || editing || aiOpen) return;
    // On a touch screen the week is for looking and scrolling. Blocks here are
    // small enough that a scroll would move one nearly every time, and tapping
    // one opens it, where its time can be changed properly.
    if (e.pointerType === 'touch') return;
    const cb = e.target.closest('.cb'); if (!cb) return;
    if (cb.classList.contains('cbstep')) return; // goal-step blocks aren't draggable
    const cols = shell.querySelector('.calcols'); if (!cols) return;
    e.preventDefault();
    drag = {
      el: cb, uid: cb.dataset.uid, dk: cb.dataset.dk,
      s: +cb.dataset.sm, e: +cb.dataset.em, pos: +cb.dataset.pos,
      x: e.clientX, y: e.clientY,
      cols: (cols.dataset.dates || '').split(',').filter(Boolean),
      colW: (() => { const list = (cols.dataset.dates||'').split(',').filter(Boolean);
        const count = list.length || 7;
        return (cols.clientWidth - 6 * (count - 1)) / count + 6; })(),
      resize: e.target.classList.contains('rz'), moved: false
    };
    drag.newS = drag.s; drag.newE = drag.e; drag.newPos = drag.pos;
    cb.setPointerCapture(e.pointerId);
  });
  shell.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
    if (!drag.moved){ drag.moved = true; drag.el.classList.add('dragging'); }
    const pxMin = GH / SPAN;
    const dm = Math.round((dy / pxMin) / 15) * 15;
    if (drag.resize){
      drag.newE = Math.min(DS + SPAN, Math.max(drag.s + 15, drag.e + dm));
      drag.el.style.height = Math.max(20, (drag.newE - drag.s) * pxMin - 2) + 'px';
    } else {
      const len = drag.e - drag.s;
      const last = Math.max(0, (drag.cols.length || 7) - 1);
      drag.newPos = Math.max(0, Math.min(last, drag.pos + Math.round(dx / drag.colW)));
      drag.newS = Math.max(DS, Math.min(DS + SPAN - len, drag.s + dm));
      drag.newE = drag.newS + len;
      drag.el.style.transform = 'translate(' + ((drag.newPos - drag.pos) * drag.colW) + 'px,' +
        ((drag.newS - drag.s) * pxMin) + 'px)';
    }
  });
  shell.addEventListener('pointerup', () => {
    if (!drag) return;
    if (drag.moved){
      const ev = findEvent(drag.uid);
      if (ev){
        const s = fmtM(drag.newS), en = fmtM(drag.newE);
        if (drag.resize || drag.newPos === drag.pos){
          // same day — just override this occurrence's time
          ev.ex = ev.ex || {}; ev.ex[drag.dk] = Object.assign({}, ev.ex[drag.dk], { start:s, end:en });
        } else {
          // moved to another day
          const newDk = drag.cols[drag.newPos];
          if (!newDk){ swallowNextClick(); drag = null; render(); return; }
          if (!ev.rrule){
            ev.date = newDk; ev.start = s; ev.end = en;
            if (ev.ex) delete ev.ex[drag.dk];
          } else {
            // detach just this occurrence: skip it in the series, drop a one-off on the new day
            ev.skip = ev.skip || []; if (ev.skip.indexOf(drag.dk) === -1) ev.skip.push(drag.dk);
            S.events.push({ id:'ev_'+uid8(), title:ev.title, note:ev.note, cat:ev.cat,
              allDay:false, start:s, end:en, rrule:null, date:newDk, ex:{}, skip:[] });
          }
        }
      }
      swallowNextClick(); save(); drag = null; render(); return;
    }
    drag = null;
  });

  hwListen();
  tugListen();
  afListen();

  // Swipe left/right on the Day view to step through days (phones).
  let swX = null, swY = null;
  app.addEventListener('touchstart', e => {
    const swipeable = (view === 'day' && inPane('grid'));
    // Not from a picked block either: that finger is moving the block, and a
    // sideways wobble while doing it should not flip to another day.
    if (!swipeable || editing || settingsOpen || aiOpen || ob || taskEdit || searchOpen || tomorrowOpen || askChanges || e.touches.length !== 1 ||
        (e.target.closest && e.target.closest('.dblk.picked'))){ swX = null; return; }
    swX = e.touches[0].clientX; swY = e.touches[0].clientY;
  }, { passive: true });
  app.addEventListener('touchend', e => {
    if (tugging && tugging.on) swX = null;      // that one was the menu
    if (swX == null) return;
    const tp = e.changedTouches && e.changedTouches[0];
    const x = swX, y = swY; swX = null;
    if (!tp) return;
    const dx = tp.clientX - x, dy = tp.clientY - y;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 45){
      const step = weekShown() ? (phoneGrid() ? 3 : 7) : 1;
      dayShift += (dx < 0 ? step : -step);   // swipe left = forwards
      swallowNextClick();              // the click this gesture would fire is not hers
      render();
    }
  }, { passive: true });

  shell.addEventListener('click', e => {
    if (clickWasOurs()){ e.preventDefault(); return; }
    // Whatever was chosen in the menu, choosing it puts the menu away.
    if (moreOpen && e.target.closest('#ath-house button')){ moreOpen = false; houseSlide(0); }
    const now = clock(), today = dayKey(now);
    const t = el => e.target.closest(el);
    let m;

    // auth
    if (t('[data-sendcode]')){ sendCode(); return; }
    if (t('[data-verifycode]')){ verifyCode(); return; }
    if (t('[data-authback]')){ authStep = 'email'; authMsg = ''; renderAuth(); return; }
    if (t('[data-signout]')){ if (sb) sb.auth.signOut().catch(()=>{}); settingsOpen = false; return; }
    if (t('[data-diag]')){ diagOpen = !diagOpen; render(); return; }
    if (t('[data-plogclear]')){
      photoLog = [];
      try { lsSet(PLOG_KEY, '[]'); } catch(_){}
      render(); return;
    }
    if (t('[data-export]')){ exportBackup(); return; }
    if (t('[data-snaplist]')){ snapFetchList(); return; }
    if ((m = t('[data-snapopen]'))){ snapOpen(m.dataset.snapopen); return; }
    if (t('[data-rsclose]')){ restoring = null; render(); return; }
    if (t('[data-rsgo]')){ applyRestore(); return; }
    if (t('[data-tzdevice]')){ tzSet(''); return; }
    if (t('[data-forceupdate]')){ forceUpdate(); return; }

    // onboarding
    // OB_ORDER holds the sequence. A first run ends on the explainer (step 4)
    // and builds. A rerun skips the beliefs and the explainer, having read both,
    // and ends on the review (step 5).
    if (t('[data-obrerun]')){ obStartRerun(); return; }
    if (t('[data-obnext]')){
      obSync();
      if (ob.rerun && ob.step === 3){ obReview(); return; }
      ob.step = obStepBy(ob.step, 1); render(); return;
    }
    if (t('[data-obback]')){ obSync(); ob.step = ob.step === 5 ? 3 : obStepBy(ob.step, -1); render(); return; }
    if ((m = t('[data-obcat]'))){
      obSync(); const id = m.dataset.obcat; const i = ob.cats.indexOf(id);
      if (i === -1){ ob.cats.push(id); if (!ob.plan[id]) ob.plan[id] = obPlanDefault(id); }
      else ob.cats.splice(i, 1);
      render(); return;
    }
    if (t('[data-obaddcat]')){ obAddCustom(); return; }
    if ((m = t('[data-obtoggle]'))){ const i = m.dataset.obtoggle; ob.skip[i] = !ob.skip[i]; render(); return; }
    if (t('[data-obapply]')){ obApply(); return; }
    if (t('[data-obdone]')){
      // Nothing to move, but the hours may still have been changed on the way
      // here. Only take an undo point if there is something to undo.
      const p = S.profile || {};
      if (ob.start !== p.dayStart || ob.end !== p.dayEnd) markUndo('Your hours changed');
      obCommitWindow(); ob = null; save(); render(); return;
    }
    if (t('[data-obcancel]')){ ob = null; render(); return; }
    if (t('[data-obfinish]')){ obFinish(); return; }
    if (t('[data-obskip]')){ obSkip(); return; }

    // ask your AI
    if (t('[data-goalai]')){ goalAIOpen(); return; }
    if (t('[data-gaiclose]')){ goalAI = null; clearDraft('gai_seed'); render(); return; }
    if (t('[data-gaiask]')){ goalAIQuestions(); return; }
    if (t('[data-gaiplan]')){ goalAIPlan(); return; }
    if (t('[data-gaimore]')){ goalAIMore(); return; }
    if (t('[data-gaiback]')){ if (goalAI){ goalAI.step = 'questions'; goalAI.error = ''; } render(); return; }
    if (t('[data-gaiapply]')){ goalAIApply(); return; }
    if (t('[data-aidupes]')){ aiDupesToo = true; render(); return; }
    if (t('[data-aiopen]')){ aiOpen = true; aiStep = 'input'; aiPreview = null; aiError = ''; clearDraft('ai_paste'); clearDraft('ai_ask'); render(); return; }
    if (t('[data-aiclose]')){ aiOpen = false; aiPreview = null; aiStep = 'input'; aiError = ''; clearDraft('ai_paste'); clearDraft('ai_ask'); render(); return; }
    if (t('[data-aiask]')){ aiAskAthena(); return; }
    if (t('[data-aimanual]')){ aiManual = !aiManual; aiError = ''; render(); return; }
    if ((m = t('[data-ailaunch]'))){ aiLaunch(m.dataset.ailaunch); return; }
    if (t('[data-aipasteclip]')){ aiPasteClip(); return; }
    if (t('[data-aipreview]')){ aiBuildPreview(); return; }
    if (t('[data-aiback]')){ aiStep = 'input'; aiError = ''; render(); return; }
    if (t('[data-aicat], [data-aicatall]')) return;     // selects: handled on change
    if ((m = t('[data-aiapply]'))){ aiApply(m.dataset.aiapply || ''); return; }
    if ((m = t('[data-spread]'))){
      const vd = viewDate();
      const b = blocksForDate(vd).find(x => String(x.uid || x.id) === m.dataset.spread);
      if (!b) return;
      // What this block is offering right now, minus anything already put here
      // by hand, which stays exactly where it was put.
      const homes = upcomingHomes(vd);
      const pool = tasksForBlock(b, vd).filter(tk =>
        !pinnedTo(tk, b, vd) && placeable(tk) && taskIsSoon(tk, vd, homes));
      markUndo('Spreading');
      announce(placedSummary(placeByCapacity(pool, vd)));
      save(); render(); return;
    }
    if (t('[data-placeheld]')){
      const pool = (S.tasks || []).filter(tk => tk.hold && placeable(tk) && !asleep(tk, now));
      markUndo('Placing');
      announce(placedSummary(placeByCapacity(pool, clock())));
      save(); render(); return;
    }
    if ((m = t('[data-aicopy]'))){
      const txt = aiPrompt();
      const done = () => { m.textContent = 'Copied ✓'; setTimeout(() => { if (m) m.textContent = 'Copy prompt'; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, done); else done();
      return;
    }

    // editor / settings dismissal
    if (t('[data-closeeditor]')){ editing = null; clearModalDrafts(); render(); return; }
    if (t('[data-saveevent]')){ commitEvent(); return; }
    if (t('[data-clashtake]')){
      // Their copy wins. Pull and take it, without ever leaving this device
      // without a guard: forgetting the stamp to make the pull fire would
      // also let an unprotected write through in the gap before it lands.
      clash = false; render();
      syncFromCloud(true);
      return;
    }
    if (t('[data-clashkeep]')){
      // This screen wins, and now it is a decision rather than an accident.
      save(true);
      return;
    }
    if (t('[data-retryload]')){ load().then(() => { applyTheme(); render(); }); return; }
    if (t('[data-worklocal]')){ workLocal = true; applyTheme(); render(); return; }
    if (t('[data-undo]')){ doUndo(); return; }

    // tasks
    if (t('[data-closetask]')){
      // Cancelling a task that came from a thought throws away the task, not
      // the thought. It is still sitting in the park where it was.
      if (taskEdit && taskEdit.fromPark != null){
        S.tasks = (S.tasks || []).filter(x => x.id !== taskEdit.id);
        save();
      }
      taskEdit = null; clearModalDrafts(); render(); return;
    }
    if (t('[data-savetask]')){ commitTask(); return; }
    if ((m = t('[data-napwake]'))){
      const tk = findTask(m.dataset.napwake);
      if (taskEdit){ commitTask(); if (taskEdit) return; }
      if (tk){ markUndo('Awake again'); napWake(tk); save(); }
      napFor = null; render(); return;
    }
    if ((m = t('[data-nap]'))){ napOpen(m.dataset.nap); return; }
    if ((m = t('[data-napto]'))){ napSet(m.dataset.napto); return; }
    if (t('[data-napgo]')){ napSet((document.getElementById('nap_date') || {}).value); return; }
    if (t('[data-napclose]')){ napFor = null; napErr = ''; clearDraft('nap_date'); clearDraft('nap_move'); render(); return; }
    if (t('[data-togglenaps]')){ showNaps = !showNaps; render(); return; }
    if ((m = t('[data-taskedit]'))){ openTaskEditor(m.dataset.taskedit); return; }
    if ((m = t('[data-tasktoggle]'))){
      const [id, dk2] = m.dataset.tasktoggle.split('|');
      const tk = findTask(id);
      if (tk){
        const ref = dk2 ? parseDay(dk2) : now;
        toggleTask(tk, ref);
        if (taskDone(tk, ref)) markJustDone(id, 'task');
        else tingPlay('undo');
      }
      save(); render(); return;
    }
    if ((m = t('[data-deltask]'))){
      markUndo('Task deleted');
      // The photograph goes with it. Undo puts the task back and not the
      // photo, which is the right way round: a task is yours to get back, a
      // picture of a bill is not worth keeping against the chance.
      const going = findTask(m.dataset.deltask);
      if (going && going.img && cloud && session){
        try { sb.storage.from('note-images').remove([going.img]); } catch (_){}
      }
      S.tasks = (S.tasks || []).filter(x => x.id !== m.dataset.deltask);
      taskEdit = null; clearModalDrafts(); save(); render(); return;
    }
    if ((m = t('[data-blocktasks]'))){ openBlockTasks = (openBlockTasks === m.dataset.blocktasks) ? null : m.dataset.blocktasks; render(); return; }
    if ((m = t('[data-blocklater]'))){ openBlockLater = (openBlockLater === m.dataset.blocklater) ? null : m.dataset.blocklater; render(); return; }
    if (t('[data-toggledone]')){ showDone = !showDone; render(); return; }
    if (t('[data-addtask]')){
      const ti = (document.getElementById('tk_title') || {}).value || '';
      if (!ti.trim()) return;
      const rep = (document.getElementById('tk_rep') || {}).value || 'once';
      S.tasks = S.tasks || [];
      const tc = catPick((document.getElementById('tk_cat') || {}).value);
      const nt = {
        id: 'tk_'+uid8(), title: ti.trim().slice(0,140), note: '',
        cat: tc.cat, sub: tc.sub,
        priority: (document.getElementById('tk_prio') || {}).value || 'normal',
        due: (document.getElementById('tk_due') || {}).value || null,
        dateType: (document.getElementById('tk_when') || {}).value || 'by',
        mins: +((document.getElementById('tk_mins') || {}).value || 0) || null,
        repeat: repeatFrom(rep, addDays, 0, (document.getElementById('tk_due') || {}).value || ''),
        at: null, createdAt: new Date().toISOString(), doneAt: null
      };
      nt.at = normaliseAt((document.getElementById('tk_at') || {}).value, nt);
      // Flagged right where it is typed in. Making someone open the editor
      // afterwards is exactly the friction that loses the thing.
      if ((document.getElementById('tk_hard') || {}).checked && hardOK(nt)) nt.hard = true;
      S.tasks.push(nt);
      lastAdded = nt.id;
      // The repeat and its days stay put, like the category and the length
      // already do. This form is built for dumping several things in a row,
      // and three weekday tasks should be three titles rather than three
      // trips through the same two dropdowns. Clearing it here while the
      // draft kept the select on Weekly was the worst of both: the picker
      // vanished and the select still said Weekly.
      clearDraft('tk_title'); clearDraft('tk_due'); clearDraft('tk_at'); clearDraft('tk_hard');
      save(); render();
      const i = document.getElementById('tk_title'); if (i) i.focus();   // keep dumping
      return;
    }
    if ((m = t('[data-delevent]'))){ markUndo('Event deleted'); S.events = S.events.filter(x => x.id !== m.dataset.delevent); editing = null; clearModalDrafts(); save(); render(); return; }
    if ((m = t('[data-wd]'))){ syncEditor(); const d = +m.dataset.wd; const i = editing.weekdays.indexOf(d); if (i===-1) editing.weekdays.push(d); else editing.weekdays.splice(i,1); render(); return; }
    if ((m = t('[data-settheme]'))){ commitSettings(); S.profile.theme = m.dataset.settheme; applyTheme(); save(); render(); return; }
    if (t('[data-mopen]')){ openMorning(now); return; }
    if (t('[data-mclose]')){ morning = null; clearDraft('rk_own'); render(); return; }
    if (t('[data-mnext]')){ morning.step = 'rocks'; render(); return; }
    if (t('[data-bruse]')){ morning.picks = briefRocks(now).map(r => Object.assign({ block: '' }, r)); morning.step = 'when'; rockOwn = null; render(); return; }
    if (t('[data-brshift]')){ morning.shift = !morning.shift; render(); return; }
    if ((m = t('[data-brat]'))){ const p = m.dataset.brat.split('|'); briefPut(p[0], p[1]); return; }
    if (t('[data-mwhen]')){ morning.step = 'when'; rockOwn = null; render(); return; }
    if (t('[data-mback]')){
      morning.step = morning.step === 'when' ? 'rocks' : 'day';
      rockOwn = null; render(); return;
    }
    if (t('[data-rockplace]')){ placing = dayKey(now); rockOwn = null; render(); return; }
    if (t('[data-pclose]')){ placing = null; rockOwn = null; render(); return; }
    if ((m = t('[data-rwown]'))){
      const w = whenTarget(m.dataset.rwown);
      if (!w.r) return;
      const sl = rockSlot(now, w.r);
      // Unreachable while the button above is drawn disabled, and kept so that
      // a day which fills up between the draw and the press cannot invent a
      // slot that is not there.
      if (!sl) return;
      rockOwn = { key: m.dataset.rwown, s: sl.s, mins: sl.e - sl.s };
      render(); return;
    }
    if (t('[data-rwback]')){ rockOwn = null; render(); return; }
    if ((m = t('[data-rwgo]'))){ rockOwnBlock(now, whenTarget(m.dataset.rwgo)); return; }
    if ((m = t('[data-rwsug]'))){
      const w = whenTarget(m.dataset.rwsug);
      if (!w.r) return;
      const id = rockBlockPick(now, w.r);
      if (id) setRockHome(w, id);
      return;
    }
    if (t('[data-mcarry]')){
      const now = clock();
      const left = rocksCarried(now);
      if (!left.length) return;
      markUndo('Rocks carried over');
      // New ids: these are today's rocks now, not a second view of the day
      // they came from. runs comes with them, so the count keeps counting
      // whichever door was used.
      rocksAll()[dayKey(now)] = left.slice(0, 3).map(r => ({
        id: 'rk_' + uid8(), text: r.text, why: r.why || '', kind: r.kind,
        ref: r.ref || '', block: '', doneAt: null, runs: r.runs || 1
      }));
      announce(left.length === 1 ? 'Carried over' : left.length + ' carried over');
      save(); render(); return;
    }
    if (t('[data-mnone]')){ rocksAll()[today] = []; morning = null; clearDraft('rk_own'); save(); render(); return; }
    if (t('[data-mdone]')){ morningFinish(now); return; }
    if ((m = t('[data-rockadd]'))){
      const c = rockCandidates(now).find(x => x.key === m.dataset.rockadd);
      if (c && morning.picks.length < 3) morning.picks.push(Object.assign({ block: '' }, c));
      render(); return;
    }
    if ((m = t('[data-rockdrop]'))){
      if (!morning) return;          // only means anything inside the check-in
      morning.picks.splice(+m.dataset.rockdrop, 1); render(); return;
    }
    if (t('[data-rockown]')){
      const el = document.getElementById('rk_own');
      const v = ((el || {}).value || '').trim();
      if (!v){ if (el) el.focus(); return; }
      if (morning.picks.length < 3)
        morning.picks.push({ key: 'own:' + uid8(), text: v.slice(0, 120), why: '', kind: 'free', ref: '', block: '' });
      clearDraft('rk_own'); render();
      const f = document.getElementById('rk_own');
      if (f && morning.picks.length < 3) f.focus();
      return;
    }
    if ((m = t('[data-rockedit]'))){
      rockEdit = { i: +m.dataset.rockedit };
      clearDraft('rk_edit'); render();
      const f = document.getElementById('rk_edit'); if (f){ f.focus(); f.select(); }
      return;
    }
    if (t('[data-rocknew]')){
      rockEdit = { i: -1 };
      clearDraft('rk_edit'); render();
      const f = document.getElementById('rk_edit'); if (f) f.focus();
      return;
    }
    if (t('[data-rockcancel]')){ rockEdit = null; clearDraft('rk_edit'); render(); return; }
    if ((m = t('[data-rocksave]'))){
      if (!rockEdit) return;
      const dk = m.dataset.rocksave;
      const el = document.getElementById('rk_edit');
      const v = ((el || {}).value || '').trim();
      if (!v){ if (el) el.focus(); return; }
      const list = rocksAll()[dk] || (rocksAll()[dk] = []);
      if (rockEdit.i < 0){
        if (list.length >= ROCKS_MAX) { rockEdit = null; render(); return; }
        markUndo('Rock added');
        list.push({ id: 'rk_' + uid8(), text: v.slice(0, 120), why: '', kind: 'free',
                    ref: '', block: '', doneAt: null });
      } else if (list[rockEdit.i]){
        markUndo('Rock reworded');
        // Only the words. What it stands for, and whether it is done, are
        // not what you came here to change.
        list[rockEdit.i].text = v.slice(0, 120);
      }
      rockEdit = null; clearDraft('rk_edit'); save(); render(); return;
    }
    if ((m = t('[data-rockgone]'))){
      const [dk, i] = m.dataset.rockgone.split('|');
      const list = rocksAll()[dk] || [];
      if (list[+i]){
        markUndo('Rock removed');
        list.splice(+i, 1);
      }
      rockEdit = null; clearDraft('rk_edit'); save(); render(); return;
    }
    if ((m = t('[data-rocktick]'))){
      const [dk, i] = m.dataset.rocktick.split('|');
      const list = rocksOn(dk) || [];
      const r = list[+i];
      if (r){
        // Ticking a rock ticks the thing it stands for, or the rock itself
        // when it stands for nothing but your own intention.
        if (r.kind === 'task'){ const tk = findTask(r.ref); if (tk) toggleTask(tk, now); else r.doneAt = r.doneAt ? null : dk; }
        else if (r.kind === 'commitment'){ answerCommit(r.ref, 'done'); }
        else r.doneAt = r.doneAt ? null : dk;
        markJustDone(r.id, 'rock');
        // Read the list back, because ticking a rock that stands for a task
        // changed the task, not the rock.
        const after = rocksOn(dk) || [];
        const kept = after.filter(x => rockDone(x, now)).length;
        if (after.length && kept === after.length){ cheerJar(dk); buzz([12, 40, 18]); }
      }
      save(); maybeCelebrate(); render(); return;
    }
    if ((m = t('[data-sitopen]'))){ openSession(m.dataset.sitopen); return; }
    if (t('[data-sitclose]')){ sitting = null; clearDraft('sit_text'); clearDraft('sit_by'); render(); return; }
    if (t('[data-sittalk]')){ sitting.step = 'talk'; render(); sittingTalk(); return; }
    if (t('[data-sitcommit]')){ sittingCapture(); sitting.step = 'commit'; render(); return; }
    if (t('[data-sitback]')){ sitting.step = 'review'; render(); return; }
    if (t('[data-sitback2]')){ sittingCapture(); sitting.step = 'talk'; render(); return; }
    if ((m = t('[data-sitnote]'))){ sitting.keepNote[m.dataset.sitnote] = !!m.checked; return; }
    if (t('[data-sitsave]')){
      (sitting.newNotes || []).forEach((n, i) => { if (sitting.keepNote[i]) addNote(sitting.track, n, 'athena'); });
      sessionFinish(clock()); return;
    }
    if ((m = t('[data-delnote]'))){
      const bits = m.dataset.delnote.split('|');
      markUndo('Note deleted'); dropNote(bits[0], bits[1]); save(); render(); return;
    }
    if (t('[data-noteadd]')){
      const el = document.getElementById('nt_own');
      const sel = document.getElementById('nt_track');
      const v = ((el || {}).value || '').trim();
      if (!v){ if (el) el.focus(); return; }
      addNote((sel || {}).value || 'work', v, 'you');
      clearDraft('nt_own'); save(); render(); return;
    }
    if ((m = t('[data-sitcarry]'))){
      const bits = m.dataset.sitcarry.split('|');
      sitting.carry[bits[0]] = bits[1]; render(); return;
    }
    if ((m = t('[data-sitpick]'))){ sitting.pick[m.dataset.sitpick] = !!m.checked; return; }
    if (t('[data-sitadd]')){
      const txt = ((document.getElementById('sit_text') || {}).value || '').trim();
      if (!txt){ const i = document.getElementById('sit_text'); if (i) i.focus(); return; }
      newCommit(txt, (document.getElementById('sit_by') || {}).value || '', sitting.track);
      clearDraft('sit_text'); clearDraft('sit_by');
      save(); render();
      const i = document.getElementById('sit_text'); if (i) i.focus();
      return;
    }
    // The talking half is worth having, and never worth blocking on. If the
    // model cannot be reached, sittingClose records the week anyway.
    if (t('[data-sitdone]')){
      if (sitting.questions.length || sitting.notice) sittingClose(clock());
      else sessionFinish(clock());
      return;
    }
    if ((m = t('[data-cmans]'))){
      const bits = m.dataset.cmans.split('|');
      answerCommit(bits[0], bits[1]); render(); return;
    }
    if (t('[data-cmadd]')){
      const txt = ((document.getElementById('cm_text') || {}).value || '').trim();
      if (!txt){ const i = document.getElementById('cm_text'); if (i) i.focus(); return; }
      commitTrack = (document.getElementById('cm_track') || {}).value || 'work';
      newCommit(txt, (document.getElementById('cm_by') || {}).value || '', commitTrack);
      clearDraft('cm_text'); clearDraft('cm_by');
      save(); render();
      const i = document.getElementById('cm_text'); if (i) i.focus();
      return;
    }
    if (t('[data-cmshow]')){ showClosedCommits = !showClosedCommits; render(); return; }
    if ((m = t('[data-settrack]'))){
      const bits = m.dataset.settrack.split('|');
      coach().tracks[bits[0]] = bits[1];
      save(); render(); return;
    }
    if ((m = t('[data-offergo]'))){ offerGo(m.dataset.offergo); return; }
    if ((m = t('[data-offeroff]'))){ offerDismiss(m.dataset.offeroff); return; }
    if ((m = t('[data-room]'))){ goRoom(m.dataset.room); return; }
    if ((m = t('[data-caltab]'))){ calTab(m.dataset.caltab); return; }
    if (t('[data-mnrest]')){ menuRest = !menuRest; render(); return; }
    if (t('[data-mnopen]')){ if (settingsOpen) commitSettings(); settingsOpen = false; moreOpen = false; menuEdit = true; render(); return; }
    if (t('[data-mnclose]')){ menuEdit = false; clearDraft('mn_new'); render(); return; }
    if (t('[data-mnadd]')){ menuAdd(); return; }
    if ((m = t('[data-mnflip]'))){ menuFlip(m.dataset.mnflip); return; }
    if ((m = t('[data-mnup]'))){ menuMove(m.dataset.mnup, -1); return; }
    if ((m = t('[data-mndown]'))){ menuMove(m.dataset.mndown, 1); return; }
    if (t('[data-hwedit]')){ hwStart(); window.scrollTo(0, 0); return; }
    if (t('[data-hwdone]')){ hwStop(); return; }
    if (t('[data-hwtray]')){ const el = document.getElementById('hw-tray'); if (el) el.scrollIntoView({ block: 'center', behavior: hwStill() ? 'auto' : 'smooth' }); return; }
    if ((m = t('[data-hwoff]'))){ hwOff(m.dataset.hwoff); return; }
    if ((m = t('[data-hwon]'))){ hwOn(m.dataset.hwon); return; }
    if (t('[data-hwunpick]')){ hwPick(null); return; }
    if ((m = t('[data-hwwide]'))){ hwSize(+m.dataset.hwwide, 0); return; }
    if ((m = t('[data-hwtall]'))){ hwSize(0, +m.dataset.hwtall); return; }
    if ((m = t('[data-hwshift]'))){ hwShift(+m.dataset.hwshift); return; }
    // A mouse has the corners. A finger, or a small screen, gets the buttons.
    if (homeEdit && view === 'home' && (paned() || e.pointerType === 'touch') && (m = t('.hw'))){
      hwPick(homePick === m.dataset.hw ? null : m.dataset.hw); return;
    }
    if (t('[data-hwreset]')){
      markUndo('Home is back how it started'); homePick = null;
      if (S.profile && S.profile.home) delete S.profile.home[hwKey()];
      save(); render(); return;
    }
    if (t('[data-mnreset]')){ if (S.profile) delete S.profile.menu; save(); render(); return; }
    if ((m = t('[data-homeday]'))){
      const dk = m.dataset.homeday;
      goRoom('day'); dayShift = daysBetween(today, dk);
      if (paned()) pane = 'grid';
      render(); return;
    }
    if (t('[data-houseask]')){
      // Whichever room this is, the box may not be in it. Home always has one.
      if (homeEdit) hwStop();
      if (!document.getElementById('ask_q')) goRoom('home');
      // Unless its block has been put away. Today keeps one that cannot be.
      if (!document.getElementById('ask_q')) goRoom('day');
      const q = document.getElementById('ask_q');
      if (q){ q.scrollIntoView({ block: 'center' }); q.focus(); }
      return;
    }
    if (t('[data-cdnew]')){ cdOpen(null); return; }
    if ((m = t('[data-cdopen]'))){
      const cid = m.dataset.cdopen;
      // A birthday belongs to a person, so that is what opens.
      if (cid.indexOf('fb_') === 0) famOpenPerson(cid.slice(3)); else cdOpen(cdFind(cid));
      return;
    }
    if ((m = t('[data-fmperson]'))){ famOpenPerson(m.dataset.fmperson); return; }
    if ((m = t('[data-fmplan]'))){ famOpenPlan(m.dataset.fmplan); return; }
    if ((m = t('[data-fmnew]'))){ famOpenPlan(m.dataset.fmnew); return; }
    if (t('[data-fmroom]')){ famOpen({ kind: 'room', id: '', name: fam().name || '' }); return; }
    if ((m = t('[data-fmask]'))){
      if (!S.profile) S.profile = blank().profile;
      S.profile.famAsk = !!m.checked;
      // The chat is resent with every question, so an answer already given would
      // go on carrying the room out after the switch had been turned off.
      if (!m.checked){ askThread = []; askSaid = ''; askErr = ''; }
      save(); render(); return;
    }
    if ((m = t('[data-fmshift]'))){ famShift = +m.dataset.fmshift ? famShift + +m.dataset.fmshift : 0; render(); return; }
    if (t('[data-fmsave]')){ famSave(); return; }
    if (t('[data-fmclose]')){ famClose(); return; }
    if (t('[data-fmdel]')){ famRemove(); return; }
    if (t('[data-fmskip]')){ famSkip(); return; }
    if (t('[data-fmtoday]')){ famToDay(); return; }
    if ((m = t('[data-fmcol]'))){ famSync(); famEdit.color = m.dataset.fmcol; render(); return; }
    if ((m = t('[data-fmpic]'))){ famSync(); famEdit.pic = m.dataset.fmpic; render(); return; }
    if ((m = t('[data-fmfact]'))){
      famSync(); famEdit.facts.push({ k: m.dataset.fmfact, v: '' }); render();
      const el = document.getElementById((m.dataset.fmfact ? 'fm_v' : 'fm_k') + (famEdit.facts.length - 1)); if (el) el.focus();
      return;
    }
    if ((m = t('[data-fmfactdel]'))){ famSync(); famEdit.facts.splice(+m.dataset.fmfactdel, 1); render(); return; }
    if ((m = t('[data-fmwho]'))){
      famSync();
      const id = m.dataset.fmwho, at = famEdit.who.indexOf(id);
      if (!id) famEdit.who = []; else if (at >= 0) famEdit.who.splice(at, 1); else famEdit.who.push(id);
      render(); return;
    }
    if ((m = t('[data-fmwd]'))){
      famSync();
      const d = +m.dataset.fmwd, at = famEdit.days.indexOf(d);
      if (at >= 0) famEdit.days.splice(at, 1); else famEdit.days.push(d);
      render(); return;
    }
    if (t('[data-fmwdall]')){ famSync(); famEdit.days = sameDays(famEdit.days, WEEKDAYS) ? [] : WEEKDAYS.slice(); render(); return; }
    if (t('[data-fmlistadd]')){
      const el = document.getElementById('fml_text'), v = el ? el.value.trim().slice(0, 120) : '';
      if (v){ fam().list.push({ id: 'fi_' + uid8(), text: v, doneAt: null }); clearDraft('fml_text'); save(); render(); }
      const again = document.getElementById('fml_text'); if (again) again.focus();
      return;
    }
    if ((m = t('[data-fmlisttick]'))){
      const x = fam().list.find(i => i.id === m.dataset.fmlisttick);
      if (x){ x.doneAt = x.doneAt ? null : today; tingPlay(x.doneAt ? 'task' : 'undo'); save(); render(); }
      return;
    }
    if ((m = t('[data-fmlistdel]'))){ markUndo('Taken off the list'); fam().list = fam().list.filter(i => i.id !== m.dataset.fmlistdel); save(); render(); return; }
    if (t('[data-fmlistclear]')){ markUndo('Ticked things cleared'); fam().list = fam().list.filter(i => !i.doneAt); save(); render(); return; }
    if ((m = t('[data-cdpic]'))){ cdSync(); cdEdit.pic = m.dataset.cdpic; render(); return; }
    if ((m = t('[data-cddel]'))){ cdDelete(m.dataset.cddel); return; }
    if (t('[data-cdsave]')){ cdSave(); return; }
    if (t('[data-cdclose]')){ cdClose(); return; }
    if (t('[data-visadd]')){
      const f = document.getElementById('visionfile');
      if (f){ f.value = ''; f.click(); }
      return;
    }
    if ((m = t('[data-visfav]'))){
      const p = visFind(m.dataset.visfav);
      if (p){ p.fav = !p.fav; save(); render(); }
      return;
    }
    if ((m = t('[data-visnew]'))){ visWordsOpen(m.dataset.visnew); return; }
    if ((m = t('[data-vwtint]'))){ visWordsSync(); if (visWords) visWords.tint = m.dataset.vwtint; render(); return; }
    if (t('[data-vwsave]')){ visWordsSave(); return; }
    if (t('[data-vwclose]')){ visWords = null; vwClear(); render(); return; }
    if ((m = t('[data-visopen]'))){
      if ((visFind(m.dataset.visopen) || {}).kind){ visWordsOpen('', m.dataset.visopen); return; }
      visEdit = m.dataset.visopen; clearDraft('vb_cap'); render(); return;
    }
    if ((m = t('[data-visdel]'))){ visDelete(m.dataset.visdel); return; }
    if (t('[data-visclose]')){ visSaveCaption(); return; }
    if ((m = t('[data-pane]'))){
      if (m.dataset.pane === 'home'){ goRoom('home'); return; }
      pane = m.dataset.pane;
      // Coming back to the Day from another room.
      view = 'day'; moreOpen = false;
      if (typeof window !== 'undefined' && window.scrollTo) window.scrollTo(0, 0);
      render(); return;
    }
    if (t('[data-askclip]')){
      const f = document.getElementById('askfile');
      if (f){ f.value = ''; f.click(); }
      return;
    }
    if (t('[data-askshotx]')){ askShotDrop(); render(); return; }
    if (t('[data-snap]')){
      const f = document.getElementById('snapfile');
      if (f){ f.value = ''; f.click(); }
      return;
    }
    if (t('[data-readkeep]')){ readKeep(); return; }
    if (t('[data-readdrop]')){ readDrop(); return; }
    if (t('[data-readclear]')){ readErr = ''; render(); return; }
    if ((m = t('[data-mirror]'))){
      const p = m.dataset.mirror.split('|'); mirrorBlock(p[0], p[1], false); return;
    }
    if ((m = t('[data-unmirror]'))){
      const p = m.dataset.unmirror.split('|'); mirrorBlock(p[0], p[1], true); return;
    }
    if (t('[data-calwclear]')){ calWriteErr = ''; calNeedsWrite = false; render(); return; }
    if (t('[data-moreopen]')){ menuOut(); return; }
    if (t('[data-moreclose]')){ menuIn(); return; }
    if (t('[data-askopen]')){ askOpen = true; askErr = ''; render(); return; }
    if (t('[data-askclosesheet]')){ askOpen = false; earStop(); render(); return; }
    if ((m = t('[data-asktip]'))){
      // Sent rather than typed into the box. The point is to see it work
      // once; the second question gets typed without any help from me.
      earStop();
      const box = document.getElementById('ask_q');
      if (box) box.value = m.dataset.asktip;
      drafts['ask_q'] = m.dataset.asktip;
      askAthena();
      return;
    }
    if ((m = t('[data-fold]'))){ foldToggle(m.dataset.fold); return; }
    if (t('[data-askmic]')){ earToggle(); return; }
    if (t('[data-askgo]')){ earStop(); askAthena(); return; }
    if (t('[data-askclear]')){
      askChanges = null; askPick = {}; askThread = []; askErr = ''; askSaid = '';
      askShotDrop(); render(); return;
    }
    if ((m = t('[data-askpick]'))){ askPick[m.dataset.askpick] = !!m.checked; return; }
    if (t('[data-askapply]')){ askApply(); return; }
    if (t('[data-tomorrow]')){ openWrap(); render(); return; }
    if (t('[data-closetomorrow]')){ closeWrap(); render(); return; }
    if (t('[data-wrapskip]')){ (S.profile || (S.profile = {})).wrapSkip = dayKey(now); save(); render(); return; }
    if ((m = t('[data-wrapgo]'))){ wrapGo(m.dataset.wrapgo); return; }
    if (t('[data-wrhead]')){ wrapHead(); return; }
    if (t('[data-tmall]')){
      const rows = wrapRows(), plan = wrapPlan(rows);
      rows.filter(r => !tmrwDone(r.key)).slice(0, WRAP_SHOW).forEach(r => { const p = plan[r.key]; if (p && p.v) tmrw[r.key] = p.v; });
      render(); return;
    }
    if ((m = t('[data-tmpick]'))){
      const bits = m.dataset.tmpick.split('|');
      // Tapping the answer you already gave takes it back, which is what a
      // row that has just vanished from under your finger needs.
      if (tmrw[bits[0]] === bits[1]) delete tmrw[bits[0]]; else tmrw[bits[0]] = bits[1];
      render(); return;
    }
    if ((m = t('[data-tmundo]'))){ delete tmrw[m.dataset.tmundo]; render(); return; }
    if (t('[data-tmplace]')){
      const tm = tomorrowDate();
      markUndo('Placing');
      announce(placedSummary(placeByCapacity(unplacedTasks(tm).filter(tk => tk.due === dayKey(tm) && placeable(tk)), tm)));
      save(); render(); return;
    }
    if (t('[data-tmdone]')){ wrapFinish(); return; }
    if (t('[data-timeropen]')){ timerOpen = true; render(); return; }
    if (t('[data-timerfold]')){ timerOpen = false; render(); return; }
    if ((m = t('[data-why]'))){
      const which = m.dataset.why;
      // The spine page links out to each one, and the timer's own panel is
      // the existing modal rather than a new copy of it.
      if (which === 'pomo'){ whyOpen = ''; pomoOpen = true; }
      else whyOpen = which;
      render(); return;
    }
    if (t('[data-whyclose]')){ whyOpen = ''; render(); return; }
    if (t('[data-pomo]')){ pomoOpen = true; render(); return; }
    if (t('[data-pomoclose]')){ pomoOpen = false; render(); return; }
    if (t('[data-pomoset]')){ pomoOpen = false; timerReset(25); timerStart(); render(); return; }
    if ((m = t('[data-clearblock]'))){ clearOne(m.dataset.clearblock); return; }
    if ((m = t('[data-clearday]'))){ clearDay(parseDay(m.dataset.clearday)); return; }
    if (t('[data-resetopen]')){ commitSettings(); resetting = { ack: false }; render(); return; }
    if (t('[data-resetclose]')){ resetting = null; render(); return; }
    if (t('[data-resetgo]')){ doReset(); return; }
    if (t('[data-pointclose]')){ pointClose(); return; }
    if (t('[data-pointnext]')){ pointStep(1); return; }
    if (t('[data-pointback]')){ pointStep(-1); return; }
    if (t('[data-point]')){ pointOpen(); return; }
    if (t('[data-wxhere]')){ wxUseDevice(); return; }
    if (t('[data-wxfind]')){ wxSearch(); return; }
    if ((m = t('[data-wxpick]'))){ wxChoose(+m.dataset.wxpick); return; }
    if (t('[data-wxoff]')){ setWx({ on: false }); wx.days = {}; wx.at = 0; render(); return; }
    if (t('[data-wxagain]')){ setWx({ on: false }); wxHits = []; wx.err = ''; render(); return; }
    if (t('[data-tourclose]')){ tourClose(); return; }
    if (t('[data-tournext]')){
      if (tour && tour.i >= TOUR.length - 1){ tourClose(); return; }
      tourStep(1); return;
    }
    if (t('[data-tourback]')){ tourStep(-1); return; }
    if (t('[data-tourplay]')){ tourPlay(); return; }
    if (t('[data-tourmute]')){
      // Remembered, so turning it off once turns it off for good rather than
      // once per tour.
      if (mus){ setVoice('music', false); musStop(); }
      else { setVoice('music', true); musStart(); }
      render(); return;
    }
    if ((m = t('[data-tourgo]'))){
      if (!tour) return;
      tour.i = Math.max(0, Math.min(TOUR.length - 1, +m.dataset.tourgo));
      tour.playing = false; clearTimeout(tour.timer); speakStop(); render();
      return;
    }
    if (t('[data-tour]')){ tourOpen(); return; }
    if (t('[data-voicecalm]')){
      const d = voiceDefaults();
      setVoice('rate', d.rate); setVoice('pitch', d.pitch); setVoice('name', '');
      clearDraft('s_voicename'); render(); say(voiceTryWords(), 'try');
      return;
    }
    if (t('[data-voicetry]')){
      if (speaking === 'try') speakStop(); else say(voiceTryWords(), 'try');
      return;
    }
    if (t('[data-saybrief]')){
      if (speaking === 'brief') speakStop();
      else say(spokenBrief(clock()), 'brief');
      return;
    }
    if ((m = t('[data-slipoff]'))){ slipDismiss(m.dataset.slipoff); return; }
    if ((m = t('[data-slipfloor]'))){ slipFloorDo(m.dataset.slipfloor); return; }
    if (t('[data-search]')){ openSearch(); return; }
    if (t('[data-closesearch]')){ searchOpen = false; clearDraft('gs_q'); render(); return; }
    if ((m = t('[data-sgo]'))){ searchGo(m.dataset.sgo); return; }
    if (t('[data-solddone]')){ searchOld = !searchOld; render(); return; }
    if (t('[data-calconnect]')){ commitSettings(); calConnect(); return; }
    if (t('[data-calrefresh]')){ commitSettings(); calFetch(true); return; }
    if ((m = t('[data-calforget]'))){ commitSettings(); calForget(m.dataset.calforget); return; }
    if ((m = t('[data-gapblock]'))){ gapBlock(m.dataset.gapblock); return; }
    if (t('[data-settings]')){ clearModalDrafts(); settingsOpen = true; render(); return; }
    if (t('[data-closesettings]')){ speakStop(); if (!tour && !point) musStop(); commitSettings(); settingsOpen = false; clearModalDrafts(); render(); return; }
    if (t('[data-addcat]')){ commitSettings(); S.categories.push({ id:'c_'+uid8(), label:'New', color:'#B7B2BE' }); save(); render(); return; }
    if ((m = t('[data-addsub]'))){
      commitSettings();
      const c = S.categories.find(x => x.id === m.dataset.addsub), id = 'sb_' + uid8();
      if (c) (c.subs || (c.subs = [])).push({ id: id, label: 'New' });
      save(); render();
      const i = c && document.querySelector('[data-sublabel="' + c.id + '|' + id + '"]'); if (i){ i.focus(); i.select(); }
      return;
    }
    if ((m = t('[data-delcat]'))){ commitSettings(); if (S.categories.length>1){ markUndo('Category removed'); S.categories = S.categories.filter(c=>c.id!==m.dataset.delcat); } save(); render(); return; }

    // re-render editor when repeat/all-day changes handled in 'change' listener below

    if ((m = t('[data-editinst]'))){ const [id, dk] = m.dataset.editinst.split('|'); openEditor({ id, date: dk }); return; }
    if ((m = t('[data-gotogoal]'))){ view = 'grow'; growMode = 'goals'; openGoal = m.dataset.gotogoal; render(); return; }
    // "New event here" sits on the whole column, so it catches every click
    // inside it, including the controls on the blocks drawn on top of it.
    // Anything within a block belongs to that block and has to fall through to
    // its own handler further down. This pattern has now bitten three times.
    if ((m = t('[data-newon]')) && !e.target.closest('.dblk, .cb, .adchip')){
      openEditor({ date: m.dataset.newon }); return;
    }

    if (t('[data-view]') && moreOpen) moreOpen = false;
    if ((m = t('[data-view]'))){ view = m.dataset.view; openDay = null; lastAdded = null; render(); return; }
    if ((m = t('[data-shift]'))){ dayShift += +m.dataset.shift; openDay = null; render(); return; }
    if (t('[data-today]')){ dayShift = 0; openDay = null; render(); return; }
    if ((m = t('[data-daymode]'))){ dayMode = m.dataset.daymode; openDay = null; render(); return; }
    if ((m = t('[data-growmode]'))){ growMode = m.dataset.growmode; openGoal = null; render(); return; }
    if ((m = t('[data-area]'))){ areaCat = m.dataset.area; areaSub = null; subName = null; render(); return; }
    if ((m = t('[data-arsub]'))){ areaSub = m.dataset.arsub || null; render(); return; }
    if ((m = t('[data-subname]'))){
      const p = m.dataset.subname.split('|');
      subName = { cid: p[0], id: p[1] || '' }; clearDraft('ar_subname'); render();
      const i = document.getElementById('ar_subname'); if (i){ i.focus(); i.select(); }
      return;
    }
    if (t('[data-subsave]')){ subSave(); return; }
    if (t('[data-subcancel]')){ subName = null; clearDraft('ar_subname'); render(); return; }
    if ((m = t('[data-subdel]'))){ if (settingsOpen) commitSettings(); subDrop.apply(null, m.dataset.subdel.split('|')); return; }
    if ((m = t('[data-afown]'))){ const p = m.dataset.afown.split('|'); subMoveGo(p[0], p[1], '+own'); return; }
    if ((m = t('[data-afmove]'))){ areaMove = { cid: m.dataset.afmove, to: '' }; render(); return; }
    if ((m = t('[data-afto]'))){ areaMove.to = m.dataset.afto; render(); return; }
    if (t('[data-afgo]')){ areaMoveGo(); return; }
    if (t('[data-afclose]')){ areaMove = null; render(); return; }
    if ((m = t('[data-arnote]'))){
      const p = m.dataset.arnote.split('|'), n = newNote('text');
      n.area = p[0]; n.sub = p[1] || null; noteEdit = n; imgError = ''; save(); render(); return;
    }
    if ((m = t('[data-aradd]'))){
      const ti = ((document.getElementById('ar_title') || {}).value || '').trim();
      if (!ti) return;
      const into = catPick(m.dataset.aradd), cid = into.cat;
      const rep = (document.getElementById('ar_rep') || {}).value || 'once';
      markUndo('Added to ' + catOf(cid).label);
      S.tasks = S.tasks || [];
      const nt = {
        id: 'tk_' + uid8(), title: ti.slice(0, 140), note: '', cat: cid, sub: into.sub,
        priority: 'normal', due: null, dateType: 'by', mins: null,
        /* No days on a weekly one, which the full form treats as once a week
           on whichever day she gets to it. Naming days turns one job into
           three, and that is a decision to make in the editor rather than by
           not noticing a row of checkboxes. */
        repeat: repeatFrom(rep, [], 0, ''),
        at: null, createdAt: new Date().toISOString(), doneAt: null
      };
      S.tasks.push(nt);
      lastAdded = nt.id;
      // The section she added to becomes the one she is looking at, so adding
      // to a quiet section does not bounce her back to the loud one.
      areaCat = cid;
      clearDraft('ar_title');
      save(); render();
      const i = document.getElementById('ar_title'); if (i) i.focus();
      return;
    }

    // ---- routines ----
    if ((m = t('[data-gotoroutine]'))){ view = 'grow'; growMode = 'routines'; render(); return; }
    if (t('[data-addroutine]')){
      const nm = ((document.getElementById('ro_name') || {}).value || '').trim();
      if (!nm){ const i = document.getElementById('ro_name'); if (i) i.focus(); return; }
      const days = (document.getElementById('ro_days') || {}).value || 'wd';
      S.routines = routinesAll().concat([{
        id: 'ro_' + uid8(), name: nm.slice(0, 60),
        time: (document.getElementById('ro_time') || {}).value || '07:00',
        weekdays: days === 'all' ? [0,1,2,3,4,5,6] : days === 'we' ? [0,6] : [1,2,3,4,5],
        cat: (S.categories[0] || {}).id, habits: []
      }]);
      clearDraft('ro_name'); save(); render(); return;
    }
    if ((m = t('[data-delroutine]'))){
      // The habits themselves are not the routine's to delete: they go back to
      // being loose, with their history intact.
      markUndo('Routine removed');
      S.routines = routinesAll().filter(r => r.id !== m.dataset.delroutine);
      save(); render(); return;
    }
    if ((m = t('[data-rwd]'))){
      const parts = m.dataset.rwd.split(':'), r = routinesAll().find(x => x.id === parts[0]), d = +parts[1];
      if (r){
        const wd = (r.weekdays || []).slice();
        const i = wd.indexOf(d);
        if (i === -1) wd.push(d); else wd.splice(i, 1);
        r.weekdays = wd.sort();
        save(); render();
      }
      return;
    }
    if ((m = t('[data-raddnew]'))){
      const rid = m.dataset.raddnew, r = routinesAll().find(x => x.id === rid);
      const i = document.getElementById('rnew_' + rid);
      const v = ((i && i.value) || '').trim();
      if (!r || !v){ if (i) i.focus(); return; }
      const hb = { id: 'hb_' + uid8(), label: v.slice(0, 80), cat: r.cat || (S.categories[0] || {}).id, target: 1 };
      S.habits = (S.habits || []).concat([hb]);
      r.habits = (r.habits || []).concat([hb.id]);
      clearDraft('rnew_' + rid); save(); render();
      const f = document.getElementById('rnew_' + rid); if (f) f.focus();
      return;
    }
    if ((m = t('[data-raddexisting]'))){
      const rid = m.dataset.raddexisting, r = routinesAll().find(x => x.id === rid);
      const sel = document.getElementById('rpick_' + rid);
      const id = (sel && sel.value) || '';
      if (r && id && (r.habits || []).indexOf(id) === -1){ r.habits = (r.habits || []).concat([id]); save(); render(); }
      return;
    }
    if ((m = t('[data-rout]'))){
      const parts = m.dataset.rout.split(':'), r = routinesAll().find(x => x.id === parts[0]);
      if (r){ r.habits = (r.habits || []).filter(id => id !== parts[1]); save(); render(); }
      return;
    }
    if ((m = t('[data-rup]')) || (m = t('[data-rdown]'))){
      const up = !!m.dataset.rup;
      const parts = (m.dataset.rup || m.dataset.rdown).split(':');
      const r = routinesAll().find(x => x.id === parts[0]);
      if (r){
        const ids = (r.habits || []).slice(), i = ids.indexOf(parts[1]), j = up ? i - 1 : i + 1;
        if (i !== -1 && j >= 0 && j < ids.length){ const tmp = ids[i]; ids[i] = ids[j]; ids[j] = tmp; r.habits = ids; save(); render(); }
      }
      return;
    }
    if ((m = t('[data-routinedone]'))){
      // Tapping the routine itself is "I did the whole thing", which is how
      // people actually think about a morning routine they got through.
      const parts = m.dataset.routinedone.split('|');
      const r = routinesAll().find(x => x.id === parts[0]);
      if (r){
        const hs = routineHabits(r), dk2 = parts[1];
        const p = routineProgress(r, parseDay(dk2));
        const all = p.total > 0 && p.done === p.total;
        hs.forEach(hb => {
          const on = isDone(hb.id, dk2, hb.target);
          if (all && on){ const mm = S.completions[dk2]; if (mm){ delete mm[hb.id]; if (!Object.keys(mm).length) delete S.completions[dk2]; } }
          else if (!all && !on){ const mm = S.completions[dk2] || (S.completions[dk2] = {}); mm[hb.id] = hb.target ? hb.target : true; }
        });
        if (!all) markJustDone(r.id, 'rock');
        save(); render(); maybeCelebrate();
      }
      return;
    }

    // ---- notes ----
    if (t('[data-notequick]')){
      const i = document.getElementById('nt_quick');
      const v = ((i && i.value) || '').trim();
      if (!v) { if (i) i.focus(); return; }
      const n = newNoteHere('text'); n.title = v.slice(0, 140);
      clearDraft('nt_quick'); save(); render();
      const f = document.getElementById('nt_quick'); if (f) f.focus();   // keep capturing
      return;
    }
    if ((m = t('[data-notenew]'))){
      const i = document.getElementById('nt_quick');
      const v = ((i && i.value) || '').trim();
      const n = newNoteHere(m.dataset.notenew);
      if (v) n.title = v.slice(0, 140);
      clearDraft('nt_quick');
      noteEdit = n; save(); render(); return;
    }
    // Starting from a photo, which is how anyone with a picture in their hand
    // actually thinks about it. Making them invent a note first was a hop too
    // many, and hid the feature behind a step nobody would guess at.
    if (t('[data-notephoto]')){
      if (!cloud || !session){ alert('Photos need an account, so they are stored safely and reach your other devices. Sign in first.'); return; }
      const i = document.getElementById('nt_quick');
      const v = ((i && i.value) || '').trim();
      const n = newNoteHere('text');
      if (v) n.title = v.slice(0, 140);
      clearDraft('nt_quick');
      noteEdit = n; save(); render();
      // Still inside the tap that got us here, so the picker is allowed to open.
      const f = document.getElementById('ne_file'); if (f) f.click();
      return;
    }
    if ((m = t('[data-notepin]'))){
      const n = findNote(m.dataset.notepin);
      if (n){ n.pinned = !n.pinned; touchNote(n); if (noteEdit) noteSync(); save(); render(); }
      return;
    }
    if ((m = t('[data-noteitem]'))){
      const parts = m.dataset.noteitem.split(':');
      const n = findNote(parts[0]);
      const it = n && (n.items || []).find(x => x.id === parts[1]);
      if (it){ if (noteEdit) noteSync(); it.done = !it.done; touchNote(n); save(); render(); }
      return;
    }
    if ((m = t('[data-noteopen]'))){ noteEdit = findNote(m.dataset.noteopen) || null; imgError = ''; render(); return; }
    if ((m = t('[data-notecolor]'))){ noteSync(); noteEdit.color = m.dataset.notecolor; render(); return; }
    if (t('[data-noteadditem]')){
      noteSync();
      const i = document.getElementById('ne_newitem');
      const v = ((i && i.value) || '').trim();
      if (v){ noteEdit.items = (noteEdit.items || []).concat([{ id:'ni_'+uid8(), text:v.slice(0,200), done:false }]); }
      clearDraft('ne_newitem'); render();
      const f = document.getElementById('ne_newitem'); if (f) f.focus();
      return;
    }
    if ((m = t('[data-noteimgdel]'))){
      noteSync();
      const parts = m.dataset.noteimgdel.split(':');
      const n = findNote(parts[0]);
      if (n) removeNoteImage(n, parts[1]);
      return;
    }
    if ((m = t('[data-noteitemdel]'))){
      noteSync();
      noteEdit.items = (noteEdit.items || []).filter(x => x.id !== m.dataset.noteitemdel);
      render(); return;
    }
    if ((m = t('[data-notetolist]'))){
      // Each line becomes an item, so a note jotted as a list actually becomes one.
      noteSync();
      const lines = String(noteEdit.body || '').split('\n').map(s => s.trim()).filter(Boolean);
      noteEdit.items = (noteEdit.items || []).concat(lines.map(s => ({ id:'ni_'+uid8(), text:s.slice(0,200), done:false })));
      noteEdit.body = ''; noteEdit.kind = 'list'; render(); return;
    }
    if ((m = t('[data-notetotext]'))){
      noteSync();
      const lines = (noteEdit.items || []).map(i => i.text);
      noteEdit.body = (String(noteEdit.body || '') + (noteEdit.body ? '\n' : '') + lines.join('\n')).slice(0, 8000);
      noteEdit.items = []; noteEdit.kind = 'text'; render(); return;
    }
    if ((m = t('[data-notearchive]'))){
      noteSync();
      const n = findNote(m.dataset.notearchive);
      if (n){ n.archived = !n.archived; if (n.archived) n.pinned = false; touchNote(n); }
      noteEdit = null; imgError = ''; clearModalDrafts(); save(); render(); return;
    }
    if ((m = t('[data-notedelete]'))){
      const gone = findNote(m.dataset.notedelete);
      const paths = gone ? (gone.images || []).map(x => x.path) : [];
      markUndo('Note deleted');
      S.notes = notesAll().filter(n => n.id !== m.dataset.notedelete);
      noteEdit = null; clearModalDrafts(); save(); render();
      // Undo puts the note back but not the files, so the photos stay put for a
      // moment. The undo bar times out; sweep them then.
      if (paths.length) setTimeout(() => {
        if (notesAll().some(n => n.id === m.dataset.notedelete)) return;   // undone
        if (cloud && session) sb.storage.from('note-images').remove(paths).catch(() => {});
      }, 12000);
      return;
    }
    if (t('[data-notesave]')){
      noteSync();
      const n = noteEdit;
      // An untouched blank note is a slip, not a thing to keep. A photo counts.
      if (safeToDrop(n)) S.notes = notesAll().filter(x => x.id !== n.id);
      else if (n) touchNote(n);
      noteEdit = null; imgError = ''; clearModalDrafts(); save(); render(); return;
    }
    if (t('[data-notecancel]')){
      const n = noteEdit;
      if (safeToDrop(n)) S.notes = notesAll().filter(x => x.id !== n.id);
      noteEdit = null; imgError = ''; clearModalDrafts(); save(); render(); return;
    }
    if (t('[data-notearchiveview]')){ notesArchived = !notesArchived; noteSearch = ''; render(); return; }
    if ((m = t('[data-folderopen]'))){
      openFolder = m.dataset.folderopen || null;
      tagSel = []; folderEdit = null; noteSearch = ''; clearDraft('nt_search');
      render(); return;
    }
    if (t('[data-foldershelf]')){
      openFolder = null; tagSel = []; folderEdit = null;
      noteSearch = ''; clearDraft('nt_search'); render(); return;
    }
    if (t('[data-foldernew]')){
      folderEdit = { id: '', name: '', into: (S.categories[0] || {}).id || '+own' };
      clearDraft('fd_name'); clearDraft('fd_in'); render();
      const f = document.getElementById('fd_name'); if (f) f.focus();
      return;
    }
    if (t('[data-tidyopen]')){ tidyOpen(); return; }
    if (t('[data-tidyclose]')){ tidy = null; render(); return; }
    if (t('[data-tidygo]')){ tidyGo(); return; }
    if ((m = t('[data-tidypick]'))){ const p = m.dataset.tidypick.split('|'); tidy.pick[p[0]] = p[1]; render(); return; }
    if ((m = t('[data-folderrename]'))){
      const id = m.dataset.folderrename;
      folderEdit = { id: id, name: folderName(id) };
      clearDraft('fd_name'); render();
      const f = document.getElementById('fd_name'); if (f){ f.focus(); f.select(); }
      return;
    }
    if (t('[data-foldercancel]')){ folderEdit = null; clearDraft('fd_name'); render(); return; }
    if (t('[data-foldersave]')){
      if (!folderEdit) return;
      const el = document.getElementById('fd_name');
      const name = cleanFolder(el ? el.value : folderEdit.name);
      if (!name){ if (el) el.focus(); return; }
      const into = (document.getElementById('fd_in') || {}).value || folderEdit.into;
      markUndo(folderEdit.id ? 'Folder renamed' : 'Folder made');
      // Renaming onto another merges them, so this follows the survivor, and a
      // new one opens, because the next thing is putting something in it.
      const key = folderEdit.id ? folderRename(folderEdit.id, name) : folderAdd(name, into);
      if (key) openFolder = key;
      folderEdit = null; clearDraft('fd_name'); clearDraft('fd_in'); save(); render(); return;
    }
    if ((m = t('[data-folderfromtag]'))){
      // The tag was already doing a folder's job. A note filed somewhere else
      // keeps its place and its tag, because it can only be in one.
      const tag = m.dataset.folderfromtag, into = (document.getElementById('fd_in') || {}).value || folderEdit.into;
      markUndo('Folder made from a tag');
      const key = folderAdd(tag, into);
      if (key) notesAll().forEach(n => { if (noteHasTag(n, tag) && (!homeOf(n) || homeOf(n) === into)) noteFile(n, key); });
      folderEdit = null; clearDraft('fd_name'); clearDraft('fd_in'); save(); render(); return;
    }
    if (t('[data-foldermake]')){
      noteSync();
      const name = cleanFolder(newFolder);
      if (!name){ const el = document.getElementById('ne_newfolder'); if (el) el.focus(); return; }
      const key = folderAdd(name, (document.getElementById('ne_newin') || {}).value || '+own');
      if (noteEdit && key) noteFile(noteEdit, key);
      // The select is still sitting on the New folder command it was put on
      // to get here. Left as a draft it gets written straight back over the
      // folder that was just chosen.
      newFolder = null; ['ne_newfolder', 'ne_newin', 'ne_area'].forEach(clearDraft);
      save(); render(); return;
    }
    if ((m = t('[data-notetagfilter]'))){
      const want = m.dataset.notetagfilter;
      tagEdit = null;
      if (!want) tagSel = [];                                  // All
      else if (want === '__none') tagSel = selOn('__none') ? [] : ['__none'];
      else if (selOn(want)) tagSel = selReal().filter(x => tagKey(x) !== tagKey(want));
      // Untagged cannot sit alongside a tag, so picking one drops the other.
      else tagSel = selReal().concat([want]);
      render(); return;
    }
    if ((m = t('[data-tagrename]'))){
      tagEdit = { was: m.dataset.tagrename, name: m.dataset.tagrename };
      clearDraft('tg_name'); render();
      const f = document.getElementById('tg_name');
      if (f){ f.focus(); f.select(); }
      return;
    }
    if (t('[data-tagcancel]')){ tagEdit = null; clearDraft('tg_name'); render(); return; }
    if (t('[data-tagsave]')){
      if (!tagEdit) return;
      const el = document.getElementById('tg_name');
      if (el) tagEdit.name = el.value;
      const name = cleanTag(tagEdit.name);
      if (!name){ if (el) el.focus(); return; }
      const was = tagEdit.was, merge = tagMergeTarget(was, name);
      markUndo(merge ? 'Tags merged' : 'Tag renamed');
      tagRename(was, merge ? merge.tag : name);   // merging adopts the spelling already in play
      // Keep looking at what you were looking at, under its new name.
      tagSel = [merge ? merge.tag : name];
      tagEdit = null; clearDraft('tg_name'); save(); render(); return;
    }
    if ((m = t('[data-tagremove]'))){
      // No dialog: nothing else here asks twice, and the undo bar is the
      // answer the rest of the app gives. The button already says how many
      // notes it touches, which is the part worth knowing beforehand.
      const tag = m.dataset.tagremove;
      if (!notesAll().some(x => noteHasTag(x, tag))) return;
      markUndo('Tag removed');       // taken before the change, or Undo has nothing to restore
      tagRemove(tag);
      tagSel = []; tagEdit = null; save(); render(); return;
    }
    if (t('[data-notetagadd]')){
      noteSync();
      if (noteEdit && noteAddTag(noteEdit, tagDraft)) touchNote(noteEdit);
      tagDraft = ''; clearDraft('ne_tag'); render();
      const f = document.getElementById('ne_tag'); if (f) f.focus();   // keep going
      return;
    }
    if ((m = t('[data-notetagpick]'))){
      noteSync();
      if (noteEdit && noteAddTag(noteEdit, m.dataset.notetagpick)) touchNote(noteEdit);
      tagDraft = ''; clearDraft('ne_tag'); render(); return;
    }
    if ((m = t('[data-notetagdel]'))){
      noteSync();
      if (noteEdit){ noteDropTag(noteEdit, m.dataset.notetagdel); touchNote(noteEdit); }
      render(); return;
    }
    if ((m = t('[data-notemaketask]'))){
      noteSync();
      const n = findNote(m.dataset.notemaketask);
      const titles = n ? noteToTasks(n) : [];
      if (!titles.length) return;
      markUndo(titles.length === 1 ? 'Task made from a note' : titles.length + ' tasks made from a note');
      const stamp = new Date().toISOString();
      S.tasks = (S.tasks || []).concat(titles.map(title => ({
        id: 'tk_' + uid8(), title: title, note: '',
        cat: catFromTags(n), sub: n.sub || null, priority: 'normal',
        due: null, dateType: 'by', mins: null, repeat: null, at: null,
        createdAt: stamp, doneAt: null
      })));
      noteEdit = null; imgError = ''; clearModalDrafts(); save(); render(); return;
    }
    if ((m = t('[data-notemakeblock]'))){
      noteSync();
      const n = findNote(m.dataset.notemakeblock);
      if (!n) return;
      const head = noteHeadline(n);
      if (!head) return;
      // Hand it to the block editor rather than inventing a time: when a block
      // sits is the whole question, and only the person knows the answer.
      noteEdit = null; clearModalDrafts();
      openEditor({ date: dayKey(viewDate()), title: head, cat: catFromTags(n) || undefined,
                   note: n.kind === 'list' ? (n.items || []).map(i => i.text).join(', ').slice(0, 200) : '' });
      return;
    }
    if (t('[data-weekmode]')){ weekMode = (weekMode === 'days' ? 'strips' : 'days'); render(); return; }
    if (t('[data-expand]')){ expanded = !expanded; render(); return; }
    if ((m = t('[data-day]'))){ const d = +m.dataset.day; openDay = (openDay === d) ? null : d; render(); return; }
    if ((m = t('[data-goalopen]'))){ openGoal = m.dataset.goalopen; render(); return; }
    if (t('[data-goalback]')){ openGoal = null; render(); return; }
    if ((m = t('[data-mstick]'))){
      const [gid, mid] = m.dataset.mstick.split(':');
      const g = S.goals.find(x => x.id === gid);
      const ms = g && (g.milestones || []).find(x => x.id === mid);
      if (!ms) return;
      ms.doneAt = ms.doneAt ? null : today;
      if (ms.doneAt){ markJustDone(mid, 'flag'); maybeSummit(g, now); }
      else tingPlay('undo');
      save(); render(); return;
    }
    if ((m = t('[data-addms]'))){
      const gid = m.dataset.addms, g = S.goals.find(x => x.id === gid); if (!g) return;
      const lab = ((document.getElementById('ml_'+gid) || {}).value || '').trim();
      if (!lab) return;
      const by = (document.getElementById('mld_'+gid) || {}).value || '';
      clearDraft('ml_'+gid); clearDraft('mld_'+gid);
      g.milestones = (g.milestones || []).concat([{ id:'ms_'+uid8(), label:lab.slice(0,120), by:by, doneAt:null }]);
      save(); render(); return;
    }
    if ((m = t('[data-delms]'))){
      markUndo('Milestone removed');
      const [gid, mid] = m.dataset.delms.split(':');
      const g = S.goals.find(x => x.id === gid);
      if (g) g.milestones = (g.milestones || []).filter(x => x.id !== mid);
      save(); render(); return;
    }
    // Logging keeps the whole run, not only the latest number. The climb is the
    // encouraging part, and it is the only way to say "up 1.4km since August".
    if ((m = t('[data-goallog]'))){
      const gid = m.dataset.goallog, g = S.goals.find(x => x.id === gid); if (!g) return;
      const el = document.getElementById('lg_'+gid);
      const v = el && el.value !== '' ? +el.value : null;
      if (v == null || isNaN(v)){ if (el) el.focus(); return; }
      clearDraft('lg_'+gid);
      g.log = (g.log || []).concat([{ d:today, v:v }]);
      buzz(10); maybeSummit(g, now); save(); render(); return;
    }
    if ((m = t('[data-goalsave]'))){
      const gid = m.dataset.goalsave, g = S.goals.find(x => x.id === gid); if (!g) return;
      const val = k => ((document.getElementById(k+'_'+gid) || {}).value || '').trim();
      const ti = val('gt');
      if (ti) g.title = ti.slice(0, 120);
      g.why = val('gw').slice(0, 200);
      g.by = val('gb');
      Object.assign(g, catPick(val('gc'), g.cat));
      // An empty target means this goal is not the kind with a number in it,
      // and it goes back to counting milestones.
      const target = val('gmt');
      if (target === '') g.measure = null;
      else g.measure = { label:val('gml').slice(0, 60) || 'Progress', unit:val('gmu').slice(0, 16),
        target:+target, start:(g.measure && +g.measure.start) || 0 };
      ['gt','gw','gb','gc','gml','gmt','gmu'].forEach(k => clearDraft(k+'_'+gid));
      save(); render(); return;
    }

    if ((m = t('[data-done]'))){
      const [id, dk] = m.dataset.done.split('|');
      const on = dk || today;
      toggleDone(id, on);
      if (isDone(id, on)) markJustDone(id, 'block');
      else tingPlay('undo');
      save(); maybeCelebrate(); render(); return;
    }
    if ((m = t('[data-pip]'))){
      const [id, tg, per] = m.dataset.pip.split(':');
      const on = per || today;
      bumpCount(id, on, +tg);
      const got = (S.completions[on] || {})[id] || 0;
      if (isDone(id, on, +tg)) markJustDone(id, 'habit');
      else if (got > 0){ tingPlay('pip'); buzz(8); }
      else tingPlay('undo');
      save(); maybeCelebrate(); render(); return;
    }
    if ((m = t('[data-step]'))){
      const [gid, sid] = m.dataset.step.split(':');
      toggleStep(gid, sid, now); buzz(12);
      const g = S.goals.find(x => x.id === gid), st = g && g.steps.find(s => s.id === sid);
      if (st && stepDone(st, now)) markJustDone(sid, 'step');
      save(); maybeCelebrate(); render(); return;
    }
    if ((m = t('[data-stepweek]'))){
      const [ids, dk] = m.dataset.stepweek.split('|');
      const [gid, sid] = ids.split(':');
      const ref = dk ? parseDay(dk) : now;
      toggleStep(gid, sid, ref); buzz(12);
      const g = S.goals.find(x => x.id === gid), st = g && g.steps.find(s => s.id === sid);
      if (st && stepDone(st, ref)) markJustDone(sid, 'step');
      save(); maybeCelebrate(); render(); return;
    }

    if (t('[data-addhabit]')){
      const lab = (document.getElementById('hl')||{}).value || '';
      if (!lab.trim()) return;
      clearDraft('hl');
      const hf = ((document.getElementById('hf')||{}).value === 'weekly') ? 'weekly' : 'daily';
      const hc = catPick((document.getElementById('hc')||{}).value);
      S.habits.push({ id:'hb_'+uid8(), label:lab.trim().slice(0,80),
        cat:hc.cat, sub:hc.sub,
        freq: hf,
        target:+((document.getElementById('hn')||{}).value || 1) });
      save(); render(); return;
    }
    if ((m = t('[data-habedit]'))){ openHabitEditor(m.dataset.habedit); return; }
    if (t('[data-closehabit]')){ habEdit = null; clearModalDrafts(); render(); return; }
    if (t('[data-savehabit]')){ commitHabit(); return; }
    if ((m = t('[data-delhabit]'))){ markUndo('Habit removed'); S.habits = S.habits.filter(x => x.id !== m.dataset.delhabit); habEdit = null; clearModalDrafts(); save(); render(); return; }
    if ((m = t('[data-parkedit]'))){ parkEdit = +m.dataset.parkedit; parkOpen = null; render();
      const i = document.getElementById('pk_edit'); if (i){ i.focus(); i.select(); } return; }
    if (t('[data-parkcancel]')){ parkEdit = null; clearDraft('pk_edit'); render(); return; }
    if ((m = t('[data-parksave]'))){
      const el = document.getElementById('pk_edit');
      const v = ((el || {}).value || '').trim();
      const i = +m.dataset.parksave;
      if (v && S.parked[i]) S.parked[i].t = v.slice(0, 200);
      parkEdit = null; clearDraft('pk_edit'); save(); render(); return;
    }

    if (t('[data-addgoal]')){
      const ti = (document.getElementById('gt')||{}).value || '';
      if (!ti.trim()) return;
      clearDraft('gt'); clearDraft('gb');
      const id = 'g_'+uid8();
      const gc = catPick((document.getElementById('gc')||{}).value);
      S.goals.push({ id, title:ti.trim().slice(0,120), by:(document.getElementById('gb')||{}).value||'',
        cat:gc.cat, sub:gc.sub,
        why:'', measure:null, log:[], milestones:[], steps:[], since: today });
      openGoal = id; save(); render(); return;
    }
    if ((m = t('[data-addstep]'))){
      const gid = m.dataset.addstep, g = S.goals.find(x=>x.id===gid); if (!g) return;
      const lab = (document.getElementById('sl_'+gid)||{}).value || '';
      if (!lab.trim()) return;
      const freq = (document.getElementById('sf_'+gid)||{}).value || 'weekly';
      clearDraft('sl_'+gid);
      const step = { id:'st_'+uid8(), label:lab.trim().slice(0,120), freq };
      if (freq === 'weekly'){
        step.day  = +((document.getElementById('sday_'+gid)||{}).value || 1);
        step.time = (document.getElementById('stime_'+gid)||{}).value || '17:00';
      }
      g.steps.push(step);
      save(); render(); return;
    }
    if ((m = t('[data-delstep]'))){ markUndo('Step removed'); const [gid, sid] = m.dataset.delstep.split(':'); const g = S.goals.find(x=>x.id===gid); if (g) g.steps = g.steps.filter(s=>s.id!==sid); save(); render(); return; }
    if ((m = t('[data-delgoal]'))){ markUndo('Goal removed'); S.goals = S.goals.filter(x=>x.id!==m.dataset.delgoal); if (openGoal===m.dataset.delgoal) openGoal=null; save(); render(); return; }

    if (t('[data-park]')){ const i = document.getElementById('sk'); const v = i && i.value.trim(); if (!v){ if (i) i.focus(); return; } S.parked.push({ t:v.slice(0,200), at:dayKey(clock()) }); clearDraft('sk'); save(); render(); const j = document.getElementById('sk'); if (j) j.focus(); return; }
    // Opening a block's detail. An explicit empty string means "closed", which
    // is different from null: null still lets the live block open itself.
    // The whole block is the target, not just its label: a press can also be
    // the start of a move, and the click is not always aimed at the button.
    // Clicking always opens. Closing is the ×, so a second click on a block
    // you are already looking at never makes it vanish.
    if ((m = t('[data-dayblock]')) || ((m = t('.dblk')) && !t('.dtick') && (m = m.querySelector('[data-dayblock]')))){
      openDayBlock = m.dataset.dayblock;
      openBlockLater = null;
      render(); return;
    }
    // The bar a phone shows for a picked block: jump down to what is in it.
    // (Its × is data-dayclose, which puts the block down.)
    if (t('[data-blkjump]')){ const d = shell.querySelector('.ddet'); if (d) d.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    if (t('[data-dayclose]')){ openDayBlock = ''; render(); return; }
    if (t('[data-review]')){ reviewOpen = true; render(); return; }
    if (t('[data-reviewclose]')){ reviewOpen = false; render(); return; }
    if ((m = t('[data-addbreak]'))){
      // A break is a block like any other, so it is editable, movable and
      // yours to delete. Athena just picks the moment and gets out of the way.
      const parts = m.dataset.addbreak.split('|');
      openEditor({ date: parts[1], title: 'Break', cat: (S.categories[0] || {}).id });
      if (editing){ editing.start = parts[0]; editing.end = fmtM(Math.min(DE, mins(parts[0]) + 15)); render(); }
      return;
    }
    if (t('[data-hardedit]')){
      const hb = document.getElementById('te_hard');
      syncTaskEditor();
      if (hb) taskEdit.hard = !!hb.checked;
      clearModalDrafts(); render(); return;
    }
    if ((m = t('[data-awd]'))){
      const d = +m.dataset.awd, at = addDays.indexOf(d);
      if (at === -1) addDays.push(d); else addDays.splice(at, 1);
      render(); return;
    }
    if (t('[data-awdall]')){
      addDays = sameDays(addDays, WEEKDAYS) ? [] : WEEKDAYS.slice();
      render(); return;
    }
    if (t('[data-twdall]')){
      syncTaskEditor();
      taskEdit.days = sameDays(taskEdit.days || [], WEEKDAYS) ? [] : WEEKDAYS.slice();
      clearModalDrafts(); render(); return;
    }
    if ((m = t('[data-twd]'))){
      syncTaskEditor();
      const d = +m.dataset.twd, at = taskEdit.days.indexOf(d);
      if (at === -1) taskEdit.days.push(d); else taskEdit.days.splice(at, 1);
      clearModalDrafts(); render(); return;
    }
    if ((m = t('[data-undoadd]'))){
      S.tasks = (S.tasks || []).filter(x => x.id !== m.dataset.undoadd);
      lastAdded = null; save(); render(); return;
    }
    if ((m = t('[data-hardstop]'))){
      const tk = findTask(m.dataset.hardstop);
      if (tk){ markUndo('Stopped chasing ' + tk.title); tk.hard = false; save(); }
      render(); return;
    }
    if (t('[data-pushon]')){ pushEnable(); return; }
    if (t('[data-pushoff]')){ pushDisable(); return; }
    if ((m = t('[data-nudge]'))){ setNudge(m.dataset.nudge, !!m.checked); render(); return; }
    if ((m = t('[data-autofill]'))){
      if (!S.profile) S.profile = blank().profile;
      S.profile.autofill = !!m.checked;
      save(); render(); return;
    }

    if ((m = t('[data-timerset]'))){ timerReset(+m.dataset.timerset); return; }
    if (t('[data-timertarget]')) return;   // a select; handled on change, not click
    if (t('[data-timerstart]')){ timerStart(); return; }
    if (t('[data-timerpause]')){ timerPause(); return; }
    if (t('[data-timerreset]')){ timerReset(); return; }

    if ((m = t('[data-parkopen]'))){
      const i = +m.dataset.parkopen;
      parkOpen = (parkOpen === i) ? null : i;
      render(); return;
    }
    if ((m = t('[data-parkinto]'))){
      const parts = m.dataset.parkinto.split('|');
      const kind = parts[0], i = +parts[1], dk = parts[2];
      const item = (S.parked || [])[i];
      if (!item) return;
      parkOpen = null;
      if (kind === 'block'){
        // The editor takes the thought out of the park itself, once saved.
        openEditor({ date: dk, title: item.t, fromParked: i });
        return;
      }
      if (kind === 'note'){
        const n = newNote('text');
        n.title = item.t.slice(0, 140);
        S.parked.splice(i, 1);
        view = 'notes'; noteEdit = n;
        save(); render(); return;
      }
      // Both go the same way now: read the thought, fill in what can be
      // worked out, and show it before anything is consumed.
      parkToTask(i, dk, kind);
      return;
    }
    if ((m = t('[data-unpark]'))){ markUndo('Thought cleared'); S.parked.splice(+m.dataset.unpark, 1); save(); render(); return; }
  });

  // Re-render the editor when repeat type or all-day toggles (to swap fields).
  shell.addEventListener('change', e => {
    if (editing && (e.target.id === 'e_repeat' || e.target.id === 'e_allday')){ syncEditor(); render(); return; }
    // The days only exist for a weekly task, so choosing weekly has to redraw
    // or the picker never turns up.
    if (noteEdit && e.target.id === 'ne_area'){
      noteSync();
      if (e.target.value === '__new'){ newFolder = ''; }
      else { newFolder = null; noteFile(noteEdit, e.target.value); }
      clearDraft('ne_area'); save(); render();
      const f = document.getElementById('ne_newfolder'); if (f) f.focus();
      return;
    }
    if (tidy && e.target.dataset && e.target.dataset.tidyto){ tidy.to[e.target.dataset.tidyto] = e.target.value; render(); return; }
    if (e.target.id === 'tk_rep'){ addRep = e.target.value; render(); }
    // No render: nothing on the screen changes with it, and redrawing would
    // throw away the name she has already typed beside it.
    if (e.target.id === 'ar_rep'){ areaRep = e.target.value; }
    if (taskEdit && e.target.id === 'te_rep'){ syncTaskEditor(); clearModalDrafts(); render(); }
  });

  function toggleStep(gid, sid, now){
    const g = S.goals.find(x=>x.id===gid); if (!g) return;
    const st = g.steps.find(s=>s.id===sid); if (!st) return;
    if (st.freq === 'daily') toggleDone(sid, dayKey(now));
    else if (st.freq === 'weekly') toggleDone('w:'+sid, weekKey(now));
    else toggleDone('m:'+sid, monKey(now));
  }
  let dayHoursErr = '';
  function commitSettings(){
    (() => {
      const el = document.getElementById('s_values');
      if (!el) return;
      const list = String(el.value || '').split('\n')
        .map(x => x.trim()).filter(Boolean).slice(0, VALUES_MAX)
        .map(x => x.slice(0, 80));
      S.profile = S.profile || {};
      if (list.length) S.profile.values = list; else delete S.profile.values;
    })();
    (() => {
      const g = id => document.getElementById(id);
      if (!g('s_daystart') || !g('s_dayend')) return;
      const from = g('s_daystart').value, to = g('s_dayend').value;
      const s = mins(from), e = mins(to);
      // Refused rather than clamped. A window that silently corrected itself
      // would look like the setting had not worked.
      if (!(e > s)){ dayHoursErr = 'The day has to end after it starts.'; return; }
      if (e - s < DAY_MIN){ dayHoursErr = 'Athena needs at least ' + (DAY_MIN / 60) + ' hours to draw a day in.'; return; }
      dayHoursErr = '';
      S.profile = S.profile || {};
      S.profile.dayStart = from; S.profile.dayEnd = to;
      dayWindow();
    })();
    ['work', 'life'].forEach(t => {
      const el = document.getElementById('id_' + t);
      if (!el) return;
      const v = String(el.value || '').trim().slice(0, 120);
      if (v) identities()[t] = v; else delete identities()[t];
    });
    const nm = document.getElementById('s_name');
    if (nm) S.profile.name = nm.value.trim().slice(0,40);
    S.categories.forEach(c => {
      const lab = document.querySelector('[data-catlabel="'+c.id+'"]');
      const col = document.querySelector('[data-catcolor="'+c.id+'"]');
      if (lab) c.label = lab.value.trim().slice(0,30) || c.label;
      if (col) c.color = col.value;
      (c.subs || []).forEach(s => {
        const el = document.querySelector('[data-sublabel="'+c.id+'|'+s.id+'"]');
        if (el) s.label = el.value.trim().slice(0, SUB_MAX) || s.label;
      });
    });
    save();
  }

  // Slash is the one key every search box on the internet answers to. It hangs
  // off the document rather than the shell, because the moment it is most
  // wanted is when nothing is focused at all, and a listener on the shell
  // never hears a key pressed with focus sitting on the body.
  document.addEventListener('keydown', e => {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (searchOpen || userBusy() || ob || needsOnboarding()) return;
    e.preventDefault(); openSearch();
  });

  shell.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.id === 'auth_email'){ e.preventDefault(); sendCode(); return; }
    if (e.key === 'Enter' && e.target.id === 'auth_code'){ e.preventDefault(); verifyCode(); return; }
    if (e.key === 'Enter' && e.target.id === 'ob_name'){ e.preventDefault(); obSync(); ob.step = obStepBy(0, 1); render(); return; }
    if (e.key === 'Enter' && e.target.id === 'ob_newcat'){ e.preventDefault(); obAddCustom(); return; }
    if (e.key === 'Enter' && e.target.id === 'rk_edit'){
      e.preventDefault();
      const b = app.querySelector('[data-rocksave]'); if (b) b.click();
      return;
    }
    if (e.key === 'Enter' && e.target.id === 's_wxplace'){ e.preventDefault(); wxSearch(); return; }
    if (e.key === 'Enter' && e.target.id === 'rk_own'){
      e.preventDefault();
      const b = app.querySelector('[data-rockown]'); if (b) b.click();
      return;
    }
    if (e.key === 'Escape' && rockEdit){ rockEdit = null; clearDraft('rk_edit'); render(); return; }
    if (e.key === 'Enter' && e.target.id === 'sk'){
      e.preventDefault(); const v = e.target.value.trim();
      if (v){ S.parked.push({ t:v.slice(0,200), at:dayKey(clock()) }); clearDraft('sk'); save(); render(); const i = document.getElementById('sk'); if (i) i.focus(); }
    }
    if (e.key === 'Enter' && e.target.id === 'ask_q'){ e.preventDefault(); askAthena(); return; }
    if (e.key === 'Enter' && e.target.id === 'cm_text'){ e.preventDefault(); const b = app.querySelector('[data-cmadd]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'tk_title'){ e.preventDefault(); const b = app.querySelector('[data-addtask]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'fml_text'){ e.preventDefault(); const b = app.querySelector('[data-fmlistadd]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'mn_new'){ e.preventDefault(); menuAdd(); return; }
    if (e.key === 'Enter' && e.target.id === 'fm_name'){ e.preventDefault(); famSave(); return; }
    if (e.key === 'Enter' && e.target.id === 'ar_title'){ e.preventDefault(); const b = app.querySelector('[data-aradd]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'nt_quick'){ e.preventDefault(); const b = app.querySelector('[data-notequick]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'fd_name'){ e.preventDefault(); const b = app.querySelector('[data-foldersave]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'ne_newfolder'){ e.preventDefault(); const b = app.querySelector('[data-foldermake]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'ar_subname'){ e.preventDefault(); subSave(); return; }
    if (e.key === 'Escape' && napFor){ napFor = null; napErr = ''; render(); return; }
    if (e.key === 'Escape' && tidy){ tidy = null; render(); return; }
    if (e.key === 'Escape' && areaMove){ areaMove = null; render(); return; }
    if (e.key === 'Escape' && visWords){ visWords = null; render(); return; }
    if (e.key === 'Escape' && subName){ subName = null; clearDraft('ar_subname'); render(); return; }
    if (e.key === 'Escape' && readFound){ readDrop(); return; }
    if (e.key === 'Escape' && moreOpen){ menuIn(); return; }
    if (e.key === 'Escape' && askOpen && !askChanges){ askOpen = false; earStop(); render(); return; }
    if (e.key === 'Escape' && point){ pointClose(); return; }
    if (e.key === 'Escape' && tour){ tourClose(); return; }
    if (e.key === 'Escape' && whyOpen){ whyOpen = ''; render(); return; }
    if (e.key === 'Escape' && folderEdit){ folderEdit = null; clearDraft('fd_name'); render(); return; }
    if (e.key === 'Enter' && e.target.id === 'tg_name'){ e.preventDefault(); const b = app.querySelector('[data-tagsave]'); if (b) b.click(); return; }
    if (e.key === 'Escape' && tagEdit){ tagEdit = null; clearDraft('tg_name'); render(); return; }
    if (e.key === 'Enter' && e.target.id === 'ne_tag'){ e.preventDefault(); const b = app.querySelector('[data-notetagadd]'); if (b) b.click(); return; }
    if (e.key === 'Enter' && e.target.id === 'ne_newitem'){ e.preventDefault(); const b = app.querySelector('[data-noteadditem]'); if (b) b.click(); return; }
    if (e.key === 'Escape' && searchOpen){ searchOpen = false; clearDraft('gs_q'); render(); return; }
    if (e.key === 'Escape' && tomorrowOpen){ closeWrap(); render(); return; }
    if (e.key === 'Enter' && e.target.id === 'wr_head'){
      e.preventDefault();
      wrapHead();
      return;
    }
    if (e.key === 'Escape' && morning){ morning = null; clearDraft('rk_own'); render(); return; }
    if (e.key === 'Escape' && sitting){ sitting = null; clearDraft('sit_text'); clearDraft('sit_by'); render(); return; }
    if (e.key === 'Escape' && askChanges){ askChanges = null; askPick = {}; askSaid = ''; render(); return; }
    if (e.key === 'Enter' && e.target.id === 'pk_edit'){ e.preventDefault(); const b = app.querySelector('[data-parksave]'); if (b) b.click(); return; }
    if (e.key === 'Escape' && restoring){ restoring = null; render(); return; }
    if (e.key === 'Escape' && habEdit){ habEdit = null; clearModalDrafts(); render(); return; }
    if (e.key === 'Escape' && parkEdit !== null){ parkEdit = null; clearDraft('pk_edit'); render(); return; }
    if (e.key === 'Escape' && (editing || settingsOpen || aiOpen || taskEdit || noteEdit || goalAI)){
      if (noteEdit){ const b = app.querySelector('[data-notecancel]'); if (b){ b.click(); return; } }
      editing = null; taskEdit = null; settingsOpen = false; aiOpen = false; aiPreview = null; aiStep = 'input';
      goalAI = null; clearDraft('gai_seed');
      clearDraft('ai_ask'); clearModalDrafts(); render();
    }
  });

  // Re-flow the layout when the screen size or orientation changes, so views
  // expand and contract live (strips <-> grid, wide <-> narrow). Debounced, and
  // skipped while typing so it never yanks focus mid-edit.
  let rzt = null;
  function onResize(){
    clearTimeout(rzt);
    rzt = setTimeout(() => {
      const ae = document.activeElement;
      if (ae && app.contains && app.contains(ae) &&
          (ae.tagName === 'INPUT' || ae.tagName === 'SELECT' || ae.tagName === 'TEXTAREA')) return;
      render();
    }, 150);
  }
  if (typeof window !== 'undefined'){
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
  }

  /* ---------- auth gate & login screen ---------- */
  let started = false;
  let authMsg = '';
  let authBusy = false;
  // Sign-in is a code you type, not a link you tap. A link opens in whichever
  // browser the mail app chooses, so on a phone the session lands somewhere
  // other than where you were, and an app on the home screen has no address bar
  // to paste it into: there is no way to finish signing in at all. A code never
  // leaves the app. The email still carries a link as well, for laptops.
  let authStep = 'email';        // 'email' | 'code'
  let authEmail = '';
  // Supabase decides how many digits a code has, and it is a setting that can
  // change without the app being told. Hard coding six meant an eight digit
  // code filled the box and then had nowhere to put the last two, which looks
  // exactly like the app being broken. Accept anything in the range Supabase
  // can issue and let the server be the judge of whether it is right.
  const CODE_MIN = 6, CODE_MAX = 10;
  let codeTimer = null;
  // How many digits last worked, so the greyed out shape in the box matches
  // the code that is actually going to arrive. Eight until we have seen one,
  // because that is what Supabase issues by default now. It is a hint, not a
  // rule: the box still takes anything from six to ten.
  const CODE_KEY = 'athena:codelen';
  const codeHint = () => {
    const n = parseInt(lsGet(CODE_KEY), 10);
    return (n >= CODE_MIN && n <= CODE_MAX) ? n : 8;
  };

  function loginHTML(){
    let h = '<div class="login">';
    h += '<div class="login-mark">' + MOON + '</div>';
    if (authStep === 'code'){
      h += '<h1>Check your email</h1>';
      h += '<p class="login-sub">We sent a code to <b>'+esc(authEmail)+'</b>. Enter it below to finish signing in.</p>';
      h += '<div class="login-box">'+
        // maxlength counts characters, not digits. At six it meant a code that
        // arrived with a space in it, which is what tapping the suggestion
        // above the keyboard often gives you, filled the box after five digits
        // and then refused the sixth. Room to hold the spaces, and the input
        // handler takes them straight back out.
        '<input id="auth_code" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="one-time-code" '+
          'maxlength="24" placeholder="'+'12345678901'.slice(0, codeHint())+'" class="codebox"'+(authBusy?' disabled':'')+'>'+
        '<button class="go" data-verifycode'+(authBusy?' disabled':'')+'>'+(authBusy?'Checking…':'Sign in')+'</button>'+
        '</div>';
      if (authMsg) h += '<p class="login-msg">' + esc(authMsg) + '</p>';
      h += '<div class="login-alt"><button class="linkish" data-sendcode>Send a new code</button>'+
        '<button class="linkish" data-authback>Use a different email</button></div>';
      h += '<p class="login-fine">The code lasts an hour. The email has a link in it too, if you would rather tap that on a computer.</p>';
    } else {
      h += '<h1>Athena</h1>';
      h += '<p class="login-sub">A calm place to plan your days. Sign in and it syncs across your phone and laptop.</p>';
      h += '<div class="login-box">'+
        '<input id="auth_email" type="email" inputmode="email" autocomplete="email" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="you@email.com">'+
        '<button class="go" data-sendcode'+(authBusy?' disabled':'')+'>'+(authBusy?'Sending…':'Email me a sign-in code')+'</button>'+
        '</div>';
      if (authMsg) h += '<p class="login-msg">' + esc(authMsg) + '</p>';
      h += '<p class="login-fine">No passwords. We email you a code.</p>';
    }
    h += '</div>';
    return h;
  }
  function renderAuth(){
    clearTimeout(codeTimer);
    app.classList.remove('wide', 'airy');
    app.innerHTML = loginHTML();
    const i = document.getElementById('auth_email');
    if (i && drafts['auth_email']) i.value = drafts['auth_email'];
    const c = document.getElementById('auth_code');
    // The code was the one field this did not put back, so a rejected code
    // emptied the box and you retyped all six to fix one wrong digit.
    if (c && drafts['auth_code']) c.value = drafts['auth_code'];
    if (c) c.focus();
  }

  async function sendCode(){
    // On the code step this is "send a new one", so fall back to the address we
    // already have rather than an input that is no longer on screen.
    const i = document.getElementById('auth_email');
    const email = (((i && i.value) || authEmail) || '').trim();
    if (!email || email.indexOf('@') === -1){ authMsg = 'Enter a valid email address.'; renderAuth(); if (i) i.focus(); return; }
    if (!sb){ authMsg = 'Sign-in is not configured.'; renderAuth(); return; }
    authBusy = true; authMsg = ''; renderAuth();
    try {
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: authReturn() } });
      authBusy = false;
      if (error){
        authMsg = /rate|limit|seconds/i.test(error.message || '')
          ? 'That is too many emails for now. Wait a few minutes and try once more.'
          : 'Could not send the code: ' + error.message;
      } else {
        authEmail = email; authStep = 'code';
        clearDraft('auth_code');        // a new code, not the last one you tried
        authMsg = '';
      }
    } catch(e){ authBusy = false; authMsg = 'Something went wrong. Please try again.'; }
    renderAuth();
  }

  async function verifyCode(){
    const c = document.getElementById('auth_code');
    const token = ((c && c.value) || '').replace(/\D/g, '');
    if (token.length < CODE_MIN){ authMsg = 'Enter the whole code from the email.'; renderAuth(); return; }
    authBusy = true; authMsg = ''; renderAuth();
    try {
      const { error } = await sb.auth.verifyOtp({ email: authEmail, token, type: 'email' });
      authBusy = false;
      if (error){
        // Supabase answers "token has expired or is invalid" for a mistyped code
        // and an old one alike, so do not pretend to know which. Telling someone
        // their code expired when they fat-fingered a digit sends them off for a
        // new email they did not need.
        authMsg = 'That code did not work. Check the digits, or send a new one if the email has been sitting a while.';
        renderAuth();
        return;
      }
      // onAuthStateChange starts the app; nothing else to do here.
      lsSet(CODE_KEY, String(token.length));
      clearDraft('auth_code'); clearDraft('auth_email');
      authMsg = ''; authStep = 'email';
    } catch(e){ authBusy = false; authMsg = 'Something went wrong. Please try again.'; renderAuth(); }
  }

  let bootError = '';
  function startApp(){
    if (started) return;
    started = true;
    load().catch(e => {
      // Not a failed read: that is handled inside load and has its own screen.
      // This is load itself breaking, which used to hang on the loading line.
      loadFailed = true;
      bootError = (e && e.message) ? e.message : String(e);
      loadError = bootError;
      if (typeof console !== 'undefined') console.error('Athena load threw:', e);
    }).then(() => {
      applyTheme();
      calLoad();           // last known calendar, so the day draws complete at once
      render();
      consumeShare();      // anything Android handed us on the way in
      snapToday();         // a copy of this morning, before the day touches it
      wxLoad();            // last known forecast, drawn at once if there is one
      // Then ask for a newer one, after the first paint. A forecast is never
      // worth making somebody wait to see their own day.
      setTimeout(() => { wxFetch(false); }, 1200);
      consumeNudge();      // and anything a notification sent us here to do
      pushCheck();         // is this device set up to be nudged at all
      // Thoughts parked before any of this was counted get a date now, so
      // they start ageing rather than sitting outside time forever.
      if (parkStamp()) save();
      // Coming back from Microsoft takes priority: it finishes a connection
      // the user is standing there waiting for. Otherwise just top it up.
      calReturn().then(done => { if (!done) calAccounts().then(() => calFetch(false)); });
      setInterval(() => {
        const ae = document.activeElement;
        if (editing || settingsOpen || aiOpen || taskEdit) return;
        if (ae && app.contains && app.contains(ae) &&
            (ae.tagName === 'INPUT' || ae.tagName === 'SELECT' || ae.tagName === 'TEXTAREA')) return;
        calFetch(false);   // throttled to ten minutes inside, so this is cheap
        render();
      }, 60000);
    });
  }

  async function boot(){
    keepDrafts();
    timerLoad();
    timerLoop();      // a timer left running survives a reload and picks up where it was
    updateIfStale();     // deliberately not awaited: never hold the app on it
    if (!sb){ startApp(); return; }                    // no config -> local-only
    try { const { data } = await sb.auth.getSession(); session = data.session || null; }
    catch(_){ session = null; }
    sb.auth.onAuthStateChange((event, s) => {
      session = s || null;
      if (session && !started) startApp();
      else if (!session && started) location.reload();  // signed out -> back to login
    });
    if (session) startApp();
    else renderAuth();
  }
  boot();

  // Register the service worker (installable + offline). Harmless where unsupported.
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator){
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  // ----- keep the app fresh: notice a new deploy and update, gently -----
  // When a new version ships, an already-open app keeps running the old code
  // until it reloads. We watch app.js's ETag; on a change we reload if the user
  // is idle, or show an unobtrusive "Refresh" pill if they're mid-task.
  let bootTag = null, updatePending = false, reloadingForUpdate = false;

  function userBusy(){
    const ae = document.activeElement;
    return !!((homeEdit && view === 'home') || editing || settingsOpen || aiOpen || goalAI || ob || taskEdit || napFor || visWords || subName || areaMove || af || tidy || folderEdit || noteEdit || habEdit || restoring || searchOpen || tomorrowOpen || !!askChanges || !!sitting || !!morning ||
      (ae && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT' || ae.tagName === 'TEXTAREA')));
  }
  function applyUpdate(tries){
    if (reloadingForUpdate) return;
    // Never reload over a save that has not reached the account. The local
    // copy is written first, but the next load prefers the account and puts
    // it straight over the top, so the change is simply gone.
    const n = tries || 0;
    if (savePending && n < 40){ setTimeout(() => applyUpdate(n + 1), 250); return; }
    reloadingForUpdate = true;
    window.location.reload();
  }
  function showUpdatePill(){
    if (document.getElementById('ath-update')) return;
    const el = document.createElement('div');
    el.id = 'ath-update';
    const span = document.createElement('span'); span.textContent = 'Athena just updated.';
    const btn = document.createElement('button'); btn.textContent = 'Refresh';
    btn.addEventListener('click', applyUpdate);
    el.appendChild(span); el.appendChild(btn);
    document.body.appendChild(el);
  }
  function onUpdateReady(){
    updatePending = true;
    if (userBusy()) showUpdatePill(); else applyUpdate();
  }
  async function checkForUpdate(){
    try {
      const r = await fetch('./app.js', { cache: 'no-store' });
      if (!r || !r.ok) return;
      const tag = r.headers.get('etag') || r.headers.get('last-modified') || String(r.headers.get('content-length') || '');
      if (!tag) return;
      if (bootTag === null){ bootTag = tag; return; }   // record baseline once
      if (tag !== bootTag && !updatePending) onUpdateReady();
    } catch(_){ /* offline — try again later */ }
  }
  if (typeof window !== 'undefined'){
    checkForUpdate();                              // record the baseline now
    setInterval(checkForUpdate, 5 * 60 * 1000);    // and watch every 5 minutes
    // If a deferred update is pending, apply it as soon as the user goes idle.
    setInterval(() => { if (updatePending && !userBusy() && !savePending) applyUpdate(); }, 15 * 1000);
  }
})();
