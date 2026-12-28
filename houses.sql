-- Athena: shared houses, and a daily limit on the assistant.
--
-- Run this once in the Supabase SQL Editor. Safe to run again: it checks
-- before it creates, and it never touches a row that is already there.
--
-- The plan is in SPEC-houses.md. My House is not here: it stays in
-- public.dashboards exactly as it is. These tables only hold shared houses,
-- one row per thing, so that two people changing two things never collide.

create table if not exists public.houses (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(btrim(name)) between 1 and 60),
  rooms      jsonb not null default '[]'::jsonb check (pg_column_size(rooms) < 20000),
  made_by    uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.house_members (
  house_id     uuid not null references public.houses (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 40),
  colour       text not null default '' check (char_length(colour) <= 20),
  joined_at    timestamptz not null default now(),
  primary key (house_id, user_id)
);
create index if not exists house_members_user on public.house_members (user_id);

create table if not exists public.house_invites (
  id         uuid primary key default gen_random_uuid(),
  house_id   uuid not null references public.houses (id) on delete cascade,
  email      text not null check (email = lower(btrim(email)) and char_length(email) between 3 and 254),
  invited_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  unique (house_id, email)
);
create index if not exists house_invites_email on public.house_invites (email);

create table if not exists public.house_items (
  house_id   uuid not null references public.houses (id) on delete cascade,
  id         text not null check (char_length(id) between 1 and 40),
  kind       text not null check (char_length(kind) between 1 and 30),
  data       jsonb not null default '{}'::jsonb check (pg_column_size(data) < 100000),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  deleted_at timestamptz,
  primary key (house_id, id)
);
create index if not exists house_items_changed on public.house_items (house_id, updated_at);

-- Who changed a thing, and when, is stamped here rather than taken on trust
-- from whoever is sending it.
create or replace function public.stamp_house_item() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;

drop trigger if exists house_items_stamp on public.house_items;
create trigger house_items_stamp before insert or update on public.house_items
  for each row execute function public.stamp_house_item();

-- ---------------------------------------------------------------------------
-- Who is in a house. These two run with the owner's rights on purpose: a rule
-- on house_members that reads house_members would call itself for ever.

create or replace function public.is_house_member(h uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.house_members m
                 where m.house_id = h and m.user_id = auth.uid());
$$;

create or replace function public.is_house_maker(h uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.houses x
                 where x.id = h and x.made_by = auth.uid())
     and public.is_house_member(h);
$$;

-- ---------------------------------------------------------------------------
-- Row level security is the whole privacy model, as it is for dashboards.

alter table public.houses        enable row level security;
alter table public.house_members enable row level security;
alter table public.house_invites enable row level security;
alter table public.house_items   enable row level security;

-- Only what is listed here can be done at all. Notably: nobody can put
-- themselves into a house, and nobody can change who made it.
revoke all on public.houses, public.house_members, public.house_invites, public.house_items
  from anon, authenticated;

grant select, delete         on public.houses        to authenticated;
grant update (name, rooms)   on public.houses        to authenticated;
grant select                 on public.house_members to authenticated;
grant update (display_name, colour) on public.house_members to authenticated;
grant select, delete         on public.house_invites to authenticated;
grant insert (house_id, email, invited_by) on public.house_invites to authenticated;
grant select                 on public.house_items   to authenticated;
grant insert (house_id, id, kind, data, deleted_at) on public.house_items to authenticated;
grant update (kind, data, deleted_at) on public.house_items to authenticated;

drop policy if exists "members see the house"  on public.houses;
drop policy if exists "maker changes house"    on public.houses;
drop policy if exists "maker closes house"     on public.houses;
create policy "members see the house" on public.houses for select using (public.is_house_member(id));
create policy "maker changes house"   on public.houses for update
  using (public.is_house_maker(id)) with check (public.is_house_maker(id));
create policy "maker closes house"    on public.houses for delete using (public.is_house_maker(id));

drop policy if exists "members see each other" on public.house_members;
drop policy if exists "change own name"        on public.house_members;
create policy "members see each other" on public.house_members for select
  using (public.is_house_member(house_id));
create policy "change own name" on public.house_members for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "maker sees invites"     on public.house_invites;
drop policy if exists "maker invites"          on public.house_invites;
drop policy if exists "maker withdraws invite" on public.house_invites;
create policy "maker sees invites" on public.house_invites for select
  using (public.is_house_maker(house_id));
create policy "maker invites" on public.house_invites for insert
  with check (public.is_house_maker(house_id) and invited_by = auth.uid());
create policy "maker withdraws invite" on public.house_invites for delete
  using (public.is_house_maker(house_id));

drop policy if exists "members read things"   on public.house_items;
drop policy if exists "members add things"    on public.house_items;
drop policy if exists "members change things" on public.house_items;
create policy "members read things" on public.house_items for select
  using (public.is_house_member(house_id));
create policy "members add things" on public.house_items for insert
  with check (public.is_house_member(house_id));
create policy "members change things" on public.house_items for update
  using (public.is_house_member(house_id)) with check (public.is_house_member(house_id));
-- No delete rule. A thing is marked as deleted, so it can be brought back.

-- ---------------------------------------------------------------------------
-- The few things that change who is in a house. Each checks for itself.

