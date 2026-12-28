-- Athena: proof that shared houses keep people out who should be out.
--
-- Run houses.sql first. Then run this in the Supabase SQL Editor. It makes
-- three pretend people, tries things as each of them, and then undoes all of
-- it, so nothing is left behind and no real row is touched.
--
-- What you should see: a table where every line says PASS.

create or replace function pg_temp.be(who uuid, mail text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', who, 'email', mail, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', who::text, true);
  perform set_config('role', 'authenticated', true);
end $$;

create or replace function pg_temp.refused(sql text) returns boolean
language plpgsql as $$
declare n bigint;
begin
  execute sql;
  get diagnostics n = row_count;
  return n = 0;
exception when others then
  return true;
end $$;

create or replace function pg_temp.house_check()
returns table (checked text, result text)
language plpgsql as $$
declare
  a uuid := gen_random_uuid();  -- makes the house
  b uuid := gen_random_uuid();  -- is invited
  c uuid := gen_random_uuid();  -- a stranger
  am text := 'check-a-' || a || '@example.invalid';
  bm text := 'check-b-' || b || '@example.invalid';
  cm text := 'check-c-' || c || '@example.invalid';
  h uuid; inv uuid;
  names text[] := '{}';
  oks boolean[] := '{}';
  n int;
  ok boolean;
begin
  begin
    insert into auth.users (id, email, email_confirmed_at, aud, role)
      values (a, am, now(), 'authenticated', 'authenticated'),
             (b, bm, now(), 'authenticated', 'authenticated'),
             (c, cm, now(), 'authenticated', 'authenticated');

    perform pg_temp.be(a, am);
    h := public.create_house('Check house', '["tasks"]'::jsonb, 'A');
    insert into public.house_items (house_id, id, kind, data) values (h, 't1', 'task', '{"title":"Bins"}');
    insert into public.house_invites (house_id, email, invited_by) values (h, bm, a);
    names := array_append(names, 'The maker can make a house, add to it and invite'); oks := oks || true;

    perform pg_temp.be(c, cm);
    select count(*) into n from public.houses;
    names := array_append(names, 'A stranger sees no house'); oks := oks || (n = 0);
    select count(*) into n from public.house_items;
    names := array_append(names, 'A stranger sees nothing in it'); oks := oks || (n = 0);
    select count(*) into n from public.house_members;
    names := array_append(names, 'A stranger cannot see who is in it'); oks := oks || (n = 0);
    select count(*) into n from public.house_invites;
    names := array_append(names, 'A stranger cannot see who was invited'); oks := oks || (n = 0);
    select count(*) into n from public.my_invites();
    names := array_append(names, 'A stranger is offered no invitation'); oks := oks || (n = 0);
    names := array_append(names, 'A stranger cannot add themselves'); oks := oks ||
      pg_temp.refused(format('insert into public.house_members (house_id, user_id) values (%L, %L)', h, c));
    names := array_append(names, 'A stranger cannot add a thing'); oks := oks ||
      pg_temp.refused(format('insert into public.house_items (house_id, id, kind) values (%L, ''x'', ''task'')', h));
    names := array_append(names, 'A stranger cannot change a thing'); oks := oks ||
      pg_temp.refused(format('update public.house_items set data = ''{}'' where house_id = %L', h));
    names := array_append(names, 'A stranger cannot close the house'); oks := oks ||
      pg_temp.refused(format('delete from public.houses where id = %L', h));
    names := array_append(names, 'A stranger cannot invite'); oks := oks ||
      pg_temp.refused(format('insert into public.house_invites (house_id, email, invited_by) values (%L, ''x@example.invalid'', %L)', h, c));

    perform pg_temp.be(a, am);
    select i.id into inv from public.house_invites i where i.house_id = h;
    perform pg_temp.be(c, cm);
    names := array_append(names, 'A stranger cannot use somebody else''s invitation'); oks := oks ||
      pg_temp.refused(format('select public.join_house(%L, ''C'')', inv));

    perform pg_temp.be(b, bm);
    select count(*) into n from public.my_invites();
    names := array_append(names, 'The invited person is offered it'); oks := oks || (n = 1);
    select count(*) into n from public.house_items;
    names := array_append(names, 'Before joining they see nothing'); oks := oks || (n = 0);
    perform public.join_house(inv, 'B');
    select count(*) into n from public.house_items;
    names := array_append(names, 'After joining they see everything in it'); oks := oks || (n = 1);
    update public.house_items set data = data || jsonb_build_object('who', b) where house_id = h and id = 't1';
    select (updated_by = b) into ok from public.house_items where house_id = h and id = 't1';
    names := array_append(names, 'They can change things, and it records who did'); oks := oks || coalesce(ok, false);
    names := array_append(names, 'They cannot rename the house'); oks := oks ||
      pg_temp.refused(format('update public.houses set name = ''Mine'' where id = %L', h));
    names := array_append(names, 'They cannot make themselves the maker'); oks := oks ||
      pg_temp.refused(format('update public.houses set made_by = %L where id = %L', b, h));
    names := array_append(names, 'They cannot invite'); oks := oks ||
      pg_temp.refused(format('insert into public.house_invites (house_id, email, invited_by) values (%L, ''y@example.invalid'', %L)', h, b));
    names := array_append(names, 'They cannot remove the maker'); oks := oks ||
      pg_temp.refused(format('select public.remove_member(%L, %L)', h, a));
    names := array_append(names, 'Things are never wiped, only marked deleted'); oks := oks ||
      pg_temp.refused(format('delete from public.house_items where house_id = %L', h));
    names := array_append(names, 'Nobody can reset their assistant count'); oks := oks ||
      pg_temp.refused('delete from public.ai_usage');
    names := array_append(names, 'The assistant limit stops at the limit'); oks := oks ||
      (public.use_ai(1, 2) and public.use_ai(1, 2) and not public.use_ai(1, 2));

    perform pg_temp.be(a, am);
    names := array_append(names, 'The maker cannot walk out and leave it ownerless'); oks := oks ||
      pg_temp.refused(format('select public.leave_house(%L)', h));
    perform public.remove_member(h, b);
    select (data ? 'who') into ok from public.house_items where house_id = h and id = 't1';
    names := array_append(names, 'When someone is removed their task is for anyone again'); oks := oks || (not ok);
    perform pg_temp.be(b, bm);
    select count(*) into n from public.house_items;
    names := array_append(names, 'A removed person sees nothing'); oks := oks || (n = 0);

    perform set_config('role', 'anon', true);
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
    names := array_append(names, 'Signed out, the houses cannot be read at all'); oks := oks ||
      pg_temp.refused('select * from public.houses');
    names := array_append(names, 'Signed out, no house can be made'); oks := oks ||
      pg_temp.refused('select public.create_house(''x'', ''[]'', ''x'')');

    -- Undoes everything above. The answers are held in variables, which stay.
    raise exception using errcode = 'P0099', message = 'undo';
  exception
    when sqlstate 'P0099' then null;
    when others then
      names := names || ('The check stopped early: ' || sqlerrm); oks := oks || false;
  end;

  return query
    select u.name, case when u.ok then 'PASS' else 'FAIL' end
      from unnest(names, oks) as u(name, ok);
end $$;

select * from pg_temp.house_check();
