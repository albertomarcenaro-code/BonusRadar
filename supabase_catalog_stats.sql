-- v5 · 07/12/2026 — Contatori pubblici e stato dei bandi (script unico, ri-eseguibile)
-- ============================================================
-- BonusRadar Italia — RPC `catalog_stats()` + colonne di stato su `bonuses`
-- ============================================================
-- Esegui questo script nell'SQL Editor di Supabase, DOPO
-- supabase_catalog_sources.sql, supabase_schema.sql e
-- supabase_migration_sources_registry.sql.
--
-- Serve a due cose.
--
-- 1) STATO DEI BANDI. Lo scraper non cancella più niente: un bando che non
--    viene più rintracciato resta in tabella come storico con
--    `is_active = false` (e `archived_at` valorizzato). Così il catalogo e il
--    matching con il profilo vedono solo i bandi in vigore, mentre il
--    contatore pubblico può contare anche quelli passati.
--    Un bando che ricompare torna attivo: l'upsert dello scraper rimette
--    `is_active = true`.
--
-- 2) CONTATORI PUBBLICI. La landing mostra "Bandi catalogati" e "Portali
--    monitorati", ma la RLS non permette agli utenti anonimi di leggere le
--    tabelle `bonuses` e `catalog_sources`. Questa funzione espone SOLO i
--    numeri (nessun titolo, nessun dato personale): restano quelli del
--    database e cambiano da soli a ogni run dello scraper.
--    Due chiavi distinte, per non gonfiare il numero mostrato in landing:
--    `sources` conta le fonti davvero leggibili oggi (`enabled = true` E
--    `status = 'ok'`); `sources_total` conta tutte le fonti abilitate
--    (`enabled = true`), comprese quelle `down`/`slow`: sono i portali che lo
--    scanner tenta a ogni run. Le righe disabilitate del registro restano
--    fuori da entrambi i contatori: il registro ne contiene molte di più
--    (scoperte ma non attivate) e non vengono mai scansionate.
--
-- QUESTO È L'UNICO SCRIPT CHE DEFINISCE `catalog_stats()`: la vecchia
-- migrazione separata è stata assorbita qui. `create or replace function` lo
-- rende rieseguibile sia su un database nuovo sia su uno che ha già la
-- funzione, senza bisogno di patch dedicate.
--
-- `security definer` = la funzione legge le tabelle con i permessi del suo
-- proprietario (il ruolo che esegue questo script), non con quelli di chi la
-- chiama. `stable` = sola lettura. L'esecuzione è concessa ai ruoli `anon` e
-- `authenticated`: è la chiave pubblica già usata dal frontend.
-- ============================================================

-- ---------- Stato dei bandi ----------
alter table public.bonuses
  add column if not exists is_active boolean not null default true;
alter table public.bonuses
  add column if not exists archived_at timestamptz;

create index if not exists idx_bonuses_active on public.bonuses (is_active);

-- ---------- Contatori pubblici ----------
-- Guardia: `status` è aggiunto dalla migrazione del registro fonti. Se questo
-- script viene eseguito prima, la colonna nasce qui con lo stesso default.
do $$
begin
  if not exists (
    select 1
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'catalog_sources'
       and column_name = 'status'
  ) then
    alter table public.catalog_sources
      add column status text not null default 'ok';
  end if;
end
$$;

create or replace function public.catalog_stats()
returns jsonb
language sql
security definer
set search_path = public
stable
as $$
  select jsonb_build_object(
    'bonuses', (select count(*) from public.bonuses),
    'active', (select count(*) from public.bonuses where is_active),
    'sources', (
      select count(*)
        from public.catalog_sources
       where enabled
         and status = 'ok'
    ),
    'sources_total', (
      select count(*)
        from public.catalog_sources
       where enabled
    )
  );
$$;

revoke all on function public.catalog_stats() from public;
grant execute on function public.catalog_stats() to anon, authenticated;

-- Verifica (quattro numeri, es. {"bonuses": 113, "active": 63, "sources": 34,
-- "sources_total": 39}):
--   select public.catalog_stats();
-- `sources` deve coincidere con le fonti abilitate e `ok`, `sources_total`
-- con le fonti abilitate:
--   select count(*) filter (where enabled and status = 'ok') as sources,
--          count(*) filter (where enabled)                as sources_total
--     from public.catalog_sources;
