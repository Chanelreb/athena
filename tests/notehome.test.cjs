/* One set of folders.

   Notes had folders of their own beside the areas in the menu. These hold the
   join: a note lives in one place, the same place a task would, and moving the
   old folders across never loses a note, never picks for her when a note is in
   two places, and never throws a folder's name away without saying it as a tag. */
const fs = require('fs'), path = require('path');
const app = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
let bad = 0, n = 0;
const ok = (name, got, want) => {
  n++;
  const g = JSON.stringify(got), w = JSON.stringify(want === undefined ? true : want);
  if (g !== w){ bad++; console.log('FAIL ' + name + '\n  got  ' + g + '\n  want ' + w); }
};
const cut = (from, to) => {
  const a = app.indexOf(from), b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('not found: ' + from);
  return app.slice(a, b);
};
const world = S => new Function('S', `
  let i = 0, openFolder = 'x', undone = 0, drew = 0; const uid8 = () => 'n' + (++i), freshColor = () => '#111111', famName = () => 'Family', SUB_MAX = 32, FOLDER_MAX = 32;
  const notesAll = () => S.notes, markUndo = () => undone++, save = () => {}, render = () => drew++, app = { querySelector: () => null }, esc = s => s, noteHeadline = n => n.title;
  const subsOf = cid => ((S.categories.find(c => c.id === cid) || {}).subs) || [], touchNote = () => {}, tagSel = [], TAGS = 0;
  ${cut("  const PLACES = [", "  const catLine = ")}
  ${cut("  const homeOf = n => {", "  /* Renaming across every note")}
  ${cut("  function noteFile(n, key){", "  // A tag that names one of your categories")}
  ${cut("  function refile(cid, to){", "  function areaInto(cid, to){")}
  return { homeOf, notesIn, folderName, folderPath, folderAdd, folderRename, noteFile, tidyGuess, tidyLands, tidyGo, tidyTorn,
    open(to, pick){ tidy = { to: to || {}, pick: pick || {}, tried: false }; oldFolders().forEach(f => { if (!(f.id in tidy.to)) tidy.to[f.id] = tidyGuess(f); }); return tidy; }, now: () => ({ tidy, openFolder, undone }) };`)(S);
const N = (id, o) => Object.assign({ id, title: 'n' + id, tags: [], folder: null }, o);
const fresh = () => ({
  categories: [{ id: 'fam', label: 'Family', subs: [{ id: 'rec', label: 'Recipes' }, { id: 'kid', label: 'Kids' }] }, { id: 'wk', label: 'Work' }],
  folders: [{ id: 'f1', name: 'recipes' }, { id: 'f2', name: 'Ideas' }, { id: 'f3', name: 'Work' }, { id: 'f4', name: 'Books' }, { id: 'f5', name: 'Trips' }],
  notes: [N(1, { folder: 'f1', tags: ['Recipes', 'slow'] }), N(2, { folder: 'f1', area: 'fam' }), N(3, { folder: 'f1', area: 'fam', sub: 'kid' }), N(4, { folder: 'f2', area: 'wk' }), N(5, { folder: 'f3' }),
    N(6, { folder: 'f5', archived: true }), N(7), N(8, { area: 'gone' }), N(9, { folder: 'f5', area: 'wk' })],
  tasks: [], habits: [], goals: [], routines: [], events: [], countdowns: []
});
let S = fresh(), w = world(S);

// ---- where a note is
ok('in a part', w.homeOf({ area: 'fam', sub: 'kid' }), 'fam|kid');
ok('a part that has gone falls back to its area', w.homeOf({ area: 'fam', sub: 'zz' }), 'fam');
ok('an area that has gone is not filed', w.homeOf(S.notes[7]), null);
ok('an area counts what is in its parts', w.notesIn('fam').map(x => x.id), [2, 3]);
ok('a part counts only itself', w.notesIn('fam|kid').map(x => x.id), [3]);
ok('the name in full', w.folderPath('fam|kid'), 'Family \u203a Kids');

// ---- the guesses
ok('the same name is the same folder, whatever the case', w.tidyGuess(S.folders[0]), 'to:fam|rec');
ok('or the same area', w.tidyGuess(S.folders[2]), 'to:wk');
ok('otherwise a new part of where its notes were shown', w.tidyGuess(S.folders[1]), 'in:wk');
ok('and no guess where there is nothing to go on', w.tidyGuess(S.folders[3]), '');

// ---- moving
w.open();
ok('a note shown in the area of its new part is not in two places, one in another part is', w.tidyTorn(S.folders[0]).map(x => x.id), [3]);
let was = JSON.stringify(S);
w.tidyGo();
ok('nothing moves until every folder and every note has an answer', [JSON.stringify(S) === was, w.now().tidy.tried, w.now().undone], [true, true, 0]);
w.open({ f4: 'none', f5: 'own' }, { 3: 'a', 9: 'f' }); w.tidyGo();
const at = id => { const x = S.notes.find(y => y.id === id); return [w.homeOf(x), x.tags]; };
ok('every note is still here', S.notes.length, 9);
ok('and none names an old folder', S.notes.some(x => x.folder), false);
ok('the old folders are gone, with one undo for the lot', [S.folders, w.now().undone, w.now().tidy], [[], 1, null]);
ok('filed, and the tag that said the same thing goes', at(1), ['fam|rec', ['slow']]);
ok('from the area into its part', at(2)[0], 'fam|rec');
ok('kept where it was, the folder name becomes a tag', at(3), ['fam|kid', ['recipes']]);
ok('into a new part', [at(4)[0], S.categories[1].subs[0].label], ['wk|' + S.categories[1].subs[0].id, 'Ideas']);
ok('into the area itself', at(5)[0], 'wk');
ok('an area of its own, archived notes too', [S.categories[2].label, at(6)[0], at(9)[0]], ['Trips', S.categories[2].id, S.categories[2].id]);
ok('an unfiled note stays unfiled', at(7)[0], null);
S = fresh(); w = world(S); w.open({ f1: 'none', f2: 'none', f3: 'none', f4: 'none', f5: 'none' }); w.tidyGo();
ok('not filed keeps the name as a tag, and keeps an area it had', [at(5), at(4)], [[null, ['Work']], ['wk', ['Ideas']]]);

// ---- making and renaming
S = fresh(); w = world(S);
ok('a name already there is that one, not a second', w.folderAdd(' kids ', 'fam'), 'fam|kid');
ok('one that stands alone is an area', [w.folderAdd('House', '+own'), S.categories[2].label], ['c_n1', 'House']);
ok('renaming renames the part in the menu', [w.folderRename('fam|kid', 'Children'), S.categories[0].subs[1].label], ['fam|kid', 'Children']);
S.tasks = [{ cat: 'fam', sub: 'kid' }];
ok('onto another merges them, tasks and all', [w.folderRename('fam|kid', 'Recipes'), S.tasks[0].sub, S.categories[0].subs.length, S.notes[2].sub], ['fam|rec', 'rec', 1, 'rec']);

// ---- how it is wired
ok('one question in a note, not two', [/id="ne_area"/.test(app), /id="ne_folder"/.test(app)], [true, false]);
ok('nothing makes an old folder', /S\.folders = [^[(]*concat/.test(app), false);
ok('a sync cannot land halfway through sorting', /\|\| tidy \|\| folderEdit \|\| noteEdit/.test(app));
console.log(bad ? bad + ' of ' + n + ' failed' : n + ' note folder tests pass'); process.exit(bad ? 1 : 0);
