# BonusRadar

Monitoraggio intelligente dei bandi e compilazione automatica dei documenti.
Frontend React + Vite con backend **Supabase** (auth, database, storage): nessun
altro server applicativo.

- **Anteprima (dev):** dev server Vite su `:3000` (`npm run dev`)
- **Produzione:** `https://bonusradar.freebuff.page` (Freebuff Sites, output statico in `dist/`)

## Stack

| Livello | Tecnologia |
| --- | --- |
| UI | React 18 + TypeScript, Vite 6, Tailwind CSS 4, Radix/shadcn-ui |
| Stato | TanStack Query |
| Backend | Supabase (Auth + Postgres + Storage), RLS su tutte le tabelle |
| Dati | Scraper Python settimanale → tabella `bonuses` + `app/frontend/public/data/bonuses.json` |
| Test | Playwright (smoke E2E), ESLint, `tsc -b --noEmit` |

## Struttura

```
app/frontend/          # unica app (Vite + React + TS)
  src/pages/           # Landing, Auth, Dashboard, Profile, BonusCatalog…
  src/lib/             # api (data layer Supabase), queries, matching, webSearch
  e2e/smoke.mjs        # smoke E2E Playwright
app/backend/           # backend Python legacy (non usato dal frontend attivo)
scripts/scraper.py     # scraper bandi (eseguito anche da GitHub Actions)
scripts/check_sources.py  # controllo HEAD/GET delle fonti (workflow diagnostico)
deploy/worker.js       # Worker del sito: asset statici + API /api/admin/*
supabase_schema.sql    # schema completo + policy RLS + bucket storage
supabase_catalog_sources.sql  # tabella catalog_sources: fonti monitorate dallo scraper
supabase_migration_sources_registry.sql # status/last_checked/min_evidence/trusted
supabase_catalog_stats.sql    # stato dei bandi (is_active) + RPC catalog_stats(): unico script, rieseguibile
.github/workflows/     # ci.yml, scraper.yml, check-sources.yml, incentivi-opendata.yml, supabase-keepalive.yml
```

Gli script SQL si eseguono una volta sola, in quest'ordine: `supabase_schema.sql`,
`supabase_catalog_sources.sql`, `supabase_migration_sources_registry.sql`,
`supabase_catalog_stats.sql`. Sono tutti idempotenti e si possono rieseguire a
mano dopo un aggiornamento: non esistono migrazioni separate per `catalog_stats()`.

## Setup locale

```bash
cd app/frontend
npm install
npm run dev            # vite su 0.0.0.0 (in Freebuff usa freebuff-preview start)
```

Variabili d'ambiente (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`) nel file
`.env` / `.env.local` alla radice del progetto: in Freebuff sono caricate
automaticamente in ogni comando e nella preview (non editarle a mano da qui —
si gestiscono da Settings → Environment).

## Script utili

| Comando | Dove | Cosa fa |
| --- | --- | --- |
| `npm run dev` | `app/frontend` | dev server Vite |
| `npm run build` | `app/frontend` | `tsc -b && vite build` |
| `npx tsc -b --noEmit` | `app/frontend` | typecheck |
| `npm run lint` | `app/frontend` | ESLint (flat config) |
| `npm run test:e2e` | `app/frontend` | smoke E2E Playwright (richiede la preview attiva su :3000) |
| `python3 scripts/scraper.py` | root | aggiorna catalogo (JSON + Supabase se le chiavi ci sono) |
| `python3 scripts/check_sources.py --dry-run` | root | controlla le fonti senza scrivere su Supabase |
| `python3 scripts/check_sources.py --url https://www.inps.it/` | root | prova HEAD/GET su una URL libera, senza database |

## Verifiche automatiche

- **CI** (`.github/workflows/ci.yml`): a ogni push/PR esegue `tsc -b --noEmit`
  e `vite build` su `app/frontend`.
