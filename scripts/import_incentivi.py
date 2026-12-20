#!/usr/bin/env python3
"""
BonusRadar Italia — import open data di Incentivi Italia (MIMIT).

Scarica il JSON aperto della piattaforma Incentivi Italia, il file con nome
**stabile** (niente data nel percorso) pubblicato su:

    https://www.incentivitalia.gov.it/open-data/incentivi/OpenData_Incentivi.json

converte nel formato bando di BonusRadar **tutte** le schede del catalogo, non
solo quelle per i privati: il campo `Tipologia_Soggetto` di ogni scheda
diventa il pubblico del catalogo (`persona`, `impresa`, `artigiano`,
`professionista`). Le misure riservate a enti, associazioni e PA restano fuori
(non sono destinatari di BonusRadar), come i bandi già scaduti.

L'output è `app/frontend/public/data/incentivi_import.json`, il file che il
passo 1d di `scripts/scraper.py` fonde nel catalogo principale
(`app/frontend/public/data/bonuses.json`). Lo script non scrive su Supabase e
non modifica `SOURCES`.

Il download può arrivare anche da `scripts/download_incentivi.py`, che scopre le
risorse via API CKAN di dati.gov.it quando l'host MIMIT è bloccato: le funzioni
`bonuses_from_records` e `write_import_file` sono condivise con quel comando
(`download_incentivi.py --import`).

Uso:
    python3 scripts/import_incentivi.py                       # URL ufficiale
    python3 scripts/import_incentivi.py --file /tmp/dump.json  # file già scaricato
    python3 scripts/import_incentivi.py --url https://…json
    python3 scripts/import_incentivi.py --examples 5 --out /tmp/prova.json
    python3 scripts/import_incentivi.py --raw-out /tmp/grezzo.json  # tiene anche i byte

Il portale MIMIT non è raggiungibile da tutte le reti: quando il download
fallisce, scarica il file altrove e passalo con `--file`.

Solo libreria standard (Python 3.10+): nessuna dipendenza esterna.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path

# ---------------------------------------------------------------
# Configurazione
# ---------------------------------------------------------------

# Nome file fisso: a differenza del vecchio export di incentivi.gov.it
# (`YYYY-M-D_opendata-export.json`, con la data nel percorso) questo URL non
# cambia, quindi non serve indovinare la data del giorno.
DEFAULT_URLS = (
    "https://www.incentivitalia.gov.it/open-data/incentivi/OpenData_Incentivi.json",
)

DEFAULT_OUT = "app/frontend/public/data/incentivi_import.json"

# Fonte mostrata sulle schede importate: il dataset è del MIMIT.
DEFAULT_SOURCE_NAME = "MIMIT — Incentivi Italia"

USER_AGENT = (
    "Mozilla/5.0 (compatible; BonusRadarBot/1.0; "
    "+https://github.com/albertomarcenaro-code/BonusRadar)"
)
REQUEST_TIMEOUT = 60

# Valore del campo `Tipologia_Soggetto` che identifica la persona fisica.
# Il catalogo non usa "persona_fisica": l'etichetta è "Cittadino".
CITIZEN = "cittadino"

# Tipologia dichiarata dalla scheda → pubblico del catalogo. Le misure per
# imprese/professionisti/artigiani sono la maggior parte del dataset: senza
# queste voci il catalogo usava solo la fetta dei privati.
TARGET_MAP = (
    ("cittadin", "persona"),
    ("persona fisica", "persona"),
    ("privato", "persona"),
    ("famigli", "persona"),
    ("impres", "impresa"),
    ("pmi", "impresa"),
    ("aziend", "impresa"),
    ("societ", "impresa"),
    ("startup", "impresa"),
    ("professionist", "professionista"),
    ("artigian", "artigiano"),
)

# Classi di dimensione che indicano beneficiari imprese nel campo
# `Dimensione_beneficiari` (spesso compilato anche per misure per persone).
ENTERPRISE_SIZE_RE = re.compile(
    r"\b(?:micro\s?impresa|piccola impresa|media impresa|grande impresa|pmi)\b",
    re.IGNORECASE,
)
# Parole che indicano destinatari imprese o attività economiche.
ENTERPRISE_RECIPIENT_RE = re.compile(
    r"(?:impres[ae]|micro\s?impres[ae]|pmi|start[-\s]?up|neo[-\s]?impres[ae]|"
    r"imprenditor\w*|"
    r"attivit[àa]\s+(?:economic\w*|commercial\w*|artigian\w*|agricol\w*|"
    r"imprenditori\w*|produttiv\w*)|dator[ei]\s+di\s+lavoro|datrici|"
    r"liber[oi]\s+professionist\w*|professionist[ai])",
    re.IGNORECASE,
)
# Clausole di esclusione: "ad esclusione delle persone fisiche", "senza
# organizzazione in forma d'impresa" non descrivono i beneficiari.
EXCLUSION_CLAUSE_RE = re.compile(
    r"\b(?:ad\s+esclusione|esclus[ae]|tranne|salvo|senza)\b[^.;)]{0,100}",
    re.IGNORECASE,
)
# Guardia: se "A chi si rivolge" dice solo "persone fisiche" (senza
# "giuridiche"), la misura resta per persona.
PERSON_ONLY_RE = re.compile(
    r"persone\s+fisiche(?!\s*(?:o|e|,)\s*(?:giuridiche|impres[ae]))",
    re.IGNORECASE,
)
RECIPIENT_SECTION_RE = re.compile(
    r"A chi si rivolge(.*?)(?:Cosa prevede|$)", re.IGNORECASE | re.DOTALL
)

# Categorie del catalogo (stesso vocabolario del frontend).
CATEGORY_KEYWORDS = {
    "casa": ("casa", "abitazion", "affitt", "locazion", "mutuo", "edili", "ristrutturaz",
             "efficientamento", "condomin", "prima casa", "sism"),
    "famiglia": ("famiglia", "figli", "minori", "natalità", "natalita", "asilo", "nido",
                 "genitori", "maternità", "maternita", "congedo", "nucleo familiare"),
    "lavoro": ("lavoro", "occupazion", "disoccupat", "assunzion", "apprendist",
               "contratto", "reddito", "naspi", "collocamento", "tirocin", "stage"),
    "salute": ("salute", "sanitari", "disabil", "invalid", "cure", "medic", "riabilit",
               "assistenza", "caregiver"),
    "energia": ("energia", "fotovoltaic", "bollett", "utenze", "gas", "elettric",
                "rinnovabil", "pannelli"),
    "mobilita": ("mobilità", "mobilita", "trasport", "auto", "veicol", "bici", "abbonament",
                 "patente", "tpl"),
    "studio": ("studio", "borsa di studio", "universit", "scuola", "formazion", "corsi",
               "dottorato", "erasmus", "libri", "tasse universitarie"),
    "impresa": ("impresa", "startup", "partita iva", "autonom", "commercio", "artigian",
                "pmi", "microimpres", "aziend"),
}

# Campi ammessi negli esempi stampati a video.
EXAMPLE_FIELDS = (
    "Titolo",
    "Tipologia_Soggetto",
    "Soggetto_Concedente",
    "Regioni",
    "Forma_agevolazione",
    "Stanziamento_incentivo",
    "Data_apertura",
    "Data_chiusura",
    "Link_istituzionale",
)

TAG_RE = re.compile(r"<[^>]+>")
# Controlli C0 (NUL compreso): Postgres li rifiuta e una sola scheda sporca
# faceva fallire l'intero upsert su `bonuses`.
CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


# ---------------------------------------------------------------
# Scaricamento e lettura
# ---------------------------------------------------------------


class ImportError_(Exception):
    """Errore di scaricamento o di formato del file aperto."""


def _is_transient_http(exc: urllib.error.HTTPError) -> bool:
    """Vero per errori HTTP che potrebbero risolversi con un nuovo tentativo."""
    return exc.code in (429, 500, 502, 503, 504)


def read_source(
    location: str, timeout: int = REQUEST_TIMEOUT, max_retries: int = 3
) -> bytes:
    """Restituisce i byte del JSON: da file locale se `location` è un percorso."""
    local = Path(location)
    if local.exists():
        return local.read_bytes()
    if not location.startswith(("http://", "https://")):
        raise ImportError_(f"file non trovato: {location}")

    req = urllib.request.Request(
        location,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "it-IT,it;q=0.9",
        },
    )
    for attempt in range(max_retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            if _is_transient_http(exc) and attempt < max_retries:
                delay = min(8, 2 ** attempt)
                time.sleep(delay)
                continue
            raise ImportError_(f"HTTP {exc.code} {exc.reason} su {location}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if attempt < max_retries:
                delay = min(8, 2 ** attempt)
                time.sleep(delay)
                continue
            raise ImportError_(f"{location}: {exc}") from exc
    # coperto dai raise nei rami sopra; non raggiungibile


def download(locations: tuple[str, ...], timeout: int) -> tuple[bytes, str]:
    """Prova le sorgenti in ordine e restituisce (contenuto, sorgente usata)."""
    errors: list[str] = []
    for location in locations:
        try:
            return read_source(location, timeout), location
        except ImportError_ as exc:
            errors.append(str(exc))
    raise ImportError_("Nessuna sorgente raggiungibile:\n  " + "\n  ".join(errors))


def parse_records(raw: bytes) -> list[dict]:
    """Interpreta il JSON aperto: lista di schede o contenitore con lista."""
    # Il file ufficiale è UTF-8 con BOM: senza utf-8-sig la prima chiave
    # diventa "\ufeffID_Incentivo" e ogni lookup fallisce.
    text = raw.decode("utf-8-sig", errors="replace").strip()
    if not text:
        raise ImportError_("File vuoto")
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        preview = text[:300].replace("\n", " ")
        raise ImportError_(f"JSON non valido ({exc}); inizio file: {preview!r}") from exc

    if isinstance(data, list):
        return [r for r in data if isinstance(r, dict)]
    if isinstance(data, dict):
        # Alcune distribuzioni avvolgono l'elenco in {"data": [...]} o simili.
        for key in ("data", "incentivi", "items", "results", "records"):
            value = data.get(key)
            if isinstance(value, list):
                return [r for r in value if isinstance(r, dict)]
        for value in data.values():
            if isinstance(value, list) and value and isinstance(value[0], dict):
                return [r for r in value if isinstance(r, dict)]
    raise ImportError_(f"Struttura JSON inattesa: {type(data).__name__}")


# ---------------------------------------------------------------
# Filtro e normalizzazione
# ---------------------------------------------------------------


def as_list(value) -> list[str]:
    """Normalizza un campo multi-valore: array nel JSON, stringa nel CSV."""
    if value is None:
        return []
    if isinstance(value, list):
        items = [str(v) for v in value]
    else:
        items = str(value).replace(";", ",").split(",")
    return [i.strip() for i in items if i and i.strip()]


def is_citizen(record: dict) -> bool:
    """Vero se la scheda è rivolta anche alla persona fisica."""
    return any(CITIZEN in t.lower() for t in as_list(record.get("Tipologia_Soggetto")))


def clean_text(value) -> str:
    """Testo su una riga sola, senza markup residuo né caratteri di controllo."""
    text = CONTROL_RE.sub("", TAG_RE.sub(" ", str(value or "")))
    return re.sub(r"\s+", " ", text).strip()


# Il dataset MIMIT usa il 31/12/2099 come segnaposto per "senza scadenza".
# Una data cosi lontana non e una scadenza vera: va trattata come assente.
PLACEHOLDER_DEADLINE_YEAR = 2090


def close_date(record: dict) -> date | None:
    """`Data_chiusura` in forma di data, se leggibile e non segnaposto."""
    raw = clean_text(record.get("Data_chiusura"))
    if not raw:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d",
                "%d/%m/%Y", "%d-%m-%Y"):
        try:
            parsed = datetime.strptime(raw[: len(datetime.now().strftime(fmt))], fmt).date()
        except ValueError:
            continue
        return None if parsed.year >= PLACEHOLDER_DEADLINE_YEAR else parsed
    return None


def open_date(record: dict) -> str:
    """`Data_apertura` in ISO `YYYY-MM-DD`, se leggibile."""
    raw = clean_text(record.get("Data_apertura"))
    if not raw:
        return ""
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d",
                "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(raw[: len(datetime.now().strftime(fmt))], fmt).date().isoformat()
        except ValueError:
            continue
    return ""


def guess_category(text: str) -> str:
    """Categoria del catalogo a partire dal testo della scheda."""
    lowered = text.lower()
    best, best_hits = "altro", 0
    for category, keywords in CATEGORY_KEYWORDS.items():
        hits = sum(1 for kw in keywords if kw in lowered)
        if hits > best_hits:
            best, best_hits = category, hits
    return best


def has_enterprise_size(record: dict) -> bool:
    """Vero se `Dimensione_beneficiari` elenca almeno una classe d'impresa."""
    return any(
        ENTERPRISE_SIZE_RE.search(size)
        for size in as_list(record.get("Dimensione_beneficiari"))
    )


