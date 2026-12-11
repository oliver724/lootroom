create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique
    check (username ~ '^[A-Za-z0-9_]{3,20}$'),
  created_at timestamptz not null default now()
);

create or replace function public.handle_new_lootroom_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, username)
  values (new.id, new.raw_user_meta_data ->> 'username');
  return new;
end;
$$;

drop trigger if exists on_lootroom_user_created on auth.users;
create trigger on_lootroom_user_created
  after insert on auth.users
  for each row execute function public.handle_new_lootroom_user();

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  space_id text not null,
  channel_name text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  author_username text not null,
  content text not null check (char_length(content) between 1 and 500),
  created_at timestamptz not null default now()
);

create index if not exists messages_channel_created_at_idx
  on public.messages (space_id, channel_name, created_at desc);

create table if not exists public.message_reactions (
  message_id uuid not null references public.messages (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  emoji text not null check (emoji in ('👍', '❤️', '😂', '🎮')),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

create table if not exists public.voice_rooms (
  space_id text not null,
  channel_name text not null,
  room_name text not null unique,
  created_at timestamptz not null default now(),
  primary key (space_id, channel_name)
);

create table if not exists public.push_subscriptions (
  user_id uuid not null references auth.users (id) on delete cascade,
  endpoint text not null,
  space_id text not null,
  subscription jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, endpoint)
);

create table if not exists public.call_events (
  id uuid primary key default gen_random_uuid(),
  space_id text not null,
  channel_name text not null,
  room_name text not null,
  caller_id uuid not null references auth.users (id) on delete cascade,
  caller_username text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (expires_at > created_at and expires_at <= created_at + interval '5 minutes')
);

create table if not exists public.push_dispatches (
  event_key text primary key,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
alter table public.messages enable row level security;
alter table public.message_reactions enable row level security;
alter table public.voice_rooms enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.call_events enable row level security;
alter table public.push_dispatches enable row level security;

revoke all on public.profiles, public.messages, public.message_reactions, public.voice_rooms,
  public.push_subscriptions, public.call_events, public.push_dispatches
  from anon, authenticated;
grant usage on schema public to authenticated;
grant usage on schema public to service_role;
grant select on public.profiles to authenticated;
grant select, insert on public.messages to authenticated;
grant select, insert, delete on public.message_reactions to authenticated;
grant select, insert on public.voice_rooms to authenticated;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
grant select, insert on public.call_events to authenticated;
grant select, insert, delete on public.push_dispatches to service_role;
revoke execute on function public.handle_new_lootroom_user() from public, anon, authenticated;

drop policy if exists "Signed-in users can read profiles" on public.profiles;
create policy "Signed-in users can read profiles"
  on public.profiles for select to authenticated
  using (true);

drop policy if exists "Signed-in users can read messages" on public.messages;
create policy "Signed-in users can read messages"
  on public.messages for select to authenticated
  using (true);

drop policy if exists "Users can send messages as themselves" on public.messages;
create policy "Users can send messages as themselves"
  on public.messages for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and profiles.username = author_username
    )
  );

drop policy if exists "Signed-in users can read reactions" on public.message_reactions;
create policy "Signed-in users can read reactions"
  on public.message_reactions for select to authenticated
  using (true);

drop policy if exists "Users can react as themselves" on public.message_reactions;
create policy "Users can react as themselves"
  on public.message_reactions for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can remove their own reactions" on public.message_reactions;
create policy "Users can remove their own reactions"
  on public.message_reactions for delete to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Signed-in users can find voice rooms" on public.voice_rooms;
create policy "Signed-in users can find voice rooms"
  on public.voice_rooms for select to authenticated
  using (true);

drop policy if exists "Signed-in users can create voice rooms" on public.voice_rooms;
create policy "Signed-in users can create voice rooms"
  on public.voice_rooms for insert to authenticated
  with check (true);

drop policy if exists "Users can manage their own push subscriptions" on public.push_subscriptions;
create policy "Users can manage their own push subscriptions"
  on public.push_subscriptions for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Signed-in users can read active call events" on public.call_events;
create policy "Signed-in users can read active call events"
  on public.call_events for select to authenticated
  using (expires_at > now());

drop policy if exists "Users can create calls as themselves" on public.call_events;
create policy "Users can create calls as themselves"
  on public.call_events for insert to authenticated
  with check (
    (select auth.uid()) = caller_id
    and expires_at > now()
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and profiles.username = caller_username
    )
    and exists (
      select 1 from public.voice_rooms
      where voice_rooms.space_id = call_events.space_id
        and voice_rooms.channel_name = call_events.channel_name
        and voice_rooms.room_name = call_events.room_name
    )
  );

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages'
  ) then
    execute 'alter publication supabase_realtime add table public.messages';
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'message_reactions'
  ) then
    execute 'alter publication supabase_realtime add table public.message_reactions';
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'call_events'
  ) then
    execute 'alter publication supabase_realtime add table public.call_events';
  end if;
end;
$$;