create or replace function public.create_house(p_name text, p_rooms jsonb, p_display text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare h uuid;
begin
  if auth.uid() is null then raise exception 'Please sign in first.'; end if;
  if (select count(*) from public.houses where made_by = auth.uid()) >= 20 then
    raise exception 'That is as many houses as one person can make.';
  end if;
  insert into public.houses (name, rooms, made_by)
    values (btrim(p_name), coalesce(p_rooms, '[]'::jsonb), auth.uid())
    returning id into h;
  insert into public.house_members (house_id, user_id, display_name)
    values (h, auth.uid(), left(btrim(coalesce(p_display, '')), 40));
  return h;
end $$;

-- The address an invitation is matched against has to be one Supabase has
-- confirmed belongs to the person signed in.
create or replace function public.my_email() returns text
language sql stable security definer set search_path = '' as $$
  select lower(u.email) from auth.users u
   where u.id = auth.uid() and u.email_confirmed_at is not null;
$$;

create or replace function public.my_invites()
returns table (invite_id uuid, house_id uuid, house_name text, rooms jsonb, invited_by_name text)
language sql stable security definer set search_path = '' as $$
  select i.id, h.id, h.name, h.rooms, coalesce(m.display_name, '')
    from public.house_invites i
    join public.houses h on h.id = i.house_id
    left join public.house_members m on m.house_id = i.house_id and m.user_id = i.invited_by
   where i.email = public.my_email() and i.expires_at > now();
$$;

create or replace function public.join_house(p_invite uuid, p_display text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare h uuid;
begin
  select i.house_id into h from public.house_invites i
   where i.id = p_invite and i.email = public.my_email() and i.expires_at > now();
  if h is null then raise exception 'That invitation is not open any more.'; end if;
  insert into public.house_members (house_id, user_id, display_name)
    values (h, auth.uid(), left(btrim(coalesce(p_display, '')), 40))
    on conflict do nothing;
  delete from public.house_invites where id = p_invite;
  return h;
end $$;

create or replace function public.decline_invite(p_invite uuid)
returns void language sql security definer set search_path = '' as $$
  delete from public.house_invites where id = p_invite and email = public.my_email();
$$;

-- Somebody going. What they added stays. Anything that was theirs to do goes
-- back to being for anyone.
create or replace function public.drop_member(h uuid, who uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.house_items set data = data - 'who'
   where house_id = h and data ->> 'who' = who::text;
  delete from public.house_members where house_id = h and user_id = who;
end $$;

create or replace function public.leave_house(p_house uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_house_member(p_house) then raise exception 'You are not in that house.'; end if;
  if public.is_house_maker(p_house) then
    if (select count(*) from public.house_members where house_id = p_house) > 1 then
      raise exception 'Hand the house to someone else first, or close it.';
    end if;
    delete from public.houses where id = p_house;
    return;
  end if;
  perform public.drop_member(p_house, auth.uid());
end $$;

create or replace function public.remove_member(p_house uuid, p_user uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_house_maker(p_house) then raise exception 'Only the person who made the house can do that.'; end if;
  if p_user = auth.uid() then raise exception 'To go yourself, leave the house.'; end if;
  perform public.drop_member(p_house, p_user);
end $$;

create or replace function public.hand_over(p_house uuid, p_to uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_house_maker(p_house) then raise exception 'Only the person who made the house can do that.'; end if;
  if not exists (select 1 from public.house_members where house_id = p_house and user_id = p_to) then
    raise exception 'They are not in this house.';
  end if;
  update public.houses set made_by = p_to where id = p_house;
end $$;

-- ---------------------------------------------------------------------------
-- A daily limit on the assistant, per person. The key that pays for it is
-- shared, so one heavy user should not be able to run it up without end.
-- Nobody can read or write this table directly; the function only counts up.

create table if not exists public.ai_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day     date not null,
  used    int  not null default 0,
  primary key (user_id, day)
);
alter table public.ai_usage enable row level security;
revoke all on public.ai_usage from anon, authenticated;

create or replace function public.use_ai(p_cost int, p_limit int)
returns boolean language plpgsql security definer set search_path = '' as $$
declare c int := least(greatest(coalesce(p_cost, 1), 1), 10);
        total int;
begin
  if auth.uid() is null then return false; end if;
  insert into public.ai_usage (user_id, day) values (auth.uid(), current_date)
    on conflict do nothing;
  update public.ai_usage set used = used + c
   where user_id = auth.uid() and day = current_date and used + c <= p_limit
   returning used into total;
  return total is not null;
end $$;

-- ---------------------------------------------------------------------------
-- Functions are open to everyone unless told otherwise.

revoke execute on function
  public.is_house_member(uuid), public.is_house_maker(uuid), public.my_email(),
  public.create_house(text, jsonb, text), public.my_invites(), public.join_house(uuid, text),
  public.decline_invite(uuid), public.drop_member(uuid, uuid), public.leave_house(uuid),
  public.remove_member(uuid, uuid), public.hand_over(uuid, uuid), public.use_ai(int, int),
  public.stamp_house_item()
  from public, anon, authenticated;

grant execute on function
  public.is_house_member(uuid), public.is_house_maker(uuid),
  public.create_house(text, jsonb, text), public.my_invites(), public.join_house(uuid, text),
  public.decline_invite(uuid), public.leave_house(uuid),
  public.remove_member(uuid, uuid), public.hand_over(uuid, uuid), public.use_ai(int, int)
  to authenticated;

notify pgrst, 'reload schema';