def recipient_section(record: dict) -> str:
    """Testo del paragrafo "A chi si rivolge" della descrizione (se c'è)."""
    description = clean_text(record.get("Descrizione"))
    match = RECIPIENT_SECTION_RE.search(description)
    return clean_text(match.group(1)) if match else ""


def recipient_mentions_enterprise(record: dict) -> bool:
    """Vero se titolo o "A chi si rivolge" indicano destinatari imprese."""
    recipient = EXCLUSION_CLAUSE_RE.sub(" ", recipient_section(record))
    if PERSON_ONLY_RE.search(recipient) and "giuridiche" not in recipient.lower():
        return False
    text = f"{clean_text(record.get('Titolo'))} {recipient}"
    return bool(ENTERPRISE_RECIPIENT_RE.search(text))


def targets_for(record: dict) -> list[str]:
    """Pubblici del catalogo dichiarati dalla scheda (vuoto = non è per noi).

    `Tipologia_Soggetto` può elencare più soggetti ("Cittadino, Impresa"): la
    scheda vale per tutti i pubblici riconosciuti. Se il campo manca del tutto
    la misura si considera aperta a privati e imprese; se elenca solo soggetti
    fuori dal catalogo (enti, associazioni, PA) la lista resta vuota e la
    scheda non entra.
    """
    labels = as_list(record.get("Tipologia_Soggetto"))
    targets: list[str] = []
    for label in labels:
        lowered = label.lower()
        for needle, target in TARGET_MAP:
            if needle in lowered and target not in targets:
                targets.append(target)
    if targets:
        # MIMIT a volte segna solo "Cittadino" misure rivolte a imprese: se la
        # scheda elenca classi dimensionali d'impresa e titolo/"A chi si
        # rivolge" parlano di imprese o attività economiche, aggiungi impresa.
        if (
            [label.lower() for label in labels] == [CITIZEN]
            and "impresa" not in targets
            and has_enterprise_size(record)
            and recipient_mentions_enterprise(record)
        ):
            targets.append("impresa")
        return targets
    return [] if labels else ["persona", "impresa"]


