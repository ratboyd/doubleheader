-- Doubleheader Supabase schema
-- Run once in the Supabase SQL editor

create table if not exists public.user_preferences (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  home_city     text,
  travel_cities text[]  default '{}',
  artists       text[]  default '{}',
  teams         text[]  default '{}',
  genres        text[]  default '{}',
  leagues       text[]  default '{}',
  comedy        boolean default false,
  date_start    date,
  date_end      date,
  updated_at    timestamptz default now(),
  unique(user_id)
);

-- Migration for existing databases (the columns above were added after launch).
-- The frontend's savePreferences() writes comedy/date_start/date_end on every save;
-- if these columns are absent, PostgREST rejects the WHOLE upsert and NOTHING
-- persists — not even home_city/travel_cities. Run once; safe to re-run.
alter table public.user_preferences add column if not exists comedy     boolean default false;
alter table public.user_preferences add column if not exists date_start date;
alter table public.user_preferences add column if not exists date_end   date;

create table if not exists public.seen_events (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  tm_event_id  text not null,
  event_city   text,
  event_name   text,
  alerted_at   timestamptz default now(),
  unique(user_id, tm_event_id)
);

alter table public.user_preferences enable row level security;
alter table public.seen_events enable row level security;

create policy "Users manage own preferences"
  on public.user_preferences for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users read own seen_events"
  on public.seen_events for select
  using (auth.uid() = user_id);

create index if not exists idx_prefs_home_city     on public.user_preferences(home_city);
create index if not exists idx_prefs_travel_cities  on public.user_preferences using gin(travel_cities);
create index if not exists idx_seen_events_user     on public.seen_events(user_id, tm_event_id);

-- NOTE: no "service role" policy here. The service role key (used by the
-- Netlify functions) BYPASSES RLS and needs none. A previous version created
-- "Service role manages seen_events ... using (true) with check (true)", but a
-- policy without a role applies to EVERY role, so it made this table readable
-- and writable with the public anon key. Remove it on existing databases:
drop policy if exists "Service role manages seen_events" on public.seen_events;

-- Outbound click tracking (ticket / flight / hotel links) — written by the
-- /api/track Netlify function with the service role. RLS is enabled with NO
-- public policies on purpose: the service role bypasses RLS, and the anon key
-- gets nothing. (Do NOT copy the seen_events using(true) pattern above — that
-- policy applies to every role and exposes the table to the public anon key.)
create table if not exists public.outbound_clicks (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null,   -- ticket | flight | hotel
  domain     text,            -- destination hostname (ticketmaster.com, booking.com, ...)
  city       text,            -- trip card city the click came from
  clicked_at timestamptz default now()
);
alter table public.outbound_clicks enable row level security;
create index if not exists idx_outbound_clicks_at on public.outbound_clicks(clicked_at);

-- Page views and searches (first-party visit counting) — written by /api/track
-- with the service role. No cookies, no IP addresses: `visitor` is a hash that
-- changes daily. RLS on with NO public policies, so the public key can't read it.
create table if not exists public.page_views (
  id       uuid primary key default gen_random_uuid(),
  at       timestamptz default now(),
  kind     text not null,   -- view | search
  visitor  text,            -- anonymous daily-rotating code
  source   text,            -- referring site or ?utm_source= (reddit.com, news.ycombinator.com, ...)
  country  text,            -- 2-letter country code
  device   text             -- mobile | tablet | desktop
);
alter table public.page_views enable row level security;
create index if not exists idx_page_views_at on public.page_views(at);
