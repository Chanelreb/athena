-- Athena: shared houses, stage 5. Photos, and a notice when you are given a task.
--
-- Run this once in the Supabase SQL Editor, after houses.sql. Safe to run again.
-- It adds no tables and changes nothing that is already stored.

-- ---------------------------------------------------------------------------
-- Photos in a shared house are stored as house/<house id>/<file>.jpg, in the
-- same private bucket as everyone's own. Only the people in that house can see,
-- add or remove them. The rules for your own folder are untouched.

create or replace function public.is_house_file(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(path, '/', 1) = 'house'
     and exists (select 1 from public.house_members m
                  where m.user_id = auth.uid() and m.house_id::text = split_part(path, '/', 2));
$$;
revoke execute on function public.is_house_file(text) from public, anon, authenticated;
grant execute on function public.is_house_file(text) to authenticated;

drop policy if exists "read house photos"   on storage.objects;
drop policy if exists "add house photos"    on storage.objects;
drop policy if exists "remove house photos" on storage.objects;
create policy "read house photos" on storage.objects for select to authenticated
  using (bucket_id = 'note-images' and public.is_house_file(name));
create policy "add house photos" on storage.objects for insert to authenticated
  with check (bucket_id = 'note-images' and public.is_house_file(name));
create policy "remove house photos" on storage.objects for delete to authenticated
  using (bucket_id = 'note-images' and public.is_house_file(name));

-- ---------------------------------------------------------------------------
-- Somebody gives you a task. It goes on the same queue as your other nudges, so
-- it only reaches a device that has nudges turned on. It waits out your quiet
-- hours, and you can switch it off in Settings. Whatever goes wrong in here,
-- the task itself is still saved.

create or replace function public.tell_task_given() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  me      uuid := auth.uid();
  them    uuid;
  prefs   jsonb;
  giver   text;
  house   text;
  zone    text;
  wall    time;
  quiet_a time;
  quiet_b time;
  due     timestamptz := now() - interval '2 minutes';
begin
  begin
    if new.kind <> 'task' or new.deleted_at is not null or me is null then return new; end if;
    if tg_op = 'UPDATE' then
      if (new.data ->> 'who') is not distinct from (old.data ->> 'who') then return new; end if;
    end if;
    if coalesce(new.data ->> 'who', '') in ('', me::text) or (new.data ->> 'doneAt') is not null then return new; end if;

    select m.user_id into them from public.house_members m
     where m.house_id = new.house_id and m.user_id::text = new.data ->> 'who';
    if them is null then return new; end if;

    select d.data -> 'profile' into prefs from public.dashboards d where d.user_id = them;
    if (prefs -> 'nudges' ->> 'house') = 'false' then return new; end if;

    -- Quiet hours are on their own clock, so only if Athena has told us which.
    zone := coalesce(nullif(prefs ->> 'tzPin', ''), prefs ->> 'zone');
    if zone is not null then
      begin
        wall := (now() at time zone zone)::time;
        quiet_a := coalesce(prefs -> 'nudges' ->> 'quietFrom', '22:00')::time;
        quiet_b := coalesce(prefs -> 'nudges' ->> 'quietTo', '06:30')::time;
        if quiet_a <> quiet_b and (case when quiet_a < quiet_b then wall >= quiet_a and wall < quiet_b
                                        else wall >= quiet_a or wall < quiet_b end) then
          due := now() + make_interval(secs => mod(extract(epoch from (quiet_b - wall))::int + 86400, 86400));
        end if;
      exception when others then null;
      end;
    end if;

    select coalesce(nullif(m.display_name, ''), 'Someone') into giver
      from public.house_members m where m.house_id = new.house_id and m.user_id = me;
    select h.name into house from public.houses h where h.id = new.house_id;

    delete from public.push_queue q where q.user_id = them and q.tag = left('h:' || new.id, 60) and q.sent_at is null;
    insert into public.push_queue (user_id, fire_at, kind, title, body, tag, url)
    values (them, due, 'house',
            left(coalesce(giver, 'Someone') || ' gave you a task', 120),
            left(coalesce(new.data ->> 'title', 'A task') || ' (' || coalesce(house, 'a shared house') || ')', 300),
            left('h:' || new.id, 60), './');
  exception when others then null;
  end;
  return new;
end $$;
revoke execute on function public.tell_task_given() from public, anon, authenticated;

drop trigger if exists house_items_tell on public.house_items;
create trigger house_items_tell after insert or update on public.house_items
  for each row execute function public.tell_task_given();

notify pgrst, 'reload schema';

-- What you should see: 3, 1 and true.
select
  (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
      and policyname in ('read house photos', 'add house photos', 'remove house photos')) as photo_rules,
  (select count(*) from pg_trigger where tgname = 'house_items_tell') as task_notice,
  to_regclass('public.push_queue') is not null as nudges_ready;
