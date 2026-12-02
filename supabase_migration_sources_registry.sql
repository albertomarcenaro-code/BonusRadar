-- v2 · 02/12/2026 — Registro centrale delle fonti: diagnostica, admin, tombstone
-- ============================================================
-- BonusRadar Italia — colonne di gestione su `catalog_sources`
-- ============================================================
-- Esegui questo script nell'SQL Editor di Supabase, DOPO
-- supabase_schema.sql, supabase_catalog_sources.sql,
-- supabase_migration_verified_catalog.sql e supabase_catalog_stats.sql.
-- È idempotente: si può rieseguire senza effetti collaterali.
--
-- PERCHÉ `catalog_sources` E NON `sources`
-- `public.sources` esiste già in supabase_schema.sql, ma è un'altra cosa: una
-- riga per UTENTE (user_id, last_scanned_at, bonus_found), le fonti personali
-- del profilo, lette dal frontend (src/lib/api.ts → listSources). Il registro
-- GLOBALE delle fonti che lo scraper visita è `public.catalog_sources`: è lì
-- che vivono gli stessi campi richiesti da questa funzionalità, quindi le
-- colonne nuove vengono aggiunte lì e `sources` resta intatta.
--
-- MAPPATURA DEI CAMPI RICHIESTI
--   id            → `slug` (chiave primaria testuale, es. 'inps')
--   name          → `name`
--   url           → `url` (link ufficiale) + `list_url` (pagina che lo
--                   scraper scarica davvero) + `base_url`
--   status        → `status` NUOVO: 'ok' | 'slow' | 'down' | 'unknown'
--   last_checked  → `last_checked` NUOVO (timestamptz, ultimo check HEAD/GET)
--   min_evidence  → `min_evidence` NUOVO (evidenze minime del gate qualità)
--   trusted       → `trusted` NUOVO (fonte ufficiale: l'URL conta come prova)
--   notes         → `note` (già presente: NOTE MANUALI, mai sovrascritte)
--                   + `status_detail` NUOVO (esito diagnostico, sovrascrivibile)
--   created_at / updated_at → già presenti, mantenuti
--
-- CHI SCRIVE COSA
--   scripts/check_sources.py  → status, last_checked, last_http, last_latency_ms,
--                               status_detail (workflow check-sources.yml)
--   /api/admin/sources (Worker) → CRUD completo, incluso `status` manuale
--   scripts/scraper.py        → solo INSERT delle fonti nuove del codice e mai
--                               quelle eliminate dall'admin (tombstone)
-- ============================================================

-- ---------- 1) Colonne diagnostiche e di configurazione ----------
-- `status` parte da 'ok': una fonte è considerata raggiungibile finché il
-- check diagnostico non dimostra il contrario. Così lo scraper funziona dal
-- primo run, anche prima che il workflow diagnostico sia mai stato eseguito.
alter table public.catalog_sources
  add column if not exists status text not null default 'ok';
alter table public.catalog_sources
  add column if not exists last_checked timestamptz;
alter table public.catalog_sources
  add column if not exists min_evidence integer not null default 2;
alter table public.catalog_sources
  add column if not exists trusted boolean not null default true;
-- Esito leggibile dell'ultimo controllo (es. "HTTP 403", "timeout 10s").
-- Vive accanto a `note`, che resta il campo libero dell'admin e non viene
-- mai toccato né dal check né dallo scraper.
alter table public.catalog_sources
  add column if not exists status_detail text not null default '';
alter table public.catalog_sources
  add column if not exists last_http integer;
alter table public.catalog_sources
  add column if not exists last_latency_ms integer;

-- ---------- 2) Vincoli (idempotenti) ----------
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'catalog_sources_status_check'
  ) then
    alter table public.catalog_sources
      add constraint catalog_sources_status_check
      check (status in ('ok', 'slow', 'down', 'unknown'));
  end if;
  if not exists (
    select 1 from pg_constraint where conname = 'catalog_sources_min_evidence_check'
  ) then
    alter table public.catalog_sources
      add constraint catalog_sources_min_evidence_check
      check (min_evidence between 1 and 10);
  end if;
end
$$;

create index if not exists idx_catalog_sources_status
  on public.catalog_sources (status, enabled, priority);

-- ---------- 3) Backfill dei valori già nel codice (una volta sola) ----------
-- `schema_migrations` fa da segnaposto: il backfill si applica a TUTTE le
-- righe presenti alla prima esecuzione, comprese quelle il cui `updated_at`
-- è cambiato (il seed di supabase_catalog_sources.sql lo riscrive), e non
-- viene mai ripetuto: le modifiche successive fatte dall'admin restano.
create table if not exists public.schema_migrations (
  id         text primary key,
  applied_at timestamptz not null default now()
);
alter table public.schema_migrations enable row level security;