def is_expired(record: dict, today: date | None = None) -> bool:
    """Vero se `Data_chiusura` è una data già passata.

    Una data illeggibile o assente non è una scadenza: la scheda resta, come fa
    `deadline_is_past` nello scraper (meglio un bando incerto che uno vero
    scartato).
    """
    end = close_date(record)
    return bool(end and end < (today or date.today()))


def format_amount(record: dict) -> str:
    """Importo leggibile: prima l'agevolazione, poi la dotazione del bando."""
    concessione = clean_text(record.get("agevolazione_concedibile"))
    if concessione:
        return concessione[:200]
    spese = clean_text(record.get("spesa_ammessa"))
    if spese:
        return f"Spese ammissibili: {spese}"[:200]

    raw = record.get("Stanziamento_incentivo")
    value = None
    if isinstance(raw, (int, float)):
        value = float(raw)
    elif isinstance(raw, str):
        cleaned = re.sub(r"[^\d,.]", "", raw).replace(".", "").replace(",", ".")
        try:
            value = float(cleaned)
        except ValueError:
            value = None
    # Sotto 1 euro è un segnaposto del dataset (0,01 / 0,1), non una dotazione:
    # arrotondato diventerebbe "Dotazione: € 0".
    if value and value >= 1:
        return f"Dotazione: € {value:,.0f}".replace(",", ".")
    return ""


