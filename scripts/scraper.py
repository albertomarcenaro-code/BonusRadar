#!/usr/bin/env python3
"""
BonusRadar Italia — scraper automatico delle fonti ufficiali di bonus.

Visita i portali istituzionali — nazionali (incentivi.gov.it, INPS,
Agenzia delle Entrate) e locali liguri (Comune di Genova, Regione
Liguria) — individua gli avvisi che sembrano segnalare bonus/bandi
attivi ed estrae per ciascuno:

  - titolo, descrizione sintetica, ente erogatore
  - requisiti principali (ISEE, residenza, età, …) via euristica lessicale
  - scadenza e importo quando riconoscibili nel testo
  - link ufficiale e categoria (stesso vocabolario del frontend)

Output (entrambi, quando possibile):

  1. Supabase — tabella `bonuses`, upsert sul vincolo unico `norm_title`.
     I bandi che questa run non trova più NON vengono cancellati: restano in
     tabella come storico con `is_active = false` (+ `archived_at`), così il
     contatore pubblico cresce e il catalogo/matching vede solo i bandi in
     vigore. L'archiviazione richiede SUPABASE_SERVICE_ROLE_KEY e viene
     saltata per prudenza se la run trova meno della metà degli attivi; si
     disattiva con --no-archive. Le colonne sono in supabase_catalog_stats.sql.
  2. Fallback JSON — `app/frontend/public/data/bonuses.json` (configurabile
     con --json o BONUSES_JSON_PATH): letto dal frontend anche dagli utenti
     NON autenticati (la RLS non permette loro di leggere la tabella).

Le fonti si gestiscono dal database: `catalog_sources` è la configurazione
centrale (pagina admin `/admin/sources` e workflow diagnostico
`.github/workflows/check-sources.yml`). Lo scraper visita esclusivamente le
righe abilitate con `status = 'ok'`; le altre vengono saltate e stampate nel
log. La lista `SOURCES` di questo file resta il seed (le fonti nuove vengono
inserite se mancano) e il fallback quando Supabase non è configurato o la
tabella non è leggibile. Il bootstrap è in `supabase_catalog_sources.sql`, le
colonne diagnostiche in `supabase_migration_sources_registry.sql`.

Uso:
    python3 scripts/scraper.py                     # supabase + json
    python3 scripts/scraper.py --json percorso.json

Solo libreria standard (Python 3.10+): nessuna dipendenza esterna.

Estrazione con LLM (opzionale): quando le regex non trovano scadenza, importo
né requisiti, la pagina di dettaglio viene passata a un LLM che risponde in
JSON. Sono previste due configurazioni, in ordine di preferenza:

  LLM_BASE_URL + LLM_API_KEY + LLM_MODEL   endpoint qualsiasi compatibile
                                           OpenAI (ha la precedenza)
  GEMINI_API_KEY                           Google Gemini, endpoint
                                           compatibile OpenAI, modello
                                           gemini-3.5-flash-lite (piano
                                           gratuito), override con LLM_MODEL

Senza chiavi lo scraper funziona come prima. `LLM_MAX_CALLS` (default 50)
limita le chiamate per run e `BONUSRADAR_NO_LLM=1` disattiva del tutto il
fallback.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import quote, urljoin

# ---------------------------------------------------------------
# Configurazione
# ---------------------------------------------------------------

USER_AGENT = (
    "Mozilla/5.0 (compatible; BonusRadarBot/1.0; "
    "+https://github.com/albertomarcenaro-code/BonusRadar)"
)
# User-Agent da browser: alcuni portali (es. Agenzia delle Entrate) filtrano
# gli UA "bot": in caso di 403/406 si riprova una volta con questo.
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)
REQUEST_TIMEOUT = 20          # secondi
DELAY_BETWEEN_REQUESTS = 1.0  # richiesta educata tra una fonte e l'altra
MAX_ITEMS_PER_SOURCE = 20

# Archiviazione di `bonuses`: niente viene cancellato. Un bando che la run non
# rintraccia più resta in tabella come storico (`is_active = false`), esce dal
# catalogo e dal matching con il profilo, mentre il contatore pubblico cresce.
# L'archiviazione si applica solo quando la run è credibile: se una fonte
# risponde male e i bandi trovati crollano, non si tocca niente.
# Obsolescenza nel JSON pubblico e nel catalogo locale: una scheda che non
# viene più ritrovata per MISS_LIMIT run consecutive viene archiviata (esce dal
# catalogo). Le run in cui la sua fonte non ha risposto non contano: un timeout
# non è una prova che il bando sia scaduto.
MISS_LIMIT = 3

ARCHIVE_MIN_KEEP = 10    # bandi estratti minimi perché l'archiviazione avvenga
ARCHIVE_MIN_SHARE = 0.5  # i bandi trovati devono essere ≥ 50% degli attivi
ARCHIVE_BATCH = 100      # id per richiesta PATCH (limite di lunghezza dell'URL)
# Righe per POST su `bonuses`: un corpo unico da migliaia di schede (alcuni MB)
# è fragile — un solo carattere rifiutato fa perdere TUTTE le righe — e più
# lento da validare. A blocchi il guasto resta locale e si isola riga per riga.
UPSERT_BATCH = 250

DEFAULT_JSON_PATH = os.environ.get(
    "BONUSES_JSON_PATH", "app/frontend/public/data/bonuses.json"
)

# Import dagli open data di Incentivi Italia (MIMIT): file separato prodotto da
# scripts/import_incentivi.py, accanto al catalogo. Se manca, il run principale
# prosegue senza: l'import è un'aggiunta, non un requisito.
IMPORT_JSON_NAME = "incentivi_import.json"
# Riepilogo della run, versionato: bandi in catalogo, fonti scansionate ed
# esito Supabase si leggono dal repo senza aprire i log di GitHub Actions.
STATUS_JSON_NAME = "scraper_status.json"
# Storico delle run per il grafico dell'andamento nella pagina admin: il
# riepilogo viene sovrascritto a ogni run, questo file cresce di un punto.
HISTORY_JSON_NAME = "scraper_history.json"
# Tetto dello storico: due anni di run settimanali sono più che sufficienti
# per leggere la tendenza, e il file resta di pochi kB.
HISTORY_MAX_POINTS = 104
IMPORT_SOURCE = "incentivitalia"
# Import dalle sorgenti open data strutturate (JSON/CSV, zero LLM): file
# separato prodotto da `scripts/import_opendata.py` e fuso con la stessa
# deduplica per URL dell'import MIMIT, ma con l'etichetta della fonte.
OPENDATA_JSON_NAME = "opendata_import.json"
OPENDATA_SOURCE = "opendata"
# Import da dataset strutturati (MIMIT e sorgenti open data): le schede hanno
# già i campi dichiarati dalla fonte, quindi il gate euristico non serve.
STRUCTURED_IMPORT_SOURCES = (IMPORT_SOURCE, OPENDATA_SOURCE)
# Campi che una scheda importata può aggiornare su una già in catalogo: identità
# (`id`), data di scoperta e contatori di obsolescenza restano quelli della run.
IMPORT_UPDATABLE = (
    "title",
    "description",
    "summary",
    "amount",
    "deadline",
    "requirements",
    "required_documents",
    "category",
    "target",
    "authority",
    "opening_date",
)

# Seed delle fonti: le fonti che lo scraper visita sono le righe di
# `catalog_sources` con `enabled` e `status = 'ok'` (vedi
# `load_catalog_sources`), configurabili da /admin/sources e dal workflow
# diagnostico. Questo elenco serve a inserire le fonti nuove (le righe già
# presenti non vengono toccate) e come fallback senza Supabase.
# `list_url` è la pagina indice da cui si estraggono i link; `base_url` serve
# a rendere assoluti i link relativi.
# `topics` (opzionale): filtro tematico — solo i link il cui testo contiene
# una di queste parole sono candidati (deduzione locale mirata).
# `residency` (opzionale): requisito di residenza da aggiungere alle schede
# estratte dalla fonte (Comune di Genova → residenza comunale, Regione
# Liguria → residenza regionale).
# `min_evidence` (opzionale): numero minimo di evidenze di campo (scadenza,
# importo, requisiti, documenti) richieste dal gate. Default 2; le fonti
# istituzionali che pubblicano pagine semplificate possono scendere a 1 senza
# perdere affidabilità, perché l'ente è la fonte stessa dell'avviso.
DEFAULT_MIN_EVIDENCE = 2


def _min_evidence_for(source: dict | None) -> int:
    """Evidenze minime richieste dal gate per una fonte.

    `min_evidence` è opzionale in ogni voce di SOURCES: se manca (o è 0) vale
    DEFAULT_MIN_EVIDENCE. Una fonte può solo alzare o abbassare la soglia, mai
    scendere sotto 1: una scheda senza nessuna evidenza resta in quarantena.
    """
    value = (source or {}).get("min_evidence")
    return max(1, int(value)) if value else DEFAULT_MIN_EVIDENCE


SOURCES: list[dict] = [
    {
        "name": "incentivi.gov.it",
        "authority": "Presidenza del Consiglio dei Ministri",
        "list_url": "https://incentivi.gov.it/",
        "base_url": "https://incentivi.gov.it/",
        "target": ("persona", "impresa"),
    },
    {
        "name": "INPS",
        "authority": "INPS",
        # Elenco delle prestazioni, non la home (che resta letta come pagina
        # aggiuntiva: vedi EXTRA_LIST_URLS).
        "list_url": "https://www.inps.it/it/it/tutti-i-servizi.html",
        "base_url": "https://www.inps.it/",
        "target": ("persona",),
    },
    {
        "name": "Agenzia delle Entrate",
        "authority": "Agenzia delle Entrate",
        # La vecchia pagina "/area-stampa/novita" risponde 404 da tempo; la home
        # resta letta come pagina aggiuntiva (EXTRA_LIST_URLS) perché è quella
        # che con il parser attuale produce più candidati.
        "list_url": "https://www.agenziaentrate.gov.it/portale/cittadini/agevolazioni",
        "base_url": "https://www.agenziaentrate.gov.it/",
        "target": ("persona", "impresa"),
    },
    # ---------------- Fonti locali prioritarie ----------------
    {
        "name": "Comune di Genova",
        "authority": "Comune di Genova",
        # Notiziario paginato: 6 avvisi per pagina su oltre cento pagine, e i
        # bandi veri non stanno tutti in prima. `paginate: 6` legge la prima
        # pagina più le cinque successive.
        "list_url": "https://www.comune.genova.it/novita/avvisi",
        "base_url": "https://www.comune.genova.it/",
        "residency": "Residenza nel Comune di Genova",
        "paginate": 6,
        # Fonte istituzionale: le pagine avviso hanno spesso solo la scadenza.
        "min_evidence": 1,
        # Vocabolario della fonte: gli avvisi-bonus del Comune parlano di
        # patrocini e contributi, parole che non stanno nel vocabolario
        # generale. I topic tematici (casa, famiglia, scuola…) non si usano
        # perché nessuno di questi avvisi li contiene (misurati 12 candidati
        # su 10 pagine, 0 con i topic attivi): il vocabolario qui sotto è il
        # filtro, e i topic restano in tabella senza effetto.
        "ignore_topics": True,
        "keywords": (
            "bando", "contribut", "fondo", "patrocini", "posteggi", "concessione",
            "assegnazione", "voucher", "agevolaz", "incentiv", "affitt", "sussidi",
        ),
        # Voci del notiziario che non sono opportunità:
        # - esiti già pubblicati, avvisi di servizio (orari, chiusure,
        #   disservizi) e selezioni di personale;
        # - concessioni di spazi e immobili pubblici (posteggi dei mercati,
        #   impianti pubblicitari, demanio, locali comunali): sono permessi a
        #   pagamento, non contributi, e occupavano gli unici posti "aperti"
        #   della fonte.
        "exclude": (
            "graduatoria", "esiti", "chiusura", "chiuso", "orario", "disserviz",
            "urp", "anagrafe", "biblioteca", "assemblea", "cimitero", "seduta",
            "avviso all'utenza", "nomina", "selezione", "concorso",
            "posta elettronica", "fascicolo",
            "posteggi", "impianti pubblicitari", "spazi pubblicitari", "stalli",
            "demanial", "concessione ad uso associativo", "concessione di locale",
            "occupazione suolo",
        ),
        "target": ("persona", "impresa"),
    },
    {
        "name": "Regione Liguria",
        "authority": "Regione Liguria",
        "list_url": "https://www.regione.liguria.it/homepage-bandi-e-avvisi/publiccompetitions.html",
        "base_url": "https://www.regione.liguria.it/",
        "residency": "Residenza in Liguria",
        "min_evidence": 1,
        "topics": (
            # efficientamento energetico
            "energet", "efficientament", "fotovoltaic", "caldaia", "isolament",
            "riqualificaz",
            # sostegno alla famiglia
            "famiglia", "figli", "nido", "maternit", "assegno",
            # trasporti
            "trasport", "mobilit", "abbonament", "ferrovi", "treno",
            # formazione/lavoro
            "formazion", "lavoro", "occupabilit", "apprendistat", "impresa",
            "inoccup", "corsi", "borse", "student", "iscrizion",
        ),
        "target": ("persona", "impresa"),
    },

    # ---------------- Fonti nazionali aggiuntive (ampliamento ricerca) ----------------
    # Fonti presenti nella mappa `catalog_sources` (priorità 4 e 7-10) che qui
    # mancavano: senza credenziali Supabase il fallback non le scansionava e le
    # loro schede restavano ferme. Aggiunte il 16/11/2026.
    {
        "name": "Invitalia",
        "authority": "Invitalia — Agenzia nazionale per lo sviluppo d'impresa",
        "list_url": "https://www.invitalia.it/per-le-imprese/incentivi-e-strumenti",
        "base_url": "https://www.invitalia.it/",
        # Ente che pubblica l'incentivo: le schede hanno spesso solo l'importo
        # o solo la scadenza, quindi una sola evidenza di campo basta.
        "min_evidence": 1,
        "target": ("impresa",),
    },
    {
        "name": "MASE",
        "authority": "Ministero dell'Ambiente e della Sicurezza Energetica",
        "list_url": "https://www.mase.gov.it/portale/incentivi",
        "base_url": "https://www.mase.gov.it/",
        # Soglia default (2): l'elenco porta a pagine istituzionali generiche
        # ("Ecobonus e Superbonus 110%") senza scadenza né importo, dove l'unica
        # "evidenza" è testo di pagina scambiato per elenco documenti.
        "target": ("impresa",),
    },
    {
        "name": "ENEA — Efficienza Energetica",
        "authority": "ENEA",
        "list_url": "https://www.efficienzaenergetica.enea.it/",
        "base_url": "https://www.efficienzaenergetica.enea.it/",
        # Soglia default (2): la home linka la sezione "DETRAZIONI FISCALI",
        # una pagina di servizio senza scadenza né importo.
        "target": ("persona", "impresa"),
    },
    {
        "name": "SIMEST (Gruppo CDP)",
        "authority": "SIMEST",
        # La home linka solo pagine di sezione: l'elenco dei finanziamenti
        # agevolati è la pagina che espone le schede dei bandi.
        "list_url": "https://www.simest.it/per-le-imprese/finanziamenti-agevolati/",
        "base_url": "https://www.simest.it/",
        "target": ("impresa",),
    },
    {
        "name": "Ministero della Cultura (MiC)",
        "authority": "Ministero della Cultura",
        "list_url": "https://cultura.gov.it/",
        "base_url": "https://cultura.gov.it/",
        "target": ("impresa",),
    },
    {
        "name": "Ministero del Lavoro",
        "authority": "Ministero del Lavoro e delle Politiche Sociali",
        # Pagina "Strumenti e Servizi" (percorso con la maiuscola e .aspx:
        # la variante minuscola senza estensione risponde 404) invece della home.
        "list_url": "https://www.lavoro.gov.it/strumenti-e-servizi/Pagine/default.aspx",
        "base_url": "https://www.lavoro.gov.it/",
        # Ministero: schede sintetiche, spesso con la sola scadenza o il solo importo.
        "min_evidence": 1,
        "target": ("persona", "impresa"),
    },
    {
        "name": "Cliclavoro",
        "authority": "Ministero del Lavoro e delle Politiche Sociali",
        "list_url": "https://www.cliclavoro.gov.it/",
        "base_url": "https://www.cliclavoro.gov.it/",
        "min_evidence": 1,
        "target": ("persona", "impresa"),
    },
    {
        "name": "INAIL",
        "authority": "INAIL",
        # Non la pagina "finanziamenti per la sicurezza" (hub di navigazione con
        # un solo link utile) ma la sezione dei bandi per le imprese: qui stanno
        # le schede del Bando ISI per anno, che sono l'incentivo vero. La pagina
        # degli avvisi per enti è in EXTRA_LIST_URLS.
        "list_url": "https://www.inail.it/portale/prevenzione-e-sicurezza/it/prevenzione-e-sicurezza/finanziamenti-per-la-sicurezza/incentivi-alle-imprese.html",
        "base_url": "https://www.inail.it/",
        # Le schede si chiamano "Bando Isi 2025", senza nessuna parola-chiave del
        # vocabolario: il filtro per keyword le scarterebbe tutte.
        "all_items": True,
        # I bandi ISI stanno in un accordion di link senza heading: il parser di
        # card non li vede, vanno uniti ai link della pagina.
        "merge_links": True,
        # Le pagine delle annualità passate restano online per sempre e non
        # dichiarano una scadenza leggibile: senza escluderle finirebbero in
        # catalogo come bandi aperti. L'annualità corrente resta dentro; quando
        # esce la successiva, si aggiunge qui quella appena chiusa.
        "exclude": (
            "bando isi 2017", "bando isi 2018", "bando isi 2019", "bando isi 2020",
            "bando isi 2021", "bando isi 2022", "bando isi 2023", "bando isi 2024",
            "bando isi agricoltura", "storico bando isi", "strumenti informativi",
        ),
        "min_evidence": 1,
        "target": ("impresa", "persona"),
    },
    # ---------------- Fonti regionali aggiuntive ----------------
    {
        "name": "Regione Toscana",
        "authority": "Regione Toscana",
        # Non la home (link promozionali), ma l'elenco dei bandi aperti.
        "list_url": "https://www.regione.toscana.it/bandi-aperti",
        "base_url": "https://www.regione.toscana.it/",
        "residency": "Residenza in Toscana",
        "min_evidence": 1,
        "target": ("persona", "impresa"),
    },
    {
        "name": "Regione Veneto",
        "authority": "Regione Veneto",
        "list_url": "https://www.regione.veneto.it/",
        "base_url": "https://www.regione.veneto.it/",
        "residency": "Residenza nel Veneto",
        "min_evidence": 1,
        "target": ("persona", "impresa"),
    },
    # ---------------- Imprese, artigiani e professionisti ----------------
    # Aggiunte il 16/11/2026 dopo la verifica delle pagine di elenco: tutte
    # rispondono e producono card con il parser attuale.
    {
        "name": "Lazio Innova",
        "authority": "Regione Lazio (Lazio Innova)",
        "list_url": "https://www.lazioinnova.it/bandi/",
        "base_url": "https://www.lazioinnova.it/",
        "residency": "Sede operativa o residenza nel Lazio",
        "target": ("impresa", "professionisti"),
    },
    {
        "name": "Invitalia — Autoimpiego e nuove imprese",
        "authority": "Invitalia",
        "list_url": "https://www.invitalia.it/per-chi-vuole-fare-impresa/incentivi-e-strumenti",
        "base_url": "https://www.invitalia.it/",
        # Pagina curata: le card sono i nomi degli incentivi, senza testo.
        "all_items": True,
        # Progetti educativi per le scuole, non incentivi per chi fa impresa.
        "exclude": (
            "saper(e)consumare", "sapereconsumare", "progetto rete",
            # Link promozionali in colonna: non sono autoimpiego.
            "ecobonus", "colonnine", "mobilità sostenibile",
        ),
        "target": ("impresa", "artigiani"),
    },
    {
        "name": "Sardegna Impresa (Confartigianato)",
        "authority": "Confartigianato Sud Sardegna",
        "list_url": "https://www.sardegnaimpresa.it/bandi",
        "base_url": "https://www.sardegnaimpresa.it/",
        "residency": "Sede operativa in Sardegna",
        # La pagina mescola bandi e articoli divulgativi.
        "topics": ("bando", "avviso", "incentiv", "finanziament", "credito d'imposta", "contribut"),
        "target": ("artigiani", "impresa"),
    },
    {
        "name": "Fondoprofessioni",
        "authority": "Fondoprofessioni",
        "list_url": "https://www.fondoprofessioni.it/avvisi",
        "base_url": "https://www.fondoprofessioni.it/",
        # La pagina di elenco è molto "di servizio": solo gli avvisi veri.
        "topics": ("avviso", "bando", "voucher", "formazione", "contribut"),
        # La pagina è un menu: si scartano eventi, premi e materiali.
        "exclude": ("forum", "concorso", "premio", "video appuntamento", "convegno"),
        "target": ("professionisti",),
    },
    # ---------------- Aggregatori di bandi comunali ----------------
    {
        "name": "Comune di Firenze — Novità e avvisi",
        "authority": "Comune di Firenze",
        # Sostituisce l'aggregatore Comuni-Italiani.it, che al 18/11/2026
        # risponde 428 ai bot e 403 ai browser (anti-bot) e non produceva
        # nessuna scheda. `/novita` è il flusso generico di notizie del Comune
        # (mostre, sport, cultura): le schede utili arrivano dalle sezioni
        # elencate in EXTRA_LIST_URLS.
        "list_url": "https://www.comune.firenze.it/novita",
        "base_url": "https://www.comune.firenze.it/",
        # Fonte istituzionale: le pagine avviso hanno spesso la sola scadenza,
        # quindi una sola evidenza basta (come per Genova, Liguria, Toscana).
        "min_evidence": 1,
        "target": ("persona", "impresa"),
    },
    {
        "name": "Regione Friuli Venezia Giulia",
        "authority": "Regione Autonoma Friuli Venezia Giulia",
        # La home regionale dava un solo candidato: la pagina "Incentivi e
        # servizi" dell'agenzia regionale elenca le linee aperte con il periodo
        # di validità ("dal … al …"), che è la scadenza vera.
        # Pagina "bandi e avvisi" della Regione: ogni voce riporta data di
        # pubblicazione e "scadenza GG.MM.AAAA", quindi il termine è nel testo.
        "list_url": "https://www.regione.fvg.it/rafvg/cms/RAFVG/MODULI/bandi_avvisi",
        "base_url": "https://www.regione.fvg.it/",
        "residency": "Sede operativa o residenza in Friuli Venezia Giulia",
        # Fonte istituzionale regionale: le voci di elenco riportano la
        # scadenza ma raramente anche importo e requisiti.
        "min_evidence": 1,
        # Le voci vere contengono "bando"/"contributi": il filtro keyword basta
        # e tiene fuori le voci di menu della pagina.
        "exclude": ("cerca bandi", "parola chiave"),
        "target": ("impresa", "artigiani"),
    },
    # ---------------- Nuove fonti nazionali per privati e famiglie ----------------
    # Aggiunte il 18/11/2026: il catalogo era troppo sbilanciato sulle imprese e
    # molti bandi per persona fisica restavano fuori. `trusted` è False: la
    # pagina di elenco non è una prova, quindi servono due evidenze di campo.
    {
        "name": "INPS — Bonus e agevolazioni famiglie",
        "authority": "INPS",
        # Sezione "sostegni e sussidi" per genitori: assegno unico, bonus nido,
        # congedo, bonus mamme. La pagina per disabili è letta in aggiunta
        # (EXTRA_LIST_URLS): è la stessa sezione, altro pubblico.
        "list_url": "https://www.inps.it/it/it/sostegni-sussidi-indennita/per-genitori.html",
        "base_url": "https://www.inps.it/",
        "residency": "nazionale",
        "trusted": False,
        "target": ("persona",),
    },
    {
        "name": "Ministero del Lavoro — Bonus occupazione",
        "authority": "Ministero del Lavoro e delle Politiche Sociali",
        # Focus sugli incentivi all'occupazione: elenca le misure (NEET, under
        # 36, donne, decontribuzione Sud) con i link alle schede.
        "list_url": "https://www.lavoro.gov.it/temi-e-priorita/occupazione/focus/pagine/incentivi-alloccupazione",
        "base_url": "https://www.lavoro.gov.it/",
        "residency": "nazionale",
        "trusted": False,
        "target": ("persona",),
    },
    {
        "name": "Regione Toscana — Contributi famiglie",
        "authority": "Regione Toscana",
        # Seconda voce della Toscana (l'altra punta alla home): qui la sezione
        # famiglia/minori, con i contributi sociali e i bandi per i nuclei.
        "list_url": "https://www.regione.toscana.it/famiglia-e-minori",
        "base_url": "https://www.regione.toscana.it/",
        "residency": "Residenza in Toscana",
        "trusted": False,
        "topics": (
            "contribut", "bonus", "assegno", "voucher", "famigl", "minori",
            "nido", "maternit", "sociale", "disabilit", "bando", "avviso",
        ),
        "target": ("persona",),
    },
    {
        "name": "Comune di Milano — Agevolazioni",
        "authority": "Comune di Milano",
        # Grande comune come proxy dei bandi comunali per persona fisica:
        # contributi welfare, sostegno al reddito, titoli sociali.
        # Il sito risponde 403 al primo UA: il retry con UA browser lo apre.
        "list_url": "https://www.comune.milano.it/argomenti/welfare",
        "base_url": "https://www.comune.milano.it/",
        "residency": "Residenza nel Comune di Milano",
        # Fonte istituzionale: le schede welfare hanno spesso la sola scadenza
        # (come Genova, Liguria, Toscana, Firenze).
        "min_evidence": 1,
        "trusted": False,
        "topics": (
            "contribut", "bonus", "assegno", "voucher", "agevolaz", "sostegno",
            "famigl", "disabilit", "reddito", "bando", "avviso", "maternit",
        ),
        # Il menu della pagina produce voci che sembrano bandi.
        "exclude": ("collegamenti", "convenzioni caf", "indice della pagina", "vai agli approfondimenti"),
        "target": ("persona",),
    },

    # ---------------- Bandi "evergreen" (modalità direct) ----------------
    # Non compaiono mai in una pagina di avvisi: esistono come pagina ufficiale
    # permanente. Si leggono direttamente, senza elenco da scansionare.
    {
        "name": "INPS — Prestazioni e sussidi",
        "authority": "INPS",
        "mode": "direct",
        # URL ufficiali verificati a mano: per il gate contano come prova.
        "trusted": True,
        "list_url": "https://www.inps.it/",
        "base_url": "https://www.inps.it/",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.assegno-unico-e-universale-per-i-figli-a-carico-55984.assegno-unico-e-universale-per-i-figli-a-carico.html",
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.assegno-di-inclusione-adi.html",
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.bonus-asilo-nido-e-forme-di-supporto-presso-la-propria-abitazione-51105.bonus-asilo-nido-e-forme-di-supporto-presso-la-propria-abitazione.html",
        ],
        "target": ("persona",),
    },
    {
        "name": "INPS — Bonus mamme",
        "authority": "INPS",
        "mode": "direct",
        # Pagina ufficiale permanente, verificata a mano il 18/11/2026.
        "trusted": True,
        "list_url": "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.nuovo-bonus-mamme.html",
        "base_url": "https://www.inps.it/",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.nuovo-bonus-mamme.html",
        ],
        "target": ("persona",),
    },
    {
        "name": "Agenzia delle Entrate — Agevolazioni casa",
        "authority": "Agenzia delle Entrate",
        "mode": "direct",
        "trusted": True,
        "list_url": "https://www.agenziaentrate.gov.it/portale/aree-tematiche/casa",
        "base_url": "https://www.agenziaentrate.gov.it/",
        "direct_urls": [
            "https://www.agenziaentrate.gov.it/portale/aree-tematiche/casa/agevolazioni/agevolazioni-per-le-ristrutturazioni-edilizie",
            "https://www.agenziaentrate.gov.it/portale/superbonus-110-",
        ],
        "target": ("persona", "impresa"),
    },
    # ---------------- Schede "evergreen" per privati (verificate 18/11/2026) ----------------
    # Pagine ufficiali permanenti, una per misura: in modalità direct l'URL è la
    # prova che il bando esiste, quindi il gate accetta con la sola scheda.
    {
        "name": "INPS — Bonus bebè",
        "authority": "INPS",
        "mode": "direct",
        "trusted": True,
        "list_url": "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.bonus-nuovi-nati.html",
        "base_url": "https://www.inps.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.bonus-nuovi-nati.html",
        ],
        "target": ("persona",),
    },
    {
        "name": "INPS — Bonus psicologo",
        "authority": "INPS",
        "mode": "direct",
        "trusted": True,
        # Scheda permanente: il testo riporta la finestra dell'ultima annualità
        # (15/09–14/11/2025), che non è la scadenza del bando ma il periodo in
        # cui si è presentata la domanda quell'anno. Senza questo flag la scheda
        # verrebbe pubblicata come "scaduta".
        "ignore_deadline": True,
        "list_url": "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.contributo-per-sostenere-le-spese-relative-a-sessioni-di-psicoterapia-bonus-psicologo.html",
        "base_url": "https://www.inps.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.contributo-per-sostenere-le-spese-relative-a-sessioni-di-psicoterapia-bonus-psicologo.html",
        ],
        "target": ("persona",),
    },
    {
        "name": "INPS — Contributo caregivers",
        "authority": "INPS",
        "mode": "direct",
        "trusted": True,
        # Scheda del programma Home Care Premium: il contributo INPS per
        # l'assistenza domiciliare a persone non autosufficienti (caregiver).
        "list_url": "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.hcp-assistenza-domiciliare-per-persone-non-autosufficienti-home-care-premium--50014.hcp-assistenza-domiciliare-per-persone-non-autosufficienti-home-care-premium-domanda-e-gestione-benefici.html",
        "base_url": "https://www.inps.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.hcp-assistenza-domiciliare-per-persone-non-autosufficienti-home-care-premium--50014.hcp-assistenza-domiciliare-per-persone-non-autosufficienti-home-care-premium-domanda-e-gestione-benefici.html",
        ],
        "target": ("persona",),
    },
    {
        "name": "Agenzia delle Entrate — Bonus affitto giovani",
        "authority": "Agenzia delle Entrate",
        "mode": "direct",
        "trusted": True,
        # Il portale AE non espone più una scheda dedicata alla detrazione dei
        # canoni per gli under 31 (tutti gli slug /portale/la-detrazione-per-…
        # rispondono 404): si legge la pagina ufficiale dell'Agenzia che
        # documenta la detrazione nella dichiarazione precompilata.
        "list_url": "https://infoprecompilata.agenziaentrate.gov.it/portale/w/faq-sono-inquilino-in-un-contratto-di-locazione-di-un-immobile-adibito-ad-abitazione-principale-ho-diritto-alla-detrazione-cosa-trovero-nella-mia-dich",
        "base_url": "https://infoprecompilata.agenziaentrate.gov.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://infoprecompilata.agenziaentrate.gov.it/portale/w/faq-sono-inquilino-in-un-contratto-di-locazione-di-un-immobile-adibito-ad-abitazione-principale-ho-diritto-alla-detrazione-cosa-trovero-nella-mia-dich",
        ],
        "title": "Detrazione canoni di locazione (bonus affitto giovani under 31)",
        "target": ("persona",),
    },
    {
        "name": "Agenzia delle Entrate — Detrazioni figli",
        "authority": "Agenzia delle Entrate",
        "mode": "direct",
        "trusted": True,
        # Pagina ufficiale sulla dichiarazione precompilata per i familiari a
        # carico: detrazioni per figli (21-30 anni e figli con disabilità).
        "list_url": "https://infoprecompilata.agenziaentrate.gov.it/portale/familiari",
        "base_url": "https://infoprecompilata.agenziaentrate.gov.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://infoprecompilata.agenziaentrate.gov.it/portale/familiari",
        ],
        "title": "Detrazioni per figli e familiari a carico",
        "target": ("persona",),
    },

    # ---------------- Misure nazionali per privati (URL verificati 19/11/2026) ----------------
    # Aggiunte perché il catalogo copriva solo alcune prestazioni INPS/AE:
    # mancavano disoccupazione, invalidità e bonus sociali. Come le schede qui
    # sopra sono pagine ufficiali permanenti, quindi il gate accetta con il solo
    # URL; `category` fissa il settore perché il testo della scheda è troppo
    # ampio per l'euristica ("nucleo familiare" scavalca "lavoro").
    {
        "name": "INPS — NASpI",
        "authority": "INPS",
        "mode": "direct",
        "trusted": True,
        "list_url": "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.50593.naspi-indennit-mensile-di-disoccupazione.html",
        "base_url": "https://www.inps.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.50593.naspi-indennit-mensile-di-disoccupazione.html",
        ],
        "category": "lavoro",
        "target": ("persona",),
    },
    {
        "name": "INPS — Indennità di accompagnamento",
        "authority": "INPS",
        "mode": "direct",
        "trusted": True,
        "list_url": "https://www.inps.it/it/it/dettaglio-approfondimento.schede-informative.indennit-di-accompagnamento-agli-invalidi-civili.html",
        "base_url": "https://www.inps.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-approfondimento.schede-informative.indennit-di-accompagnamento-agli-invalidi-civili.html",
        ],
        "category": "salute",
        "target": ("persona",),
    },
    {
        "name": "INPS — Assegno ordinario di invalidità",
        "authority": "INPS",
        "mode": "direct",
        "trusted": True,
        "list_url": "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.assegno-ordinario-di-invalidit-per-persone-con-capacit-lavorativa-ridotta-50294.assegno-ordinario-di-invalidit-per-persone-con-capacit-lavorativa-ridotta.html",
        "base_url": "https://www.inps.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://www.inps.it/it/it/dettaglio-scheda.it.schede-servizio-strumento.schede-servizi.assegno-ordinario-di-invalidit-per-persone-con-capacit-lavorativa-ridotta-50294.assegno-ordinario-di-invalidit-per-persone-con-capacit-lavorativa-ridotta.html",
        ],
        "category": "salute",
        "target": ("persona",),
    },
    {
        "name": "Agenzia delle Entrate — Detrazione spese sanitarie",
        "authority": "Agenzia delle Entrate",
        "mode": "direct",
        "trusted": True,
        # Pagina della dichiarazione precompilata: il <title> è vuoto, quindi il
        # titolo della scheda va dichiarato qui.
        "list_url": "https://infoprecompilata.agenziaentrate.gov.it/portale/spese-sanitarie",
        "base_url": "https://infoprecompilata.agenziaentrate.gov.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://infoprecompilata.agenziaentrate.gov.it/portale/spese-sanitarie",
        ],
        "title": "Detrazione delle spese sanitarie",
        "category": "salute",
        "target": ("persona",),
    },
    {
        "name": "ARERA — Bonus sociale luce, gas e acqua",
        "authority": "ARERA",
        "mode": "direct",
        "trusted": True,
        # Bonus per disagio economico e disagio fisico: la pagina raccoglie
        # elettrico, gas, teleriscaldamento, idrico e rifiuti. La scheda legge
        # la sottopagina «Quali sono i requisiti»: l'indice non riporta le
        # soglie ISEE (9.796 €, 20.000 € con almeno 4 figli a carico).
        "list_url": "https://www.arera.it/consumatori/bonus-sociale",
        "base_url": "https://www.arera.it/",
        "residency": "nazionale",
        "direct_urls": [
            "https://www.arera.it/consumatori/bonus-sociale/bonus-sociale-per-disagio-economico/quali-sono-i-requisiti",
        ],
        "title": "Bonus sociale per luce, gas e acqua",
        # L'importo del bonus dipende da consumi e nucleo: la pagina riporta
        # solo le soglie ISEE, che non sono l'importo erogato.
        "ignore_amount": True,
        "summary": (
            "Bonus sociale per luce, gas e acqua per i nuclei familiari in "
            "condizioni di disagio economico o fisico."
        ),
        "category": "energia",
        "target": ("persona",),
    },
]

# Pagine indice aggiuntive per fonte, oltre a `list_url`: sono le pagine di
# elenco specifiche (tutti i servizi, agevolazioni) che affiancano la home
# generica senza sostituirla. La chiave è il nome della fonte, quindi valgono
# anche per le righe di `catalog_sources` (che non hanno una colonna dedicata).
# Verificate il 18/11/2026: rispondono 200 ma sono molto JavaScript, quindi
# rendono pochi link ai client non-browser.
EXTRA_LIST_URLS: dict[str, tuple[str, ...]] = {
    "INPS": ("https://www.inps.it/",),
    "Agenzia delle Entrate": ("https://www.agenziaentrate.gov.it/",),
    # Sezioni sorelle delle nuove fonti per privati: stessa fonte, altro elenco.
    "INPS — Bonus e agevolazioni famiglie": (
        "https://www.inps.it/it/it/sostegni-sussidi-indennita/per-disabili-invalidi-inabili.html",
    ),
    "Regione Toscana — Contributi famiglie": (
        "https://www.regione.toscana.it/bandi-aperti",
    ),
    "Comune di Milano — Agevolazioni": (
        "https://www.comune.milano.it/servizi/welfare/sostegno-al-reddito-e-titoli-sociali",
    ),
    # Il flusso `/novita` è quasi tutto cronaca e cultura: avvisi e misure per
    # i cittadini stanno in queste sezioni tematiche (18 schede al 19/11/2026).
    "Comune di Firenze — Novità e avvisi": (
        "https://www.comune.firenze.it/novita/avvisi",
        "https://www.comune.firenze.it/argomenti/sociale",
        "https://www.comune.firenze.it/argomenti/casa",
    ),
    # INAIL: la pagina dei bandi per le imprese, oltre alla `list_url` letta da
    # `catalog_sources` (che può essere ancora l'hub dei finanziamenti). È qui
    # che stanno le schede del Bando ISI; se coincide con `list_url` la pagina
    # viene letta una volta sola.
    "INAIL": (
        "https://www.inail.it/portale/prevenzione-e-sicurezza/it/prevenzione-e-sicurezza/finanziamenti-per-la-sicurezza/incentivi-alle-imprese.html",
    ),
}

# Fonti in cui si seguono solo le schede con un certo URL (per la Liguria le
# pagine "publiccompetitions.html"): il resto dei link è navigazione.
URL_PATTERNS: dict[str, re.Pattern[str]] = {
    # L'elenco è `/publiccompetitions.html`, le schede stanno sotto
    # `/publiccompetition/<id>:<slug>` (singolare): il pattern al plurale non
    # combaciava con nessuna scheda, quindi la fonte risultava senza candidati.
    "Regione Liguria": re.compile(r"/publiccompetitions?[/.]", re.I),
    # INAIL: i bandi (ISI per anno, formazione) sono pagine di dettaglio sotto
    # la sezione incentivi alle imprese; il resto della pagina è menù, documenti
    # PDF e link esterni.
    "INAIL": re.compile(r"/incentivi-alle-imprese/", re.I),
}

# Parole-chiave: un link è candidato "bonus" se il testo le contiene.
BONUS_KEYWORDS = (
    "bonus", "contribut", "assegno", "detrazi", "agevolaz", "sostegno",
    "fondo", "voucher", "buoni", "incentiv", "bandi", "avviso",
)

# mappa categoria → parole-chiave (vocabolario identico a CATEGORY_LABEL
# in app/frontend/src/lib/format.ts)
CATEGORY_KEYWORDS: dict[str, tuple[str, ...]] = {
    "casa": ("ristrutturaz", "affitto", "casa", "ediliz", "mutuo", "immobilia", "abitaz", "alloggi"),
    "famiglia": (
        "figli", "nido", "asilo", "famiglia", "maternit", "assegno unico", "nucleo",
        "scuola", "mensa", "sostegno al reddito", "titoli sociali",
    ),
    # Prima di "lavoro": un bando per imprese/artigiani non deve finire in
    # "lavoro" solo perché parla di assunzioni o formazione.
    # Radici prese dai bandi che restavano in "altro": credito e garanzie
    # ("finanziament"), fondi per aree produttive ("industrial"), voucher
    # digitali ("cloud", "cyber…", "digital"), programmi per startup
    # ("smart&start"). "digital" copre anche gli avvisi per la rete dei
    # servizi digitali, che restano comunque opportunità per organizzazioni.
    "impresa": (
        "impresa", "imprenditore", "startup", "aziend", "pmi", "artigian",
        "commerciant", "finanziament", "industrial", "cybersicur", "cybersecur",
        "cloud", "smart&start", "smartstart", "digital",
        # Programmi di autoimpiego (Autoimpiego Centro-Nord, Resto al Sud):
        # senza questa radice restavano in "altro".
        "autoimpiego",
        # Il classificatore legge titolo e riassunto: per "Resto al Sud 2.0"
        # l'unica parola utile è nel nome del programma.
        "resto al sud",
    ),
    "lavoro": (
        "lavoro", "assunzion", "apprendistat", "dipendente", "autonom", "formazion",
        "occupabilit", "commerc", "pension", "previdenz",
    ),
    # "auto " con lo spazio: senza, "non autosufficienti" finiva in mobilità.
    "mobilita": ("mobilità", "mobilita", "auto ", "automobil", "scooter", "veicol", "trasporti"),
    "studio": ("student", "universit", "bors", "merito", "scuola", "libri"),
    "salute": ("psicolog", "salute", "sanitar", "medic", "dentista"),
    "energia": ("energia", "fotovoltaic", "caldaia", "efficientament", "isolament"),
}

# Euristica requisiti / documenti: frasi cercate nel testo dell'avviso.
REQUIREMENT_PATTERNS = (
    "ISEE", "residenza", "età", "reddito", "figli", "SPID", "CIE",
    "proprietario", "contratto", "nucleo familiare", "affidamento",
)
DOCUMENT_PATTERNS = (
    "ISEE", "documento d'identità", "codice fiscale", "IBAN", "SPID",
    "contratto", "fattura", "bonifico", "autocertificazione", "visura",
)

RE_AMOUNT = re.compile(r"(?:fino a |da |detrazione )?\d[\d.,]*\s*(?:€|euro)", re.IGNORECASE)

# Frammenti di testo che rivelano un elemento di interfaccia (widget,
# selettori, menu) e non un avviso: scartati in build_bonus.
NOISE_SUBSTRINGS = (
    "selected items", "mostra di più", "mostra di piu", "filtra per",
    "seleziona", "loading", "caricamento",
    # Paginazione e inviti generici delle pagine di elenco: non sono bandi.
    "navigazione articoli", "prenota il tuo video appuntamento",
)

# Atti amministrativi che non sono bonus per i cittadini: gare, affidamenti,
# concessioni e procedure interne. Filtro sul titolo, così il catalogo non
# propone come "idoneo" un avviso di procedura negoziata.
# Notizie e contenuti informativi che non sono bandi: comunicati, osservatori,
# premi, vademecum, eventi. Il catalogo deve contenere opportunità, non articoli.
NEWS_NOISE_SUBSTRINGS = (
    "osservatorio", "chiarimenti", "premio", "esito dei controlli", "video guida",
    "job&orienta", "job & orienta", "comunicazioni sui contributi", "vademecum",
    "rafforzano", "smau", "convegno", "seminario", "webinar", "comunicato",
    "rassegna", "intervista", "criterio del", "multicomparto", "controlli ex post",
    "campagna proattiva", "in diretta",
    # Annunci di incontri/convegni sul tema: informazione, non opportunità.
    "incontro su", "incontro dedicato",
)

ADMIN_NOISE_SUBSTRINGS = (
    "procedura negoziata", "avviso di indizione", "affidamento",
    "concessione di derivazione", "derivazione idrica", "ricerca acque sotterranee",
    "mobilità volontaria", "graduatorie", "calendario colloqui",
    "nomina del revisore", "istanza concessione", "manifestazione di interesse",
)

# Titoli generici di menu/navigazione: non sono bandi. Usati in build_bonus
# per scartare i link di servizio che il filtro keyword lascia passare.
# Destinatario dedotto dal testo del bando. Serve a rendere utile il filtro
# "destinatari": le fonti generiche valgono per entrambi i pubblici, ma il
# singolo avviso spesso parla solo di imprese o solo di famiglie.
TARGET_IMPRESE_RE = re.compile(
    r"\b(impres[ae]|pmi|start[\s-]?up|aziend[ae]|societ[àa]|ditt[ae]|artigian\w*|"
    r"professionist\w*|libere professioni|partita iva|ateco|consorzi\w*|"
    r"cooperativ[ae]|enti locali|enti pubblici|enti del terzo settore|ets|"
    r"associazioni di categoria|operatori economici|"
    r"datori? di lavoro|assunzion\w*)\b",
    re.I,
)
TARGET_PERSONE_RE = re.compile(
    r"\b(famiglie|cittadin\w*|nucleo familiare|figli\w*|minori|studenti|"
    r"pensionat\w*|isee|disabilit\w*|affitto|asilo nido|maggiorenni|"
    r"consumatori)\b",
    re.I,
)

# Valori canonici del target: codice, tabella `catalog_sources` e cataloghi
# più vecchi convivono con i plurali ("artigiani" → "artigiano").
TARGET_CANON = {
    "persona": "persona",
    "persone": "persona",
    "privato": "persona",
    "privati": "persona",
    "impresa": "impresa",
    "imprese": "impresa",
    "azienda": "impresa",
    "aziende": "impresa",
    "artigiano": "artigiano",
    "artigiani": "artigiano",
    "professionista": "professionista",
    "professionisti": "professionista",
}


def canonical_target(values: tuple[str, ...] | list[str] | None) -> list[str]:
    """Target in forma canonica: persona, impresa, artigiano, professionista."""
    out: list[str] = []
    for value in values or ():
        key = TARGET_CANON.get(str(value).strip().lower())
        if key and key not in out:
            out.append(key)
    return out


def deduce_target(text: str, fallback: tuple[str, ...] | list[str]) -> list[str]:
    """Target del singolo bando dal suo testo, con la fonte come fallback.

    Se il testo parla solo di imprese → imprese; solo di famiglie/cittadini →
    persone; di entrambi → entrambi; di nessuno dei due → target della fonte.
    """
    low = text.lower()
    # "Aziende sanitarie", "aziende Usl", "aziende ospedaliere" non sono
    # imprese: senza questa pulizia un avviso per medici risultava "impresa".
    low = re.sub(
        r"aziende?\s+(sanitari\w*|usl|ospedalier\w*|per i servizi sanitari)",
        "enti sanitari",
        low,
    )
    target: list[str] = []
    if TARGET_IMPRESE_RE.search(low):
        target.append("impresa")
        if re.search(r"artigian", low):
            target.append("artigiano")
        if re.search(r"professionist|libere professioni", low):
            target.append("professionista")
    if TARGET_PERSONE_RE.search(low):
        target.append("persona")
    if not target:
        return canonical_target(fallback) or ["persona", "impresa"]
    return list(dict.fromkeys(target))


GENERIC_TITLES = {
    "bandi e concorsi", "bandi di concorso", "bandi e avvisi", "avvisi e bandi",
    "in primo piano", "in evidenza", "in diretta", "news e eventi", "news & eventi",
    "notizie", "novita", "novità", "comunicati", "comunicati e news",
    "eventi", "approfondimenti", "leggi tutto", "continua a leggere",
    "scopri di più", "scopri di piu", "vai al sito", "tutte le notizie",
    "home page", "cerca", "contatti", "menu", "approfondisci",
}
RE_DEADLINE_CARD = re.compile(
    # "Scadenza: ore 12.00 del giorno 12 ottobre 2026", "Chiusura: 30/09/2026",
    # "Termine presentazione domande: 15 ottobre 2026", "entro il 30/09/2026"
    r"(?:scadenza|chiusura|termine|entro il?)[^\n]{0,140}?"
    r"(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}"
    r"|\d{1,2}\s+(?:gennaio|febbraio|marzo|aprile|maggio|giugno|"
    r"luglio|agosto|settembre|ottobre|novembre|dicembre)\s+\d{4})",
    re.IGNORECASE,
)
RE_DATE = re.compile(
    r"\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b"                      # 31/12/2026
    r"|\b\d{1,2}\s+(?:gennaio|febbraio|marzo|aprile|maggio|giugno|"
    r"luglio|agosto|settembre|ottobre|novembre|dicembre)\s+\d{4}\b",
    re.IGNORECASE,
)


# ---------------------------------------------------------------
# Parsing HTML (solo stdlib)
# ---------------------------------------------------------------

class LinkParser(HTMLParser):
    """Raccoglie le coppie (href, testo) dei link di una pagina HTML."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.links: list[tuple[str, str]] = []
        self._href: str | None = None
        self._text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str]]) -> None:
        if tag == "a":
            self._href = dict(attrs).get("href")
            self._text = []

    def handle_data(self, data: str) -> None:
        if self._href is not None:
            self._text.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag == "a" and self._href is not None:
            text = re.sub(r"\s+", " ", " ".join(self._text)).strip()
            if text:
                self.links.append((self._href, text))
            self._href = None
            self._text = []


