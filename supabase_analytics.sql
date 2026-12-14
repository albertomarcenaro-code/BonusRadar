-- ============================================================
-- BonusRadar — statistiche anonime (passo 1)
--
-- Solo conteggi aggregati: nessun dato personale, nessun cookie.
--   · analytics_events  eventi grezzi, senza IP, email, user id o user agent
--   · analytics_daily   aggregati per giorno, letti da /admin/stats
--   · analytics_rollup  funzione idempotente che aggrega e cancella i vecchi
--
-- RLS attiva e nessuna policy: leggono e scrivono solo il Worker (service role)
-- e la funzione. `anon` e `authenticated` non hanno accesso.
--
-- Conservazione: eventi grezzi 30 giorni, aggregati 400 giorni.
-- ============================================================

create table if not exists public.analytics_events (
  id bigint generated always as identity primary key,
  day date not null default ((now() at time zone 'utc')::date),
  occurred_at timestamptz not null default now(),
  -- SHA-256(id sessione + giorno + sale): unisce gli eventi della stessa
  -- sessione, non segue una persona nei giorni.
  session_hash text not null check (length(session_hash) between 16 and 64),
  event text not null check (
    event in ('page_view', 'search', 'filter', 'bonus_open', 'auth_start', 'profile_saved')
  ),
  path text check (path is null or length(path) <= 80),
  category text check (category is null or length(category) <= 40),
  audience text check (audience is null or audience in ('persona', 'impresa')),
  country char(2) check (country is null or country ~ '^[A-Z]{2}$'),
  duration_bucket text check (
    duration_bucket is null or duration_bucket in ('0-30s', '30s-2m', '2m-5m', '5m+')
  )
);

create index if not exists analytics_events_day_idx on public.analytics_events (day);
create index if not exists analytics_events_day_event_idx on public.analytics_events (day, event);
create index if not exists analytics_events_day_category_idx on public.analytics_events (day, category);

create table if not exists public.analytics_daily (
  day date primary key,
  sessions integer not null default 0,
  events integer not null default 0,
  page_views integer not null default 0,
  searches integer not null default 0,
  bonus_opens integer not null default 0,
  auth_starts integer not null default 0,
  profile_saves integer not null default 0,
  categories jsonb not null default '{}'::jsonb,
  audiences jsonb not null default '{}'::jsonb,
  countries jsonb not null default '{}'::jsonb,
  durations jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.analytics_events enable row level security;
alter table public.analytics_daily enable row level security;

-- Nessuna policy: accesso solo con la service role del Worker.
revoke all on public.analytics_events from anon, authenticated;
revoke all on public.analytics_daily from anon, authenticated;
revoke all on sequence public.analytics_events_id_seq from anon, authenticated;

-- ------------------------------------------------------------
-- Rollup: aggrega un giorno e ripulisce i dati vecchi.
-- Idempotente: rieseguirla sullo stesso giorno dà gli stessi numeri.
-- ------------------------------------------------------------
create or replace function public.analytics_rollup(p_day date default ((now() at time zone 'utc')::date))
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.analytics_daily as d (
    day, sessions, events, page_views, searches, bonus_opens, auth_starts, profile_saves,
    categories, audiences, countries, durations, updated_at
  )
  select
    p_day,
    (select count(distinct session_hash) from public.analytics_events where day = p_day)::int,
    (select count(*) from public.analytics_events where day = p_day)::int,
    -- La riga di chiusura sessione porta solo la durata: non è una pagina vista.
    (select count(*) from public.analytics_events
      where day = p_day and event = 'page_view' and duration_bucket is null)::int,
    (select count(*) from public.analytics_events where day = p_day and event = 'search')::int,
    (select count(*) from public.analytics_events where day = p_day and event = 'bonus_open')::int,
    (select count(*) from public.analytics_events where day = p_day and event = 'auth_start')::int,
    (select count(*) from public.analytics_events where day = p_day and event = 'profile_saved')::int,
    (select coalesce(jsonb_object_agg(category, n), '{}'::jsonb) from (
      select category, count(*)::int as n from public.analytics_events
      where day = p_day and category is not null group by category
    ) c),
    (select coalesce(jsonb_object_agg(audience, n), '{}'::jsonb) from (
      select audience, count(*)::int as n from public.analytics_events
      where day = p_day and audience is not null group by audience
    ) a),
    (select coalesce(jsonb_object_agg(country, n), '{}'::jsonb) from (
      select country, count(*)::int as n from public.analytics_events
      where day = p_day and country is not null group by country
    ) k),
    (select coalesce(jsonb_object_agg(duration_bucket, n), '{}'::jsonb) from (
      select duration_bucket, count(*)::int as n from public.analytics_events
      where day = p_day and duration_bucket is not null group by duration_bucket
    ) t),
    now()
  on conflict (day) do update set
    sessions = excluded.sessions,
    events = excluded.events,
    page_views = excluded.page_views,
    searches = excluded.searches,
    bonus_opens = excluded.bonus_opens,
    auth_starts = excluded.auth_starts,
    profile_saves = excluded.profile_saves,
    categories = excluded.categories,
    audiences = excluded.audiences,
    countries = excluded.countries,
    durations = excluded.durations,
    updated_at = now();

  -- Conservazione: 30 giorni di eventi grezzi, 400 di aggregati.
  delete from public.analytics_events where day < current_date - 30;
  delete from public.analytics_daily where day < current_date - 400;
end;
$$;

revoke all on function public.analytics_rollup(date) from public, anon, authenticated;
grant execute on function public.analytics_rollup(date) to service_role;