def build_requirements(record: dict) -> list[str]:
    """Requisiti utili al matching, senza inventare nulla."""
    requirements: list[str] = []
    destinatari = as_list(record.get("Tipologia_Soggetto"))
    if destinatari:
        requirements.append("Destinatari: " + ", ".join(destinatari))

    regions = as_list(record.get("Regioni"))
    comuni = as_list(record.get("Comuni"))
    if regions:
        requirements.append("Regioni: " + ", ".join(regions))
    elif comuni:
        requirements.append("Comuni: " + ", ".join(comuni))
    else:
        ambito = clean_text(record.get("Ambito_territoriale"))
        if ambito:
            requirements.append("Ambito territoriale: " + ambito)

    spese = clean_text(record.get("spesa_ammessa"))
    if spese:
        requirements.append("Spese ammissibili: " + spese[:200])

    forma = clean_text(record.get("Forma_agevolazione"))
    if forma:
        requirements.append("Forma dell'agevolazione: " + forma[:200])
    return requirements


def stable_id(record: dict) -> str:
    """Id stabile: usa `ID_Incentivo`, con fallback sul titolo normalizzato."""
    key = clean_text(record.get("ID_Incentivo")) or clean_text(record.get("Titolo")).lower()
    return "inc-" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]


def unmapped_tipologie(records: list[dict]) -> dict[str, int]:
    """Etichette di `Tipologia_Soggetto` che non corrispondono a nessun target.

    Servono a sapere *cosa* resta fuori dall'import: se compare una tipologia
    nuova (es. "Cooperativa") si aggiunge a `TARGET_MAP` invece di perderla.
    Le etichette di schede scartate per altri motivi (scadenza, link mancante)
    non sono contate qui.
    """
    counts: dict[str, int] = {}
    for record in records:
        labels = as_list(record.get("Tipologia_Soggetto"))
        if labels and not targets_for(record):
            for label in labels:
                counts[label] = counts.get(label, 0) + 1
    return counts


