/* Shared houses, stage 1: what the database script and the assistant promise.
   Run houses-check.sql in Supabase for the proof against a real database. */
const fs = require('fs');
const read = f => fs.readFileSync(__dirname + '/../' + f, 'utf8');
const sql = read('houses.sql'), ai = read('api/ai.js');
let passed = 0, failed = 0;
const ok = (what, yes) => { if (yes) passed++; else { failed++; console.log('FAIL ' + what); } };

const tables = [...sql.matchAll(/create table if not exists public\.(\w+)/g)].map(m => m[1]);
ok('five tables', tables.join() === 'houses,house_members,house_invites,house_items,ai_usage');
tables.forEach(t => ok(t + ' has row level security', new RegExp('alter table public\\.' + t + '\\s+enable row level security').test(sql)));
tables.forEach(t => ok(t + ' is closed to signed out people', new RegExp('revoke all on [^;]*public\\.' + t + '\\b[^;]*from anon').test(sql)));
const fns = sql.split(/create or replace function /).slice(1);
fns.forEach(f => { const head = f.slice(0, f.indexOf('$$')), name = head.slice(0, head.indexOf('('));
  ok(name + ' pins its search path', /set search_path = ''/.test(head)); });
ok('nobody can insert themselves into a house', !/grant[^;]*insert[^;]*on public\.house_members/.test(sql));
ok('nobody can change who made a house', !/grant update \([^)]*made_by/.test(sql));
ok('things are never hard deleted by a person', !/grant[^;]*\bdelete\b[^;]*on public\.house_items/.test(sql));
ok('the internal remover is not callable', !/grant execute on function[^;]*drop_member/.test(sql));
ok('My House is left alone', !/dashboards/.test(sql.replace(/--.*$/gm, '')));

const at = s => ai.indexOf(s);
ok('the limit is checked after sign in and before the model', at('await signedInUser(req)') > 0 && at('!(await withinDailyLimit') > at('await signedInUser(req)') && at('!(await withinDailyLimit') < at('client.messages.parse'));
ok('a missing limit function never blocks the assistant', /if \(!r\.ok\) return true;/.test(ai) && /catch \(_\)\{ return true; \}/.test(ai));

if (failed){ console.log(failed + ' FAILED'); process.exit(1); }
console.log(passed + ' house foundation tests pass');