do $$
declare
  aggiornate integer;
begin
  if exists (
    select 1 from public.schema_migrations where id = 'sources_registry_backfill_v1'
  ) then
    raise notice 'backfill min_evidence/trusted già applicato: nessuna modifica';
  else
  -- Fonti con schede sintetiche: una sola evidenza di campo basta.
  update public.catalog_sources
     set min_evidence = 1
   where min_evidence <> 1
     and name in (
      'Comune di Genova',
      'Regione Liguria',
      'Invitalia',
      'Ministero del Lavoro',
      'Cliclavoro',
      'INAIL',
      'Regione Toscana',
      'Regione Veneto',
      'Comune di Firenze — Novità e avvisi',
      'Regione Friuli Venezia Giulia',
      'Comune di Milano — Agevolazioni'
    );
  get diagnostics aggiornate = row_count;
  raise notice 'min_evidence = 1 su % fonti', aggiornate;

  -- Fonti con URL ufficiali verificati a mano: l'URL conta come prova.
  update public.catalog_sources
     set trusted = true
   where trusted is distinct from true
     and name in (
      'INPS — Prestazioni e sussidi',
      'INPS — Bonus mamme',
      'Agenzia delle Entrate — Agevolazioni casa',
      'INPS — Bonus bebè',
      'INPS — Bonus psicologo',
      'INPS — Contributo caregivers',
      'Agenzia delle Entrate — Bonus affitto giovani',
      'Agenzia delle Entrate — Detrazioni figli',
      'INPS — NASpI',
      'INPS — Indennità di accompagnamento',
      'INPS — Assegno ordinario di invalidità',
      'Agenzia delle Entrate — Detrazione spese sanitarie',
      'ARERA — Bonus sociale luce, gas e acqua'
    );

  -- Pagine di elenco generiche: l'URL da solo non è una prova sufficiente.
  update public.catalog_sources
     set trusted = false
   where trusted is distinct from false
     and name in (
      'incentivi.gov.it',
      'INPS',
      'Agenzia delle Entrate',
      'Comune di Genova',
      'Regione Liguria',
      'Invitalia',
      'MASE',
      'ENEA — Efficienza Energetica',
      'SIMEST (Gruppo CDP)',
      'Ministero della Cultura (MiC)',
      'Ministero del Lavoro',
      'Cliclavoro',
      'INAIL',
      'Regione Toscana',
      'Regione Veneto',
      'Lazio Innova',
      'Invitalia — Autoimpiego e nuove imprese',
      'Sardegna Impresa (Confartigianato)',
      'Fondoprofessioni',
      'Comune di Firenze — Novità e avvisi',
      'Regione Friuli Venezia Giulia',
      'INPS — Bonus e agevolazioni famiglie',
      'Ministero del Lavoro — Bonus occupazione',
      'Regione Toscana — Contributi famiglie',
      'Comune di Milano — Agevolazioni'
    );

  insert into public.schema_migrations (id) values ('sources_registry_backfill_v1');
  raise notice 'backfill min_evidence/trusted applicato';
  end if;
end
$$;

-- ---------- 4) Tombstone delle fonti eliminate dall'admin ----------
-- Eliminare una fonte dal pannello deve essere definitivo: lo scraper
-- reinserisce da `SOURCES` solo le fonti che non compaiono qui. Riaggiungere
-- la stessa fonte dal pannello cancella il tombstone.
create table if not exists public.catalog_sources_removed (
  name       text primary key,
  slug       text not null default '',
  removed_at timestamptz not null default now()
);
alter table public.catalog_sources_removed enable row level security;
-- Nessuna policy: la legge e la scrive solo il service_role (scraper e Worker).

-- ---------- 5) Permessi ----------
-- Lettura: gli utenti autenticati (policy già in supabase_catalog_sources.sql).
-- Scrittura: solo service_role, che bypassa la RLS ed è usato dallo scraper,
-- dal workflow diagnostico e dall'API admin del Worker.
alter table public.catalog_sources enable row level security;

-- Verifica rapida:
--   select status, count(*) from public.catalog_sources group by status;
--   select slug, name, status, min_evidence, trusted from public.catalog_sources
--     order by priority limit 10;
--   select * from public.catalog_sources_removed;
--   select * from public.schema_migrations;