def selectable_records(
    records: list[dict], citizens_only: bool = False, include_expired: bool = False
) -> list[dict]:
    """Schede del dataset che entrano nel catalogo.

    Di default tutte quelle per i pubblici di BonusRadar e non ancora scadute;
    `citizens_only` ripristina il vecchio filtro sui soli privati e
    `include_expired` tiene anche i bandi chiusi.
    """
    if citizens_only:
        return [r for r in records if is_citizen(r)]
    return [
        r
        for r in records
        if targets_for(r) and (include_expired or not is_expired(r))
    ]


def bonuses_from_records(
    records: list[dict],
    source_name: str = DEFAULT_SOURCE_NAME,
    citizens_only: bool = False,
    include_expired: bool = False,
) -> tuple[list[dict], int]:
    """Schede normalizzate per tutti i pubblici del catalogo, già deduplicate.

    Restituisce (bandi, schede selezionate dal dataset).
    """
    selected = selectable_records(records, citizens_only, include_expired)
    bonuses = [b for b in (to_bonus(r, source_name) for r in selected) if b]
    return dedupe_bonuses(bonuses), len(selected)


def dedupe_bonuses(bonuses: list[dict]) -> list[dict]:
    """Una scheda per misura: dedupe per link ufficiale, id e titolo normalizzato."""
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


def write_import_file(bonuses: list[dict], out: Path) -> Path:
    """Scrive il file di import nel formato atteso dal passo 1d della pipeline."""
    out.parent.mkdir(parents=True, exist_ok=True)
    by_target: dict[str, int] = {}
    for bonus in bonuses:
        for target in bonus.get("target") or ["persona"]:
            by_target[target] = by_target.get(target, 0) + 1
    payload = {
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": DEFAULT_SOURCE_NAME,
        "count": len(bonuses),
        # Copertura per pubblico: si legge dal file senza rifare i conti.
        "by_target": by_target,
        "bonuses": bonuses,
    }
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    size_kb = out.stat().st_size / 1024
    print(f"\nOutput: {out} ({len(bonuses)} bandi, {size_kb:.0f} KB)")
    return out


def to_bonus(record: dict, source_name: str) -> dict | None:
    """Converte una scheda open data nel formato bando del catalogo."""
    title = clean_text(record.get("Titolo"))
    url = clean_text(record.get("Link_istituzionale"))
    targets = targets_for(record)
    if not title or not targets or not url.startswith(("http://", "https://")):
        return None

    description = clean_text(record.get("Descrizione"))
    summary = description[:397].rstrip() + "…" if len(description) > 400 else description
    end = close_date(record)
    return {
        "id": stable_id(record),
        "title": title[:300],
        "authority": clean_text(record.get("Soggetto_Concedente")) or "Incentivi Italia",
        "category": guess_category(f"{title} {description}"),
        "amount": format_amount(record),
        "deadline": end.isoformat() if end else "",
        "summary": summary,
        "description": description[:2000],
        "requirements": build_requirements(record),
        "target": targets,
        "source_url": url,
        "source_name": source_name,
        "opening_date": open_date(record),
    }


# ---------------------------------------------------------------
# Esempi a video
# ---------------------------------------------------------------