- **E2E locale** (`npm run test:e2e`): landing → login → dashboard, pagine
  lazy, redirect legacy, logout, zero `pageerror`. Le chiamate a Supabase
  vengono intercettate a livello di rete: non servono credenziali e non tocca
  dati reali.

## Deploy

Il build è lo script `npm run build` della radice (è ciò che esegue anche il
pulsante Publish di Freebuff): installa le dipendenze di `app/frontend`,
compila e copia in `dist/`.

```bash
cd app/frontend && npm install
cd app/frontend && unset VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY && node --env-file=../../.env.local node_modules/vite/bin/vite.js build && rm -rf ../../dist && mkdir -p ../../dist && cp -R dist/. ../../dist/
```

L'output finisce in `dist/` alla radice (mai un server nel build); la cartella
viene **prima svuotata** perché `cp -R` accumulerebbe gli asset storici a ogni
build (l'artefatto è passato da 19 a 85 file in quattro deploy).

⚠️ **Il passo `--env-file=../../.env.local` non è opzionale**: al deploy
Freebuff fornisce quel file con i valori `VITE_SUPABASE_*` di produzione
(sovrascrivono quelli della sandbox, vedi `freebuff-deploy env list`). Un
semplice `vite build` senza quel file produce un bundle **senza** URL Supabase:
la app va in errore all'avvio (`Invalid supabaseUrl`) ed esce in modalità demo.

Dopo ogni modifica: commit e push su `main`, poi pubblicazione dell'ambiente
Production del progetto Sites (progetto `11d60866…`) e verifica con
`BASE_URL=https://bonusradar.freebuff.page npm run test:e2e`.

Il vecchio indirizzo `bonusradar.freebuff.app` appartiene al prodotto Freebuff
Web, ormai sostituito da Sites: non riceve più questi deploy e non va usato.

## Automazioni GitHub Actions

- **CI** — typecheck + build su push/PR.
- **auto-download opendata incentivi.gov.it** — ogni giorno alle 06:00 UTC
  (07:00 in Italia, prima dello scraper del lunedì): scarica il JSON aperto
  MIMIT con `scripts/import_incentivi.py` e committa
  `app/frontend/public/data/incentivi_import.json`, l'input del passo 1d dello
  scraper. Se il portale non risponde non committa nulla: resta valido il file
  dell'ultima run riuscita e lo scraper continua a usarlo. Il JSON grezzo
  scaricato (~22 MB) resta allegato alla run come artifact
  `opendata-incentivi-grezzo` per 14 giorni, senza entrare nel repo.
- **Scraper fonti bonus** — ogni lunedì 08:00 UTC: scarica i bandi, upsert su
  `bonuses` e committa `app/frontend/public/data/bonuses.json` se cambiato.
  Usa i secret `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` e (per la scrittura)
  `SUPABASE_SERVICE_ROLE_KEY`.
  I bandi che una run non trova più non vengono cancellati: restano in tabella
  come storico (`is_active = false`, `archived_at`), escono dal catalogo e dal
  matching con il profilo ma entrano nel contatore pubblico (`--no-archive`
  disattiva). Se la run trova meno della metà dei bandi attivi l'archiviazione
  salta, così una fonte che risponde male non svuota il catalogo.
  Le fonti scansionate sono quelle di `catalog_sources` con `status = 'ok'`
  (vedi «Fonti: gestione centralizzata»): una fonte non raggiungibile viene
  saltata senza fermare le altre; i titoli di menu/navigazione vengono
  scartati.
- **Controllo diagnostico fonti** — ogni giorno alle 13:00 UTC (14:00 a Roma,
  include il venerdì richiesto): HEAD su ogni fonte di `catalog_sources`, con
  fallback GET se il server rifiuta HEAD; aggiorna `status` (`ok`/`slow`/`down`),
  `last_checked`, `last_http`, `last_latency_ms` e `status_detail`. Una fonte
  irraggiungibile registra `down` e il giro prosegue. Usa `VITE_SUPABASE_URL` e
  `SUPABASE_SERVICE_ROLE_KEY`.
- **Supabase keep-alive** — tre ping al giorno su `/rest/v1/bonuses` per non far
  mettere in pausa il progetto Free. Usa `VITE_SUPABASE_URL` e
  `VITE_SUPABASE_ANON_KEY`: se i secret non coincidono con il progetto reale il
  ping fallisce (404 PGRST125) e il progetto rischia la pausa dopo 7 giorni.

## Fonti: gestione centralizzata e pagina admin

Le fonti monitorate vivono in **`public.catalog_sources`** (non in `public.sources`,
che è la tabella per-utente delle fonti personali del profilo, usata da
`src/lib/api.ts`). Prima di usare la gestione centralizzata esegui
`supabase_migration_sources_registry.sql`: aggiunge in modo idempotente `status`,
`last_checked`, `min_evidence`, `trusted`, `status_detail`, `last_http` e
`last_latency_ms`, lasciando intatti i campi esistenti e le note manuali.

- **Lo scraper** legge solo le righe `enabled` con `status = 'ok'` e stampa le
  fonti saltate con il motivo. La lista `SOURCES` dentro `scripts/scraper.py`
  serve solo a inserire le fonti nuove (le righe esistenti non vengono più
  sovrascritte) e come fallback se Supabase non è configurato o la tabella non
  è leggibile.
- **Eliminare è definitivo**: la riga viene cancellata e il nome finisce in
  `catalog_sources_removed` (tombstone, creata dalla migrazione), quindi lo
  scraper non la reinserisce più. Riaggiungere la stessa fonte dal pannello (o
  con un import JSON) cancella il tombstone e la rende di nuovo scansionabile.
- **La diagnostica** (`scripts/check_sources.py`, workflow `check-sources.yml`)
  aggiorna lo stato senza toccare `note`.
- **Il contatore "Portali monitorati"** della landing (RPC `catalog_stats()`)
  conta le stesse fonti che lo scraper visita: `enabled` con `status = 'ok'`.
  `down` e `slow` restano fuori dal contatore e dalla scansione. La funzione è
  definita solo in `supabase_catalog_stats.sql`: è idempotente
  (`create or replace function`), quindi si riesegue tale e quale anche su un
  database che ha già una versione precedente della funzione.
- **La pagina `/admin/sources`** è protetta da password verificata dal Worker
  (`deploy/worker.js`), che parla con Supabase usando la service role key: né la
  password né la chiave finiscono nel bundle. In cima mostra il riepilogo:
  fonti per stato e **bandi attivi** nel database (RPC `catalog_stats()`, la
  stessa della home). I gettoni di stato (`ok`, `slow`, `down`, `da verificare`)
  sono anche filtri: un click mostra solo le fonti di quello stato, un secondo
  click (o «fonti totali») torna all'elenco intero. Consente login/logout, elenco,
  aggiunta, modifica (anche `status` manuale), eliminazione/disattivazione e
  **import di un file JSON**: riconosce `{ "bonuses": [ … ] }` (es.
  `incentivi_import.json`, importato nella tabella `bonuses` saltando i titoli
  già presenti) e `{ "sources": [ … ] }` / un elenco di fonti con `name` e
  `url` (aggiunte o aggiornate in `catalog_sources`). I bandi importati entrano
  nel database: il file pubblico `bonuses.json` si allinea alla run dello
  scraper successiva.

Variabili richieste dal Worker (Sites → Settings → Secrets, oppure `.env.local`
per `wrangler dev`): `ADMIN_SOURCES_PASSWORD`, `ADMIN_SESSION_SECRET`
(opzionale), `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`. Il modello completo è
in `.env.example`.

## Note operative

- La lettura del catalogo pubblica passa da `/data/bonuses.json` (RLS vieta
  l'accesso anonimo alla tabella `bonuses`).
- Il download PDF in Supabase avviene dalla finestra di stampa: su Storage viene
  caricato il DOCX (scelta già documentata nel codice).
- Email di conferma signup: SMTP configurato su Supabase, guida in
  `docs/email-setup.md`.
