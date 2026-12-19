#!/usr/bin/env python3
"""
BonusRadar Italia — import da sorgenti open data strutturate (zero LLM).

Alcuni portali pubblicano i bandi già come dati puliti (JSON o CSV): leggerli
non richiede né scraping HTML né chiamate a un modello, quindi quello che entra
nel catalogo è ciò che la fonte dichiara, senza estrazione euristica.

Il modulo legge `SOURCES` — per ogni sorgente: `name`, `url`, `field_map`,
`filters`, `target`, `enabled` — scarica le sorgenti abilitate, filtra i record,
li mappa nei campi di BonusRadar e scrive
`app/frontend/public/data/opendata_import.json`, che `scripts/scraper.py` fonde
in `bonuses.json` con la stessa deduplica per URL dell'import MIMIT
(`scripts/import_incentivi.py`).

Fail-open: un endpoint che risponde 404/403, un JSON inatteso o un errore di
rete producono un avviso e la sorgente viene saltata; il file di output viene
riscritto solo se almeno un bando è stato importato, così l'ultima versione
buona non si perde quando la rete o un portale non rispondono.

Uso:
    python3 scripts/import_opendata.py
    python3 scripts/import_opendata.py --out /tmp/prova.json --examples 3
    python3 scripts/import_opendata.py --source "Regione Lombardia"
    python3 scripts/import_opendata.py --timeout 30

Solo libreria standard (Python 3.10+): nessuna dipendenza esterna.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path

# ---------------------------------------------------------------
# Configurazione
# ---------------------------------------------------------------

DEFAULT_OUT = "app/frontend/public/data/opendata_import.json"

# Etichetta del file: `source` nel JSON, prefisso degli id e `source` delle
# righe nel catalogo (diverso da `incentivitalia`, così si vede da dove viene
# la scheda).
SOURCE_LABEL = "opendata"

USER_AGENT = (
    "Mozilla/5.0 (compatible; BonusRadarBot/1.0; "
    "+https://github.com/albertomarcenaro-code/BonusRadar)"
)
REQUEST_TIMEOUT = 60
MAX_RETRIES = 3

# Target del catalogo riconosciuti nel testo di una fonte.
TARGET_KEYWORDS = (
    ("cittadin", "persona"),
    ("persona", "persona"),
    ("famigl", "persona"),
    ("impres", "impresa"),
    ("pmi", "impresa"),
    ("startup", "impresa"),
    ("professionist", "professionista"),
    ("artigian", "artigiano"),
)

SOURCES: list[dict] = [
    {
        # L'host è geo-bloccato: qualsiasi percorso risponde 403 "Access denied
        # from country: US". Non è raggiungibile né da qui né dai runner di
        # GitHub Actions (Stati Uniti), quindi la sorgente resta spenta finché
        # non c'è un endpoint o un mirror verificabile.
        # TODO: aggiornare l'endpoint
        "name": "OpenCoesione",
        "url": (
            "https://opencoesione.gov.it/api/v2/progetti/"
            "?format=json&stato=in_corso&page_size=100"
        ),
        "field_map": {
            "title": "denominazione_progetto",
            "authority": "soggetto_capofila",
            "amount": "finanz_totale_pubblico",
            "deadline": "data_fine_prevista",
            "requirements": "descrizione_progetto",
            "source_url": "url_progetto",
            "category": "tema_sintetico",
        },
        "filters": {},
        "target": ["persona", "impresa"],
        "enabled": False,
    },
    {
        # CKAN: il percorso pubblico è `/opendata/api/3/...`; senza il prefisso
        # `/opendata` il portale risponde 403. `package_search` non compila il
        # campo `url` del pacchetto: il link viene preso dalla prima risorsa
        # (vedi `first_resource_url`).
        "name": "dati.gov.it bandi",
        "url": (
            "https://www.dati.gov.it/opendata/api/3/action/package_search"
            "?q=bandi+contributi+famiglie&rows=50&fq=res_format:JSON"
        ),
        "field_map": {
            "title": "title",
            "authority": "organization.title",
            "requirements": "notes",
            "source_url": "url",
            "deadline": "",
        },
        "filters": {},
        "target": ["persona"],
        "enabled": True,
    },
    {
        # La risorsa indicata in origine (`bandi-aperti`) non esiste — il
        # portale risponde 404 `dataset.missing`. L'anagrafica dei bandi
        # regionali è `bukx-h2uy`; `{today}` (sostituito a ogni run) tiene solo
        # i bandi ancora aperti, invece dei 1975 storici dal 2016.
        # Il dataset non ha link né importi: il link alla riga si costruisce
        # con `source_url_template`.
        # Il dataset è una sola anagrafica: titolo, ente, date, direzione e
        # tipo di strumento. Non contiene né requisiti né descrizione, quindi
        # `requirements` resta vuoto: i criteri non si possono estrarre da qui.
        # La scheda almeno non è muta: `description_template` compone una
        # descrizione breve con i campi che il dataset dichiara davvero.
        # La pagina di dettaglio del portale (bandi.regione.lombardia.it) ha il
        # testo completo, ma da qui e dai runner GitHub risponde con la pagina
        # di cortesia «servizio momentaneamente indisponibile».
        "name": "Regione Lombardia",
        "url": (
            "https://www.dati.lombardia.it/resource/bukx-h2uy.json"
            "?$limit=200&$where=chiusura_adesione%20%3E%3D%20%27{today}%27"
        ),
        "field_map": {
            "title": "titolo_bando",
            "authority": "ente",
            "amount": "",
            "deadline": "chiusura_adesione",
            "opening_date": "apertura_adesione",
            "requirements": "",
            "source_url": "",
            "category": "",
        },
        "description_template": (
            "Bando pubblicato nell'anagrafica dei bandi regionali di Regione Lombardia. "
            "Direzione Generale: {direzione_generale}. "
            "Tipo di strumento: {tipo_strumento}. "
            "Apertura adesioni: {apertura_adesione}. "
            "Chiusura adesioni: {chiusura_adesione}."
        ),
        "source_url_template": (
            "https://www.dati.lombardia.it/resource/bukx-h2uy.json"
            "?codice_bando={codice_bando}"
        ),
        "filters": {},
        "target": ["persona", "impresa"],
        "enabled": True,
    },
]

TAG_RE = re.compile(r"<[^>]+>")
# Controlli C0 (NUL compreso): Postgres li rifiuta e una sola scheda sporca
# faceva fallire l'intero upsert su `bonuses`.
CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
PLACEHOLDER_RE = re.compile(r"\{([A-Za-z0-9_.]+)\}")
ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})")
IT_DATE_RE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})$")


class SourceError(Exception):
    """Sorgente non raggiungibile o in un formato non riconosciuto."""


# ---------------------------------------------------------------
# Scaricamento
# ---------------------------------------------------------------


def _is_transient_http(exc: urllib.error.HTTPError) -> bool:
    """Vero per errori HTTP che potrebbero risolversi con un nuovo tentativo."""
    return exc.code in (429, 500, 502, 503, 504)


def read_source(
    location: str, timeout: int = REQUEST_TIMEOUT, max_retries: int = MAX_RETRIES
) -> bytes:
    """Byte della sorgente: da file locale se `location` è un percorso."""
    local = Path(location)
    if local.exists():
        return local.read_bytes()
    if not location.startswith(("http://", "https://")):
        raise SourceError(f"file non trovato: {location}")

    req = urllib.request.Request(
        location,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/csv, text/plain, */*",
            "Accept-Language": "it-IT,it;q=0.9",
        },
    )
    last_error = ""
    for attempt in range(max_retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            last_error = f"HTTP {exc.code} {exc.reason}"
            if not _is_transient_http(exc) or attempt >= max_retries:
                raise SourceError(f"{last_error} su {location}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = str(exc)
            if attempt >= max_retries:
                raise SourceError(f"{location}: {exc}") from exc
        # Backoff identico a `import_incentivi.py`: 1s, 2s, 4s (max 8s).
        time.sleep(min(8, 2**attempt))
    raise SourceError(f"{location}: {last_error or 'errore sconosciuto'}")


def format_url(url: str, today: date | None = None) -> str:
    """Sostituisce `{today}` (data ISO) nei filtri lato server (es. Socrata)."""
    return url.replace("{today}", (today or date.today()).isoformat())


def _find_records(data, depth: int = 0):
    """Elenco dei record dentro un involucro JSON (CKAN, Socrata, custom)."""
    if isinstance(data, list):
        return [r for r in data if isinstance(r, dict)]
    if isinstance(data, dict) and depth < 5:
        # `result.results` è la forma di CKAN `package_search`; `bonuses` e
        # `data` sono gli involucri più comuni degli altri portali.
        for key in ("bonuses", "data", "results", "items", "records",
                    "features", "result"):
            if key in data:
                found = _find_records(data[key], depth + 1)
                if found:
                    return found
        for value in data.values():
            if isinstance(value, (list, dict)):
                found = _find_records(value, depth + 1)
                if found:
                    return found
    return []


def _parse_csv(text: str) -> list[dict]:
    """CSV → righe come dizionari (prima riga = intestazioni)."""
    try:
        rows = list(csv.DictReader(io.StringIO(text)))
    except csv.Error as exc:
        raise SourceError(f"CSV non valido: {exc}") from exc
    if not rows:
        raise SourceError("CSV senza righe")
    return [{k: v for k, v in row.items() if k} for row in rows]


def parse_records(raw: bytes) -> list[dict]:
    """Interpreta la risposta: JSON (lista o involucro) oppure CSV."""
    text = raw.decode("utf-8-sig", errors="replace").strip()
    if not text:
        raise SourceError("risposta vuota")
    if text[0] not in "[{":
        return _parse_csv(text)
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        preview = text[:300].replace("\n", " ")
        raise SourceError(f"JSON non valido ({exc}); inizio: {preview!r}") from exc
    records = _find_records(data)
    if not records:
        raise SourceError(f"struttura JSON inattesa: {type(data).__name__}")
    return records


# ---------------------------------------------------------------
# Mapping dei campi
# ---------------------------------------------------------------


def dig(record: dict, path: str):
    """Valore di un percorso puntato ("organization.title") del record."""
    if not path:
        return None
    value = record
    for part in str(path).split("."):
        if not isinstance(value, dict):
            return None
        if part in value:
            value = value[part]
            continue
        # Socrata e alcuni CSV cambiano il caso delle intestazioni.
        lowered = {str(k).lower(): k for k in value}
        key = lowered.get(part.lower())
        if key is None:
            return None
        value = value[key]
    return value


def clean_text(value) -> str:
    """Testo su una riga sola, senza markup residuo né caratteri di controllo."""
    if isinstance(value, list):
        value = ", ".join(str(v) for v in value)
    text = CONTROL_RE.sub("", TAG_RE.sub(" ", str(value if value is not None else "")))
    return re.sub(r"\s+", " ", text).strip()


def slugify(value) -> str:
    """Nome sorgente in forma usabile negli id ("Regione Lombardia" → regione-lombardia)."""
    ascii_text = (
        unicodedata.normalize("NFKD", str(value or ""))
        .encode("ascii", "ignore")
        .decode("ascii")
    )
    return re.sub(r"[^a-z0-9]+", "-", ascii_text.lower()).strip("-") or "sorgente"


def stable_suffix(text: str) -> str:
    """8 caratteri stabili fra processi.

    `hash()` di Python è randomizzato per processo (PYTHONHASHSEED): usarlo
    negli id li cambierebbe a ogni run e la deduplica per id non troverebbe più
    la scheda già importata. sha1 è deterministico.
    """
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:8]


def matches_filters(record: dict, filters: dict | None) -> bool:
    """Vero se il record rispetta tutti i filtri (confronto per sottostringa)."""
    for field, expected in (filters or {}).items():
        if expected in (None, ""):
            continue
        actual = dig(record, field)
        values = actual if isinstance(actual, list) else [actual]
        needle = str(expected).strip().lower()
        if not any(needle in str(v).lower() for v in values if v is not None):
            return False
    return True


def normalize_deadline(value) -> str:
    """Scadenza in `YYYY-MM-DD` quando la data è leggibile, altrimenti testo."""
    text = clean_text(value)
    if not text:
        return ""
    iso = ISO_DATE_RE.match(text)
    if iso:
        year, month, day = (int(g) for g in iso.groups())
        try:
            return date(year, month, day).isoformat()
        except ValueError:
            return text[:40]
    it = IT_DATE_RE.match(text)
    if it:
        day, month, year = (int(g) for g in it.groups())
        try:
            return date(year, month, day).isoformat()
        except ValueError:
            return text[:40]
    return text[:40]


def format_amount(value) -> str:
    """Importo leggibile: numero → "€ 120.000", testo → testo pulito."""
    if value in (None, ""):
        return ""
    if isinstance(value, (int, float)):
        return f"€ {value:,.0f}".replace(",", ".")
    text = clean_text(value)
    if re.fullmatch(r"\d+(?:[.,]\d+)?", text):
        number = float(text.replace(",", "."))
        if number > 0:
            return f"€ {number:,.0f}".replace(",", ".")
    return text[:200]


def first_resource_url(record: dict) -> str:
    """Link pubblico del record quando il campo mappato è vuoto (CKAN)."""
    for resource in record.get("resources") or []:
        if not isinstance(resource, dict):
            continue
        for key in ("url", "access_url", "download_url"):
            value = clean_text(resource.get(key))
            if value.startswith(("http://", "https://")):
                return value
    return ""


def render_template(template: str, record: dict) -> str:
    """Riempie `source_url_template` con i campi del record (URL-encoded)."""
    from urllib.parse import quote

    missing = False

    def replace(match: re.Match) -> str:
        nonlocal missing
        value = clean_text(dig(record, match.group(1)))
        if not value:
            missing = True
            return ""
        return quote(value, safe="")

    rendered = PLACEHOLDER_RE.sub(replace, template)
    return "" if missing else rendered


def render_text_template(template: str, record: dict) -> str:
    """Riempie un template descrittivo con i campi del record (testo semplice)."""
    if not template:
        return ""
    missing = False

    def replace(match: re.Match) -> str:
        nonlocal missing
        value = clean_text(dig(record, match.group(1)))
        if not value:
            missing = True
            return ""
        if "T" in value and ISO_DATE_RE.match(value):
            value = normalize_deadline(value)
        return value

    rendered = PLACEHOLDER_RE.sub(replace, template)
    if missing:
        return ""
    return re.sub(r"\s+", " ", rendered).strip()


def targets_for(source: dict, record: dict) -> list[str]:
    """Target del catalogo: da `field_map.target` se presente, dal codice se no."""
    field = (source.get("field_map") or {}).get("target") or ""
    labels = clean_text(dig(record, field)) if field else ""
    if labels:
        targets: list[str] = []
        lowered = labels.lower()
        for needle, target in TARGET_KEYWORDS:
            if needle in lowered and target not in targets:
                targets.append(target)
        if targets:
            return targets
    return list(source.get("target") or ["persona"])


def build_bonus(record: dict, source: dict) -> dict | None:
    """Converte un record della fonte nella scheda di BonusRadar.

    Restituisce None quando manca il titolo o un link pubblico: una scheda
    senza link non è verificabile e il catalogo la scarterebbe comunque.
    """
    field_map = source.get("field_map") or {}

    def mapped(name: str):
        return dig(record, field_map.get(name) or "")

    title = clean_text(mapped("title"))
    url = clean_text(mapped("source_url")) or first_resource_url(record)
    template = source.get("source_url_template") or ""
    if not url and template:
        url = render_template(template, record)
    if not title or not url.startswith(("http://", "https://")):
        return None

    source_name = clean_text(source.get("name")) or "open data"
    requirements_text = clean_text(mapped("requirements"))
    # Testo della scheda: i requisiti se la fonte li pubblica, altrimenti una
    # descrizione composta dai campi strutturati (`description_template`).
    # La descrizione non entra mai in `requirements`: non è un requisito.
    description_text = requirements_text or render_text_template(
        source.get("description_template") or "", record
    )
    summary = (
        description_text[:397].rstrip() + "…"
        if len(description_text) > 400
        else description_text
    )
    # `id` stabile per scheda: nome della fonte + link del bando. Lo stesso
    # bando pubblicato da due fonti con lo stesso URL resta una scheda sola.
    return {
        "id": f"od-{slugify(source_name)}-{stable_suffix(url)}",
        "title": title[:300],
        "authority": clean_text(mapped("authority"))[:200],
        "category": clean_text(mapped("category")),
        "amount": format_amount(mapped("amount")),
        "deadline": normalize_deadline(mapped("deadline")),
        "opening_date": normalize_deadline(mapped("opening_date")),
        "summary": summary,
        "description": description_text[:2000],
        "requirements": [requirements_text[:1000]] if requirements_text else [],
        "target": targets_for(source, record),
        "source_url": url,
        "source_name": source_name,
        "status": "open",
        "is_new": False,
        "miss_streak": 0,
        "criteri": None,
        "criteri_status": "assente",
    }


def dedupe(bonuses: list[dict]) -> list[dict]:
    """Una scheda per bando: per link pubblico, poi per titolo normalizzato."""
    seen_urls: set[str] = set()
    seen_titles: set[str] = set()
    unique: list[dict] = []
    for bonus in bonuses:
        url = str(bonus.get("source_url") or "").rstrip("/").lower()
        title = re.sub(r"[^a-z0-9]+", " ", str(bonus.get("title") or "").lower()).strip()
        if (url and url in seen_urls) or (title and title in seen_titles):
            continue
        if url:
            seen_urls.add(url)
        if title:
            seen_titles.add(title)
        unique.append(bonus)
    return unique


# ---------------------------------------------------------------
# Run
# ---------------------------------------------------------------


def write_import_file(bonuses: list[dict], report: list[dict], out: Path) -> Path:
    """Scrive il file di import nel formato atteso dal passo 1e della pipeline."""
    out.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": SOURCE_LABEL,
        "count": len(bonuses),
        # Dettaglio per sorgente: si legge dal file senza aprire i log.
        "sources": report,
        "bonuses": bonuses,
    }
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nOutput: {out} ({len(bonuses)} bandi)")
    return out


def run(
    out_path: str = DEFAULT_OUT,
    sources: list[dict] | None = None,
    timeout: int = REQUEST_TIMEOUT,
) -> dict:
    """Importa tutte le sorgenti abilitate e scrive il file (fail-open).

    Restituisce `{"count": bandi scritti, "sources": fonti che hanno prodotto
    almeno un bando, "report": dettaglio per fonte, "out": percorso}`.
    """
    catalogue: list[dict] = []
    report: list[dict] = []
    for source in list(sources if sources is not None else SOURCES):
        name = clean_text(source.get("name")) or "senza nome"
        entry = {
            "name": name,
            "enabled": bool(source.get("enabled", True)),
            "records": 0,
            "imported": 0,
            "senza_requisiti": 0,
            "error": "",
        }
        report.append(entry)
        if not entry["enabled"]:
            print(f"· {name}: disabilitata, saltata")
            continue

        try:
            url = format_url(clean_text(source.get("url")))
            records = parse_records(read_source(url, timeout=timeout))
            entry["records"] = len(records)
            kept: list[dict] = []
            for record in records:
                if not matches_filters(record, source.get("filters")):
                    continue
                bonus = build_bonus(record, source)
                if bonus:
                    kept.append(bonus)
            entry["senza_requisiti"] = sum(1 for b in kept if not b.get("requirements"))
            before = len(catalogue)
            catalogue = dedupe(catalogue + kept)
            entry["imported"] = len(catalogue) - before
            extra = (
                f" · {entry['senza_requisiti']} senza requisiti (solo anagrafica)"
                if entry["senza_requisiti"]
                else ""
            )
            print(
                f"· {name}: {len(records)} record · {len(kept)} mappati · "
                f"{entry['imported']} nuovi in catalogo{extra}"
            )
        except SourceError as exc:
            entry["error"] = str(exc)
            print(f"::warning::{name}: {exc} — sorgente saltata")
        except Exception as exc:  # una fonte rotta non deve fermare le altre
            entry["error"] = f"{type(exc).__name__}: {exc}"
            print(f"::warning::{name}: formato inatteso ({entry['error']}) — saltata")

    written = 0
    out = Path(out_path)
    if catalogue:
        write_import_file(catalogue, report, out)
        written = len(catalogue)
    else:
        print("\nNessun bando importabile: file di output non riscritto.")
    usable = sum(1 for entry in report if entry["imported"] > 0)
    return {
        "count": written,
        "sources": usable,
        "report": report,
        "out": str(out) if written else "",
    }


def show_examples(bonuses: list[dict], count: int) -> None:
    """Primi bandi importati, per controllare a occhio la qualità del mapping."""
    for bonus in bonuses[: max(0, count)]:
        print("\n" + "-" * 70)
        for field in ("title", "authority", "amount", "deadline", "target", "source_url"):
            value = bonus.get(field)
            if isinstance(value, list):
                value = ", ".join(value)
            print(f"{field}: {value if value not in (None, '', []) else '—'}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Importa i bandi dalle sorgenti open data strutturate (zero LLM)."
    )
    parser.add_argument("--out", default=DEFAULT_OUT, help=f"file di output (default {DEFAULT_OUT})")
    parser.add_argument("--source", action="append", help="nome della sola sorgente da importare (ripetibile)")
    parser.add_argument("--timeout", type=int, default=REQUEST_TIMEOUT, help="timeout per tentativo, in secondi")
    parser.add_argument("--examples", type=int, default=2, help="quanti bandi stampare (default 2)")
    args = parser.parse_args(argv)

    sources = SOURCES
    if args.source:
        wanted = {s.strip().lower() for s in args.source}
        sources = [s for s in SOURCES if clean_text(s.get("name")).lower() in wanted]
        if not sources:
            print(f"Nessuna sorgente con questo nome: {', '.join(args.source)}", file=sys.stderr)
            return 2

    result = run(out_path=args.out, sources=sources, timeout=args.timeout)
    print(
        f"\nTotale: {result['count']} bandi da {result['sources']} fonti"
    )
    for entry in result["report"]:
        state = "ok" if entry["imported"] else ("errore" if entry["error"] else "vuota")
        print(
            f"  · {entry['name']}: {entry['records']} record · "
            f"{entry['imported']} importati · {state}"
        )
    if result["out"]:
        import json as _json  # noqa: PLC0415  (solo per gli esempi a video)

        payload = _json.loads(Path(result["out"]).read_text(encoding="utf-8"))
        show_examples(payload.get("bonuses") or [], args.examples)
    # Fail-open: una fonte muta non deve far fallire il job (il catalogo e il
    # file dell'ultima run riuscita restano validi).
    return 0


if __name__ == "__main__":
    sys.exit(main())