def show_examples(records: list[dict], count: int) -> None:
    if not records or count <= 0:
        return
    print(f"\nEsempi ({min(count, len(records))} di {len(records)}):")
    for record in records[:count]:
        print("\n" + "-" * 70)
        for field in EXAMPLE_FIELDS:
            value = record.get(field)
            if isinstance(value, list):
                value = " | ".join(str(v) for v in value)
            print(f"{field}: {value if value not in (None, '') else '—'}")
        description = clean_text(record.get("Descrizione"))
        if description:
            print(f"Descrizione: {description[:400]}")


# ---------------------------------------------------------------
# Main
# ---------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Importa dal JSON open data di Incentivi Italia tutte le schede per i "
            "pubblici di BonusRadar (privati, imprese, artigiani, professionisti)."
        )
    )
    parser.add_argument(
        "--file",
        action="append",
        help="file JSON già scaricato (ripetibile; ha precedenza sugli URL)",
    )
    parser.add_argument(
        "--url",
        action="append",
        help="URL o percorso del JSON (ripetibile; default: endpoint ufficiale stabile)",
    )
    parser.add_argument(
        "--out", default=DEFAULT_OUT, help=f"file di output (default {DEFAULT_OUT})"
    )
    parser.add_argument(
        "--examples", type=int, default=2, help="quante schede stampare (default 2)"
    )
    parser.add_argument(
        "--timeout", type=int, default=REQUEST_TIMEOUT, help="timeout per tentativo, in secondi"
    )
    parser.add_argument(
        "--raw-out",
        help="salva anche il JSON grezzo scaricato in questo percorso (es. artifact della run)",
    )
    parser.add_argument(
        "--citizens-only",
        action="store_true",
        help="solo le schede per i privati (comportamento precedente)",
    )
    parser.add_argument(
        "--include-expired",
        action="store_true",
        help="tieni anche i bandi con `Data_chiusura` già passata",
    )
    args = parser.parse_args(argv)

    locations = tuple(args.file or args.url or DEFAULT_URLS)
    try:
        raw, used_source = download(locations, args.timeout)
        if args.raw_out:
            # Il file grezzo non entra nel repo (pesa ~22 MB): in CI diventa un
            # artifact della run, così resta recuperabile per controlli e
            # rielaborazioni senza appesantire la storia di git.
            raw_path = Path(args.raw_out)
            raw_path.parent.mkdir(parents=True, exist_ok=True)
            raw_path.write_bytes(raw)
            print(f"JSON grezzo: {raw_path} ({len(raw) / (1024 * 1024):.2f} MB)")
        records = parse_records(raw)
    except ImportError_ as exc:
        # Codice 2: in CI un errore di rete deve essere visibile, non silenzioso.
        print(f"ERRORE: {exc}", file=sys.stderr)
        return 2

    bonuses, selected_count = bonuses_from_records(
        records,
        citizens_only=args.citizens_only,
        include_expired=args.include_expired,
    )
    selected = selectable_records(
        records, citizens_only=args.citizens_only, include_expired=args.include_expired
    )
    skipped = selected_count - len(bonuses)

    print(f"Sorgente: {used_source}")
    print(f"Schede totali scaricate: {len(records)}")
    print(
        "Schede per i pubblici del catalogo: "
        f"{selected_count}" + (" (solo privati)" if args.citizens_only else "")
    )
    print(f"Scartate per dati mancanti (titolo, link o pubblico) o duplicate: {skipped}")
    print(f"Scritte nel file di import: {len(bonuses)}")
    by_target: dict[str, int] = {}
    for bonus in bonuses:
        for target in bonus.get("target") or []:
            by_target[target] = by_target.get(target, 0) + 1
    if by_target:
        print("Per pubblico: " + " · ".join(f"{t} {n}" for t, n in sorted(by_target.items())))
    unmapped = unmapped_tipologie(records)
    if unmapped:
        top = sorted(unmapped.items(), key=lambda item: -item[1])[:10]
        print(
            "Tipologie non mappate (schede scartate): "
            + " · ".join(f"{label} {n}" for label, n in top)
        )
        if len(unmapped) > len(top):
            print(f"  ... e altre {len(unmapped) - len(top)} tipologie")


    show_examples(selected, args.examples)

    if bonuses:
        write_import_file(bonuses, Path(args.out))
    else:
        print("\nNessun bando importabile: file di output non scritto.")

    if not records:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
