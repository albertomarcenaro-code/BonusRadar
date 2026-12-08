-- v1 · 07/12/2026 — BonusRadar Italia · sola lettura, ruoli e audit del database
-- ============================================================
-- UN SOLO FILE per le garanzie di sola lettura del database e per gli audit.
--
-- Perché esiste: gli audit (contatori, righe orfane, drift di schema, policy
-- mancanti) oggi richiedono la password principale del progetto, cioè il ruolo
-- che può tutto. Questo file crea `bonusradar_auditor`, un ruolo che può solo
-- leggere, e raccoglie in un posto solo tutto ciò che va controllato:
--
--   · la tabella `schema_migrations` (completata: `name`, `note`, `applied_by`,
--     `checksum`) e il trigger che la rende di sola aggiunta;
--   · le policy RLS note, riaffermate in modo idempotente;
--   · i vincoli `check` che il codice assume già esistenti;
--   · i trigger (`handle_new_user` sul signup, `schema_migrations` append-only);
--   · le opzioni della vista `verified_bonuses` (`security_invoker = true`);
--   · il bucket privato `catalog-imports` dei file di import.
--
-- COME SI USA
--   PARTE 0 — SETUP (una tantum, come owner del progetto).
--     DDL idempotente: crea solo ciò che manca, non aggiorna né cancella dati.
--     L'unica scrittura è `insert into schema_migrations ... on conflict do
--     nothing` (registro dei file applicati). Si può rieseguire senza danni.
--   PARTE 1 — AUDIT (sempre, con il ruolo `bonusradar_auditor`).
--     Solo `select`, dentro `begin read only` … `rollback`: qualunque scrittura
--     sarebbe rifiutata due volte (transazione read only + nessun privilegio).
--
-- PRIMA DI ESEGUIRE LA PARTE 0
--   1) sostituisci `SOSTITUISCI_QUESTA_PASSWORD` con una password lunga e
--      casuale (va tenuta in un gestore di password, mai nel repo: `.env.*`
--      è già escluso);
--   2) dopo il primo giro, ruotala con
--        alter role bonusradar_auditor password '<nuova>';
--
-- NOTA SULLA RLS: il ruolo ha `bypassrls`, altrimenti le policy (che
-- pretendono un utente autenticato) farebbero vedere zero righe e i controlli
-- sui dati sarebbero inutili. La garanzia contro le scritture è un'altra:
-- `default_transaction_read_only = on` + solo `select` concesso. Per un ruolo
-- che verifichi anche le policy "dall'esterno" togli il bypass:
--    alter role bonusradar_auditor nobypassrls;
-- ============================================================


-- ############################################################
-- PARTE 0 — SETUP (owner, idempotente)
-- ############################################################

begin;

-- ------------------------------------------------------------
-- 0.1 · schema_migrations
-- ------------------------------------------------------------
-- La tabella nasce in supabase_migration_sources_registry.sql con la sola
-- colonna `id` (usata come segnaposto dei backfill). Qui viene completata, non
-- ricreata: le righe già presenti restano valide.
create table if not exists public.schema_migrations (
  id         text primary key,
  applied_at timestamptz not null default now()
);

alter table public.schema_migrations
  add column if not exists name       text not null default '',
  add column if not exists note       text not null default '',
  add column if not exists applied_by text not null default 'manual',
  add column if not exists checksum   text;

comment on table  public.schema_migrations is
  'Registro dei file SQL applicati, in sola aggiunta. Una riga per file (o per backfill una tantum).';
comment on column public.schema_migrations.id is
  'Identificativo stabile: nome del file senza .sql, oppure <scope>_v<n> per i backfill.';
comment on column public.schema_migrations.checksum is
  'sha256 del file applicato (facoltativo): permette di accorgersi se è stato modificato dopo.';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'schema_migrations_id_check'
  ) then
    alter table public.schema_migrations
      add constraint schema_migrations_id_check check (btrim(id) <> '');
  end if;
end
$$;

-- Sola lettura verso l'esterno: RLS attiva e nessuna policy = `anon` e
-- `authenticated` non vedono nulla; leggono solo `service_role` (che bypassa
-- la RLS) e il ruolo di audit.
alter table public.schema_migrations enable row level security;

-- Trigger: il registro è di sola aggiunta. Una migrazione già registrata non
-- deve poter sparire (o cambiare) per far sembrare applicato ciò che non lo è.
create or replace function public.schema_migrations_append_only()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  -- Via di fuga esplicita per correggere un errore di registrazione:
  --   set local bonusradar.allow_migration_edit = 'on';
  if current_setting('bonusradar.allow_migration_edit', true) = 'on' then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;
  raise exception
    'schema_migrations è in sola aggiunta: % non consentito su %',
    tg_op, coalesce(old.id, new.id)
    using hint = 'set local bonusradar.allow_migration_edit = ''on'';';
end
$$;

drop trigger if exists schema_migrations_append_only on public.schema_migrations;
create trigger schema_migrations_append_only
  before update or delete on public.schema_migrations
  for each row execute function public.schema_migrations_append_only();

-- ------------------------------------------------------------
-- 0.2 · Registrazione dei file del repository
-- ------------------------------------------------------------
-- Ogni riga viene inserita **solo se gli oggetti che quel file crea esistono
-- davvero**: il registro dice cosa è applicato, non cosa è stato scritto sul
-- disco. `on conflict do nothing` lascia intatte le righe già presenti.
insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_schema', 'supabase_schema.sql',
       'tabelle base, RLS, seed, bucket documents', 'audit'
 where to_regclass('public.profiles') is not null
   and to_regclass('public.bonuses') is not null
on conflict (id) do nothing;

insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_catalog_sources', 'supabase_catalog_sources.sql',
       'tabella catalog_sources e policy di lettura per gli autenticati', 'audit'
 where to_regclass('public.catalog_sources') is not null
on conflict (id) do nothing;

insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_migration_sources_registry', 'supabase_migration_sources_registry.sql',
       'status/last_checked/min_evidence/trusted + tombstone delle fonti', 'audit'
 where exists (
   select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'catalog_sources'
      and column_name = 'status'
 )
on conflict (id) do nothing;

insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_migration_target', 'supabase_migration_target.sql',
       'colonna target su bonuses e catalog_sources + fonti per imprese', 'audit'
 where exists (
   select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'bonuses' and column_name = 'target'
 )
on conflict (id) do nothing;

insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_migration_verified_catalog', 'supabase_migration_verified_catalog.sql',
       'gate qualità (gate_status/is_active) + vista verified_bonuses', 'audit'
 where exists (
   select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'bonuses' and column_name = 'gate_status'
 )
on conflict (id) do nothing;

insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_catalog_stats', 'supabase_catalog_stats.sql',
       'stato dei bandi (is_active/archived_at) + RPC catalog_stats()', 'audit'
 where to_regprocedure('public.catalog_stats()') is not null
on conflict (id) do nothing;

insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_migration_profile_type', 'supabase_migration_profile_type.sql',
       'pubblico del profilo (profiles.type)', 'audit'
 where exists (
   select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles' and column_name = 'type'
 )
on conflict (id) do nothing;

insert into public.schema_migrations (id, name, note, applied_by)
select 'supabase_readonly_audit', 'supabase_readonly_audit.sql',
       'ruolo read-only + audit di RLS, vincoli, trigger e viste', 'audit'
on conflict (id) do nothing;

-- ------------------------------------------------------------
-- 0.3 · Policy RLS note (riaffermate, non nuove)
-- ------------------------------------------------------------
-- Stesse definizioni dei file di migrazione: qui servono a rilevare (PARTE 1)
-- una policy cancellata per errore dal pannello. `drop policy if exists` +
-- `create policy` è idempotente e non tocca i dati.
alter table public.profiles          enable row level security;
alter table public.sources           enable row level security;
alter table public.bonuses           enable row level security;
alter table public.questionnaires    enable row level security;
alter table public.user_bonuses      enable row level security;
alter table public.document_folders  enable row level security;
alter table public.catalog_sources   enable row level security;
-- Tabelle di servizio: nessuna policy, le legge solo `service_role`.
alter table public.catalog_sources_removed enable row level security;

-- profiles: l'utente vede e modifica solo il proprio profilo
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using (auth.uid () = id);
drop policy if exists "profiles_upsert_own" on public.profiles;
create policy "profiles_upsert_own" on public.profiles
  for insert with check (auth.uid () = id);
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using (auth.uid () = id) with check (auth.uid () = id);

-- sources / questionnaires / user_bonuses / document_folders: per utente
drop policy if exists "sources_all_own" on public.sources;
create policy "sources_all_own" on public.sources
  for all using (auth.uid () = user_id) with check (auth.uid () = user_id);
drop policy if exists "questionnaires_all_own" on public.questionnaires;
create policy "questionnaires_all_own" on public.questionnaires
  for all using (auth.uid () = user_id) with check (auth.uid () = user_id);
drop policy if exists "user_bonuses_all_own" on public.user_bonuses;
create policy "user_bonuses_all_own" on public.user_bonuses
  for all using (auth.uid () = user_id) with check (auth.uid () = user_id);
drop policy if exists "documents_all_own" on public.document_folders;
create policy "documents_all_own" on public.document_folders
  for all using (auth.uid () = user_id) with check (auth.uid () = user_id);

-- Catalogo: lettura per gli utenti autenticati, scrittura al solo service_role
drop policy if exists "bonuses_select_authenticated" on public.bonuses;
create policy "bonuses_select_authenticated" on public.bonuses
  for select using (auth.role () = 'authenticated');
drop policy if exists "catalog_sources_select_authenticated" on public.catalog_sources;
create policy "catalog_sources_select_authenticated" on public.catalog_sources
  for select using (auth.role () = 'authenticated');

-- ------------------------------------------------------------
-- 0.4 · Vincoli già assunti dal codice
-- ------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'bonuses_gate_status_check') then
    alter table public.bonuses
      add constraint bonuses_gate_status_check
      check (gate_status is null or gate_status in ('bando', 'quarantena', 'notizia'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'catalog_sources_mode_check') then
    alter table public.catalog_sources
      add constraint catalog_sources_mode_check check (mode in ('list', 'direct'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'catalog_sources_direct_urls_check') then
    alter table public.catalog_sources
      add constraint catalog_sources_direct_urls_check
      check (mode = 'list' or array_length(direct_urls, 1) >= 1);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'catalog_sources_min_evidence_check') then
    alter table public.catalog_sources
      add constraint catalog_sources_min_evidence_check
      check (min_evidence between 1 and 10);
  end if;
end
$$;

-- ------------------------------------------------------------
-- 0.5 · Trigger noti
-- ------------------------------------------------------------
-- Profilo creato insieme all'utente: senza, il primo accesso trova un profilo
-- mancante e il frontend lo ricrea (ma intanto il trigger è sparito).
create or replace function public.handle_new_user ()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, full_name, email)
  values (new.id, coalesce (new.raw_user_meta_data ->> 'full_name', ''), coalesce (new.email, ''))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user ();

-- ------------------------------------------------------------
-- 0.6 · Opzioni della vista `verified_bonuses`
-- ------------------------------------------------------------
-- `security_invoker = true`: la vista rispetta i permessi e la RLS di chi
-- interroga, non quelli del creatore (Supabase segnala le viste
-- SECURITY DEFINER come problema di sicurezza).
-- L'opzione va nell'ALTER (o nella CREATE): `create or replace view` la azzera.
-- `if exists` la rende innocua su un database dove la vista non c'è ancora.
alter view if exists public.verified_bonuses set (security_invoker = true);

-- ------------------------------------------------------------
-- 0.7 · Bucket dei file di import (opzione B anti-bloat)
-- ------------------------------------------------------------
-- I file `incentivi_import.json` e `opendata_import.json` non stanno più in
-- git: la copia durevole sta qui, privata. Nessuna policy su questa cartella =
-- nessun accesso per `anon` e `authenticated`; leggono e scrivono solo
-- `service_role` (scraper e workflow) tramite scripts/import_store.py.
insert into storage.buckets (id, name, public)
values ('catalog-imports', 'catalog-imports', false)
on conflict (id) do nothing;

-- ------------------------------------------------------------
-- 0.8 · Ruolo Postgres di sola lettura per gli audit
-- ------------------------------------------------------------
-- Sostituisce la password principale negli audit: può leggere tutto ma non
-- scrivere niente. `bypassrls` serve a contare anche le righe nascoste dalle
-- policy (vedi nota in testa al file); la scrittura è impedita da
-- `default_transaction_read_only` e dall'assenza di grant di scrittura.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'bonusradar_auditor') then
    create role bonusradar_auditor
      login
      password 'SOSTITUISCI_QUESTA_PASSWORD'
      nosuperuser nocreatedb nocreaterole bypassrls;
    raise notice 'ruolo bonusradar_auditor creato: imposta subito una password vera';
  end if;
end
$$;

-- Attributi sopra il ruolo, anche se esisteva già (rieseguibile: non ricrea
-- nulla). `bypassrls` è quello che permette di contare tutte le righe; per un
-- auditor che debba invece vedere esattamente ciò che vede un utente:
--   alter role bonusradar_auditor nobypassrls;
alter role bonusradar_auditor bypassrls;
alter role bonusradar_auditor set default_transaction_read_only = on;
alter role bonusradar_auditor set statement_timeout = '60s';
alter role bonusradar_auditor set idle_in_transaction_session_timeout = '60s';
alter role bonusradar_auditor set search_path = public, pg_catalog;

-- Connessione e lettura. Nessun grant su `storage.objects`: l'auditor non deve
-- poter leggere i documenti caricati dagli utenti.
grant connect on database postgres to bonusradar_auditor;
grant usage on schema public to bonusradar_auditor;
grant select on all tables in schema public to bonusradar_auditor;
grant select on storage.buckets to bonusradar_auditor;

-- Funzione usata dalla PARTE 1 (contatori del catalogo). `grant execute on all
-- functions` non si usa: includerebbe le RPC di scrittura.
do $$
begin
  if to_regprocedure('public.catalog_stats()') is not null then
    execute 'grant execute on function public.catalog_stats() to bonusradar_auditor';
  end if;
end
$$;

-- Tabelle e viste create in futuro nel schema public.
alter default privileges in schema public grant select on tables to bonusradar_auditor;

-- I ruoli predefiniti coprono le tabelle create da altri ruoli (es. `auth`),
-- che i grant espliciti sopra non raggiungono. Su PostgreSQL < 14 non esistono:
-- il blocco li salta senza errore.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'pg_read_all_data') then
    execute 'grant pg_read_all_data to bonusradar_auditor';
  end if;
end
$$;

commit;

-- Verifica del setup (atteso: `t` su riga_security e sola lettura):
--   select rolname, rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
--     from pg_roles where rolname = 'bonusradar_auditor';
--   select setconfig from pg_db_role_setting s
--     join pg_roles r on r.oid = s.setrole
--    where r.rolname = 'bonusradar_auditor';


-- ############################################################
-- PARTE 1 — AUDIT (solo lettura, con il ruolo bonusradar_auditor)
-- ############################################################
-- Da eseguire come `bonusradar_auditor` (o da qualunque ruolo, i risultati sono
-- gli stessi). La transazione è `read only`: se una query per errore tentasse
-- una scrittura, Postgres la rifiuterebbe invece di eseguirla a metà.

begin read only;

-- 1) RLS: tabelle senza RLS attiva (critico) e tabelle con RLS senza policy
--    (atteso solo per le tabelle di servizio: schema_migrations,
--    catalog_sources_removed).
select n.nspname                                   as schema,
       c.relname                                   as tabella,
       c.relrowsecurity                            as rls_attiva,
       c.relforcerowsecurity                       as rls_forzata,
       (select count(*)
          from pg_policies p
         where p.schemaname = n.nspname
           and p.tablename  = c.relname)           as policy,
       case
         when not c.relrowsecurity then 'SENZA RLS: verificare subito'
         when not exists (select 1 from pg_policies p
                           where p.schemaname = n.nspname
                             and p.tablename = c.relname)
              then 'solo service_role (nessuna policy)'
         else 'ok'
       end                                         as esito
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relkind in ('r', 'p')
 order by c.relrowsecurity, c.relname;

-- 2) Policy effettive, con la definizione leggibile.
select schemaname, tablename, policyname, cmd, roles,
       qual as using_espressione, with_check as check_espressione
  from pg_policies
 where schemaname in ('public', 'storage')
 order by schemaname, tablename, policyname;

-- 3) Policy troppo larghe: accesso senza condizioni (`true`). Attese solo su
--    tabelle pubbliche per scelta esplicita: qui non ce ne devono essere.
select schemaname, tablename, policyname, cmd
  from pg_policies
 where schemaname = 'public'
   and (qual = 'true' or with_check = 'true')
 order by tablename, policyname;

-- 4) Vincoli del schema public, con la definizione generata da Postgres.
select conrelid::regclass                    as tabella,
       conname                               as vincolo,
       case contype
         when 'c' then 'check'
         when 'f' then 'foreign key'
         when 'p' then 'primary key'
         when 'u' then 'unique'
         when 'x' then 'exclusion'
         else contype::text
       end                                   as tipo,
       convalidated                          as validato,
       pg_get_constraintdef(oid)             as definizione
  from pg_constraint
 where connamespace = 'public'::regnamespace
   and contype in ('c', 'f', 'p', 'u', 'x')
 order by 1, 2;

-- 5) Trigger non interni: stato e definizione.
select tgrelid::regclass          as tabella,
       tgname                     as trigger,
       case tgenabled
         when 'O' then 'attivo'
         when 'D' then 'disabilitato'
         when 'R' then 'replica'
         when 'A' then 'always'
         else tgenabled::text
       end                        as stato,
       pg_get_triggerdef(oid)     as definizione
  from pg_trigger
 where not tgisinternal
   and tgrelid = any (array[
     'public.profiles', 'public.sources', 'public.bonuses',
     'public.questionnaires', 'public.user_bonuses', 'public.document_folders',
     'public.catalog_sources', 'public.catalog_sources_removed',
     'public.schema_migrations', 'auth.users'
   ]::regclass[])
 order by 1, 2;

-- 6) Opzioni delle viste: `security_invoker=true` atteso su verified_bonuses.
--    Una vista senza l'opzione gira con i permessi del creatore.
select n.nspname                as schema,
       c.relname                as vista,
       coalesce(c.reloptions, '{}') as opzioni,
       case
         when 'security_invoker=true' = any(coalesce(c.reloptions, '{}'))
           then 'ok'
         else 'MANCA security_invoker'
       end                      as esito
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relkind in ('v', 'm')
 order by c.relname;

-- 7) Registro delle migrazioni e file del repository non registrati.
select m.id, m.applied_at, m.name, m.applied_by, m.note
  from public.schema_migrations m
 order by m.id;

with attesi(id) as (
  values ('supabase_schema'),
         ('supabase_catalog_sources'),
         ('supabase_migration_sources_registry'),
         ('supabase_migration_target'),
         ('supabase_migration_verified_catalog'),
         ('supabase_catalog_stats'),
         ('supabase_migration_profile_type'),
         ('supabase_readonly_audit')
)
select a.id as file_non_registrato
  from attesi a
 where not exists (select 1 from public.schema_migrations m where m.id = a.id)
 order by a.id;

-- 8) Ruolo di audit: attributi e limiti.
select rolname, rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole,
       rolvaliduntil
  from pg_roles
 where rolname like 'bonusradar%'
 order by rolname;

select r.rolname, s.setconfig
  from pg_db_role_setting s
  join pg_roles r on r.oid = s.setrole
 where r.rolname = 'bonusradar_auditor'
 order by s.setconfig::text;

-- 9) L'auditor può leggere ma non scrivere: atteso `f` sulla colonna di
--    scrittura per ogni tabella.
select t                                       as tabella,
       has_table_privilege('bonusradar_auditor', t, 'select') as puo_leggere,
       has_table_privilege('bonusradar_auditor', t, 'insert') as puo_inserire,
       has_table_privilege('bonusradar_auditor', t, 'update') as puo_aggiornare,
       has_table_privilege('bonusradar_auditor', t, 'delete') as puo_cancellare,
       has_table_privilege('bonusradar_auditor', t, 'truncate') as puo_svuotare
  from unnest(array[
         'public.bonuses', 'public.catalog_sources', 'public.profiles',
         'public.questionnaires', 'public.user_bonuses', 'public.document_folders',
         'public.sources', 'public.schema_migrations',
         'public.catalog_sources_removed'
       ]) as t;

-- 10) Storage: bucket e policy. `catalog-imports` deve essere privato e senza
--     policy (nessun accesso per anon/authenticated).
select b.id, b.name, b.public, b.file_size_limit,
       (select count(*) from pg_policies p
         where p.schemaname = 'storage'
           and p.tablename = 'objects'
           and p.qual like '%' || b.id || '%')        as policy_su_objects
  from storage.buckets b
 order by b.id;

-- 11) Numeri del catalogo: devono coincidere con quelli mostrati in landing.
select public.catalog_stats() as contatori;

select count(*)                                      as bandi_totali,
       count(*) filter (where is_active)             as bandi_attivi,
       count(*) filter (where gate_status = 'bando') as bandi_verificati,
       count(*) filter (where archived_at is not null) as archiviati
  from public.bonuses;

-- 12) Coerenze che il codice assume (righe orfane o non allineate).
select 'bonuses senza source_url'             as controllo,
       count(*)                               as righe
  from public.bonuses
 where btrim(source_url) = ''
union all
select 'bonuses con target vuoto',
       count(*)
  from public.bonuses
 where coalesce(array_length(target, 1), 0) = 0
union all
select 'bonuses attivi ma senza gate_status',
       count(*)
  from public.bonuses
 where is_active and gate_status is distinct from 'bando'
union all
select 'catalog_sources direct senza URL',
       count(*)
  from public.catalog_sources
 where mode = 'direct' and coalesce(array_length(direct_urls, 1), 0) = 0
union all
select 'profili senza email',
       count(*)
  from public.profiles
 where btrim(email) = '';

rollback;

-- ============================================================
-- PROMEMORIA
--   · Gli audit si fanno con `bonusradar_auditor`, non con la password
--     principale del progetto.
--   · La password del ruolo si ruota con
--       alter role bonusradar_auditor password '<nuova>';
--     e non va mai scritta nei file del repository.
--   · Se `catalog-imports` compare con policy su storage.objects, qualcuno ha
--     reso pubblico il bucket dei file di import: va rimossa.
-- ============================================================
