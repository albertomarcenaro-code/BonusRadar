-- v1 · 02/12/2026 — `catalog_stats()`: contano solo le fonti scansionabili
-- ============================================================
-- BonusRadar Italia — conteggio di "Portali monitorati" allineato allo scraper
-- ============================================================
-- Esegui questo script nell'SQL Editor di Supabase, DOPO
-- supabase_catalog_sources.sql, supabase_migration_sources_registry.sql e
-- supabase_catalog_stats.sql. È idempotente: `create or replace function`,
-- nessuna riga di dati viene toccata, si può rieseguire quando serve.
--
-- IL PROBLEMA
-- La versione precedente contava `where enabled`, quindi includeva anche le
-- fonti che la diagnostica ha marcato `down`/`slow` — e quelle che l'admin ha
-- messo a `unknown` senza disattivarle. Ma lo scraper visita solo le righe
-- `enabled` con `status = 'ok'` (scripts/scraper.py → load_catalog_sources),
-- quindi la landing poteva dichiarare più portali di quelli realmente
-- scanditi, mentre il fallback JSON (`stats.sources`, cioè len delle fonti
-- scansionate) diceva il numero giusto.
--
-- LA CORREZIONE
--   sources = count(*) where enabled and status = 'ok'
-- `slow` resta fuori: la pagina ha risposto ma oltre la soglia e lo scraper la
-- salta, quindi non è un portale monitorato. Una fonte mai controllata parte
-- da `status = 'ok'` (default della migrazione del registro) e continua a
-- contare finché il check diagnostico non dimostra il contrario: nessun
-- portale sparisce dal contatore solo perché la diagnostica non è mai girata.
--
-- `bonuses` e `active` non cambiano.
-- ============================================================

-- Guardia: la funzione cita `status`, colonna aggiunta dalla migrazione del
-- registro. Se questo script viene eseguito su un database più vecchio la
-- colonna viene creata qui con lo stesso default ('ok') invece di far fallire
-- la creazione della funzione.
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
    -- Stesso filtro dello scraper: fonti abilitate e raggiungibili.
    'sources', (
      select count(*)
        from public.catalog_sources
       where enabled
         and status = 'ok'
    )
  );
$$;

revoke all on function public.catalog_stats() from public;
grant execute on function public.catalog_stats() to anon, authenticated;

-- ============================================================
-- Verifica (eseguibile subito dopo, nell'SQL Editor)
-- ------------------------------------------------------------
-- 1) Il numero pubblicato:
--      select public.catalog_stats();
--
-- 2) Il confronto con il registro: `utilizzabili` deve essere uguale a
--    `sources` del punto 1, e la somma di utilizzabili + abilitate_escluse +
--    disattivate deve dare il totale delle righe.
--      select count(*)                                          as totale,
--             count(*) filter (where enabled and status = 'ok')  as utilizzabili,
--             count(*) filter (where enabled and status <> 'ok') as abilitate_escluse,
--             count(*) filter (where not enabled)                as disattivate
--        from public.catalog_sources;
--
-- 3) Le fonti che restano fuori dal contatore, con il motivo:
--      select slug, name, status, status_detail
--        from public.catalog_sources
--       where not enabled or status <> 'ok'
--       order by enabled, status, name;
--
-- 4) Se il numero è più basso del previsto, la causa è la diagnostica: una
--    fonte `down` è fuori dal contatore E fuori dalla scansione (che va bene),
--    ma se il sito ora risponde basta rilanciare il workflow "Controllo
--    diagnostico fonti" (o `python3 scripts/check_sources.py`) perché torni
--    `ok` e rientri in entrambi.
-- ============================================================