# Una card vera ha la data della notizia oppure un titolo lungo seguito da un
# testo proprio (il sommario). Lo schema "heading + link" da solo descrive
# anche le voci di menu ("Cerca nel sito", "Briciole di pane", "Focus On"):
# senza questa soglia quei falsi positivi facevano uscire `extract_items` prima
# del fallback sui link normali, e la fonte risultava "senza candidati".
MIN_CARD_TITLE = 40
MIN_CARD_SUMMARY = 10


class CardParser(HTMLParser):
    """Estrae le 'card' dei notiziari istituzionali: ciascuna ha un titolo
    (h2/h3/h4 con class~title), un link "leggi tutto" e un'eventuale data.
    Usata per Comune di Genova e Regione Liguria, dove il link ha testo
    generico ("Vai alla notizia") e il titolo vero sta nell'heading sopra.

    Non ogni heading apre una card: la card è confermata solo se ha la data
    (`<time>`) o un titolo lungo con un sommario proprio (vedi `_is_card`)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.cards: list[dict] = []
        self._heading: str | None = None     # titolo in accumulo
        self._in_heading = False
        self._href: str | None = None        # href correntemente aperto
        self._href_text: list[str] = []
        self._time_attr: str | None = None
        self._card_text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str]]) -> None:
        a = dict(attrs)
        if tag in ("h2", "h3", "h4"):
            # Ogni heading apre una card nuova: senza questo azzeramento il testo
            # della card precedente finiva nel sommario della successiva.
            self._heading = ""
            self._in_heading = True
            self._card_text = []
        elif tag == "a" and self._heading is not None:
            self._href = a.get("href")
            self._href_text = []
        elif tag == "time" and self._heading is not None:
            self._time_attr = a.get("datetime")

    def handle_data(self, data: str) -> None:
        if self._in_heading:
            self._heading += data
        if self._href is not None:
            self._href_text.append(data)
        if self._heading is not None:
            self._card_text.append(data)

    @staticmethod
    def _is_card(title: str, when: str | None, text: str) -> bool:
        """Vero se heading + link descrivono una card e non una voce di menu."""
        if when:
            return True
        return len(title) >= MIN_CARD_TITLE and len(text) >= len(title) + MIN_CARD_SUMMARY

    def handle_endtag(self, tag: str) -> None:
        if tag in ("h2", "h3", "h4") and self._in_heading:
            self._in_heading = False
        elif tag == "a" and self._href is not None:
            link_text = re.sub(r"\s+", " ", " ".join(self._href_text)).strip()
            title = re.sub(r"\s+", " ", (self._heading or "")).strip()
            text = re.sub(r"\s+", " ", " ".join(self._card_text)).strip()
            generic = link_text.lower() in ("", "vai alla notizia", "vai alla pagina della notizia", "leggi tutto", "read more", "continua")
            if not generic and link_text:
                title = title or link_text
            if title and self._href and self._is_card(title, self._time_attr, text):
                self.cards.append({
                    "title": title,
                    "href": self._href,
                    "time": self._time_attr,
                    "text": text,
                })
            self._href = None
            self._href_text = []
            self._time_attr = None
            self._heading = None
            self._card_text = []


class FetchError(Exception):
    """Errore di scaricamento: permette il retry con User-Agent da browser."""

    def __init__(self, status: int | None, detail: str):
        super().__init__(f"HTTP {status}: {detail}" if status else detail)
        self.status = status


# Contenuti che non sono pagine: decodificarli come HTML produce testo
# spazzatura (un PDF letto come testo finisce nei "documenti richiesti").
BINARY_MAGIC = (b"%PDF", b"PK\x03\x04", b"\x1f\x8b", b"\x89PNG", b"\xff\xd8\xff", b"GIF8")
BINARY_TYPES = (
    "application/pdf",
    "application/zip",
    "application/gzip",
    "application/octet-stream",
    "application/msword",
    "application/vnd.openxmlformats",
    "application/vnd.ms-excel",
    "application/vnd.oasis.opendocument",
    "image/",
    "audio/",
    "video/",
)


def binary_body(body: bytes, content_type: str) -> bool:
    """Vero se il corpo è un file (PDF, ZIP, immagine…) e non markup.

    Condivisa con `check_sources.py`: anche la diagnostica non deve leggere un
    PDF come se fosse la pagina della fonte.
    """
    if content_type and content_type.startswith(BINARY_TYPES):
        return True
    return body.startswith(BINARY_MAGIC) or b"\x00" in body[:1024]


def fetch(url: str, user_agent: str = USER_AGENT, timeout: float = REQUEST_TIMEOUT) -> str:
    """Scarica una pagina HTTP(S) restituendo l'HTML come testo.

    I contenuti binari (PDF e affini) non vengono decodificati: un PDF letto
    come HTML diventa una sequenza di caratteri di sostituzione, che finiva nei
    campi del bando e faceva rifiutare l'intero upsert su Supabase.
    """
    req = urllib.request.Request(
        url, headers={"User-Agent": user_agent, "Accept": "text/html,application/xhtml+xml"}
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            charset = resp.headers.get_content_charset() or "utf-8"
            try:
                body = resp.read()
            except http.client.IncompleteRead as exc:
                # Risposta troncata (server che chiude a metà): il corpo
                # parziale contiene comunque i link e il testo utile, meglio
                # usarlo che far fallire l'intera run.
                body = exc.partial
            content_type = (resp.headers.get_content_type() or "").lower()
            if binary_body(body, content_type):
                raise FetchError(None, f"contenuto non HTML ({content_type or 'tipo sconosciuto'})")
            return body.decode(charset, errors="replace")
    except urllib.error.HTTPError as exc:
        raise FetchError(exc.code, exc.reason) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise FetchError(None, str(exc)) from exc


def extract_links(html: str, base_url: str) -> list[tuple[str, str]]:
    """Estrae i link della pagina, assolutizzati e deduplicati."""
    parser = LinkParser()
    try:
        parser.feed(html)
    except Exception:  # HTML malformato: teniamo comunque i link trovati
        pass
    seen: set[str] = set()
    result: list[tuple[str, str]] = []
    for href, text in parser.links:
        if not href or href.startswith(("javascript:", "mailto:", "tel:", "#")):
            continue
        absolute = urljoin(base_url, href)
        if not absolute.startswith("http"):
            continue
        if absolute in seen:
            continue
        seen.add(absolute)
        result.append((absolute, text))
    return result


def extract_items(html: str, base_url: str, merge_links: bool = False) -> list[dict]:
    """Estrae gli elementi di un notiziario: card (titolo vero + link + data)
    e, con `merge_links`, anche i link classici con testo significativo.
    Ogni elemento: {url, title, text}.

    Il fallback sui link scatta sempre quando le card mancano o sono state
    scartate come voci di menu da `CardParser._is_card`: prima bastava una card
    falsa ("Cerca nel sito") per non leggere mai i link veri della pagina.

    `merge_links` somma i due insiemi invece di sceglierne uno: serve alle
    fonti i cui elenchi mescolano schede con heading e link in accordion o in
    tabella (i bandi INAIL), che il parser di card non vede. È opt-in perché
    sulle fonti a card "pulite" i link in più sono spesso voci di sezione
    ("Sostegno al credito", "Bandi e gare"). Le card restano prime, così il
    tetto per fonte continua a premiare le schede complete.
    """
    card_parser = CardParser()
    try:
        card_parser.feed(html)
    except Exception:
        pass

    items: list[dict] = []
    seen: set[str] = set()
    for card in card_parser.cards:
        absolute = urljoin(base_url, card["href"])
        if not absolute.startswith("http") or absolute in seen:
            continue
        seen.add(absolute)
        items.append({"url": absolute, "title": card["title"], "text": card["text"]})

    if items and not merge_links:  # notiziario a card riconosciuto
        return items

    # Link con testo proprio significativo (pagine a elenco semplice). Con il
    # merge la soglia scende a 12, il minimo che `build_bonus` accetta per il
    # titolo: sotto sarebbe comunque scartato, sopra ci stanno titoli brevi ma
    # veri come "Bando Isi 2025".
    min_text = 12 if merge_links else 20
    for absolute, text in extract_links(html, base_url):
        if len(text) < min_text or absolute in seen:
            continue
        seen.add(absolute)
        items.append({"url": absolute, "title": text, "text": text})
    return items


# ---------------------------------------------------------------
# Estrazione dei campi del bonus
# ---------------------------------------------------------------

def clean_title(text: str) -> str:
    """Ripulisce il testo per usarlo come titolo (senza troncare prefissi
    come 'Avviso di concorso…', che fanno parte del titolo stesso)."""
    text = re.sub(r"\s+", " ", text).strip(" .|—–-|")
    return text[:160]


def guess_category(text: str) -> str:
    low = text.lower()
    for category, keywords in CATEGORY_KEYWORDS.items():
        if any(k in low for k in keywords):
            return category
    return "altro"


def _mentioned(pattern: str, low: str) -> bool:
    """True se `pattern` compare come parola: "età" non deve combaciare con
    "società" o "entità", che non sono requisiti di età."""
    return re.search(rf"\b{re.escape(pattern.lower())}", low) is not None


def extract_requirements(text: str) -> list[str]:
    low = text.lower()
    return [p for p in REQUIREMENT_PATTERNS if _mentioned(p, low)]


def extract_documents(text: str) -> list[str]:
    low = text.lower()
    return [p for p in DOCUMENT_PATTERNS if _mentioned(p, low)]


def normalize_title(title: str) -> str:
    """Come il vincolo norm_title su Supabase: lower(btrim(title))."""
    return re.sub(r"\s+", " ", title.strip().lower())


def stable_id(norm_title: str) -> str:
    digest = hashlib.sha1(norm_title.encode("utf-8")).hexdigest()[:12]
    return f"scr-{digest}"


def build_bonus(source: dict, url: str, raw_title: str, extra_text: str = "") -> dict | None:
    """Costruisce la scheda bonus a partire da un elemento candidato.
    `extra_text` è il testo della card: arricchisce importo, scadenza,
    requisiti e documenti senza sostituire il titolo."""
    title = clean_title(raw_title)
    if len(title) < 12:
        return None
    if _implausible_text(raw_title) or _implausible_text(title):
        # Link a un PDF o a un binario: il "titolo" estratto è rumore.
        return None
    # Voci di menu/navigazione che superano il filtro keyword ma non sono bandi
    # (es. "Bandi e concorsi", "In primo piano"): scartate qui per non sporcare
    # il catalogo con link di servizio.
    if title.lower().strip(" .:|—–-").rstrip(".") in GENERIC_TITLES:
        return None
    if any(noise in title.lower() for noise in NOISE_SUBSTRINGS):
        return None
    if any(noise in title.lower() for noise in ADMIN_NOISE_SUBSTRINGS):
        return None
    if any(noise in title.lower() for noise in NEWS_NOISE_SUBSTRINGS):
        return None

    full_text = f"{title} {extra_text}"
    # Target: prima il testo del bando, poi la fonte (persona / impresa /
    # artigiani / professionisti). Senza indicazioni vale per entrambi i
    # pubblici, così non sparisce dalla vista di nessuno.
    source_target = tuple(t for t in (source.get("target") or ()) if t)
    target = deduce_target(full_text, source_target or ("persona", "impresa"))
    summary = (extra_text.strip() or title) if len(title) > 40 else f"Avviso pubblicato su {source['name']}: apri la fonte per i dettagli."
    if len(summary) > 400:
        summary = summary[:397].rstrip() + "…"
    amount_match = RE_AMOUNT.search(full_text)
    # Scadenza: nelle card solo da frasi esplicite ("Scadenza: …") — la data
    # generica della card è la pubblicazione, non la scadenza. Nei link semplici
    # (extra_text vuoto) la data nel titolo è di solito la scadenza reale.
    if extra_text:
        # "… - scadenza 20.11.2026 ### titolo" (elenchi regionali).
        inline = re.search(
            r"scadenz\w*\s*:?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{1,2}\s+\w+\s+\d{4})",
            f"{title} {extra_text}",
            re.I,
        )
        card_deadline = RE_DEADLINE_CARD.search(extra_text)
        if inline:
            deadline_text = inline.group(1)
        elif card_deadline:
            inner = RE_DATE.search(card_deadline.group(0))
            deadline_text = inner.group(0) if inner else card_deadline.group(0).strip()
        else:
            # "dal … al 30/11/2026": la fine del periodo è il termine utile.
            period = PERIOD_RE.search(extra_text)
            deadline_text = period.group(1) if period else ""
    else:
        date_match = RE_DATE.search(title)
        deadline_text = date_match.group(0) if date_match else ""

    requirements = extract_requirements(full_text)
    # Requisito di residenza dichiarato dalla fonte (fonti locali).
    residency = source.get("residency")
    if residency and residency not in requirements:
        requirements.append(residency)
    # Criteri strutturati dalla card: la pagina di dettaglio, se verrà letta,
    # li ricalcola su un testo più ricco (enrich_from_detail).
    criteri = extract_criteri(f"{full_text} {url}", requirements)

    return {
        "id": stable_id(normalize_title(title)),
        "title": title,
        "authority": source["authority"],
        # Titolo + testo della card + URL: il solo titolo (spesso un nome
        # proprio, "Resto al Sud 2.0") non dice il settore e finiva in "altro".
        # Una fonte può dichiarare la categoria della propria scheda: il testo
        # delle pagine istituzionali è troppo ampio per l'euristica (la scheda
        # NASpI contiene "nucleo familiare" e finiva in "famiglia").
        "category": source.get("category") or guess_category(f"{full_text} {url}"),
        "amount": amount_match.group(0).strip() if amount_match else "",
        "deadline": deadline_text,
        "summary": summary,
        "requirements": requirements,
        "required_documents": extract_documents(title),
        "source_url": url,
        "source_name": source["name"],
        "target": target,
        "criteri": criteri,
        "criteri_status": criteri_status(criteri),
        "eligibility": "unknown",
        "eligibility_reason": "",
        "is_new": True,
        # Fonte con URL diretti verificati: il gate è più permissivo.
        "trusted": bool(source.get("trusted")),
        "min_evidence": _min_evidence_for(source),
    }


TITLE_JUNK_RE = re.compile(
    r"^(menu principale|menu|salta|home|homepage|contenuto|indice|navigazione|area riservata)",
    re.I,
)
# Titoli che sono solo il nome dell'ente (o un'etichetta di navigazione):
# non descrivono nessun bando e finirebbero in catalogo come voce vuota.
GENERIC_TITLE_RE = re.compile(
    r"^(agenzia delle entrate|inps|inail|invitalia|ministero\b.*|regione\b.*|comune\b.*|"
    r"agevolazioni|incentivi|contributi|servizi|bandi|documenti|casa|imprese|famiglie)$",
    re.I,
)


def _usable_title(text: str) -> str:
    text = re.sub(r"\s+", " ", text).strip(" -–—|•")
    if TITLE_JUNK_RE.search(text) or GENERIC_TITLE_RE.search(text):
        return ""
    # "Superbonus" (10 caratteri) è un titolo vero; "Incentivi" no.
    short_ok = len(text) >= 8 and re.search(
        r"bonus|superbonus|assegno|voucher|contribut|indennit|carta|detrazion", text, re.I
    )
    if len(text) < 12 and not short_ok:
        return ""
    return text


def page_title(markup: str) -> str:
    """Titolo della pagina, dal `title` ripulito o dal primo `h1` utile.

    Il `title` è più affidabile dell'h1 (che spesso è il menu): si tolgono le
    parti che ripetono il nome del sito ("… - Agenzia delle Entrate").
    """
    def from_raw(raw: str) -> str:
        raw = re.sub(r"\s+", " ", raw).strip()
        parts = [p.strip() for p in re.split(r"\s+[|–—]\s+|\s+-\s+|\s+·\s+", raw) if p.strip()]
        # La prima parte utile è il titolo vero; le successive ripetono il nome
        # del sito ("Superbonus - Portale Agenzia Entrate").
        for part in parts:
            candidate = _usable_title(part)
            if candidate:
                return candidate
        return ""

    og = re.search(r'(?is)<meta[^>]+property="og:title"[^>]+content="([^"]+)"', markup)
    if og:
        candidate = from_raw(og.group(1))
        if candidate:
            return candidate
    match = re.search(r"(?is)<title[^>]*>(.*?)</title>", markup)
    if match:
        candidate = from_raw(html_to_text(match.group(1)))
        if candidate:
            return candidate
    for h1 in re.findall(r"(?is)<h1[^>]*>(.*?)</h1>", markup):
        candidate = _usable_title(re.sub(r"\s+", " ", html_to_text(h1)).strip())
        if candidate:
            return candidate
    return ""


def first_paragraph(markup: str) -> str:
    """Primo paragrafo utile del corpo pagina (per il riassunto della scheda)."""
    for line in main_content(markup).split("\n"):
        line = re.sub(r"\s+", " ", line).strip()
        if 60 <= len(line) <= 400 and not JUNK_RE.search(line):
            return line
    return ""


def scrape_direct(source: dict) -> tuple[list[dict], bool]:
    """Fonti "direct": nessun elenco da scansionare, solo URL di schede.

    Serve per i bandi evergreen (Assegno unico, ADI, detrazioni…), che non
    compaiono mai in una pagina di avvisi ma esistono come pagina ufficiale.
    """
    urls = source.get("direct_urls") or []
    print(f"→ Fonte: {source['name']} (modalità diretta, {len(urls)} URL)")
    items: list[dict] = []
    reached = False
    last: object = ""
    for url in urls:
        html: str | None = None
        for ua in (BROWSER_UA, USER_AGENT):
            try:
                html = fetch(url, user_agent=ua)
                break
            except FetchError as exc:
                last = exc
        if html is None:
            print(f"  ⚠︎ non raggiungibile: {url} ({last})")
            continue
        reached = True
        # `title` (opzionale) forza il titolo della scheda: serve alle pagine
        # ufficiali il cui <title> è generico ("Familiari - Dichiarazione…").
        title = source.get("title") or page_title(html)
        bonus = build_bonus(source, url, title)
        if not bonus:
            print(f"  ⚠︎ titolo non utilizzabile: {title[:60]!r}")
            continue
        # La scheda non ha una card: la categoria si ricava dal testo della
        # pagina, altrimenti resta "altro" ("Bonus nuovi nati").
        page_text = html_to_text(html)
        if page_text and not source.get("category"):
            bonus["category"] = guess_category(f"{title} {page_text[:3000]} {url}")
        if source.get("detail", True):
            bonus = enrich_from_detail(bonus)
        if source.get("ignore_deadline"):
            # Scheda permanente: la data in pagina è la finestra dell'annualità
            # precedente, non un termine utile. Meglio "senza scadenza" che
            # pubblicarla come scaduta.
            bonus["deadline"] = ""
            bonus.pop("deadline_year", None)
            excerpts = bonus.get("source_excerpts")
            if isinstance(excerpts, dict):
                excerpts.pop("deadline", None)
        if source.get("ignore_amount"):
            # Pagina di requisiti: gli importi citati sono soglie, non il bonus.
            bonus["amount"] = ""
            excerpts = bonus.get("source_excerpts")
            if isinstance(excerpts, dict):
                excerpts.pop("amount", None)
        summary = source.get("summary") or first_paragraph(html)
        if summary:
            bonus["summary"] = summary[:397]
        items.append(bonus)
        print(f"  ✓ {bonus['title'][:58]}")
    return items, reached


def paginated_urls(url: str, pages: int) -> list[str]:
    """URL delle pagine successive di un elenco `?page=N` (la prima è `url`).

    `pages` è il totale delle pagine da leggere, prima compresa: con 6 si
    ottengono gli URL di pagina 1-5.
    """
    if pages <= 1:
        return []
    sep = "&" if "?" in url else "?"
    return [f"{url}{sep}page={n}" for n in range(1, pages)]


def scrape_source(source: dict) -> tuple[list[dict], bool]:
    """Scarica le pagine indice di una fonte e restituisce (schede, raggiunta).

    Si legge `list_url` più le eventuali pagine specifiche di `EXTRA_LIST_URLS`.
    `raggiunta` è False quando nessuna pagina risponde: in quel caso le schede di
    quella fonte non vanno contate come "non più trovate" (obsolescenza).
    """
    if source.get("mode") == "direct":
        return scrape_direct(source)
    pages = [source["list_url"], *EXTRA_LIST_URLS.get(source["name"], ())]
    # Elenchi paginati (`?page=N`): `paginate` è il numero totale di pagine,
    # prima compresa. Serve ai portali che mostrano 6-10 avvisi per pagina e
    # tengono i bandi veri oltre la prima.
    pages += paginated_urls(source["list_url"], int(source.get("paginate") or 0))
    # Stessa pagina indicata due volte (list_url e EXTRA_LIST_URLS): una fetch.
    pages = list(dict.fromkeys(pages))
    print(f"→ Fonte: {source['name']} ({len(pages)} pagina/e indice)")
    # `ignore_topics`: la fonte ha un vocabolario proprio (`keywords`) che
    # sostituisce il filtro tematico; serve dove i topic della tabella erano
    # stati scritti per un'altra pagina e scarterebbero tutto.
    topics = None if source.get("ignore_topics") else source.get("topics")
    # Vocabolario per fonte (facoltativo): alcune fonti usano parole proprie
    # ("patrocini", "posteggi") che non stanno in BONUS_KEYWORDS.
    keywords = source.get("keywords") or BONUS_KEYWORDS
    pattern = URL_PATTERNS.get(source["name"])
    items: list[dict] = []
    reached = False
    for page_url in pages:
        html: str | None = None
        for ua, label in ((USER_AGENT, "UA bot"), (BROWSER_UA, "UA browser")):
            try:
                html = fetch(page_url, user_agent=ua)
                break
            except FetchError as exc:
                print(f"  ⚠︎ {label} fallito su {page_url}: {exc}")
        if html is None:
            print(f"  ⚠︎ pagina saltata (non raggiungibile): {page_url}")
            continue
        reached = True
        found = 0
        for element in extract_items(
            html, source["base_url"], merge_links=bool(source.get("merge_links"))
        ):
            if len(items) >= MAX_ITEMS_PER_SOURCE:
                break
            # Filtro sull'URL delle schede, per le fonti che lo richiedono.
            if pattern and not pattern.search(element["url"]):
                continue
            hay = f"{element['title']} {element['text']}".lower()
            # Pagine di elenco curate (es. Invitalia "incentivi e strumenti"): le
            # card hanno solo il nome dell'incentivo, senza keyword nel testo, quindi
            # il filtro per parole chiave le scarterebbe tutte.
            if not source.get("all_items"):
                if not any(k in hay for k in keywords):
                    continue
                # Filtro tematico delle fonti locali: solo gli avvisi in tema.
                if topics and not any(t in hay for t in topics):
                    continue
            # Esclusioni puntuali per fonte (voci della pagina che non sono bandi).
            if any(x in hay for x in source.get("exclude", ())):
                continue
            bonus = build_bonus(source, element["url"], element["title"], element["text"])
            if bonus:
                items.append(bonus)
                found += 1
        print(f"  · {page_url} → {found} candidati")

    print(f"  ✓ {len(items)} candidati estratti")
    if items and source.get("detail", True):
        items = enrich_items(items)
        filled = sum(1 for it in items if (it.get("deadline") or "").strip())
        priced = sum(1 for it in items if (it.get("amount") or "").strip())
        print(f"  ↳ dettaglio letto: {filled}/{len(items)} con scadenza · {priced} con importo")
    return items, reached


# ---------------------------------------------------------------
# Output: Supabase + JSON
# ---------------------------------------------------------------

# Caratteri che Postgres non accetta in una colonna `text`: il NUL (`\u0000`) e
# gli altri controlli C0, tranne tabulazione e a capo che sono testo legittimo.
# Una sola stringa con NUL fa rispondere a PostgREST 22P05 "unsupported Unicode
# escape sequence" per l'INTERO corpo: era questo a far perdere tutte le righe
# dell'upsert (e a far dire "63 titoli non risultano in bonuses").
DB_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
LONE_SURROGATES = re.compile(r"[\ud800-\udfff]")


def clean_db_text(value: str) -> str:
    """Testo scrivibile su PostgREST: via NUL, controlli e surrogati isolati."""
    cleaned = DB_CONTROL_CHARS.sub("", value)
    if LONE_SURROGATES.search(cleaned):
        # json.dumps li emette come \udXXX, anch'essi rifiutati da Postgres.
        cleaned = LONE_SURROGATES.sub("", cleaned)
    return cleaned


REPLACEMENT_CHAR = "\ufffd"


def _implausible_text(text: str) -> bool:
    """Vero per il testo che in realtà è un file binario letto come testo.

    Il segnale è il carattere di sostituzione di `errors="replace"` (più i
    controlli C0): un testo vero non ne ha quasi mai, un PDF decodificato ne è
    pieno. Serve a non pubblicare "documenti" che sono byte di un PDF.
    """
    if not text:
        return False
    bad = text.count(REPLACEMENT_CHAR)
    bad += sum(1 for c in text if ord(c) < 32 and c not in "\t\n\r")
    return bad / len(text) > 0.02


def clean_db_value(value):
    """`clean_db_text` su ogni stringa dentro liste e dizionari."""
    if isinstance(value, str):
        return clean_db_text(value)
    if isinstance(value, list):
        return [clean_db_value(v) for v in value]
    if isinstance(value, dict):
        return {k: clean_db_value(v) for k, v in value.items()}
    return value


def clean_bonus_row(row: dict) -> dict:
    """Riga pronta per database e JSON: stringhe pulite, liste senza binari."""
    cleaned = clean_db_value(row)
    for field in ("requirements", "required_documents"):
        items = cleaned.get(field)
        if isinstance(items, list):
            cleaned[field] = [
                item
                for item in items
                if isinstance(item, str) and item.strip() and not _implausible_text(item)
            ][:12]
    excerpts = cleaned.get("source_excerpts")
    if isinstance(excerpts, dict):
        # Le citazioni finiscono nel catalogo pubblico: una citazione che è
        # rumore binario non si pubblica.
        cleaned["source_excerpts"] = {
            key: value
            for key, value in excerpts.items()
            if isinstance(value, str) and value and not _implausible_text(value)
        }
    return cleaned


def _bonus_row(
    r: dict,
    *,
    mark_active: bool,
    with_target: bool,
    with_gate: bool,
) -> dict:
    """Riga di `bonuses` come la vuole PostgREST, già ripulita per il database."""
    row = {
        "title": r["title"],
        "authority": r["authority"],
        "category": r["category"],
        "amount": r["amount"],
        "deadline": r["deadline"],
        "summary": r["summary"],
        "requirements": r["requirements"],
        "required_documents": list(r.get("required_documents") or []),
        "source_url": r["source_url"],
        "source_name": r["source_name"],
        "is_new": r["is_new"],
    }
    if with_target:
        row["target"] = r.get("target") or ["persona", "impresa"]
    if with_gate:
        row["gate_status"] = "bando"
        row["gate_reason"] = r.get("gate_reason") or ""
        row["detail_fetched_at"] = r.get("detail_fetched_at")
        row["source_excerpts"] = r.get("source_excerpts") or {}
    if mark_active:
        row["is_active"] = True
    return clean_bonus_row(row)


def _post_bonuses(endpoint: str, key: str, rows: list[dict]) -> tuple[bool, str]:
    """Un POST su `bonuses` (upsert su `norm_title`)."""
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(rows).encode("utf-8"),
        method="POST",
        headers={
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Prefer": "resolution=merge-duplicates,return=minimal",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
            return True, f"HTTP {resp.status}"
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:200]
        return False, f"HTTP {exc.code}: {body}"
    except Exception as exc:
        return False, str(exc)


# Errori che dipendono dal CONTENUTO di una riga, non dallo schema: meritano un
# secondo tentativo riga per riga, perché perdere una scheda è meglio che
# perdere tutte quelle del blocco.
ROW_LEVEL_ERRORS = ("22p05", "unsupported unicode", "22p02", "invalid input syntax", "22p04")


def _row_level_error(detail: str) -> bool:
    low = detail.lower()
    return any(marker in low for marker in ROW_LEVEL_ERRORS)


def supabase_upsert(
    url: str,
    key: str,
    rows: list[dict],
    *,
    mark_active: bool = True,
    with_target: bool = True,
    with_gate: bool = True,
) -> tuple[bool, str]:
    """Upsert su PostgREST a blocchi: POST /rest/v1/bonuses?on_conflict=norm_title.

    `mark_active` rimette `is_active = true`: un bando archiviato che ricompare
    torna in vigore senza intervento manuale. Si disattiva solo quando la
    colonna non esiste ancora (supabase_catalog_stats.sql non eseguito).

    Le righe viaggiano a blocchi di `UPSERT_BATCH` e ogni stringa passa da
    `clean_db_text`: un NUL rendeva invalido l'intero corpo e buttava via tutte
    le schede della run. Se un blocco viene comunque rifiutato per un errore di
    contenuto si riprova riga per riga, così si salvano le altre e il log dice
    quale scheda è stata scartata e perché. Un errore di schema o di chiave
    interrompe subito: chi chiama riprova senza le colonne opzionali.
    """
    endpoint = url.rstrip("/") + "/rest/v1/bonuses?on_conflict=norm_title"
    payload_rows = [
        _bonus_row(r, mark_active=mark_active, with_target=with_target, with_gate=with_gate)
        for r in rows
    ]
    written = 0
    rejected: list[str] = []
    for start in range(0, len(payload_rows), UPSERT_BATCH):
        batch = payload_rows[start : start + UPSERT_BATCH]
        ok, detail = _post_bonuses(endpoint, key, batch)
        if ok:
            written += len(batch)
            continue
        if not _row_level_error(detail):
            return False, detail
        for row in batch:
            row_ok, row_detail = _post_bonuses(endpoint, key, [row])
            if row_ok:
                written += 1
            else:
                title = str(row.get("title") or "?")[:70]
                rejected.append(f"{title} ({row_detail[:90]})")
    total = len(payload_rows)
    if not rejected:
        return written == total, f"{written}/{total} righe"
    detail = f"{written}/{total} righe, {len(rejected)} scartate: " + "; ".join(rejected[:3])
    if len(rejected) > 3:
        detail += f" (+{len(rejected) - 3})"
    return False, detail


def supabase_host(url: str) -> str:
    """Host del progetto Supabase (solo il dominio: nessuna chiave nel log)."""
    return url.split("://", 1)[-1].split("/", 1)[0].strip() or url


CATALOG_SOURCES_SELECT = (
    "select=slug,name,enabled,status,status_detail,authority,list_url,base_url,"
    "residency,topics,target,priority,mode,direct_urls,min_evidence,trusted"
)

# Chiavi di comportamento che vivono solo nel codice: la tabella non ha
# colonne per loro, quindi vanno unite alla riga di `catalog_sources` (per
# nome). Senza questo, paginazione, vocabolario per fonte ed esclusioni
# resterebbero inerti nella run con Supabase, che usa le righe della tabella.
BEHAVIOUR_KEYS = (
    "all_items", "merge_links", "ignore_topics", "keywords", "exclude",
    "paginate", "detail", "ignore_deadline", "category", "title",
)
CODE_BEHAVIOUR: dict[str, dict] = {
    s["name"]: {k: s[k] for k in BEHAVIOUR_KEYS if k in s} for s in SOURCES
}


def load_catalog_sources(url: str, key: str) -> tuple[list[dict] | None, list[dict]]:
    """Fonti da `catalog_sources`: solo quelle abilitate con `status = 'ok'`.

    La riga della tabella è la configurazione operativa (list_url, topics,
    target, min_evidence): le modifiche fatte dall'admin sopravvivono alle run.
    Le regole di lettura che non hanno una colonna (`CODE_BEHAVIOUR`) vengono
    unite qui per nome, altrimenti resterebbero inerti proprio nelle run con
    Supabase, che sono quelle vere.

    Restituisce (fonti, saltate). Il primo elemento è None se la tabella non è
    leggibile: in quel caso chi chiama usa l'elenco del codice. `saltate` sono
    le righe abilitate ma non `ok` (diagnostica `slow`/`down` o scelta manuale
    dall'admin) e quelle disabilitate, con il motivo, per il log.

    Se la migrazione delle colonne diagnostiche non è ancora stata eseguita la
    lettura ripiega sulle colonne della versione precedente, considerando
    tutte le fonti abilitate come `ok`: lo scraper non si ferma mai per una
    colonna mancante.
    """
    base = url.rstrip("/") + "/rest/v1/catalog_sources?" + CATALOG_SOURCES_SELECT
    headers = {"apikey": key, "Authorization": f"Bearer {key}", "Accept": "application/json"}

    def fetch(endpoint: str) -> list[dict]:
        req = urllib.request.Request(endpoint, headers=headers)
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
            return json.loads(resp.read().decode("utf-8") or "[]")

    data: list[dict] | None = None
    legacy = False
    try:
        data = fetch(base + "&order=priority.asc")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:160]
        if exc.code == 400:
            # Colonna nuova (`status`, `min_evidence`, `trusted`) o vecchia
            # (`mode`, `direct_urls`, `target`) mancante: si riprova senza.
            legacy_select = (
                "select=slug,name,authority,list_url,base_url,residency,topics,target,"
                "priority,mode,direct_urls"
            )
            print(
                "ℹ︎ catalog_sources senza le colonne diagnostiche: esegui "
                "supabase_migration_sources_registry.sql (uso tutte le fonti abilitate)"
            )
            try:
                data = fetch(url.rstrip("/") + "/rest/v1/catalog_sources?" + legacy_select + "&order=priority.asc")
                legacy = True
            except Exception as exc2:
                print(f"⚠︎ Fonti da catalog_sources non leggibili: {exc2}")
                return None, []
        else:
            print(f"⚠︎ Fonti da catalog_sources non leggibili: HTTP {exc.code} {body}")
            return None, []
    except Exception as exc:
        print(f"⚠︎ Fonti da catalog_sources non leggibili: {exc}")
        return None, []

    sources: list[dict] = []
    skipped: list[dict] = []
    for row in data or []:
        if not isinstance(row, dict):
            continue
        name = row.get("name") or row.get("slug") or ""
        status = "ok" if legacy else (row.get("status") or "unknown")
        if row.get("enabled") is False:
            skipped.append({"name": name, "status": status, "reason": "disattivata"})
            continue
        if status != "ok":
            detail = (row.get("status_detail") or "").strip() if not legacy else ""
            skipped.append(
                {
                    "name": name,
                    "status": status,
                    "reason": f"status '{status}'" + (f" ({detail})" if detail else ""),
                }
            )
            continue
        if not row.get("list_url"):
            skipped.append({"name": name, "status": status, "reason": "senza list_url"})
            continue
        min_evidence = row.get("min_evidence") if not legacy else None
        trusted = row.get("trusted") if not legacy else None
        sources.append(
            {
                "slug": row.get("slug"),
                "name": name,
                "authority": row.get("authority") or name,
                "list_url": row["list_url"],
                "base_url": row.get("base_url") or row["list_url"],
                "residency": row.get("residency") or None,
                "topics": tuple(row["topics"]) if row.get("topics") else None,
                "target": tuple(row["target"]) if row.get("target") else None,
                "mode": row.get("mode") or "list",
                "direct_urls": list(row.get("direct_urls") or []),
                # `trusted`/`min_evidence` vengono dalla tabella (modificabili
                # da /admin/sources); senza colonna si ricade sul codice.
                "trusted": bool(trusted) if trusted is not None else bool(row.get("direct_urls")),
                "min_evidence": int(min_evidence) if min_evidence else None,
                "status": status,
                # Regole di lettura dal codice (nessuna colonna in tabella).
                **CODE_BEHAVIOUR.get(name, {}),
            }
        )
    return sources, skipped


def _source_slug(name: str) -> str:
    """Slug stabile per una fonte nuova (il `slug` è la chiave di tabella)."""
    base = (
        name.lower()
        .replace("—", "-")
        .replace("à", "a").replace("è", "e").replace("é", "e")
        .replace("ì", "i").replace("ò", "o").replace("ù", "u")
    )
    slug = re.sub(r"[^a-z0-9]+", "-", base).strip("-")
    return slug or "fonte"


def sync_catalog_sources(url: str, key: str, sources: list[dict]) -> bool:
    """Inserisce in `catalog_sources` le fonti del codice che ancora mancano.

    Da questa versione la tabella è la configurazione centrale: lo scraper
    legge da lì (vedi `load_catalog_sources`) e questo allineamento si limita a
    creare le righe assenti. Le righe esistenti non vengono più aggiornate né
    disattivate: `enabled`, `status`, `note`, `min_evidence`, `trusted` e gli
    URL corretti da /admin/sources (o dal workflow diagnostico) sopravvivono
    alle run. Le fonti eliminate dal pannello restano eliminate: i loro nomi
    sono in `catalog_sources_removed` (tombstone) e qui vengono saltati.

    Richiede la service role key (la tabella non è scrivibile con la chiave
    anon). Qualsiasi errore viene riportato e non interrompe la scansione:
    in caso di problemi si scansiona comunque quello che c'è nella tabella.
    """
    base = url.rstrip("/") + "/rest/v1/catalog_sources"
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
    }

    def request(url_: str, method: str = "GET", payload: dict | None = None) -> tuple[bool, str]:
        data = json.dumps(clean_db_value(payload)).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(url_, headers=headers, data=data, method=method)
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
                return True, resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:160]
            return False, f"HTTP {exc.code} {body}"
        except Exception as exc:  # rete, DNS, timeout
            return False, str(exc)

    ok, body = request(base + "?select=slug,name&limit=500")
    if not ok:
        print(f"⚠︎ catalog_sources non sincronizzabile: {body}")
        return False
    try:
        existing = {
            row["name"]: row["slug"]
            for row in json.loads(body or "[]")
            if isinstance(row, dict) and row.get("name") and row.get("slug")
        }
    except ValueError:
        print("⚠︎ catalog_sources: risposta illeggibile, sincronizzazione saltata")
        return False

    # Tombstone: le fonti eliminate dall'admin non vengono reinserite.
    ok, removed_body = request(
        url.rstrip("/") + "/rest/v1/catalog_sources_removed?select=name&limit=1000"
    )
    removed: set[str] = set()
    if ok:
        try:
            removed = {
                row["name"]
                for row in json.loads(removed_body or "[]")
                if isinstance(row, dict) and row.get("name")
            }
        except ValueError:
            removed = set()

    added = failed = 0
    skipped_removed: list[str] = []
    slugs = set(existing.values())
    for position, source in enumerate(sources, start=1):
        name = source["name"]
        if name in existing:
            continue
        if name in removed:
            skipped_removed.append(name)
            continue
        base_slug = _source_slug(name)
        slug = base_slug
        suffix = 2
        while slug in slugs:
            slug = f"{base_slug}-{suffix}"
            suffix += 1
        payload = {
            "slug": slug,
            "name": name,
            "authority": source.get("authority") or name,
            "description": "",
            "url": source.get("url") or source["list_url"],
            "list_url": source["list_url"],
            "base_url": source.get("base_url") or source["list_url"],
            "residency": source.get("residency"),
            "topics": list(source.get("topics") or ()),
            "target": list(source.get("target") or ("persona", "impresa")),
            "mode": source.get("mode") or "list",
            "direct_urls": list(source.get("direct_urls") or ()),
            "enabled": True,
            "status": "ok",
            "priority": position,
            "min_evidence": _min_evidence_for(source),
            "trusted": bool(source.get("trusted")),
        }
        done, error = request(base, "POST", payload)
        if not done and error.startswith("HTTP 400"):
            # Migrazione delle colonne diagnostiche non ancora eseguita: si
            # inserisce la fonte con le sole colonne storiche, così non resta
            # fuori dalla tabella e quindi dallo scraping.
            legacy = {k: v for k, v in payload.items() if k not in ("status", "min_evidence", "trusted")}
            done, error = request(base, "POST", legacy)
            if done:
                print(
                    "ℹ︎ catalog_sources senza colonne diagnostiche: esegui "
                    "supabase_migration_sources_registry.sql"
                )
        if done:
            added += 1
            slugs.add(slug)
        else:
            failed += 1
            print(f"⚠︎ catalog_sources: {name} non inserita ({error})")

    print(
        f"→ catalog_sources: {added} fonti nuove inserite, "
        f"{len(existing)} già presenti (lasciate com'erano)"
        + (
            f", {len(skipped_removed)} non reinserite perché eliminate dall'admin"
            if skipped_removed
            else ""
        )
        + (f", {failed} errori" if failed else "")
    )
    return failed == 0


def supabase_snapshot(url: str, key: str) -> set[str] | None:
    """Titoli normalizzati presenti in `bonuses`, per verificare l'upsert.

    None se la lettura non è permessa (RLS con la sola chiave anon): in quel
    caso non si può affermare niente sulla scrittura.
    """
    endpoint = url.rstrip("/") + "/rest/v1/bonuses?select=norm_title&limit=5000"
    req = urllib.request.Request(
        endpoint,
        headers={"apikey": key, "Authorization": f"Bearer {key}", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8") or "[]")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:160]
        print(f"⚠︎ Verifica Supabase non possibile: HTTP {exc.code} {body}")
        return None
    except Exception as exc:  # rete assente o risposta non JSON
        print(f"⚠︎ Verifica Supabase non possibile: {exc}")
        return None
    return {row.get("norm_title", "") for row in data if isinstance(row, dict)}


def supabase_rows(url: str, key: str, *, only_active: bool = False) -> list[dict] | None:
    """Righe di `bonuses` (id, titolo normalizzato, fonte) per l'archiviazione.

    `only_active` limita alle righe ancora in vigore: sono le uniche che questa
    run può rendere obsolete. None se la lettura non è permessa o fallisce: in
    quel caso non si archivia niente (serve sapere cosa c'è in tabella).
    """
    endpoint = (
        url.rstrip("/")
        + "/rest/v1/bonuses?select=id,norm_title,title,source_name&limit=5000"
        + ("&is_active=is.true" if only_active else "")
    )
    req = urllib.request.Request(
        endpoint,
        headers={"apikey": key, "Authorization": f"Bearer {key}", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8") or "[]")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:160]
        print(f"⚠︎ Archiviazione non possibile: lettura bonuses HTTP {exc.code} {body}")
        return None
    except Exception as exc:  # rete assente o risposta non JSON
        print(f"⚠︎ Archiviazione non possibile: {exc}")
        return None
    return [row for row in data if isinstance(row, dict) and row.get("id")]


def supabase_patch(url: str, key: str, ids: list[str], payload: dict) -> tuple[bool, str]:
    """PATCH delle righe indicate, a blocchi: `?id=in.("…","…")`.

    Gli id sono UUID generati dal database, quindi entrano nell'URL tra
    virgolette senza bisogno di altro escaping.
    """
    body = json.dumps(clean_db_value(payload)).encode("utf-8")
    for start in range(0, len(ids), ARCHIVE_BATCH):
        batch = ids[start : start + ARCHIVE_BATCH]
        values = ",".join(f'"{i}"' for i in batch)
        endpoint = url.rstrip("/") + f"/rest/v1/bonuses?id=in.({values})"
        req = urllib.request.Request(
            endpoint,
            data=body,
            method="PATCH",
            headers={
                "apikey": key,
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Prefer": "return=minimal",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
                if resp.status >= 300:
                    return False, f"HTTP {resp.status}"
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:200]
            return False, f"HTTP {exc.code}: {detail}"
        except Exception as exc:
            return False, str(exc)
    return True, f"{len(ids)} righe"


def supabase_archive(url: str, key: str, keep: set[str]) -> int:
    """Marca `is_active = false` sui bandi che questa run non ha più trovato.

    Niente viene cancellato: i bandi escono dal catalogo e dal matching con il
    profilo, ma restano in tabella come storico (`archived_at`), così il
    contatore pubblico cresce. `keep` sono i titoli normalizzati appena scritti.
    Restituisce quante righe sono state archiviate; 0 anche quando
    l'operazione viene saltata, e in quel caso il motivo finisce nel log
    (nessuna archiviazione silenziosa).
    """
    rows = supabase_rows(url, key, only_active=True)
    if rows is None:
        return 0
    total = len(rows)
    if total == 0:
        print("ℹ︎ Archiviazione: nessun bando attivo da valutare")
        return 0
    stale = [r for r in rows if r.get("norm_title") not in keep]
    if not stale:
        print("ℹ︎ Archiviazione: tutti i bandi attivi sono stati ritrovati")
        return 0
    if len(keep) < ARCHIVE_MIN_KEEP or len(keep) < total * ARCHIVE_MIN_SHARE:
        print(
            f"::warning::Archiviazione saltata per prudenza: questa run ha trovato {len(keep)} "
            f"bandi contro {total} attivi in tabella. I {len(stale)} non trovati restano attivi, "
            "così una fonte irraggiungibile non svuota il catalogo."
        )
        return 0
    now = datetime.now(timezone.utc).isoformat()
    ok, detail = supabase_patch(
        url, key, [r["id"] for r in stale], {"is_active": False, "archived_at": now}
    )
    if not ok:
        print(f"::warning::Archiviazione non riuscita ({detail}): i bandi restano attivi")
        return 0
    print(
        f"✓ Archiviazione: {len(stale)} bandi non più trovati marcati come scaduti "
        f"({total} attivi → {total - len(stale)}; restano in tabella come storico)"
    )
    return len(stale)


# ---------------------------------------------------------------
# Gate qualità: bando vs notizia vs quarantena
# ---------------------------------------------------------------
# Il catalogo non è un feed: una voce entra solo se il testo mostra almeno due
# evidenze di bando (scadenza, importo, requisiti, documenti). Comunicati,
# osservatori, atti amministrativi e gare vanno in "notizie"; ciò che parla di
# bandi ma non è verificabile va in quarantena, non in catalogo.
GATE_NOTIZIA_RE = re.compile(
    r"chiariment|osservatori|premio|vademecum|smau|convegno|seminario|webinar|"
    r"comunicat|rassegna|intervista|esito dei controlli|multicomparto|"
    r"campagna proattiva|in diretta|job&orienta|job & orienta|rafforzano|"
    r"in crescita|tutto quello che c'è da sapere|video guida|incontro su|"
    r"incontro dedicato|i dati di|avvio campagna|aggiorna|approfondiment|notizi",
    re.I,
)
# Niente "assunzion" qui di proposito: gli incentivi all'assunzione sono bandi
# per le imprese, non atti amministrativi.
GATE_ATTO_RE = re.compile(
    r"procedura negoziata|avviso di indizione|affidament|concessione di derivazione|"
    r"derivazione idrica|concessione idrica|ricerca acque sotterranee|"
    r"mobilità volontaria|graduatori|nomina del revisore|istanza (di )?concessione|"
    r"derivare acqua|concessione per derivare|"
    r"bandi? di concorso|concorso pubblico|gara|appalto|servizi di pulizia|"
    r"fornitura|incarico di|selezione di personale",
    re.I,
)
GATE_BANDO_RE = re.compile(
    r"\bband[oi]\b|avviso|contribut|incentiv|voucher|agevolaz|finanziament|"
    r"\bfondo\b|detrazion|credito d'imposta|\bbonus\b|domanda|scadenz",
    re.I,
)
# Termini senza data. "sportello" da solo non basta ("sportello postale" è un
# canale di pagamento, non un termine di presentazione).
OPEN_WORDS = re.compile(
    r"fino ad? esaurimento|sempre aperto|a sportello|sportello apert|domande a sportello",
    re.I,
)
# Periodo di validità nelle card: "dal 29/06/2026 al 30/11/2026" → fine periodo.
PERIOD_RE = re.compile(r"\bdal\s+[^.]{0,30}?\s+al\s+(\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}\s+\w+\s+\d{4})", re.I)
# Date che non sono scadenze: norme citate nel testo ("legge 30 dicembre 2025").
NORM_DATE_RE = re.compile(r"\b(legge|decreto|d\.lgs|delibera|regolamento|circolare)\b", re.I)
# Atti e comunicazioni citati nel testo: la loro data non è la scadenza.
ACT_DATE_RE = re.compile(r"\b(messaggio|nota|determina|pubblicat|aggiornamento|comunicato)\b", re.I)
THRESHOLD_RE = re.compile(r"reddito|patrimonio|ISEE|soglia|limite|massimale|non superiore", re.I)
AMOUNT_HINT_TEXT = re.compile(r"importo|contributo|spettante|fino a|voucher|dotazione|bonus di", re.I)
RE_IT_DATE = re.compile(
    r"\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b"
    r"|\b(\d{1,2})\s+(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|"
    r"settembre|ottobre|novembre|dicembre)\s+(\d{4})\b",
    re.I,
)
MESI = {
    "gennaio": 1, "febbraio": 2, "marzo": 3, "aprile": 4, "maggio": 5, "giugno": 6,
    "luglio": 7, "agosto": 8, "settembre": 9, "ottobre": 10, "novembre": 11,
    "dicembre": 12,
}


def deadline_status(deadline: str, today: datetime | None = None) -> str:
    """Stato del bando dalla sua scadenza: open | closed | unknown."""
    text = (deadline or "").strip()
    if not text:
        return "unknown"
    if OPEN_WORDS.search(text):
        return "open"
    # Scadenze ISO degli open data importati ("2026-11-30"): senza questo caso
    # la scheda resterebbe "unknown" e un bando aperto sembrerebbe senza data.
    iso = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})", text)
    if iso:
        try:
            date = datetime(
                int(iso.group(1)), int(iso.group(2)), int(iso.group(3)), tzinfo=timezone.utc
            )
        except ValueError:
            return "unknown"
        ref = today or datetime.now(timezone.utc)
        return "closed" if date < ref else "open"
    m = RE_IT_DATE.search(text)
    if not m:
        return "unknown"
    if m.group(1):
        day, month, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
    else:
        day, month, year = int(m.group(4)), MESI[m.group(5).lower()], int(m.group(6))
    ref = today or datetime.now(timezone.utc)
    try:
        date = datetime(year, month, day, tzinfo=timezone.utc)
    except ValueError:
        return "unknown"
    return "closed" if date < ref else "open"


def classify_bonus(bonus: dict, source: dict | None = None) -> tuple[str, str]:
    """Restituisce (verdetto, motivo): bando | notizia | quarantena.

    `source` è la voce della fonte corrente (SOURCES o `catalog_sources`):
    da lì si legge `min_evidence`, con DEFAULT_MIN_EVIDENCE come fallback.
    Senza fonte esplicita si usa il valore che `build_bonus` ha già copiato
    sulla scheda, che è comunque quello della fonte.
    """
    title = bonus.get("title") or ""
    low = f"{title} {bonus.get('summary') or ''}".lower()
    if GATE_NOTIZIA_RE.search(title):
        return "notizia", f"comunicato («{GATE_NOTIZIA_RE.search(title).group(0)}»)"
    if GATE_ATTO_RE.search(title):
        return "notizia", f"atto amministrativo/gara («{GATE_ATTO_RE.search(title).group(0)}»)"
    evidence: list[str] = []
    # Fonti con URL ufficiali verificati a mano (modalità "direct"): la pagina
    # stessa è la prova che il bando esiste, quindi l'URL conta come evidenza e
    # basta una sola evidenza di campo. Così non finisce in quarantena un bando
    # vero la cui pagina di dettaglio non è tutta parsabile con le regex.
    trusted = bool(bonus.get("trusted"))
    # Fonti istituzionali con pagine semplificate (`min_evidence`: 1): una sola
    # evidenza di campo basta. Le altre restano al default (2).
    min_evidence = _min_evidence_for(source if source is not None else bonus)
    if trusted:
        evidence.append("url_ufficiale")
    if (bonus.get("deadline") or "").strip():
        evidence.append("scadenza")
    if (bonus.get("amount") or "").strip():
        evidence.append("importo")
    if len(bonus.get("requirements") or []) >= 2:
        evidence.append("requisiti")
    if bonus.get("required_documents"):
        evidence.append("documenti")
    # Le fonti `trusted` passano con la sola URL ufficiale come evidenza.
    required = 1 if trusted else min_evidence
    if len(evidence) >= required:
        return "bando", "evidenze: " + ", ".join(evidence)
    if GATE_BANDO_RE.search(low):
        return "quarantena", (
            "parla di bandi ma senza scadenza/importo/requisiti: "
            + ("nessuna scadenza né importo" if not evidence else "evidenze insufficienti: " + ", ".join(evidence))
        )
    return "quarantena", "nessun segnale di bando"


def _title_tokens(title: str) -> set[str]:
    return {t for t in re.findall(r"[a-zà-ù0-9]+", title.lower()) if len(t) > 3}


# Numeri e numerali romani: la parte che distingue annualità, assi e edizioni
# ("FESR 1/2024" / "FESR 2/2024", "Asse I" / "Asse II"). `_title_tokens`
# scarta le parole di 3 lettere o meno, quindi senza questi token due titoli
# diversi finirebbero con lo stesso insieme.
_DISTINCTIVE_RE = re.compile(r"\b(?:\d+|[ivxl]{1,4})\b", re.I)


def _distinctive_tokens(title: str) -> set[str]:
    """Numeri e numerali romani del titolo, normalizzati."""
    return set(_DISTINCTIVE_RE.findall(title.lower()))


def _normalized_authority(row: dict) -> str:
    return re.sub(r"\s+", " ", str(row.get("authority") or "").strip().lower())


def _is_structured_import(row: dict) -> bool:
    return row.get("source") in STRUCTURED_IMPORT_SOURCES


def _same_imported_bando(a: dict, b: dict, tokens: set[str], other: set[str]) -> bool:
    """Identità forte per le schede degli open data.

    I titoli importati sono lunghi e condividono quasi tutto ("Dote Impresa
    Collocamento Mirato Asse II - Provincia di Lodi" / "… Asse I - Provincia
    di Lecco"): la similarità Jaccard resta alta anche fra bandi diversi, e
    accorparli perderebbe misure vere. Per queste schede si accorpa solo a
    parità di ente concedente, di parole del titolo (`tokens`/`other`, già
    calcolati dal chiamante) e di numeri/numerali.
    """
    authority = _normalized_authority(a)
    if not authority or authority != _normalized_authority(b) or tokens != other:
        return False
    return _distinctive_tokens(str(a.get("title") or "")) == _distinctive_tokens(
        str(b.get("title") or "")
    )


def _evidence_score(bonus: dict) -> int:
    return (
        (1 if (bonus.get("deadline") or "").strip() else 0)
        + (1 if (bonus.get("amount") or "").strip() else 0)
        + (1 if len(bonus.get("requirements") or []) >= 2 else 0)
        + (1 if bonus.get("required_documents") else 0)
    )


def dedupe_similar(rows: list[dict], threshold: float = 0.7) -> list[dict]:
    """Toglie i doppioni fra fonti diverse (stesso bando con titoli simili).

    Resta la scheda con più evidenze (meglio una con scadenza e importo che due
    con metà dei dati), a parità quella già in catalogo da più tempo.

    Se una delle due schede viene da un import strutturato (open data), la
    sola similarità non basta: si accorpa solo con identità forte (vedi
    `_same_imported_bando`), perché i titoli lunghi degli open data rendono
    simile ciò che è distinto.
    """
    kept: list[dict] = []
    for row in rows:
        tokens = _title_tokens(row.get("title") or "")
        duplicate = None
        for index, existing in enumerate(kept):
            other = _title_tokens(existing.get("title") or "")
            if not tokens or not other:
                continue
            similarity = len(tokens & other) / len(tokens | other)
            if similarity < threshold:
                continue
            if _is_structured_import(row) or _is_structured_import(existing):
                if not _same_imported_bando(row, existing, tokens, other):
                    continue
            duplicate = index
            break
        if duplicate is None:
            kept.append(row)
            continue
        rival = kept[duplicate]
        if _evidence_score(row) > _evidence_score(rival):
            kept[duplicate] = row
    return kept


def split_catalog(
    rows: list[dict], today: datetime | None = None
) -> tuple[list[dict], list[dict], list[dict], list[dict]]:
    """Partiziona le schede in (bandi pubblicabili, quarantena, notizie, scaduti).

    Le schede pubblicabili ricevono `status` (open/closed/unknown) e
    `gate_reason`; quelle con `status = closed` non entrano in catalogo.
    """
    verified: list[dict] = []
    quarantine: list[dict] = []
    news: list[dict] = []
    expired: list[dict] = []
    for row in rows:
        # Titoli ereditati da run precedenti con il nome del sito in coda
        # ("Superbonus - Portale Agenzia Entrate"): si ripuliscono qui.
        row["title"] = re.sub(
            r"\s+-\s+(portale|sito|regione|comune|ministero|agenzia)\b.*$", "", row.get("title") or "", flags=re.I
        ).strip() or row.get("title")
    rows = dedupe_similar(rows)
    for row in rows:
        # Titoli che sono solo il nome dell'ente non descrivono un bando: non
        # entrano né in catalogo né in quarantena (spazzatura di navigazione).
        if GENERIC_TITLE_RE.search((row.get("title") or "").strip()):
            continue
        if row.get("source") in STRUCTURED_IMPORT_SOURCES:
            # Import da open data strutturati: i campi sono quelli dichiarati
            # dalla fonte, non c'è testo da interpretare e il gate euristico
            # non ha evidenze da misurare. Restano fuori solo i bandi con
            # scadenza passata. Senza questo ramo le schede importate finivano
            # in quarantena alla run successiva: il merge le ritrovava, le
            # fonti dirette no, quindi risultavano senza evidenze.
            status = deadline_status(row.get("deadline", ""), today)
            entry = {**row, "status": status, "gate_reason": "import open data strutturato"}
            if status == "closed":
                expired.append(entry)
            else:
                verified.append(entry)
            continue
        verdict, reason = classify_bonus(row)
        # `trusted` e `min_evidence` servono solo al gate: non sono campi del
        # catalogo pubblico (e PostgREST rifiuterebbe colonne inesistenti).
        row.pop("trusted", None)
        row.pop("min_evidence", None)
        if verdict == "notizia":
            news.append({
                "title": row.get("title", ""),
                "source_name": row.get("source_name", ""),
                "source_url": row.get("source_url", ""),
                "reason": reason,
            })
            continue
        if verdict == "quarantena":
            quarantine.append({**row, "gate_reason": reason})
            continue
        status = deadline_status(row.get("deadline", ""), today)
        entry = {**row, "status": status, "gate_reason": reason}
        if status == "closed":
            expired.append(entry)
        else:
            verified.append(entry)
    return verified, quarantine, news, expired


def quality_metrics(
    verified: list[dict],
    quarantine: list[dict],
    news: list[dict],
    expired: list[dict],
) -> dict:
    """Metriche di qualità del catalogo: riempimento campi e composizione."""
    total = len(verified) or 1

    def share(pred) -> float:
        return round(sum(1 for b in verified if pred(b)) / total * 100, 1)

    by_source: dict[str, int] = {}
    for bonus in verified:
        name = bonus.get("source_name") or "?"
        by_source[name] = by_source.get(name, 0) + 1
    return {
        "verified": len(verified),
        "open": sum(1 for b in verified if b.get("status") == "open"),
        "unknown_deadline": sum(1 for b in verified if b.get("status") == "unknown"),
        "expired": len(expired),
        "quarantine": len(quarantine),
        "news": len(news),
        "fill": {
            "deadline_pct": share(lambda b: bool((b.get("deadline") or "").strip())),
            "amount_pct": share(lambda b: bool((b.get("amount") or "").strip())),
            "requirements_pct": share(lambda b: bool(b.get("requirements"))),
            "documents_pct": share(lambda b: bool(b.get("required_documents"))),
            "criteri_pct": share(lambda b: ((b.get("criteri") or {}).get("copertura") or {}).get("decisivi", 0) >= 1),
        },
        # Bandi aperti con meno di 2 criteri decisivi: la scheda non basta a
        # decidere, anche se il gate qualità l'ha ammessa al catalogo.
        "non_valutabili": sum(
            1
            for b in verified
            if b.get("status") == "open"
            and ((b.get("criteri") or {}).get("copertura") or {}).get("decisivi", 0) < 2
        ),
        "by_source": by_source,
    }


# ---------------------------------------------------------------
# Fase B: lettura della pagina di dettaglio
# ---------------------------------------------------------------
# La card di un elenco non contiene scadenza, importo, requisiti o documenti:
# quelli stanno nella pagina del bando. Leggerla è ciò che distingue un catalogo
# da un feed. Ogni campo estratto porta con sé la citazione da cui viene.
MAX_DETAILS_PER_SOURCE = 6
DETAIL_WORKERS = 4
EXCERPT_CHARS = 220

RE_DETAIL_DEADLINE = re.compile(
    r"(?:scadenza|termine|chiusura|entro\s+(?:il|le)|presentazione\s+(?:delle\s+)?domande)"
    r"[^.\n]{0,100}",
    re.I,
)
RE_DETAIL_AMOUNT = re.compile(
    r"(?:(?:fino\s+a|contributo\s+(?:di|fino\s+a)|voucher\s+(?:di|fino\s+a)|dotazione|importo)\s+)"
    r"((?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?\s*(?:€|euro))"
    r"|((?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?\s*(?:€|euro))",
    re.I,
)
RE_DETAIL_REQ = re.compile(
    r"[^.\n]{0,160}(?:ISEE|residenza|resident[ei]|reddito|età|anni|figli|nucleo familiare|"
    r"partita\s+iva|ATECO|dipendenti|fatturato|imprese|professionist|studenti|disoccupat|"
    r"proprietario|contratto di locazione)[^.\n]{0,240}",
    re.I,
)
RE_DETAIL_DOCS = re.compile(
    r"[^.\n]{0,120}(?:documento|certificazion|autocertificazion|allegare|ISEE|SPID|CIE|"
    r"fattur|bonifico|ricevut|modulo)[^.\n]{0,200}",
    re.I,
)


# Righe di servizio (cookie, menu, contatti) che non sono contenuto di un bando.
# I termini ambigui sono ancorati alla parola intera: senza `\b`, "social"
# scartava ogni frase su un "bonus sociale" e "accedi" ogni frase con
# "accedere", lasciando senza riassunto pagine come quella di ARERA.
JUNK_RE = re.compile(
    r"cookie|privacy|newsletter|\baccedi\b|area personale|\bmenu\b|skip to|homepage|\bhome\b|"
    r"\bcontatti\b|\bsocial\b|facebook|twitter|linkedin|youtube|instagram|telegram|copyright|"
    r"©|\bp\.iva\b|\bpec\b|\btelefono\b|\bfax\b|posta certificata|mappa del sito|"
    r"amministrazione trasparente|"
    r"consiglio bandi e gare|ufficio relazioni con il pubblico|motore di ricerca|"
    r"\bseguici\b|\biscriviti\b|scarica l'app|torna su|leggi di più|\bshare\b|"
    # Righe di servizio delle schede INPS/ARERA: finivano come riassunto.
    r"inserimento nei preferiti|informativa sul trattamento dei dati",
    re.I,
)
REQUISITO_SIGNAL = re.compile(
    r"ISEE|reddito|residen\w+|resident[ei]|cittadin\w+|età|anni compiuti|under \d+|nucleo familiare|"
    r"figli|minori|disabilit|partita\s+iva|partita iva|ATECO|dipendenti|fatturato|imprese|impresa|"
    r"professionist|artigian|studenti|disoccupat|inattiv|proprietari|locazione|affitto|"
    r"micro|piccole|medie dimensioni|startup|enti del terzo settore|ETS",
    re.I,
)


def main_content(markup: str) -> str:
    """Estrae il corpo della pagina, scartando menu, header, footer e aside."""
    for tag in ("main", "article"):
        match = re.search(rf"(?is)<{tag}\b[^>]*>(.*?)</{tag}>", markup)
        if match and len(html_to_text(match.group(1))) > 800:
            markup = match.group(1)
            break
    else:
        markup = re.sub(r"(?is)<(nav|header|footer|aside)\b[^>]*>.*?</\1>", " ", markup)
    # conserva i confini di blocco: le frasi servono separate, non appiattite
    import html as html_module

    markup = re.sub(r"(?is)<(script|style|noscript)[^>]*>.*?</\1>", " ", markup)
    markup = re.sub(r"(?is)<br\s*/?>", "\n", markup)
    markup = re.sub(r"(?is)</(p|div|li|h[1-6]|section|tr|td|dd|dt|blockquote)>", "\n", markup)
    text = html_module.unescape(re.sub(r"<[^>]+>", " ", markup))
    text = re.sub(r"[ \t\r\f\v\u00a0]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    return re.sub(r"\n{2,}", "\n", text).strip()


def text_lines(markup: str) -> list[str]:
    """Righe di testo del corpo pagina, ripulite e senza duplicati consecutivi."""
    body = main_content(markup)
    body = re.sub(r"\s*\n\s*", "\n", body)
    lines: list[str] = []
    for raw in body.split("\n"):
        line = re.sub(r"\s+", " ", raw).strip(" .,;:-–—|•\t")
        if len(line) < 4:
            continue
        if lines and lines[-1] == line:
            continue
        lines.append(line)
    return lines


def html_to_text(markup: str) -> str:
    """Testo leggibile da una pagina HTML, senza script/stili e spazi doppi."""
    import html as html_module

    body = re.sub(r"(?is)<(script|style|noscript)[^>]*>.*?</\1>", " ", markup)
    text = re.sub(r"<[^>]+>", " ", body)
    text = html_module.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def _clean_sentence(raw: str) -> str:
    sentence = re.sub(r"\s+", " ", raw).strip(" .,;:-–—|•")
    return sentence[:EXCERPT_CHARS]


AMOUNT_TOKEN = re.compile(r"(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?\s*(?:€|euro)\b", re.I)
AMOUNT_CONTEXT = re.compile(
    r"fino a|contribut|voucher|dotazione|importo|finanziament|incentiv|agevolaz|"
    r"spesa ammissibile|budget|massimale|\bpari a\b|\bdi\s+\d",
    re.I,
)
# Solo ciò che è davvero un documento da produrre: "fatturato" o "ricevute"
# citate in altre frasi finivano per sembrare documenti del bando.
DOC_SIGNAL = re.compile(
    r"documento|certificazion|autocertificazion|dichiarazione sostitutiva|allegare|\ballegat|"
    r"SPID|CIE|CNS|firma digital|modulo di domanda|domanda online",
    re.I,
)
HEADING_HINT = re.compile(
    r"^(requisiti|destinatari|beneficiari|a chi si rivolge|chi può|soggetti|sono ammessi|possono)", re.I
)


def _amount_number(token: str) -> float | None:
    raw = re.match(r"[\d.,]+", token)
    if not raw:
        return None
    value = raw.group(0)
    if "," in value:
        value = value.replace(".", "").replace(",", ".")
    elif "." in value:
        value = value.replace(".", "")
    try:
        return float(value)
    except ValueError:
        return None


def _plausible_amount(token: str) -> bool:
    """Scarta gli anni (es. «2026 Euro») e i numeri senza senso economico."""
    number = _amount_number(token)
    if number is None:
        return False
    if 1900 <= number <= 2100 and "," not in token and "." not in token.split(" ")[0]:
        return False
    return number >= 100


def extract_detail_fields(markup: str) -> dict:
    """Campi del bando letti nella pagina di dettaglio, con citazione."""
    lines = text_lines(markup)
    fields: dict = {"deadline": "", "amount": "", "requirements": [], "documents": []}
    excerpts: dict = {}

    for line in lines:
        if JUNK_RE.search(line):
            continue
        # "A sportello" / "fino a esaurimento": la frase vale come scadenza
        # solo se contiene una data, altrimenti non è un termine verificabile
        # e la scheda deve restare senza scadenza (non "aperta": era il caso
        # di vecchi avvisi INAIL senza date, pubblicati come open).
        if OPEN_WORDS.search(line) and len(line) <= 200 and RE_IT_DATE.search(line):
            fields["deadline"] = _clean_sentence(line)
            excerpts["deadline"] = _clean_sentence(line)
            break
        if not RE_DETAIL_DEADLINE.search(line):
            continue
        date = RE_IT_DATE.search(line)
        if not date:
            continue
        # "legge 30 dicembre 2025" non è la scadenza del bando.
        if NORM_DATE_RE.search(line) and not re.search(r"scadenz|termine per", line, re.I):
            continue
        # "con il messaggio 11 agosto 2025 l'INPS ha comunicato le date…": la
        # data dell'atto non è il termine della domanda.
        if ACT_DATE_RE.search(line) and not re.search(r"scadenz|termine|entro il", line, re.I):
            continue
        fields["deadline"] = date.group(0)
        excerpts["deadline"] = _clean_sentence(line)
        break
    if not fields["deadline"]:
        flat = " ".join(lines)
        match = RE_DETAIL_DEADLINE.search(flat)
        if match and RE_IT_DATE.search(match.group(0)):
            fields["deadline"] = RE_IT_DATE.search(match.group(0)).group(0)
            excerpts["deadline"] = _clean_sentence(match.group(0))

    best: tuple[float, str, str] | None = None
    for line in lines:
        if JUNK_RE.search(line):
            continue
        # una cifra in una frase che parla di contributo vale più di un numero
        # qualsiasi trovato in pagina: a parità di contesto vince la più alta
        weight = 1.0 if AMOUNT_CONTEXT.search(line) else 0.4
        # Soglie di reddito/patrimonio non sono l'importo del bonus.
        if THRESHOLD_RE.search(line) and not AMOUNT_HINT_TEXT.search(line):
            weight *= 0.15
        # La dotazione del fondo non è il contributo per chi fa domanda.
        if re.search(r"dotazione|milioni|stanziament|plafond", line, re.I):
            weight *= 0.2
        for token in AMOUNT_TOKEN.findall(line):
            if not _plausible_amount(token):
                continue
            score = (_amount_number(token) or 0.0) * weight
            if best is None or score > best[0]:
                best = (score, token, _clean_sentence(line))
    if best:
        quote = best[2]
        # Meglio nessun importo che una soglia di reddito spacciata per bonus.
        if THRESHOLD_RE.search(quote) and not AMOUNT_HINT_TEXT.search(quote):
            best = None
    if best:
        fields["amount"] = _clean_sentence(best[1])
        excerpts["amount"] = best[2]

    seen: set[str] = set()
    for line in lines:
        if JUNK_RE.search(line) or not REQUISITO_SIGNAL.search(line):
            continue
        if not (15 <= len(line) <= 320):
            continue
        verb = re.search(r"\b(essere|avere|possono|deve|devono|rivolt|riservat|spetta|accede|presenta)\b", line, re.I)
        strong = re.search(r"ISEE|partita iva|resident|età|anni|dipendenti|fatturato|contributi", line, re.I)
        if not (HEADING_HINT.search(line) or verb or (strong and len(line) >= 30)):
            continue
        key = line.lower()[:60]
        if key in seen:
            continue
        seen.add(key)
        fields["requirements"].append(_clean_sentence(line))
        if len(fields["requirements"]) >= 6:
            break
    if fields["requirements"]:
        excerpts["requirements"] = fields["requirements"][0]

    seen_docs: set[str] = set()
    for line in lines:
        if JUNK_RE.search(line) or not DOC_SIGNAL.search(line):
            continue
        if not (12 <= len(line) <= 260):
            continue
        key = line.lower()[:50]
        if key in seen_docs:
            continue
        seen_docs.add(key)
        fields["documents"].append(_clean_sentence(line))
        if len(fields["documents"]) >= 5:
            break
    if fields["documents"]:
        excerpts["documents"] = fields["documents"][0]

    fields["excerpts"] = excerpts
    return fields


# ---------------------------------------------------------------
# Fase C: estrazione con LLM quando le regex non bastano
# ---------------------------------------------------------------
# Le regex leggono il linguaggio burocratico solo se è già strutturato ("la
# domanda va presentata entro il …"): quando la pagina dice "le istanze
# potranno essere inoltrate a partire dal …" o spalma l'importo su tre frasi,
# l'estrazione resta vuota. In quel caso il testo principale va a un LLM, che
# restituisce gli stessi campi in JSON insieme alla frase da cui li ha tratti.
LLM_MAX_CHARS = 14000
LLM_TIMEOUT = 45
def _env_int(name: str, default: int) -> int:
    try:
        return max(0, int(os.environ.get(name, "") or default))
    except ValueError:
        return default


LLM_MAX_CALLS = _env_int("LLM_MAX_CALLS", 200)

LLM_PROMPT = """Sei un assistente che estrae dati strutturati da pagine web di bandi italiani.
Dal testo seguente estrai SOLO queste informazioni, rispondendo in JSON:
{
  "importo": "importo massimo erogabile (es. '5.000 euro', 'fino a 30% delle spese')",
  "scadenza": "data di scadenza in formato gg/mm/aaaa o testo (es. '31/12/2026', 'fondi esauriti')",
  "requisiti": ["requisito 1", "requisito 2"],  // massimo 5, solo quelli oggettivi
  "documenti": ["documento 1"],  // documenti richiesti per la domanda
  "destinatari": ["famiglie", "imprese", "persona fisica"],  // chi può fare domanda
  "criteri": {
    "destinatari": {"valori": ["persona"], "quote": "frase esatta"},  // persona, impresa, artigiano, professionista
    "territorio": {"comune": null, "provincia": null, "regione": null, "quote": "frase esatta"},
    "isee": {"max": 9360, "quote": "frase esatta", "soglie": [{"max": 20000, "figli_min": 4, "quote": "frase esatta"}]},  // solo se nel testo c'è un importo in euro; soglie per più limiti, figli_min/figli_max facoltativi; se il testo dice 'aumentata da X a Y', usa Y come soglia
    "eta": [{"min": null, "max": 35, "soggetto": "richiedente", "quote": "frase esatta"}],  // soggetto: richiedente o figlio
    "nucleo": {"figli_min": null, "minori": false, "prima_infanzia": false, "quote": "frase esatta"},
    "lavoro": {"stati": ["disoccupato"], "quote": "frase esatta"},  // disoccupato, dipendente, autonomo, studente, pensionato, casalingo
    "disabilita": {"soggetto": "richiedente", "quote": "frase esatta"}  // richiedente o familiare
  },
  "citazioni": {"importo": "frase esatta del testo", "scadenza": "frase esatta", "requisiti": "frase esatta", "documenti": "frase esatta"}
}
Se un campo non è presente nel testo rispondi con null o [].
NON inventare informazioni non presenti nel testo.
Per ogni campo valorizzato copia in "citazioni" la frase esatta del testo (max 220 caratteri) da cui l'hai ricavato.
Rispondi solo con il JSON, senza commenti né blocchi di codice.
"""

# Gemini è l'unico provider con preset: Google espone un endpoint compatibile
# OpenAI (…/v1beta/openai), quindi riusa lo stesso codice degli altri, e
# gemini-3.5-flash-lite rientra nel piano gratuito. Tutto il resto passa da
# LLM_BASE_URL, così non resta in codice nessun endpoint non verificato.
GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
GEMINI_MODEL = "gemini-3.5-flash-lite"

_llm_calls = 0
_llm_lock = threading.Lock()
_llm_announced = False


def _env(name: str) -> str:
    return (os.environ.get(name) or "").strip()


def llm_provider() -> dict | None:
    """Provider scelto dalle variabili d'ambiente, o None se non c'è una chiave."""
    if _env("BONUSRADAR_NO_LLM").lower() in {"1", "true", "yes"}:
        return None
    model = _env("LLM_MODEL")
    base = _env("LLM_BASE_URL").rstrip("/")
    key = _env("LLM_API_KEY")
    if base and key:
        if not model:
            print("  ! LLM_BASE_URL: indica il modello con LLM_MODEL", file=sys.stderr)
            return None
        return {"label": "LLM_BASE_URL", "base_url": base, "model": model, "key": key}
    gemini_key = _env("GEMINI_API_KEY")
    if gemini_key:
        return {
            "label": "Gemini",
            "base_url": GEMINI_BASE_URL,
            "model": model or GEMINI_MODEL,
            "key": gemini_key,
        }
    return None


def _http_json(url: str, headers: dict, payload: dict) -> dict:
    """POST JSON via urllib (nessuna dipendenza esterna) e risposta decodificata."""
    body = json.dumps(clean_db_value(payload)).encode("utf-8")
    req = urllib.request.Request(
        url, data=body, method="POST", headers={**headers, "Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=LLM_TIMEOUT) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _parse_llm_json(raw: str) -> dict | None:
    """JSON del modello, tollerando i fence ```json che a volte aggiunge."""
    text = re.sub(r"^\s*```(?:json)?|```\s*$", "", (raw or "").strip(), flags=re.I)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(text[start : end + 1])
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _llm_text_field(data: dict, key: str, limit: int) -> str:
    value = data.get(key)
    if not isinstance(value, str):
        return ""
    value = re.sub(r"\s+", " ", value).strip()
    if value.lower() in {"null", "none", "n/a", "non presente", "non indicato"}:
        return ""
    return value[:limit]


def _llm_list_field(data: dict, key: str, limit: int, item_chars: int = 240) -> list[str]:
    """Lista ripulita dei valori del modello: sempre una lista, mai None."""
    value = data.get(key)
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []  # null, numero o oggetto: il catalogo vuole [] e non null
    out: list[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        line = re.sub(r"\s+", " ", item).strip(" .,;:-–—|•")
        if len(line) < 4:
            continue
        out.append(line[:item_chars])
        if len(out) >= limit:
            break
    return out


# Titoli di sezione che il modello a volte restituisce al posto di un
# requisito (es. «Requisiti di cittadinanza, soggiorno e residenza»): nominali,
# corti, senza punteggiatura finale e aperti da una parola da indice.
LLM_SECTION_RE = re.compile(
    r"^(requisiti|documenti|documentazione|destinatari|beneficiari|soggetti|"
    r"a\s+chi\s+si\s+rivolge|chi\s+pu[òo]|come\s+funziona|tempi|modalit[àa]|"
    r"importo|scadenza|maggiori\s+informazioni|riferimenti|normativa)\b",
    re.I,
)
RE_HAS_DIGIT = re.compile(r"\d")


def _looks_like_heading(line: str) -> bool:
    """True se la riga è il titolo di una sezione, non un requisito."""
    if len(line) > 80 or len(line.split()) > 8:
        return False
    if re.search(r"[.!?;:]", line):
        return False
    return bool(LLM_SECTION_RE.match(line))


def _llm_amount(data: dict) -> str:
    """Importo solo se contiene almeno una cifra: «fino a una soglia…» non lo è."""
    value = _llm_text_field(data, "importo", 120)
    return value if RE_HAS_DIGIT.search(value) else ""


def _llm_requirements(data: dict) -> list[str]:
    """Requisiti del modello, senza i titoli di sezione finiti nell'elenco."""
    return [r for r in _llm_list_field(data, "requisiti", 5) if not _looks_like_heading(r)]


def _as_int(value, lo: int, hi: int) -> int | None:
    """Intero in un intervallo plausibile, altrimenti None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = int(value)
    return number if lo <= number <= hi else None


def _llm_criteri(data: dict, source_text: str) -> dict | None:
    """Criteri del modello, tenuti solo se la citazione è davvero nel testo.

    Il vocabolario è chiuso (destinatari, stati lavorativi, soggetti) e ogni
    criterio porta la frase verbatim: la validazione per containment è ciò che
    impedisce a un'interpretazione del modello di diventare un dato.
    """
    raw = data.get("criteri")
    if not isinstance(raw, dict):
        return None
    source = re.sub(r"\s+", " ", source_text or "").strip().lower()

    def quoted(obj) -> str:
        if not isinstance(obj, dict):
            return ""
        quote = obj.get("quote")
        if not isinstance(quote, str):
            return ""
        quote = re.sub(r"\s+", " ", quote).strip()[:CRITERI_QUOTE_CHARS]
        normalized = quote.lower()
        if len(normalized) < CRITERI_MIN_QUOTE or normalized not in source:
            return ""
        return quote

    criteri: dict = {}
    destinatari = raw.get("destinatari")
    if isinstance(destinatari, dict):
        valori = canonical_target(
            [v for v in (destinatari.get("valori") or []) if isinstance(v, str)]
        )
        quote = quoted(destinatari)
        # "persona e impresa": non esclude nessuno, quindi non è un requisito.
        if valori and quote and not {"persona", "impresa"} <= set(valori):
            criteri["destinatari"] = {"valori": valori, "quote": quote}

    territorio = raw.get("territorio")
    if isinstance(territorio, dict):
        quote = quoted(territorio)
        area = {
            key: re.sub(r"\s+", " ", territorio[key]).strip().lower()[:60]
            for key in ("comune", "provincia", "regione")
            if isinstance(territorio.get(key), str) and territorio[key].strip()
        }
        if quote and area:
            criteri["territorio"] = {**area, "quote": quote}

    isee = raw.get("isee")
    if isinstance(isee, dict):
        massimo = _as_int(isee.get("max"), 1000, 1_000_000)
        quote = quoted(isee)
        # Soglia «aumentata da X a Y»: vale il valore finale, non quello vecchio.
        if quote:
            _aum = re.search(
                r"aumentat[ao][^.\n]{0,80}?\bda\s+[\d.,]+\s+a\s+([\d.,]+)", quote, re.I
            )
            if _aum:
                _nuovo = _amount_number(_aum.group(1))
                if _nuovo is not None and 1000 <= _nuovo <= 1_000_000:
                    massimo = int(round(_nuovo))
        if massimo and quote:
            entry: dict = {"max": massimo, "quote": quote}
            soglie: list[dict] = []
            for item in isee.get("soglie") or []:
                if not isinstance(item, dict):
                    continue
                valore = _as_int(item.get("max"), 1000, 1_000_000)
                citazione = quoted(item)
                if not valore or not citazione:
                    continue
                soglia: dict = {"max": valore, "quote": citazione}
                figli_min = _as_int(item.get("figli_min"), 1, 20)
                figli_max = _as_int(item.get("figli_max"), 1, 20)
                if figli_min:
                    soglia["figli_min"] = figli_min
                if figli_max:
                    soglia["figli_max"] = figli_max
                soglie.append(soglia)
            if len(soglie) > 1:
                entry["soglie"] = soglie
                entry["max"] = min(s["max"] for s in soglie)
            criteri["isee"] = entry

    eta: list[dict] = []
    for item in raw.get("eta") or []:
        if not isinstance(item, dict):
            continue
        quote = quoted(item)
        if not quote:
            continue
        minimum = _as_int(item.get("min"), 10, 120)
        maximum = _as_int(item.get("max"), 10, 120)
        if minimum is None and maximum is None:
            continue
        entry: dict = {
            "soggetto": "figlio" if item.get("soggetto") == "figlio" else "richiedente",
            "quote": quote,
        }
        if minimum is not None:
            entry["min"] = minimum
        if maximum is not None:
            entry["max"] = maximum
        eta.append(entry)
    if eta:
        criteri["eta"] = eta

    nucleo = raw.get("nucleo")
    if isinstance(nucleo, dict):
        quote = quoted(nucleo)
        # "20.000 euro con almeno 4 figli": è la condizione di una soglia
        # ISEE più alta, non un requisito di nucleo del bando.
        if quote and re.search(r"isee", quote, re.I) and re.search(r"euro|€", quote, re.I):
            quote = ""
        figli = _as_int(nucleo.get("figli_min"), 1, 20)
        minori = nucleo.get("minori") is True
        prima = nucleo.get("prima_infanzia") is True
        if quote and (figli or minori or prima):
            entry = {"quote": quote}
            if figli:
                entry["figli_min"] = figli
            if minori:
                entry["minori"] = True
            if prima:
                entry["prima_infanzia"] = True
            criteri["nucleo"] = entry

    lavoro = raw.get("lavoro")
    if isinstance(lavoro, dict):
        quote = quoted(lavoro)
        stati = [s for s in (lavoro.get("stati") or []) if isinstance(s, str)]
        stati = [s for s in stati if s in {code for _, code in CRITERI_WORK}]
        if quote and stati:
            criteri["lavoro"] = {"stati": list(dict.fromkeys(stati)), "quote": quote}

    disabilita = raw.get("disabilita")
    if isinstance(disabilita, dict):
        quote = quoted(disabilita)
        soggetto = disabilita.get("soggetto")
        if quote and soggetto in {"richiedente", "familiare"}:
            criteri["disabilita"] = {"soggetto": soggetto, "quote": quote}

    decisivi = sum(
        1
        for key in ("destinatari", "territorio", "isee", "nucleo", "lavoro", "disabilita")
        if key in criteri
    ) + len(eta)
    if decisivi == 0:
        return None
    criteri["copertura"] = {"decisivi": decisivi, "morbidi": 0, "citazioni": decisivi}
    criteri["fonte"] = "llm"
    return criteri


def _normalize_llm(data: dict, source_text: str = "") -> dict:
    """Campi LLM ripuliti, con le citazioni che li giustificano.

    Una citazione resta solo se il campo a cui si riferisce è sopravvissuto
    alla validazione: un importo scartato non deve lasciare dietro di sé un
    excerpt che sembra giustificare un dato che in scheda non c'è.
    """
    values: dict = {
        "deadline": _llm_text_field(data, "scadenza", 120),
        "amount": _llm_amount(data),
        "requirements": _llm_requirements(data),
        "documents": _llm_list_field(data, "documenti", 5),
        "destinatari": _llm_list_field(data, "destinatari", 6, 60),
        "criteri": _llm_criteri(data, source_text),
    }
    citations = data.get("citazioni") if isinstance(data.get("citazioni"), dict) else {}
    excerpts: dict = {}
    for field, key in (
        ("deadline", "scadenza"),
        ("amount", "importo"),
        ("requirements", "requisiti"),
        ("documents", "documenti"),
    ):
        if not values[field]:
            continue
        quote = citations.get(key)
        if not isinstance(quote, str):
            continue
        quote = re.sub(r"\s+", " ", quote).strip()[:EXCERPT_CHARS]
        if len(quote) >= 8:
            excerpts[field] = quote
    return {**values, "excerpts": excerpts}


def _llm_completion(provider: dict, snippet: str) -> str:
    """Testo JSON restituito dal modello.

    Due tolleranze: un retry su 429 (limite di richieste, frequente sul piano
    gratuito) e un secondo tentativo senza `response_format`, che alcuni
    endpoint compatibili OpenAI ma non completi rifiutano con 400/422.
    """
    url = provider["base_url"].rstrip("/") + "/chat/completions"
    headers = {"Authorization": f"Bearer {provider['key']}"}
    payload: dict = {
        "model": provider["model"],
        "temperature": 0,
        "max_tokens": 900,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": LLM_PROMPT},
            {"role": "user", "content": snippet},
        ],
    }
    try:
        data = _http_json(url, headers, payload)
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            time.sleep(4)  # limite del piano gratuito: un secondo tentativo
            data = _http_json(url, headers, payload)
        elif exc.code in {400, 422}:
            payload.pop("response_format", None)
            data = _http_json(url, headers, payload)
        else:
            raise
    return data["choices"][0]["message"]["content"]


def llm_extract_fields(text: str) -> dict | None:
    """Chiede all'LLM i campi del bando; None se manca la chiave o la chiamata fallisce.

    Un errore del provider non interrompe la run: si tiene quello che le regex
    hanno già trovato.
    """
    global _llm_calls, _llm_announced
    if not text:
        return None
    provider = llm_provider()
    if not provider:
        return None
    with _llm_lock:
        if _llm_calls >= LLM_MAX_CALLS:
            return None
        _llm_calls += 1
        announce = not _llm_announced
        _llm_announced = True
    if announce:
        print(f"  · estrazione LLM: {provider['label']} / {provider['model']}", file=sys.stderr)
    try:
        raw = _llm_completion(provider, text[:LLM_MAX_CHARS])
    except (urllib.error.URLError, TimeoutError, OSError, ValueError, KeyError, IndexError) as exc:
        print(f"  ! estrazione LLM non riuscita ({provider['label']}): {exc}", file=sys.stderr)
        return None
    parsed = _parse_llm_json(raw if isinstance(raw, str) else "")
    return _normalize_llm(parsed, text) if parsed else None


TARGET_DESTINATARI = (
    (re.compile(r"impres|aziend|pmi|ditta|artigian|professionist|partita iva|startup", re.I), "impresa"),
    (re.compile(r"famigli|persona|person[ae] fisic|cittadin|privato|nucleo|studente|pensionat", re.I), "persona"),
)


def target_from_destinatari(destinatari: list[str]) -> list[str]:
    """Target del catalogo (`persona`/`impresa`) dedotto dai destinatari dell'LLM."""
    found: list[str] = []
    for value in destinatari:
        for pattern, label in TARGET_DESTINATARI:
            if pattern.search(value) and label not in found:
                found.append(label)
    return found


# ---------------------------------------------------------------
# Ipotesi 2: criteri strutturati con citazione verbatim
# ---------------------------------------------------------------
# Ogni criterio porta con sé la frase della fonte da cui è tratto. Le frasi
# sono estratte dal testo (non generate): il containment della citazione nel
# testo è l'invariante che rende il criterio verificabile a mano.
CRITERI_QUOTE_CHARS = 220
CRITERI_MIN_QUOTE = 12

# Cue stretto per i destinatari: "devono essere inseriti i dati dei familiari"
# non dice chi può chiedere il bonus, mentre "spetta alle famiglie" sì.
CRITERI_DEST_CUE = re.compile(
    r"(?:^|[\s:;])(?:destinatari|beneficiari)\s*(?::|sono\b|del\b|della\b|dell['’]|delle\b|dei\b|degli\b|tra\b)"
    r"|(?:^|[.;!?]\s+)(?:destinatari|beneficiari)\s+\w"
    r"|sono\s+(?:i\s+)?(?:destinatari|beneficiari)\b"
    r"|spetta\s+(?:a|ai|alle|agli|al)\b"
    r"|riservat\w*\s+(?:a|ai|alle|ad|esclusivamente)\b"
    r"|possono\s+(?:presentare|partecipare|accedere|richiedere|beneficiare)\b"
    r"|può\s+(?:presentare|partecipare|accedere|richiedere)\b"
    r"|aventi\s+diritto|ne\s+hanno\s+diritto|ha\s+diritto\s+al",
    re.I,
)
# Testo di navigazione finito nella pagina ("Hidden", "Salta al contenuto"):
# la frase non è un requisito del bando e non va citata come prova.
# Righe "Destinatari: Cittadino Regioni: … Forma dell'agevolazione: …": sono
# i facet della scheda-elenco, non la frase di eligibilità del bando. Il
# pubblico che ne risulta contraddice spesso il resto della scheda.
CRITERI_FACET_RE = re.compile(
    r"\bRegioni\s*:|\bForma\s+dell['’]?agevolazione\s*:|\bTipo\s+di\s+agevolazione\s*:",
    re.I,
)
CRITERI_BARE_DEST_FACET_RE = re.compile(
    r"^\s*destinatari\s*:\s*[A-ZÀ-Ù][\w’'&/ -]{2,40}\s*$",
)
CRITERI_NOISE_RE = re.compile(
    r"\bHidden\b|salta\s+(?:al|alla)\s+contenuto|vai\s+al\s+contenuto|"
    r"torna\s+(?:su|al|alla)|breadcrumb|mostra\s+menu|apri\s+il\s+menu",
    re.I,
)
# Enumerazioni alternative ("disoccupati, occupati a rischio…", "under 35
# oppure inoccupati"): una sola voce non è il requisito, quindi non si decide.
CRITERI_ALTERNATIVES_RE = re.compile(
    r"\boppure\b|\bo\s+ancora\b|\bovvero\b|\be/o\b|"
    r"[-–•]\s*(?:occupat|inoccupat|lavorator|student|disoccupat)\w*\b",
    re.I,
)
# Categorie di lavoro che il profilo non registra ("occupati a rischio di
# perdita di occupazione"): se il bando le nomina accanto a una che invece
# mappiamo, il requisito non è quella sola categoria.
CRITERI_WORK_OTHER = re.compile(r"\b(?:occupat[oi]|inoccupat[oi]|inattiv[oi])\b", re.I)
# Lavoratori e operai sono persone, non imprese: senza questo la NASpI
# risultava "impresa" per via delle cooperative che danno lavoro.
CRITERI_PERSONE_RE = re.compile(
    r"\b(famiglie|cittadin\w*|nucleo familiare|figli\w*|minori|studenti|"
    r"pensionat\w*|isee|disabilit\w*|affitto|asilo nido|maggiorenni|"
    r"consumatori|operai|lavorator[ei]|dipendenti)\b",
    re.I,
)
# "operai dipendenti dalle cooperative e loro consorzi": l'azienda è il datore
# di lavoro, non il destinatario del bando.
CRITERI_IMPRESE_SUBORDINATE = re.compile(
    r"\b(?:dipendent\w*|occupat\w*|lavorator\w*|assunt\w*)\s+"
    r"(?:da|dalle|dai|dagli|dalla|di|presso)\s+"
    r"(?:cooperative?|consorzi|imprese|aziende|società)[^,.;]*",
    re.I,
)
# Una riga di requisito vale solo se enuncia un requisito (verbo di eligibilità
# o intestazione riconoscibile): il testo del dettaglio contiene anche frasi
# descrittive che non sono criteri.
CRITERI_REQ_HEAD = re.compile(
    r"^(?:requisiti|destinatari|beneficiari|a\s+chi\s+si\s+rivolge|possono|può|"
    r"residenza|domicilio|isee|età|essere|avere|reddito|nucleo|figli|"
    r"disoccupat|occupat|student|pensionat|dipendenti|autonomi|lavorator|"
    r"imprese|professionist|giovani|under|over)",
    re.I,
)

# Il ":" non spezza: "Destinatari: famiglie con ISEE…" è una sola frase,
# altrimenti l'intestazione resta orfana e il requisito va perso.
CRITERI_SENTENCE_SPLIT = re.compile(r"(?<=[.;!?])\s+|\n+|•")
CRITERI_ELIGIBILITY_CUE = re.compile(
    r"\b(?:possono\s+(?:partecipare|presentare|accedere|richiedere|essere\s+ammess)|"
    r"può\s+(?:partecipare|presentare|accedere|richiedere)|"
    r"permette\s+di\s+(?:richiedere|presentare|accedere)|requisit|riservat|destinatari|"
    r"beneficiari|aventi\s+diritto|ha\s+diritto\s+al|spetta\s+a|in\s+possesso|"
    r"necessario\s+(?:essere|possedere|avere)|"
    r"non\s+(?:è|e)\s+superiore\s+a|non\s+superiore\s+a|inferiore\s+a|"
    r"devono\s+(?:possedere|avere|risiedere|risultare|essere)|ammess[oi])",
    re.I,
)
CRITERI_RESIDENZA_RE = re.compile(r"residen(?:za|ti|ziale)|residenti|domicili|dimor[ae]", re.I)
CRITERI_TERRITORIO_CUE = re.compile(
    r"^\s*(?:la\s+)?(?:residenza|domicilio|sede\s+(?:legale|operativa)|"
    r"essere\s+residente|residenti)\b",
    re.I,
)
CRITERI_REGIONI = (
    "abruzzo", "basilicata", "calabria", "campania", "emilia romagna",
    "friuli venezia giulia", "lazio", "liguria", "lombardia", "marche",
    "molise", "piemonte", "puglia", "sardegna", "sicilia", "toscana",
    "trentino alto adige", "umbria", "valle d'aosta", "veneto",
)
CRITERI_ISEE_RE = re.compile(
    r"isee[^.\n]{0,40}?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?|\d{4,6})\s*(?:euro|€)?",
    re.I,
)
# Soglie ISEE esplicite ("non è superiore a 9.796 euro"): la pagina può
# elencarne più di una, distinte dal numero di figli a carico.
CRITERI_ISEE_SOGLIA_RE = re.compile(
    r"(?:non\s+(?:è|e)\s+superiore\s+a|non\s+superiore\s+a|inferiore\s+a|"
    r"fino\s+a|massimo|non\s+oltre|entro)\s+(?:euro\s+)?"
    r"(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?|\d{4,6})\s*(?:euro|€)?",
    re.I,
)
CRITERI_ISEE_FIGLI_MIN_RE = re.compile(
    r"(?:almeno|minimo|superiore\s+a|più\s+di|oltre)\s+(\d+)\s+figl", re.I
)
CRITERI_ISEE_FIGLI_MAX_RE = re.compile(
    r"(?:massimo|fino\s+a|non\s+oltre)\s+(\d+)\s+figl", re.I
)
CRITERI_ETA_BETWEEN = re.compile(
    r"(?:tra|fra|dai)\s+(\d{2})\s+(?:e|ai|a)\s+(\d{2})\s*anni", re.I
)
CRITERI_ETA_DASH = re.compile(r"\b(\d{2})\s*[-–]\s*(\d{2})\s*anni", re.I)
CRITERI_ETA_MAX = re.compile(
    r"\bunder\s*(\d{2})\b"
    r"|(?:sotto|inferiore\s+a|non\s+superiore\s+a|fino\s+a|massimo|non\s+oltre)"
    r"\s+(?:i\s+)?(\d{2})\s*anni",
    re.I,
)
CRITERI_ETA_MIN = re.compile(
    r"\bover\s*(\d{2})\b"
    r"|(?:superiore\s+a|maggiore\s+di|almeno|minimo|più\s+di|oltre)"
    r"\s+(?:i\s+)?(\d{2})\s*anni",
    re.I,
)
CRITERI_AGE_DURATION_RE = re.compile(
    r"\b(?:durata|mutuo|finanziament\w*|ammortament\w*|rimbors\w*|canone|locazione|rate)\b",
    re.I,
)
# "obbligo di istruzione per i beneficiari di età compresa tra 18 e 29 anni":
# è un obbligo formativo, non un limite d'età per accedere al bonus.
CRITERI_AGE_OBLIGATION_RE = re.compile(
    r"obbligo\s+(?:di\s+istruzione|scolastico)|adempiut\w*|obbligo\s+formativo", re.I
)
CRITERI_CHILD_SUBJECT_RE = re.compile(
    r"figli|figlio|\bminori\b|\bminore\b|bambin|neonat|nido|infanzia|"
    r"under\s*18|sotto\s+i\s*18|familiari\s+a\s+carico|componenti\s+del\s+nucleo",
    re.I,
)
CRITERI_FIGLI_NUMERO_RE = re.compile(r"(\d+)\s*figl", re.I)
CRITERI_NIDO_RE = re.compile(
    r"asilo\s*nido|nido\s*d['’]?infanzia|baby\s*parking|prima\s*infanzia|"
    r"centri?\s*per\s*l['’]?infanzia|0\s*[-–]\s*3\s*anni|fino\s+a\s*3\s*anni|36\s*mesi",
    re.I,
)
CRITERI_MINORI_RE = re.compile(
    r"figli\s*minor|figli\s+minorenni|figli\s+sotto\s+i\s*18|"
    r"figli\s+di\s+età\s+inferiore\s+a\s*18",
    re.I,
)
CRITERI_WORK = (
    (re.compile(
        r"\bdisoccupat[oi]\b|in cerca di occupazione|cassa integrazione|"
        r"perdut[oi]\s+involontariamente\s+l['’]?occupazione|perdita\s+del\s+(?:posto|lavoro)|"
        r"licenziat[oi]|\bdisoccupazione\b",
        re.I,
    ), "disoccupato"),
    (re.compile(r"\bdipendenti?\b|lavorator[ei] subordinat[oi]", re.I), "dipendente"),
    (re.compile(r"\bautonom[oi]\b|partita iva|\bartigian[oi]?\b|\bcommerciant[ei]\b", re.I), "autonomo"),
    (re.compile(r"\bstudent[ei]\b|studente universitario", re.I), "studente"),
    (re.compile(r"\bpensionat[oi]\b", re.I), "pensionato"),
    (re.compile(r"\bcasalingh[ei]\b", re.I), "casalingo"),
)
CRITERI_DISABIL_RE = re.compile(r"disabil|invalid|non\s*autosufficien|handicap", re.I)
# "senza limiti di età se disabili" è un'eccezione al limite d'età, non un
# requisito di disabilità: non deve rendere la scheda non decidibile.
CRITERI_DISABIL_CONDITIONAL = re.compile(
    r"\bse\s+disabil|in\s+caso\s+di\s+disabil|ove\s+disabil", re.I
)
CRITERI_DISABIL_RICHIEDENTE_RE = re.compile(
    r"(?:persone|soggetti|giovani|adulti|lavorator[ei]|cittadin[oi])\s+con\s+disabil|"
    r"\binvalid[oi]\b|non\s*autosufficien|disabilità\s+(?:grave|civile|permanente)",
    re.I,
)
CRITERI_DISABILE_FAMILIARE_RE = re.compile(
    r"figli?o?\s+(?:con\s+)?disabil|componente\s+con\s+disabil|"
    r"familiare\s+con\s+disabil|persona\s+con\s+disabil",
    re.I,
)
CRITERI_COMUNE_STOP = {
    "il", "lo", "la", "i", "gli", "le", "un", "uno", "una", "di", "del",
    "dello", "della", "dei", "degli", "delle", "e", "ed", "con", "senza",
    "per", "che", "chi", "cui", "non", "sono", "può", "puo", "possono",
    "deve", "devono", "residenza", "domicilio", "nascita", "sede", "legale",
    "operativa", "avviso", "bando", "domanda", "istanza", "entro", "nel",
    "nella", "nei", "negli", "nelle", "in", "a", "da", "al", "alla", "ai",
    "alle", "o", "oppure",
}


def _criteri_sentences(text: str) -> list[str]:
    out: list[str] = []
    for part in CRITERI_SENTENCE_SPLIT.split(text or ""):
        line = re.sub(r"\s+", " ", part).strip(" -–—|")
        if 8 <= len(line) <= 400:
            out.append(line)
    return out


def _criteri_quote(sentence: str) -> str:
    return re.sub(r"\s+", " ", sentence).strip()[:CRITERI_QUOTE_CHARS].strip()


def _criteri_unwrap(text: str) -> str:
    """Riunisce le righe che l'HTML ha spezzato a metà frase.

    Es. ARERA: "l'ISEE" / "non è superiore a 9.796 euro …": senza il ritorno a
    capo la soglia resta in una frase senza la parola ISEE e si perde.
    """
    return re.sub(r"(?<![.;!?:])\n[ \t]*(?=[a-zàèéìíòóùú'’])", " ", text or "")


def _criteri_candidates(text: str, requirements: list[str] | None) -> list[str]:
    """Frasi su cui cercare: requisiti dichiarati + frasi con cue di eligibilità."""
    out: list[str] = []
    seen: set[str] = set()
    for sentence in _criteri_sentences(text):
        if CRITERI_NOISE_RE.search(sentence):
            continue
        if not CRITERI_ELIGIBILITY_CUE.search(sentence):
            continue
        key = sentence.lower()[:80]
        if key not in seen:
            seen.add(key)
            out.append(sentence)
    for requirement in requirements or ():
        for sentence in _criteri_sentences(str(requirement)):
            if CRITERI_NOISE_RE.search(sentence):
                continue
            # Le righe di requisito senza verbo di eligibilità e senza
            # intestazione sono contesto, non criteri (es. la frase sui
            # familiari a carico della dichiarazione precompilata).
            if not (
                CRITERI_ELIGIBILITY_CUE.search(sentence)
                or CRITERI_REQ_HEAD.search(sentence)
            ):
                continue
            key = sentence.lower()[:80]
            if key not in seen:
                seen.add(key)
                out.append(sentence)
    return out


def _criteri_comune_name(raw: str) -> str:
    words = re.findall(r"[^\W\d_]+", raw, re.UNICODE)
    out: list[str] = []
    for word in words:
        low = word.lower()
        if not out:
            if low in CRITERI_COMUNE_STOP and low != "la":
                continue
            out.append(word)
            continue
        if len(out) >= 3 or low in CRITERI_COMUNE_STOP:
            break
        out.append(word)
    return " ".join(out)


def _criteri_destinatari(sentences: list[str]) -> dict | None:
    for sentence in sentences:
        if not CRITERI_DEST_CUE.search(sentence):
            continue
        if CRITERI_FACET_RE.search(sentence):
            continue
        # "Destinatari: Cittadino": campo-elenco della scheda (una sola
        # categoria, senza frase), non l'eligibilità scritta dal bando.
        if CRITERI_BARE_DEST_FACET_RE.match(sentence):
            continue
        # "anche le imprese": l'elenco è parziale, non si può dedurre che il
        # bando sia riservato solo a quel pubblico.
        if re.search(r"\banche\b", sentence, re.I):
            continue
        low = re.sub(
            r"aziende?\s+(?:sanitari\w*|usl|ospedalier\w*|per i servizi sanitari)",
            "enti sanitari",
            sentence.lower(),
        )
        low = CRITERI_IMPRESE_SUBORDINATE.sub(" ", low)
        # Il beneficiario è quello nominato nella clausola del cue: più avanti
        # la frase può parlare di dipendenti o fornitori senza che siano loro
        # i destinatari ("Possono presentare domanda gli Enti del Terzo Settore
        # … posizione contributiva dei dipendenti").
        cue = CRITERI_DEST_CUE.search(low)
        # Il soggetto può precedere il cue ("Il cittadino … ha diritto al bonus").
        window = (
            low[max(0, cue.start() - 80) : cue.start() + 160] if cue else low
        )
        found: list[str] = []
        if TARGET_IMPRESE_RE.search(window):
            found.append("impresa")
            if re.search(r"artigian", window):
                found.append("artigiano")
            if re.search(r"professionist|libere professioni", window):
                found.append("professionista")
        if CRITERI_PERSONE_RE.search(window):
            found.append("persona")
        if not found:
            continue
        valori = canonical_target(found)
        # "Cittadino, Impresa": non esclude nessuno dei due pubblici, quindi non
        # è un requisito ma l'elenco dei destinatari ammessi in generale.
        if {"persona", "impresa"} <= set(valori):
            continue
        quote = _criteri_quote(sentence)
        if len(quote) < CRITERI_MIN_QUOTE:
            continue
        return {"valori": valori, "quote": quote}
    return None


def _criteri_territorio(sentences: list[str]) -> dict | None:
    for sentence in sentences:
        if not CRITERI_RESIDENZA_RE.search(sentence):
            continue
        if not (
            CRITERI_ELIGIBILITY_CUE.search(sentence)
            or CRITERI_TERRITORIO_CUE.search(sentence)
        ):
            continue
        quote = _criteri_quote(sentence)
        if len(quote) < CRITERI_MIN_QUOTE:
            continue
        comune = re.search(r"comune\s+di\s+([^\n,;()]{3,60})", sentence, re.I)
        if comune:
            name = _criteri_comune_name(comune.group(1))
            if name and not re.match(r"^(?:residenza|domicilio|nascita)$", name, re.I):
                return {"comune": name.lower(), "quote": quote}
        provincia = re.search(r"provincia\s+di\s+([^\n,;()]{3,50})", sentence, re.I)
        if provincia:
            name = _criteri_comune_name(provincia.group(1))
            if name:
                return {"provincia": name.lower(), "quote": quote}
        low = sentence.lower()
        for region in CRITERI_REGIONI:
            pattern = r"\b" + region.replace(" ", "[- ]") + r"\b"
            if re.search(pattern, low):
                return {"regione": region, "quote": quote}
    return None


def _criteri_isee(sentences: list[str]) -> dict | None:
    for sentence in sentences:
        if "isee" not in sentence.lower():
            continue
        quote = _criteri_quote(sentence)
        if len(quote) < CRITERI_MIN_QUOTE:
            continue
        items: list[dict] = []
        seen: set[int] = set()
        matches = list(CRITERI_ISEE_SOGLIA_RE.finditer(sentence))
        if not matches:
            matches = list(CRITERI_ISEE_RE.finditer(sentence))
        for match in matches:
            token = match.group(1)
            value = _amount_number(token)
            if value is None or value < 1000:
                continue
            # Un anno ("ISEE 2025") non è una soglia.
            if (
                1900 <= value <= 2100
                and not re.search(r"euro|€", match.group(0), re.I)
                and "," not in token
                and "." not in token
            ):
                continue
            amount = int(round(value))
            if amount in seen:
                continue
            seen.add(amount)
            entry: dict = {"max": amount, "quote": quote}
            # Il numero di figli è nella coda della stessa soglia ("per le
            # famiglie numerose con almeno 4 figli a carico").
            tail = sentence[match.end() : match.end() + 90]
            figli_min = CRITERI_ISEE_FIGLI_MIN_RE.search(tail)
            figli_max = CRITERI_ISEE_FIGLI_MAX_RE.search(tail)
            if figli_min:
                entry["figli_min"] = int(figli_min.group(1))
            elif figli_max:
                entry["figli_max"] = int(figli_max.group(1))
            items.append(entry)
        if not items and re.search(r"aumentat[ao]", sentence, re.I):
            _aum = re.search(
                r"aumentat[ao][^.\n]{0,80}?\bda\s+[\d.,]+\s+a\s+([\d.,]+)", sentence, re.I
            )
            if _aum:
                _val = _amount_number(_aum.group(1))
                if _val is not None and _val >= 1000:
                    items.append({"max": int(round(_val)), "quote": quote})
        if not items:
            continue
        crit: dict = {"max": min(item["max"] for item in items), "quote": quote}
        if len(items) > 1:
            crit["soglie"] = items
        return crit
    return None


def _criteri_age_range(sentence: str) -> dict | None:
    low = sentence.lower()
    match = CRITERI_ETA_BETWEEN.search(low) or CRITERI_ETA_DASH.search(low)
    if match:
        a, b = int(match.group(1)), int(match.group(2))
        return {"min": min(a, b), "max": max(a, b)}
    for pattern, key in ((CRITERI_ETA_MAX, "max"), (CRITERI_ETA_MIN, "min")):
        for found in pattern.finditer(low):
            token = found.group(1) or found.group(2)
            if not token:
                continue
            tail = low[found.end() : found.end() + 14]
            # "fino a 20.000 euro" / "fino a 20 anni" dentro un importo.
            if re.match(r"[\s\d.,]*(?:euro|€)", tail) or re.match(r"[.,]\d{3}", tail):
                continue
            return {key: int(token)}
    return None


def _criteri_eta(sentences: list[str]) -> list[dict]:
    out: list[dict] = []
    for sentence in sentences:
        if CRITERI_AGE_DURATION_RE.search(sentence) or CRITERI_AGE_OBLIGATION_RE.search(sentence):
            continue
        # "giovani under 35 oppure inoccupati": il limite vale per una sola
        # delle categorie, non per tutte.
        if CRITERI_ALTERNATIVES_RE.search(sentence):
            continue
        if not (
            CRITERI_ELIGIBILITY_CUE.search(sentence)
            or CRITERI_CHILD_SUBJECT_RE.search(sentence)
        ):
            continue
        age = _criteri_age_range(sentence)
        if not age:
            continue
        quote = _criteri_quote(sentence)
        if len(quote) < CRITERI_MIN_QUOTE:
            continue
        soggetto = "figlio" if CRITERI_CHILD_SUBJECT_RE.search(sentence) else "richiedente"
        key = (soggetto, age.get("min"), age.get("max"))
        if any((item["soggetto"], item.get("min"), item.get("max")) == key for item in out):
            continue  # stessa età letta due volte (titolo + pagina)
        out.append({**age, "soggetto": soggetto, "quote": quote})
        if len(out) >= 2:
            break
    return out


def _criteri_nucleo(sentences: list[str]) -> dict | None:
    for sentence in sentences:
        low = sentence.lower()
        # "ISEE fino a 20.000 euro con almeno 4 figli a carico": i figli sono
        # la condizione di una soglia ISEE più alta, non un requisito del bando.
        if "isee" in low and re.search(r"euro|€", low):
            continue
        prima = bool(CRITERI_NIDO_RE.search(low))
        minori = bool(CRITERI_MINORI_RE.search(low))
        figli = CRITERI_FIGLI_NUMERO_RE.search(low)
        if not (prima or minori or figli):
            continue
        quote = _criteri_quote(sentence)
        if len(quote) < CRITERI_MIN_QUOTE:
            continue
        criterio: dict = {"quote": quote}
        if prima:
            criterio["prima_infanzia"] = True
        if minori:
            criterio["minori"] = True
        if figli:
            criterio["figli_min"] = int(figli.group(1))
        return criterio
    return None


def _criteri_lavoro(sentences: list[str]) -> dict | None:
    for sentence in sentences:
        # "operai dipendenti dalle cooperative": il rapporto di lavoro è un
        # dettaglio della frase, non la condizione richiesta.
        cleaned = CRITERI_IMPRESE_SUBORDINATE.sub(" ", sentence)
        if CRITERI_ALTERNATIVES_RE.search(cleaned):
            continue
        # Solo la frase che enuncia il beneficiario: "dipendenti a tempo
        # determinato delle pubbliche amministrazioni" è un requisito
        # accessorio della NASpI, non la condizione principale.
        cue = CRITERI_DEST_CUE.search(sentence) or CRITERI_ELIGIBILITY_CUE.search(sentence)
        if not cue:
            continue
        # La condizione lavorativa è quella nominata nella clausola del cue:
        # "posizione contributiva dei dipendenti e collaboratori" a valle non
        # rende il bando riservato ai dipendenti.
        window = cleaned[cue.start() : cue.start() + 160]
        if CRITERI_WORK_OTHER.search(window):
            continue
        # Tutte le condizioni della frase: "lavoratori dipendenti (AGO),
        # autonomi e iscritti alla Gestione Separata" non è "solo dipendenti".
        stati: list[str] = []
        for pattern, status in CRITERI_WORK:
            if pattern.search(window) and status not in stati:
                stati.append(status)
        if len(stati) != 1:
            continue
        quote = _criteri_quote(sentence)
        if len(quote) < CRITERI_MIN_QUOTE:
            continue
        return {"stati": stati, "quote": quote}
    return None


def _criteri_disabilita(sentences: list[str]) -> dict | None:
    for sentence in sentences:
        if not CRITERI_DISABIL_RE.search(sentence):
            continue
        if not CRITERI_ELIGIBILITY_CUE.search(sentence):
            continue
        if CRITERI_DISABIL_CONDITIONAL.search(sentence) and not CRITERI_DISABIL_RICHIEDENTE_RE.search(
            sentence
        ):
            continue
        if CRITERI_DISABILE_FAMILIARE_RE.search(sentence) or (
            CRITERI_CHILD_SUBJECT_RE.search(sentence)
            and CRITERI_DISABIL_RE.search(sentence)
        ):
            soggetto = "familiare"
        elif CRITERI_DISABIL_RICHIEDENTE_RE.search(sentence):
            soggetto = "richiedente"
        else:
            continue
        quote = _criteri_quote(sentence)
        if len(quote) < CRITERI_MIN_QUOTE:
            continue
        return {"soggetto": soggetto, "quote": quote}
    return None


def _quote_in_source(quote: str, source_norm: str) -> bool:
    normalized = re.sub(r"\s+", " ", quote or "").strip().lower()
    return len(normalized) >= CRITERI_MIN_QUOTE and normalized in source_norm


def extract_criteri(
    text: str, requirements: list[str] | None = None, *, fonte: str = "regex"
) -> dict | None:
    """Criteri strutturati del bando, ognuno con la frase verbatim della fonte.

    La citazione è validata per containment nel testo: un criterio senza prova
    viene scartato invece di essere pubblicato. `decisivi = 0` → nessun
    criterio, così il matching ricade sul percorso testuale storico.
    """
    text = _criteri_unwrap(text)
    sentences = _criteri_candidates(text, requirements)
    if not sentences:
        return None
    source_norm = re.sub(r"\s+", " ", text or "").strip().lower()
    criteri: dict = {}
    for key, value in (
        ("destinatari", _criteri_destinatari(sentences)),
        ("territorio", _criteri_territorio(sentences)),
        ("isee", _criteri_isee(sentences)),
        ("nucleo", _criteri_nucleo(sentences)),
        ("lavoro", _criteri_lavoro(sentences)),
        ("disabilita", _criteri_disabilita(sentences)),
    ):
        if value and _quote_in_source(value.get("quote", ""), source_norm):
            criteri[key] = value
    eta = [item for item in _criteri_eta(sentences) if _quote_in_source(item.get("quote", ""), source_norm)]
    if eta:
        criteri["eta"] = eta
    decisivi = sum(1 for key in (
        "destinatari", "territorio", "isee", "nucleo", "lavoro", "disabilita"
    ) if key in criteri) + len(eta)
    if decisivi == 0:
        return None
    criteri["copertura"] = {"decisivi": decisivi, "morbidi": 0, "citazioni": decisivi}
    criteri["fonte"] = fonte
    return criteri


def criteri_status(criteri: dict | None) -> str:
    """Quanto la scheda è valutabile dai criteri: strutturato / parziale / assente."""
    count = ((criteri or {}).get("copertura") or {}).get("decisivi", 0)
    if count >= 2:
        return "strutturato"
    if count == 1:
        return "parziale"
    return "assente"


def enrich_from_detail(bonus: dict) -> dict:
    """Completa la scheda leggendo la pagina del bando.

    Non sovrascrive ciò che la card dichiara già; aggiunge solo i campi mancanti
    e conserva la citazione (`source_excerpts`) e la data di lettura, così ogni
    dato in catalogo è tracciabile alla fonte.
    """
    url = bonus.get("source_url") or ""
    if not url:
        return bonus
    html: str | None = None
    for agent in (BROWSER_UA, USER_AGENT):
        try:
            html = fetch(url, user_agent=agent)
            break
        except FetchError:
            continue
    if not html:
        return bonus

    text = main_content(html)
    fields = extract_detail_fields(html)
    detail: dict = {}
    if not (bonus.get("deadline") or "").strip() and fields["deadline"]:
        detail["deadline"] = fields["deadline"]
    if not (bonus.get("amount") or "").strip() and fields["amount"]:
        detail["amount"] = fields["amount"]
    existing = [r.lower() for r in (bonus.get("requirements") or [])]
    extra_req = [
        r for r in fields["requirements"] if not any(r.lower()[:40] in e for e in existing)
    ]
    if extra_req:
        detail["requirements"] = list(bonus.get("requirements") or []) + extra_req[:4]
    if fields["documents"]:
        detail["required_documents"] = list(bonus.get("required_documents") or []) + fields["documents"][:4]
    excerpts = dict(fields["excerpts"])

    # Regex a secco: il linguaggio burocratico non offre appigli. Se manca
    # almeno uno tra scadenza, importo e requisiti si prova con l'LLM, che
    # restituisce gli stessi campi con la frase da cui li ha tratti.
    need_llm = (
        not (detail.get("deadline") or (bonus.get("deadline") or "").strip())
        or not (detail.get("amount") or (bonus.get("amount") or "").strip())
        or not (detail.get("requirements") or bonus.get("requirements"))
    )
    llm = llm_extract_fields(text) if need_llm else None
    if llm:
        if llm["deadline"] and not detail.get("deadline") and not (bonus.get("deadline") or "").strip():
            detail["deadline"] = llm["deadline"]
            if llm["excerpts"].get("deadline"):
                excerpts["deadline"] = llm["excerpts"]["deadline"]
        if llm["amount"] and not detail.get("amount") and not (bonus.get("amount") or "").strip():
            detail["amount"] = llm["amount"]
            if llm["excerpts"].get("amount"):
                excerpts["amount"] = llm["excerpts"]["amount"]
        if llm["requirements"] and not detail.get("requirements") and not bonus.get("requirements"):
            detail["requirements"] = llm["requirements"]
            if llm["excerpts"].get("requirements"):
                excerpts["requirements"] = llm["excerpts"]["requirements"]
        if llm["documents"] and not detail.get("required_documents"):
            detail["required_documents"] = llm["documents"]
            if llm["excerpts"].get("documents"):
                excerpts["documents"] = llm["excerpts"]["documents"]

    # Il testo del dettaglio è il segnale migliore per il destinatario.
    fallback = tuple(bonus.get("target") or ()) or ("persona", "impresa")
    detail["target"] = deduce_target(f"{bonus.get('title','')} {text[:4000]}", fallback)
    # Se il lessico non dice nulla (target = quello della fonte) i destinatari
    # letti dall'LLM sono un'informazione in più, non un'alternativa.
    if llm and detail["target"] == list(fallback):
        guessed = target_from_destinatari(llm["destinatari"])
        if guessed:
            detail["target"] = guessed

    # Ipotesi 2: i criteri si ricalcolano sul testo del dettaglio, che è la
    # fonte migliore. Il target diventa la proiezione dei destinatari citati:
    # se il bando non dichiara chi può accedere, resta il target precedente
    # (nessuna informazione viene cancellata).
    final_requirements = list(detail.get("requirements") or bonus.get("requirements") or [])
    criteri = extract_criteri(
        f"{bonus.get('title', '')} {text[:12000]} {url}", final_requirements
    )
    regex_criteri = criteri
    # Il modello può leggere più criteri delle regex, ma solo con citazioni
    # validate: se ne trova meno decisivi, restano quelli deterministici.
    if llm and llm.get("criteri"):
        llm_decisivi = (llm["criteri"].get("copertura") or {}).get("decisivi", 0)
        regex_decisivi = ((criteri or {}).get("copertura") or {}).get("decisivi", 0)
        if llm_decisivi > regex_decisivi:
            criteri = llm["criteri"]
            # Le soglie ISEE lette dalle regex restano anche se il modello
            # restituisce solo il limite base.
            regex_isee = (regex_criteri or {}).get("isee")
            llm_isee = (criteri or {}).get("isee")
            if (
                isinstance(regex_isee, dict)
                and regex_isee.get("soglie")
                and isinstance(llm_isee, dict)
                and not llm_isee.get("soglie")
            ):
                llm_isee["soglie"] = regex_isee["soglie"]
                llm_isee["max"] = regex_isee["max"]
    detail["criteri"] = criteri
    detail["criteri_status"] = criteri_status(criteri)
    destinatari = (criteri or {}).get("destinatari")
    if destinatari:
        detail["target"] = list(destinatari["valori"])

    detail["detail_fetched_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if excerpts:
        detail["source_excerpts"] = excerpts
    # Testo integrale (troncato) della pagina di dettaglio: serve ai controlli
    # di qualità per verificare le citazioni estratte.
    if text:
        detail["detail_text"] = text[:12000]
    return {**bonus, **detail}


def enrich_items(items: list[dict]) -> list[dict]:
    """Arricchisce in parallelo le schede leggendo le rispettive pagine di dettaglio."""
    if not items:
        return items
    from concurrent.futures import ThreadPoolExecutor

    worth: list[dict] = []
    skipped: list[dict] = []
    for item in items:
        title = item.get("title") or ""
        if GATE_NOTIZIA_RE.search(title) or GATE_ATTO_RE.search(title):
            skipped.append(item)  # comunicato o atto: non vale una richiesta
        else:
            worth.append(item)
    head, rest = worth[:MAX_DETAILS_PER_SOURCE], worth[MAX_DETAILS_PER_SOURCE:]
    with ThreadPoolExecutor(max_workers=DETAIL_WORKERS) as pool:
        enriched = list(pool.map(enrich_from_detail, head))
    return enriched + rest + skipped


def retag_catalog(path: Path, sources: list[dict]) -> int:
    """Ricalcola il target di ogni scheda del JSON dal suo testo.

    Serve ai cataloghi raccolti prima che l'etichetta esistesse (o quando il
    target della fonte cambia): senza questo, le schede vecchie resterebbero
    "persona + impresa" e il filtro per destinatario mostrerebbe tutto.
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        print("⚠︎ nessun catalogo da rietichettare")
        return 1
    defaults = {
        s["name"]: canonical_target(s.get("target") or ("persona", "impresa"))
        for s in sources
    }
    changed = 0
    rows = data.get("bonuses", [])
    for bonus in rows:
        fallback = defaults.get(bonus.get("source_name", ""), ["persona", "impresa"])
        text = " ".join(
            [*bonus.get("requirements", []), bonus.get("title", ""), bonus.get("summary", "")]
        )
        new = deduce_target(text, fallback)
        if new != bonus.get("target"):
            bonus["target"] = new
            changed += 1
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"✓ Target ricalcolato su {len(rows)} schede ({changed} cambiate): {path}")
    return 0


def merge_with_existing(
    rows: list[dict],
    path: Path,
    scanned_sources: set[str] | None = None,
    failed_sources: set[str] | None = None,
    miss_limit: int = MISS_LIMIT,
    source_targets: dict[str, list[str]] | None = None,
) -> tuple[list[dict], int, int, int, int]:
    """Unisce la run al catalogo già presente nel JSON.

    Una singola run non è una fotografia completa delle fonti: una pagina che
    risponde male, un elenco che ruota o un timeout fanno sparire schede ancora
    valide. Le schede già in catalogo restano quindi in elenco, aggiornate quando
    la run le ritrova (stesso titolo normalizzato) e mantenute com'erano quando
    non le ritrova.

    Ogni scheda porta `miss_streak` (run consecutive in cui non è stata
    ritrovata) e `last_seen_at`: superata la soglia `miss_limit` la scheda viene
    archiviata, cioè tolta dal catalogo. Le schede delle fonti che in questa run
    non hanno risposto non incrementano il contatore.

    Restituisce (righe, nuove, aggiornate, conservate, archiviate).
    """
    failed = failed_sources or set()
    # Fonti assenti da questa run (es. elenco nel codice più corto della tabella
    # su Supabase): le loro schede non sono né ritrovate né perse.
    scanned = scanned_sources - failed if scanned_sources else set()
    targets = source_targets or {}

    def with_target(row: dict) -> dict:
        """Rimette il target della fonte sulle schede raccolte prima che
        esistesse il campo: il filtro per destinatario deve funzionare su
        tutto il catalogo, non solo sulle schede dell'ultima run."""
        if row.get("target"):
            return row
        fallback = targets.get(row.get("source_name", "")) or ("persona", "impresa")
        return {**row, "target": canonical_target(fallback) or ["persona", "impresa"]}
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = [{**r, "miss_streak": 0, "last_seen_at": now} for r in rows]
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    # Le schede in quarantena restano nel giro: se la run le ritrova vengono
    # rivalutate, se non le ritrova non spariscono dal file.
    previous = list(data.get("bonuses", [])) + list(data.get("quarantine", []))
    if not isinstance(previous, list) or not previous:
        return rows, len(rows), 0, 0, 0

    previous = [r for r in previous if isinstance(r, dict)]
    known = {normalize_title(r.get("title", "")) for r in previous}

    merged: list[dict] = []
    found: set[str] = set()
    new = updated = archived = 0
    for row in rows:
        key = normalize_title(row["title"])
        found.add(key)
        if key in known:
            updated += 1
        else:
            new += 1
        merged.append(with_target(row))

    # Schede non ritrovate: contatore di assenza, archiviazione oltre soglia.
    for old in previous:
        if normalize_title(old.get("title", "")) in found:
            continue
        if old.get("source_name") in failed or (
            scanned and old.get("source_name") not in scanned
        ):
            # Fonte muta o non scansionata in questa run: non è una prova di
            # scadenza, la scheda resta com'era.
            merged.append(with_target(old))
            continue
        streak = int(old.get("miss_streak") or 0) + 1
        if streak >= miss_limit:
            archived += 1
            continue
        merged.append(with_target({**old, "miss_streak": streak}))

    kept = len(previous) - updated - archived
    return merged, new, updated, kept, archived


# Etichette di pubblico usate nel JSON pubblico (sezione "Fonti" della
# landing): l'elenco viaggia con il catalogo, così le fonti nuove compaiono
# senza modificare il frontend.
TARGET_LABELS = {
    "persona": "persone",
    "impresa": "imprese",
    "artigiani": "artigiani",
    "professionisti": "professionisti",
}

# Testi curati per le fonti storiche: il resto usa la descrizione dal target.
SOURCE_SCOPES = {
    "incentivi.gov.it": "Incentivi nazionali per imprese e cittadini",
    "Comune di Firenze — Novità e avvisi": "Avvisi e bandi comunali",
    "INPS": "Prestazioni e sussidi nazionali",
    "Agenzia delle Entrate": "Detrazioni e agevolazioni fiscali",
    "Comune di Genova": "Avvisi e bandi comunali",
    "Regione Liguria": "Bandi e avvisi regionali",
    "INPS — NASpI": "Disoccupazione e ammortizzatori sociali",
    "INPS — Indennità di accompagnamento": "Invalidità civile e non autosufficienza",
    "INPS — Assegno ordinario di invalidità": "Invalidità e capacità lavorativa ridotta",
    "Agenzia delle Entrate — Detrazione spese sanitarie": "Detrazioni fiscali sulle spese sanitarie",
    "ARERA — Bonus sociale luce, gas e acqua": "Bonus per disagio economico e fisico",
}


def _join_it(parts: list[str]) -> str:
    if len(parts) <= 1:
        return "".join(parts)
    return ", ".join(parts[:-1]) + " e " + parts[-1]


def public_sources(sources: list[dict]) -> list[dict]:
    """Fonti monitorate nella forma pubblica: nome, URL e a chi si rivolgono."""
    out: list[dict] = []
    seen: set[str] = set()
    for source in sources:
        name = (source.get("name") or "").strip()
        url = (
            source.get("list_url") or source.get("url") or source.get("base_url") or ""
        ).strip()
        if not name or not url or name in seen:
            continue
        seen.add(name)
        targets = [TARGET_LABELS.get(t, t) for t in (source.get("target") or ())]
        scope = SOURCE_SCOPES.get(name) or (
            "Bandi e agevolazioni per " + _join_it(targets)
            if targets
            else "Bandi e agevolazioni"
        )
        out.append({"name": name, "url": url, "scope": scope})
    return out


def load_imported_bonuses(path: Path) -> list[dict]:
    """Schede importate dagli open data di Incentivi Italia.

    Il file è prodotto da `scripts/import_incentivi.py` e vive accanto al
    catalogo. Se manca, è illeggibile o non contiene un elenco, si restituisce
    una lista vuota: il catalogo principale non dipende dall'import.
    """
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"::warning::{path.name} non leggibile ({exc}): import saltato")
        return []
    rows = data.get("bonuses") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        print(f"::warning::{path.name} senza elenco bandi: import saltato")
        return []
    valid = [
        r
        for r in rows
        if isinstance(r, dict)
        and str(r.get("source_url") or "").startswith(("http://", "https://"))
    ]
    # Schede con scadenza già passata: fuori dal catalogo, come fa il gate per
    # le fonti dirette (i bandi chiusi non sono più proponibili).
    current = [r for r in valid if not deadline_is_past(r.get("deadline") or "")]
    skipped = len(valid) - len(current)
    if skipped:
        print(f"  import: {skipped} bandi con scadenza passata esclusi")
    return current


def deadline_is_past(deadline: str, today: datetime | None = None) -> bool:
    """Vero se la scadenza è una data già passata.

    Riconosce le date ISO degli open data (`2026-11-30`) oltre alle forme
    italiane già gestite dal gate (`30/11/2026`, `30 novembre 2026`). Testi
    non datati ("fondi esauriti", "sportello aperto") non sono considerati
    scaduti: meglio una scheda incerta che un bando vero scartato.
    """
    text = (deadline or "").strip()
    if not text:
        return False
    ref = today or datetime.now(timezone.utc)
    iso = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})", text)
    try:
        if iso:
            year, month, day = int(iso.group(1)), int(iso.group(2)), int(iso.group(3))
        else:
            m = RE_IT_DATE.search(text)
            if not m:
                return False
            if m.group(1):
                day, month, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
            else:
                day, month, year = int(m.group(4)), MESI[m.group(5).lower()], int(m.group(6))
        when = datetime(year, month, day, tzinfo=timezone.utc)
    except (ValueError, KeyError):
        return False
    return when.date() < ref.date()


IMPORT_REFRESH_ENV = "BONUSRADAR_SKIP_IMPORT_REFRESH"
# I portali pubblici italiani rispondono spesso oltre i 15s: con un timeout
# così stretto il refresh falliva quasi sempre e restava il file vecchio.
IMPORT_REFRESH_TIMEOUT = 30
IMPORT_REFRESH_RETRIES = 2
IMPORT_REFRESH_MAX_RESOURCES = 4


def restore_import_files(data_dir: Path) -> None:
    """Riprende dal bucket i file di import assenti (fail-open).

    I file di import non stanno più in git (vedi `.gitignore`): un checkout
    pulito non li ha. Prima di rigenerarli si prova a riprendere l'ultima copia
    buona da Supabase Storage, così un runner che non raggiunge i portali non
    parte senza import. Se il modulo o le credenziali mancano, si prosegue.
    """
    script_dir = Path(__file__).resolve().parent
    if str(script_dir) not in sys.path:
        sys.path.insert(0, str(script_dir))
    try:
        import import_store  # noqa: PLC0415  (import locale, opzionale)
    except ImportError as exc:
        print(f"  import: copia durevole non disponibile ({exc})")
        return
    try:
        import_store.restore([data_dir / IMPORT_JSON_NAME, data_dir / OPENDATA_JSON_NAME])
    except Exception as exc:  # rete o formato: il catalogo non deve cadere
        print(f"  import: ripristino dal bucket saltato ({exc})")


def backup_import_files(data_dir: Path) -> None:
    """Aggiorna la copia durevole dei file di import appena rigenerati.

    Stessa fail-open del ripristino: un bucket non raggiungibile non deve far
    fallire la run settimanale del catalogo.
    """
    script_dir = Path(__file__).resolve().parent
    if str(script_dir) not in sys.path:
        sys.path.insert(0, str(script_dir))
    try:
        import import_store  # noqa: PLC0415  (import locale, opzionale)
    except ImportError as exc:
        print(f"  import: copia durevole non disponibile ({exc})")
        return
    try:
        import_store.backup([data_dir / IMPORT_JSON_NAME, data_dir / OPENDATA_JSON_NAME])
    except Exception as exc:
        print(f"  import: copia durevole saltata ({exc})")


def refresh_import_file(json_path: Path) -> bool:
    """Scarica gli open data MIMIT via CKAN e rigenera il file di import.

    Chiude il vecchio fail-open manuale: il passo 1d non dipende più da un
    comando lanciato a mano, perché il file `incentivi_import.json` viene
    prodotto dentro la pipeline. Resta fail-open sulla rete: se gli host MIMIT
    sono bloccati (timeout) il catalogo prosegue con il file già presente.
    Restituisce True se il file è stato riscritto.
    """
    if os.environ.get(IMPORT_REFRESH_ENV):
        print(f"  import: refresh saltato ({IMPORT_REFRESH_ENV} impostata)")
        return False
    script_dir = Path(__file__).resolve().parent
    if str(script_dir) not in sys.path:
        sys.path.insert(0, str(script_dir))
    try:
        import download_incentivi  # noqa: PLC0415  (import locale, opzionale)
    except ImportError as exc:
        print(f"::warning::refresh import non disponibile ({exc})")
        return False

    try:
        packages = download_incentivi.ckan_packages(
            IMPORT_REFRESH_TIMEOUT, IMPORT_REFRESH_RETRIES, download_incentivi.CKAN_ROWS
        )
        candidates, _ = download_incentivi.select_candidates(packages)
        records, errors, _ = download_incentivi.fetch_candidates(
            candidates,
            IMPORT_REFRESH_TIMEOUT,
            IMPORT_REFRESH_RETRIES,
            IMPORT_REFRESH_MAX_RESOURCES,
        )
    except Exception as exc:  # rete o formato: il catalogo non deve cadere
        print(f"::warning::open data MIMIT non scaricabili ({exc}): uso {IMPORT_JSON_NAME} esistente")
        return False

    if not records:
        reason = errors[0] if errors else "nessuna risorsa JSON/CSV"
        print(f"::warning::open data MIMIT non scaricabili ({reason}): uso {IMPORT_JSON_NAME} esistente")
        return False

    cleaned = [download_incentivi.clean_record(r) for r in records]
    unique, _ = download_incentivi.dedupe([r for r in cleaned if r])
    out = json_path.parent / IMPORT_JSON_NAME
    try:
        written, citizens = download_incentivi.import_into_catalog(unique, out)
    except Exception as exc:
        print(f"::warning::normalizzazione import fallita ({exc})")
        return False
    print(
        f"  import: {len(unique)} schede scaricate · {citizens} \"Cittadino\" · "
        f"{written} bandi scritti in {IMPORT_JSON_NAME}"
    )
    return written > 0


def imported_row(
    item: dict,
    now: str,
    source: str = IMPORT_SOURCE,
    gate_label: str = "import open data MIMIT",
) -> dict:
    """Scheda importata nella stessa forma delle 36 schede estratte dalle fonti."""
    requirements = list(item.get("requirements") or [])
    documents = list(item.get("required_documents") or [])
    deadline = item.get("deadline") or ""
    return {
        "id": item.get("id") or stable_id(normalize_title(item.get("title") or "")),
        "title": item.get("title") or "",
        "authority": item.get("authority") or "Incentivi Italia",
        "category": item.get("category") or "altro",
        "amount": item.get("amount") or "",
        "deadline": deadline,
        "summary": item.get("summary") or item.get("description") or "",
        "description": item.get("description") or "",
        "requirements": requirements,
        "required_documents": documents,
        "source_url": item["source_url"],
        "source_name": item.get("source_name") or "MIMIT — Incentivi Italia",
        "target": list(item.get("target") or ["persona"]),
        "opening_date": item.get("opening_date") or "",
        "eligibility": "unknown",
        "eligibility_reason": "",
        "is_new": True,
        "detail_fetched_at": now,
        "source_excerpts": {
            "requirements": " | ".join(requirements[:3]),
            "documents": " | ".join(documents[:3]),
        },
        "miss_streak": 0,
        "last_seen_at": now,
        "status": deadline_status(deadline),
        "gate_reason": gate_label,
        "discovered_at": now,
        "source": source,
    }


def merge_imported(
    rows: list[dict],
    imported: list[dict],
    source: str = IMPORT_SOURCE,
    gate_label: str = "import open data MIMIT",
) -> tuple[list[dict], int, int]:
    """Unisce i bandi importati al catalogo della run.

    Deduplica per `source_url`, poi per titolo normalizzato e per `id`: così la
    stessa misura non entra due volte se è già coperta da una fonte diretta o
    se il dataset MIMIT la ripete con un link diverso.
    Se la scheda esiste viene aggiornata sul posto (identità, data di scoperta e
    obsolescenza restano), altrimenti viene accodata in fondo — le schede da
    open data hanno priorità bassa rispetto a quelle delle fonti dirette.
    Restituisce (righe, aggiunte, aggiornate).
    """
    by_url: dict[str, int] = {}
    by_title: dict[str, int] = {}
    by_id: dict[str, int] = {}
    for index, row in enumerate(rows):
        url = str(row.get("source_url") or "").rstrip("/").lower()
        if url:
            by_url.setdefault(url, index)
        title = normalize_title(str(row.get("title") or ""))
        if title:
            by_title.setdefault(title, index)
        if row.get("id"):
            by_id.setdefault(str(row["id"]), index)

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    added = 0
    updated = 0
    for item in imported:
        key = str(item["source_url"]).rstrip("/").lower()
        title_key = normalize_title(str(item.get("title") or ""))
        id_key = str(item.get("id") or "")
        index = by_url.get(key)
        if index is None and title_key:
            index = by_title.get(title_key)
        if index is None and id_key:
            index = by_id.get(id_key)
        if index is not None:
            existing = rows[index]
            for field in IMPORT_UPDATABLE:
                value = item.get(field)
                if value not in (None, "", [], {}):
                    existing[field] = value
            existing["source"] = source
            # Una scheda già in catalogo non è "nuova" e non si duplica.
            updated += 1
            continue
        row = imported_row(item, now, source, gate_label)
        rows.append(row)
        by_url[key] = len(rows) - 1
        if title_key:
            by_title[title_key] = len(rows) - 1
        if id_key:
            by_id[id_key] = len(rows) - 1
        added += 1
    return rows, added, updated


def write_json(
    path: Path,
    rows: list[dict],
    sources_count: int,
    db_rows: int | None,
    quarantine: list[dict] | None = None,
    news: list[dict] | None = None,
    quality: dict | None = None,
    sources: list[dict] | None = None,
) -> None:
    """Scrive il file JSON letto dal frontend (catalogo per utenti anonimi).

    `stats` sono i contatori del registro mostrati dalla landing: `bonuses` =
    righe in tabella comprese le archiviate (quando la lettura è permessa,
    altrimenti i bandi di questa run), `active` = bandi in vigore trovati da
    questa run e `sources` = fonti abilitate lette da `catalog_sources` (o
    l'elenco nel codice, se la tabella manca).
    Il sito legge i contatori live via RPC `catalog_stats()`; questo snapshot
    serve solo come fallback quando la RPC non è ancora installata.
    """
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    file = {
        "generated_at": now,
        "source": "BonusRadar scraper v1",
        "count": len(rows),
        "stats": {
            "bonuses": db_rows if db_rows is not None else len(rows),
            "active": len(rows),
            "sources": sources_count,
        },
        # Fonti davvero scansionate in questa run: schede e contatori della
        # landing si costruiscono su questo elenco, non sul codice del frontend.
        "sources": public_sources(sources or []),
        # `discovered_at` di una scheda conservata resta quello originale: solo
        # le schede appena viste prendono la data di questa run.
        "bonuses": [
            {**clean_bonus_row(r), "discovered_at": r.get("discovered_at") or now}
            for r in rows
        ],
        # Fuori catalogo ma conservati per revisione e audit: non sono bandi
        # pubblicabili, quindi non entrano in conteggi, matching o alert.
        "quarantine": [clean_bonus_row(r) for r in (quarantine or [])],
        "news": news or [],
        "quality": quality or {},
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    # Compatto: il catalogo entra nel precache PWA (limite 2 MiB di Workbox).
    path.write_text(
        json.dumps(file, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    print(f"✓ JSON aggiornato: {path} ({len(rows)} bonus)")
    print(
        f"  contatori registro: {file['stats']['bonuses']} bonus · "
        f"{file['stats']['sources']} fonti abilitate"
    )


def write_status(path: Path, status: dict) -> None:
    """Scrive il riepilogo della run (file piccolo, senza segreti).

    Lo committa il workflow insieme al catalogo: `run.ok` e il timestamp dicono
    se l'ultima run è andata a buon fine e quanti bandi ha messo in catalogo,
    senza dover leggere i log di Actions.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(status, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"✓ Riepilogo run: {path}")
    write_history(path.with_name(HISTORY_JSON_NAME), status)


def write_history(path: Path, status: dict) -> None:
    """Aggiunge la run allo storico letto dal grafico della pagina admin.

    Il riepilogo viene sovrascritto, quindi non basta per mostrare un
    andamento nel tempo. Ogni punto ha solo numeri e la data della run: al
    massimo `HISTORY_MAX_POINTS` punti, i più vecchi cadono per primi.
    """
    catalog = status.get("catalog") or {}
    sources = status.get("sources") or {}
    totali = int(sources.get("totali") or 0)
    senza = sources.get("senza_candidati") or []
    point = {
        "at": status.get("generated_at"),
        "fonti": totali,
        "con_candidati": max(0, totali - len(senza)),
        "estratti_db": int(catalog.get("righe_in_bonuses") or 0),
        "pubblicati": int(catalog.get("pubblicati") or 0),
    }
    points: list[dict] = []
    if path.exists():
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict) and isinstance(parsed.get("points"), list):
                points = [p for p in parsed["points"] if isinstance(p, dict)]
        except (ValueError, OSError):
            points = []
    # Una run per volta: se il processo riparte sulla stessa data sostituisce
    # il punto invece di duplicarlo.
    points = [p for p in points if p.get("at") != point["at"]]
    points.append(point)
    points = points[-HISTORY_MAX_POINTS:]
    payload = {"generated_at": point["at"], "points": points}
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"✓ Storico run: {path} ({len(points)} punti)")


def main() -> int:
    ap = argparse.ArgumentParser(description="Scraper fonti ufficiali BonusRadar")
    ap.add_argument("--json", default=DEFAULT_JSON_PATH, help=f"percorso del file JSON (default: {DEFAULT_JSON_PATH})")
    ap.add_argument(
        "--status",
        default="",
        help=(
            "percorso del riepilogo della run "
            f"(default: {STATUS_JSON_NAME} accanto al file JSON)"
        ),
    )
    ap.add_argument(
        "--no-archive",
        action="store_true",
        help="non marcare come scaduti i bandi che questa run non ha trovato",
    )
    ap.add_argument(
        "--replace",
        action="store_true",
        help=(
            "sostituisci il catalogo JSON con la sola run (default: unisci al "
            "catalogo esistente, così le schede non ritrovate non si perdono)"
        ),
    )
    ap.add_argument(
        "--retag",
        action="store_true",
        help=(
            "solo ricalcolo del target di tutte le schede del JSON (dal testo, "
            "con la fonte come fallback), senza scandire le fonti"
        ),
    )
    ap.add_argument(
        "--miss-limit",
        type=int,
        default=MISS_LIMIT,
        help=(
            "run consecutive senza ritrovare una scheda dopo le quali archiviarla "
            f"(default: {MISS_LIMIT})"
        ),
    )
    ap.add_argument(
        "--offline",
        action="store_true",
        help=(
            "nessuna richiesta di rete: non scandisce le fonti e non rigenera i "
            "file di import (usa quelli accanto al JSON); serve a verificare la "
            "pipeline in locale su un seme fisso"
        ),
    )
    args = ap.parse_args()
    offline = bool(args.offline)
    json_path = Path(args.json)
    status_path = Path(args.status) if args.status else json_path.with_name(STATUS_JSON_NAME)

    print("BonusRadar scraper — avvio\n")

    url = os.environ.get("SUPABASE_URL") or os.environ.get("VITE_SUPABASE_URL") or ""
    service_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or ""
    key = (
        service_key
        or os.environ.get("SUPABASE_ANON_KEY")
        or os.environ.get("VITE_SUPABASE_ANON_KEY")
        or ""
    )
    if offline:
        # Verifica locale su un seme fisso: nessuna lettura né scrittura remota,
        # anche se le credenziali fossero presenti nell'ambiente.
        url = key = service_key = ""
        print("ℹ︎ --offline: solo file locali (nessuna chiamata ai portali o a Supabase)")
    host = supabase_host(url) if url else ""
    archive = not args.no_archive
    # Errori che devono far fallire la run: un database fermo non deve passare
    # inosservato dietro un JSON aggiornato e una run verde.
    db_errors: list[str] = []
    if url and not service_key:
        print(
            "::error::SUPABASE_SERVICE_ROLE_KEY assente: con la sola chiave anon la RLS "
            "blocca le scritture, quindi `bonuses` e `catalog_sources` non vengono "
            "aggiornate e il catalogo pubblico resta fermo al file JSON. Aggiungi il "
            "secret in Settings → Secrets and variables → Actions."
        )
        db_errors.append("SUPABASE_SERVICE_ROLE_KEY assente: nessuna scrittura su Supabase")
    elif url and not key:
        print(
            "::error::SUPABASE_URL impostato ma nessuna chiave Supabase: il database non "
            "verrà aggiornato. Imposta SUPABASE_SERVICE_ROLE_KEY e VITE_SUPABASE_ANON_KEY "
            "nei secret del repository."
        )
        db_errors.append("nessuna chiave Supabase: database non aggiornato")

    # 0) elenco fonti: la configurazione centrale è `catalog_sources`. Si
    # scandiscono solo le righe abilitate con `status = 'ok'`; le altre sono
    # state dichiarate `slow`/`down` dal workflow diagnostico o fermate a mano
    # da /admin/sources. La lista `SOURCES` serve a creare le fonti mancanti e
    # come fallback quando il database non è raggiungibile.
    sources: list[dict] = list(SOURCES)
    sources_origin = "elenco del codice"
    if url and service_key:
        if not sync_catalog_sources(url, service_key, SOURCES):
            db_errors.append("catalog_sources non allineata alle fonti del codice")
        loaded, skipped = load_catalog_sources(url, service_key)
        if loaded is None:
            print("ℹ︎ Uso l'elenco del codice: catalog_sources non leggibile")
        elif not loaded:
            print(
                "⚠︎ Nessuna fonte con status 'ok' in catalog_sources: uso l'elenco del "
                "codice (controlla l'esito di check-sources.yml)."
            )
        else:
            sources = loaded
            sources_origin = "catalog_sources"
            if len(loaded) * 2 < len(SOURCES):
                print(
                    f"⚠︎ Solo {len(loaded)}/{len(SOURCES)} fonti 'ok': catalogo ridotto, "
                    "verifica la diagnostica delle fonti."
                )
        for row in skipped:
            print(
                f"  · salto {row.get('name') or row.get('slug')}: "
                f"{row.get('reason') or row.get('status')}"
            )
    elif key:
        print(
            "ℹ︎ Senza SUPABASE_SERVICE_ROLE_KEY la tabella catalog_sources non si "
            f"aggiorna: scansiono comunque le {len(SOURCES)} fonti del codice"
        )
    print(f"→ Fonti da scansionare: {len(sources)} ({sources_origin})")

    sources_count = len(sources)

    if args.retag:
        return retag_catalog(Path(args.json), sources)

    # 1) raccolta
    rows: list[dict] = []
    seen: set[str] = set()
    failed_sources: set[str] = set()
    # Fonti "affidabili" in questa run: hanno risposto e hanno prodotto almeno
    # una scheda. Solo per le loro schede un'assenza conta come indizio di
    # obsolescenza: una pagina che risponde 200 ma non espone più l'elenco (JS,
    # redesign) non è una prova che i bandi siano scaduti.
    healthy_sources: set[str] = set()
    source_targets = {
        s["name"]: list(s.get("target") or ("persona", "impresa")) for s in sources
    }
    if offline:
        print("ℹ︎ --offline: fonti non scandite, riparto dal catalogo del file JSON")
    else:
        for source in sources:
            found, reached = scrape_source(source)
            if not reached:
                failed_sources.add(source["name"])
            elif found:
                healthy_sources.add(source["name"])
            for bonus in found:
                # Attenzione: `key` qui è la chiave Supabase. Riusarla come chiave
                # di deduplica la sovrascrive con un titolo e la scrittura sul
                # database parte con `Authorization: Bearer <titolo>`.
                title_key = normalize_title(bonus["title"])
                if title_key in seen:
                    continue
                seen.add(title_key)
                rows.append(bonus)
            time.sleep(DELAY_BETWEEN_REQUESTS)
    extracted_count = len(rows)
    print(f"\nTotale bonus estratti: {extracted_count}")
    idle_sources = sorted(
        s["name"]
        for s in sources
        if s["name"] not in failed_sources and s["name"] not in healthy_sources
    )

    # 1b) unione con il catalogo esistente, prima di Supabase: così anche
    # l'archiviazione e i contatori vedono le schede conservate come attive.
    if rows or offline:
        if args.replace:
            print("ℹ︎ --replace: il catalogo sarà sostituito dalla sola run")
        else:
            rows, new, updated, kept, archived = merge_with_existing(
                rows,
                json_path,
                healthy_sources,
                failed_sources,
                max(1, args.miss_limit),
                source_targets,
            )
            print(
                f"✓ Catalogo unito: {new} nuove · {updated} aggiornate · "
                f"{kept} conservate · {archived} archiviate "
                f"(non ritrovate da {args.miss_limit} run)"
            )
            if failed_sources:
                print(
                    "  fonti mute in questa run (schede non penalizzate): "
                    + ", ".join(sorted(failed_sources))
                )
            idle = sorted(
                s["name"]
                for s in sources
                if s["name"] not in failed_sources and s["name"] not in healthy_sources
            )
            if idle:
                print(
                    "  fonti che hanno risposto senza candidati (schede non "
                    "penalizzate): " + ", ".join(idle)
                )

    # 1c) gate qualità: in catalogo solo i bandi con evidenze verificabili
    verified: list[dict] = []
    quarantine: list[dict] = []
    news_items: list[dict] = []
    expired: list[dict] = []
    quality: dict = {}
    verified_count = 0
    if rows:
        verified, quarantine, news_items, expired = split_catalog(rows)
        quality = quality_metrics(verified, quarantine, news_items, expired)
        print(
            f"✓ Gate qualità: {len(verified)} bandi in catalogo "
            f"({quality['open']} aperti, {quality['unknown_deadline']} senza scadenza) · "
            f"{len(quarantine)} in quarantena · {len(news_items)} notizie · "
            f"{len(expired)} scaduti"
        )
        print(
            "  riempimento campi: "
            f"scadenza {quality['fill']['deadline_pct']}% · "
            f"importo {quality['fill']['amount_pct']}% · "
            f"requisiti {quality['fill']['requirements_pct']}% · "
            f"documenti {quality['fill']['documents_pct']}%"
        )
        rows = verified
        verified_count = len(verified)

    # 1d) import dagli open data di Incentivi Italia (tutti i pubblici del
    # catalogo: privati, imprese, artigiani, professionisti):
    # entra nel catalogo prima di Supabase, così le schede compaiono anche per
    # gli utenti loggati. Priorità bassa (in fondo all'elenco) e deduplica per
    # `source_url`; le scadenze passate sono già scartate da `load_imported_bonuses`.
    # Il file lo rigenera la pipeline stessa dalle API CKAN di dati.gov.it:
    # nessun passo manuale, e se la rete blocca gli host MIMIT resta quello
    # dell'ultima run andata a buon fine (fail-open).
    # I file di import non sono versionati: se questo checkout non li ha (prima
    # run dopo un deploy, runner senza rete verso i portali) si riprende dal
    # bucket l'ultima copia buona, poi si tenta comunque di rigenerarli. Con
    # --offline nessuno dei due passi gira: valgono i file accanto al catalogo.
    if offline:
        print("· import: --offline, uso i file accanto al catalogo (niente bucket, niente refresh)")
    else:
        restore_import_files(json_path.parent)
        refresh_import_file(json_path)
    imported = load_imported_bonuses(json_path.parent / IMPORT_JSON_NAME)
    if imported:
        rows, added, updated = merge_imported(rows, imported)
        print(
            f"✓ Import Incentivi Italia ({IMPORT_JSON_NAME}): {added} nuove · "
            f"{updated} aggiornate per URL"
        )

    # 1e) import dalle sorgenti open data strutturate (OpenCoesione, dati.gov.it,
    # Regione Lombardia): JSON/CSV già puliti, nessuna chiamata LLM. Stesso
    # percorso del passo 1d — file accanto al catalogo, deduplica per
    # `source_url` — con l'etichetta della fonte `opendata`. Fail-open: se il
    # modulo o la rete mancano, il catalogo prosegue senza questo import.
    if offline:
        print("· opendata: --offline, uso il file esistente")
    else:
        script_dir = Path(__file__).resolve().parent
        if str(script_dir) not in sys.path:
            sys.path.insert(0, str(script_dir))
        try:
            import import_opendata  # noqa: PLC0415  (import locale, opzionale)

            od_result = import_opendata.run(
                out_path=str(json_path.parent / OPENDATA_JSON_NAME)
            )
            print(
                f"[opendata] {od_result['count']} bandi importati da "
                f"{od_result['sources']} fonti"
            )
        except Exception as exc:  # rete, formato o modulo assente: non blocca
            print(f"[opendata] skip: {exc}")
    opendata = load_imported_bonuses(json_path.parent / OPENDATA_JSON_NAME)
    if opendata:
        rows, added, updated = merge_imported(
            rows, opendata, source=OPENDATA_SOURCE, gate_label="import open data"
        )
        print(
            f"✓ Import open data ({OPENDATA_JSON_NAME}): {added} nuove · "
            f"{updated} aggiornate per URL"
        )

    # 1f) deduplica finale dopo gli import. Il gate (1c) deduplica solo le
    # schede delle fonti dirette, perché gira prima di 1d/1e: i doppioni
    # introdotti dagli import (stessa misura su fonti diverse, o scheda
    # importata che ripete una già in catalogo con URL diverso) restavano in
    # JSON e in `bonuses` per una run intera. Rifarla qui rende stabile il
    # conteggio: alla run successiva le schede accorpate non si riaggiungono.
    rows_before_dedupe = len(rows)
    rows = dedupe_similar(rows)
    merged_after_import = rows_before_dedupe - len(rows)
    print(
        f"✓ Deduplica dopo gli import: {merged_after_import} doppioni accorpati "
        f"({len(rows)} bandi in catalogo)"
    )

    # Copia durevole dei file appena rigenerati: è l'unica traccia che resta di
    # una run, dato che non vengono più committati.
    if not offline:
        backup_import_files(json_path.parent)

    # 2) Supabase (se configurato)
    db_rows: int | None = None
    db_write_ok: bool | None = None
    db_detail = ""
    if rows and url and key:
        print(f"→ Supabase: progetto {host}")
        ok, detail = supabase_upsert(url, key, rows)
        if not ok and "gate_status" in detail.lower():
            # Migrazione del gate non ancora eseguita: si riscrive senza le
            # colonne di qualità, senza perdere l'aggiornamento del catalogo.
            print(
                "::warning::colonne del gate assenti su bonuses: esegui "
                "supabase_migration_verified_catalog.sql. Riscrivo senza gate."
            )
            ok, detail = supabase_upsert(url, key, rows, with_gate=False)
        if not ok and "target" in detail.lower():
            # Colonna `target` non ancora creata su bonuses: meglio perdere
            # l'etichetta di pubblico che perdere l'aggiornamento del catalogo.
            print(
                "::warning::colonna target assente su bonuses: riscrivo senza target "
                "(esegui supabase_schema.sql)"
            )
            ok, detail = supabase_upsert(url, key, rows, with_target=False)
        if not ok and "is_active" in detail.lower():
            # Colonna non ancora creata: meglio riscrivere senza stato dei bandi
            # che perdere l'aggiornamento della tabella.
            print(
                "::warning::colonna is_active assente su bonuses: esegui "
                "supabase_catalog_stats.sql. Riscrivo senza marcare i bandi attivi."
            )
            ok, detail = supabase_upsert(url, key, rows, mark_active=False)
        db_write_ok, db_detail = ok, detail
        print(f"{'✓' if ok else '⚠︎'} Supabase {'aggiornato' if ok else 'non aggiornato'} ({detail})")
        if not ok:
            print("  proseguo con il solo file JSON")
            print(f"::error::scrittura su bonuses non riuscita: {detail}")
            db_errors.append(f"scrittura su bonuses non riuscita: {detail}")

        expected = {normalize_title(r["title"]) for r in rows}

        # 2b) archiviazione: i bandi non più trovati restano in tabella come
        # storico, quindi il contatore pubblico cresce, ma escono dal catalogo
        # e dal matching con il profilo.
        if ok and service_key and archive:
            supabase_archive(url, service_key, expected)
        elif ok and not service_key:
            print("ℹ︎ Archiviazione dei bandi obsoleti saltata: serve SUPABASE_SERVICE_ROLE_KEY.")

        # L'HTTP 2xx da solo non prova che le righe siano in tabella: si rilegge
        # (dopo la pulizia, così il conteggio è quello finale).
        if not ok:
            # Una scrittura fallita lascia ovviamente fuori le schede di questa
            # run: il riallineamento è già stato segnalato come errore, e un
            # avviso "progetto sbagliato" qui manderebbe fuori strada.
            print("ℹ︎ Verifica righe saltata: la scrittura su bonuses non è riuscita.")
            present = None
        elif not service_key:
            print("ℹ︎ Verifica righe saltata: serve SUPABASE_SERVICE_ROLE_KEY per leggere la tabella.")
            present = None
        else:
            present = supabase_snapshot(url, key)
        if present is not None:
            matched = len(expected & present)
            db_rows = len(present)
            print(f"  righe in bonuses: {len(present)} · titoli di questo scraping presenti: {matched}/{len(expected)}")
            if matched < len(expected):
                print(
                    f"::warning::Supabase {host}: {len(expected) - matched} titoli non risultano in bonuses. "
                    "I secret SUPABASE_URL/VITE_SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY devono puntare "
                    "allo stesso progetto che usa il sito."
                )
    elif rows:
        print("ℹ︎ Credenziali Supabase non presenti → solo file JSON")

    def finish() -> int:
        """Scrive il riepilogo e restituisce 1 se il database non è aggiornato.

        Il riepilogo si scrive anche quando la run fallisce: è proprio il caso
        in cui serve leggerne l'esito. Contiene solo conteggi e nomi di fonte,
        mai chiavi o URL con credenziali.
        """
        # Bandi pubblicabili del catalogo: se questa run non ha righe nuove il
        # file resta quello di prima, quindi si rilegge il suo contatore.
        pubblicati = len(rows)
        if not pubblicati and json_path.exists():
            try:
                pubblicati = int(json.loads(json_path.read_text(encoding="utf-8")).get("count") or 0)
            except (ValueError, OSError, TypeError):
                pubblicati = 0
        code = 0
        if db_errors:
            print(
                "\n::error::Database Supabase NON aggiornato in questa run: "
                + " | ".join(db_errors)
            )
            print(
                "   Il catalogo JSON è stato scritto, ma gli utenti autenticati e i "
                "contatori pubblici leggono il database: controlla secret e RLS."
            )
            code = 1
        write_status(
            status_path,
            {
                "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "run": {
                    "ok": code == 0,
                    "exit_code": code,
                    "llm_chiamate": _llm_calls,
                    "llm_budget": LLM_MAX_CALLS,
                },
                "catalog": {
                    "estratti": extracted_count,
                    "in_catalogo": verified_count,
                    "quarantena": len(quarantine),
                    "notizie": len(news_items),
                    "scaduti": len(expired),
                    "righe_in_bonuses": db_rows,
                    "pubblicati": pubblicati,
                },
                "sources": {
                    "totali": len(sources),
                    "scansionate": len(sources) - len(failed_sources),
                    "mute": sorted(failed_sources),
                    "senza_candidati": idle_sources,
                },
                "supabase": {
                    "configurato": bool(url and key),
                    "progetto": host,
                    "service_role": bool(service_key),
                    "scrittura_ok": db_write_ok,
                    "dettaglio": db_detail,
                    "errori": db_errors,
                },
            },
        )
        return code

    # 3) JSON di fallback (sempre: serve agli utenti non autenticati)
    if rows == 0 and json_path.exists():
        print(f"ℹ︎ Nessun nuovo bonus: mantengo il file esistente {json_path}")
        return finish()
    write_json(
        json_path,
        rows,
        sources_count,
        db_rows,
        quarantine=quarantine,
        news=news_items,
        quality=quality,
        sources=sources,
    )
    return finish()


if __name__ == "__main__":
    sys.exit(main())
