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
scripts/import_incentivi.py   # open data MIMIT → incentivi_import.json (non versionato)
scripts/import_opendata.py    # sorgenti JSON/CSV strutturate → opendata_import.json (non versionato)
scripts/import_store.py       # copia durevole dei file di import su Supabase Storage
scripts/render_brand_assets.py # icone PWA, favicon e splash dal gradiente del marchio
deploy/worker.js       # Worker del sito: asset statici + API /api/admin/*
supabase_schema.sql    # schema completo + policy RLS + bucket storage
supabase_catalog_sources.sql  # tabella catalog_sources: fonti monitorate dallo scraper
supabase_migration_sources_registry.sql # status/last_checked/min_evidence/trusted
supabase_catalog_stats.sql    # stato dei bandi (is_active) + RPC catalog_stats(): unico script, rieseguibile
supabase_readonly_audit.sql   # ruolo Postgres read-only, schema_migrations, audit di RLS/vincoli/trigger/viste
.github/workflows/     # ci.yml, scraper.yml, check-sources.yml, incentivi-opendata.yml, opendata-import.yml, supabase-keepalive.yml
```

Gli script SQL si eseguono una volta sola, in quest'ordine: `supabase_schema.sql`,
`supabase_catalog_sources.sql`, `supabase_migration_sources_registry.sql`,
`supabase_catalog_stats.sql`. Sono tutti idempotenti e si possono rieseguire a
mano dopo un aggiornamento: non esistono migrazioni separate per `catalog_stats()`.

`supabase_readonly_audit.sql` sta in coda a quell'elenco e raccoglie in un solo
file le garanzie di sola lettura del database: le policy RLS note, i vincoli
`check`, i trigger (`handle_new_user`, `schema_migrations` in sola aggiunta), le
opzioni della vista `verified_bonuses` (`security_invoker = true`), la tabella
`schema_migrations` completata con `name`/`note`/`applied_by` e il ruolo
`bonusradar_auditor`. Quest'ultimo è il ruolo da usare per gli audit al posto
della password principale: può solo leggere (`default_transaction_read_only`,
solo `select`, nessun accesso a `storage.objects`). Il file è diviso in due
parti: la **PARTE 0** è DDL idempotente da eseguire come owner (crea solo ciò
che manca, non cancella dati), la **PARTE 1** è l'audit vero e proprio, solo
`select`, da lanciare con il ruolo di auditor dentro `begin read only`.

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
| `npm run brand:assets` | root | rigenera icone PWA, favicon e splash con il gradiente del marchio |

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

### Pagine pubbliche dei bandi

`/bandi/`, `/bandi/categoria/<categoria>/`, `/bandi/<id>/` e `/sitemap.xml`
sono generate dal Worker a ogni richiesta dai dati Supabase (cache di 5 minuti),
quindi un bando nuovo compare dopo la run dello scraper senza aspettare un
deploy. I template stanno in `deploy/bonus-pages.js`. Non esistono file statici
per queste rotte: il runtime degli asset li servirebbe prima del Worker e
l'indice, le categorie e la sitemap resterebbero fermi all'ultimo deploy. Se
Supabase non risponde le pagine tornano 503, non un catalogo vuoto.

## Automazioni GitHub Actions

- **CI** — typecheck + build su push/PR.
- **auto-download opendata incentivi.gov.it** — ogni giorno alle 06:00 UTC
  (07:00 in Italia, prima dello scraper del lunedì): scarica il JSON aperto
  MIMIT con `scripts/import_incentivi.py` e produce
  `app/frontend/public/data/incentivi_import.json`, l'input del passo 1d dello
  scraper. Entrano tutte le misure per i pubblici del catalogo (privati,
  imprese, artigiani, professionisti), non solo quelle per i cittadini; i bandi
  già scaduti e quelli riservati a enti/PA restano fuori.
  **Il file non viene committato**: si rigenera a ogni run e la copia durevole
  sta nel bucket privato Supabase `catalog-imports`; resta anche come artifact
  `incentivi-import-json` (14 giorni). Il JSON grezzo scaricato (~22 MB) è
  l'artifact `opendata-incentivi-grezzo`, sempre senza entrare nel repo. Se il
  portale non risponde resta valida la copia dell'ultima run riuscita, che lo
  scraper riprende dal bucket.
- **auto-import open data strutturati** — ogni giorno alle 07:00 UTC:
  `scripts/import_opendata.py` legge le sorgenti JSON/CSV già pulite (dati.gov.it,
  Regione Lombardia; OpenCoesione è spenta perché l'host risponde 403 fuori
  dall'Italia) e produce `opendata_import.json`, fuso dal passo 1e dello
  scraper con l'etichetta `opendata`. Stesso trattamento del file MIMIT: niente
  commit, copia durevole su Storage, artifact `opendata-import-json`.

I due file di import sono esclusi da `.gitignore` per non aggiungere un blob al
giorno alla storia del repo. `scripts/import_store.py` li carica nel bucket
privato `catalog-imports` (nessuna policy: solo `service_role`) e li riscarica
quando un checkout non li ha — è l'unico stato che sopravvive alla run. Per
ripristinarli a mano: `python3 scripts/import_store.py download
app/frontend/public/data/incentivi_import.json`.

Il build (`npm run build`) li toglie da `dist/`: vivono in `public/data` perché
lo scraper li cerca accanto a `bonuses.json`, ma sono input della pipeline, non
asset del sito, e non vanno pubblicati.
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

## Verifica locale della pipeline

Il controllo dei passi gate → import → deduplica si rifà in locale su un seme
fisso, senza rete e senza toccare Supabase:

```bash
python3 scripts/verify_pipeline.py          # ~2 s, scrive in data/verify/
```

Il seme sono tre file, non i portali: `app/frontend/public/data/bonuses.json`
(il catalogo pubblico versionato) più `incentivi_import.json` e
`opendata_import.json` nella stessa cartella. I due file di import non stanno in
git: se mancano, si prendono dal bucket con
`python3 scripts/import_store.py download <percorso>`. Servono entrambi —
`incentivi_import.json` per il passo 1d, `opendata_import.json` per 1e — e il
download richiede le credenziali del progetto (`SUPABASE_URL` o
`VITE_SUPABASE_URL`, più `SUPABASE_SERVICE_ROLE_KEY`): il bucket privato
`catalog-imports` si legge solo con la service role, senza credenziali lo
script risponde «Ripristinati 0/1 file» senza scaricare nulla. Lo script non li
rigenera: se `incentivi_import.json` manca si ferma, perché un file rigenerato
dallo snapshot non è quello delle run e i conteggi attesi non tornano.

Lo scraper gira con `--offline`: non scandisce le fonti, non rigenera i file di
import, non legge né scrive su Supabase e non tocca il bucket. Restano quindi
deterministici i conteggi di:

| Passo | Baseline dell'8 dicembre 2026 |
| --- | --- |
| gate (1c) | 73 bandi (41 aperti, 32 senza scadenza), 82 in quarantena, 0 notizie, 0 scaduti |
| import MIMIT (1d) | 545 nuove · 26 aggiornate per URL |
| import open data (1e) | 122 nuove · 1 aggiornata per URL |
| deduplica (1f) | 0 accorpati · 740 bandi in catalogo |

I numeri valgono per quei tre file esatti: lo script ne calcola l'impronta
(primi 16 caratteri dello sha256 dei contenuti) e confronta con la baseline
registrata in `EXPECTED` dentro `scripts/verify_pipeline.py`. Se il seme o i
file di import cambiano, non finge che tornino: stampa i valori misurati,
segnala che manca una baseline per quell'impronta (uscita 2) e suggerisce la
riga da aggiungere in `EXPECTED`. Con input invariati la verifica esce 0; con un
conteggio diverso esce 1.

Nota sul seme: il catalogo pubblico porta con sé qualche `miss_streak` già a 3,
quindi in modalità offline 5 schede vengono archiviate subito (155 conservate ·
5 archiviate). È deterministico e dipende solo dal file, non dalla rete.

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

### Statistiche utenti (`/admin/stats`)

Conta **visitatori unici al giorno**, non persone. Un browser che torna tre
volte nello stesso giorno conta 1. Nessun cookie, nessun dato personale: niente
IP, email, nome, città o testo libero delle ricerche.

- Schema: `supabase_analytics.sql` (da eseguire una volta su Supabase). Crea
  `analytics_events` (grezzi, 30 giorni), `analytics_daily` (aggregati, 400
  giorni) e la funzione `analytics_rollup(date)`. RLS attiva senza policy:
  scrive e legge solo il Worker con la service role.
- Raccolta: `POST /api/stats/collect` (`deploy/worker.js`). Un id casuale
  vive in `localStorage` con il giorno corrente (`br_stats_visitor`) e cambia
  ogni giorno UTC; il Worker lo trasforma in un hash giornaliero con
  `STATS_SALT`. Do Not Track e Global Privacy Control spengono la raccolta.
- Client: `src/lib/analytics.ts` (eventi: pagina, ricerca, filtro, bando
  aperto, accesso, profilo salvato; durata a fasce).
- Pagina: `/admin/stats`, stessa password di `/admin/sources`. Mostra sessioni
  di oggi, 7 e 30 giorni, aperture bando, ricerche, durata, categorie, privati
  e imprese, paesi. Export CSV degli aggregati.
- Rollup: il workflow `.github/workflows/analytics-rollup.yml` chiama ogni
  giorno `POST /api/stats/rollup` con `STATS_CRON_TOKEN` (secret GitHub Actions
  con lo stesso nome, e secret del Worker). La pagina admin lo esegue anche
  all'apertura, come riserva. La funzione è idempotente.

## Note operative

- La lettura del catalogo pubblica passa da `/data/bonuses.json` (RLS vieta
  l'accesso anonimo alla tabella `bonuses`).
- Il download PDF in Supabase avviene dalla finestra di stampa: su Storage viene
  caricato il DOCX (scelta già documentata nel codice).
- Email di conferma signup: SMTP configurato su Supabase, guida in
  `docs/email-setup.md`.
