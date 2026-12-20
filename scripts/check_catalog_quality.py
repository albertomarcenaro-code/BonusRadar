#!/usr/bin/env python3
"""Controlli automatici di qualità del catalogo BonusRadar.

Legge il catalogo pubblico (`app/frontend/public/data/bonuses.json`) e verifica:

1. ISEE citato ma non strutturato: testo che menziona ISEE con una cifra,
   senza un criterio `criteri.isee` corrispondente.
2. Coerenza citazioni/testo: ogni `quote` di un criterio deve essere
   rintracciabile (finestra di 12 caratteri) nel testo del bando
   (requirements, summary, eligibility_reason, source_excerpts). Le schede
   arricchite da una pagina di dettaglio vengono verificate contro
   `detail_text` se memorizzato, altrimenti contro la pagina di dettaglio
   scaricata al momento (una volta per URL). Una citazione non verificabile
   è un problema: la scheda non viene mai data per buona senza prova.
   `--no-fetch-detail` disattiva la lettura delle pagine (per uso offline).
3. Scadenze incoerenti: bando `open` con scadenza passata o non leggibile;
   bando con scadenza futura ma stato chiuso.
4. Duplicati: id ripetuti tra bonuses/quarantine/news; titoli normalizzati
   o source_url ripetuti.
5. Importi: ogni importo dichiarato deve avere una cifra leggibile, positiva
   e plausibile (non oltre 1.000 miliardi di euro).
6. Plausibilità criteri: stato dei criteri coerente con i dati; soglie ISEE
   (anche multi-fascia `soglie`) ed età in intervalli validi; destinatari,
   lavoro, territorio e nucleo con struttura corretta.
7. Destinatari e target: `target` non vuoto e con soli valori canonici
   (persona, impresa, artigiano, professionista). Un criterio `destinatari`
   senza sovrapposizione con `target` è un avviso.
8. Date coerenti: data di apertura leggibile e non successiva alla scadenza,
   non spostata oltre due anni nel futuro; scadenze oltre 50 anni nel futuro
   sono un problema, gli anni segnaposto (>= 2090) sono un avviso.
9. Citazioni sporche o boilerplate: caratteri di controllo, HTML non
   risolto, spazi doppi, citazioni troppo brevi (< 15 caratteri), troppo
   lunghe o identiche ripetute su più di 3 bandi diversi (una stessa frase
   può citare più soglie dello stesso bando, quindi non è un errore).
10. Freschezza: `detail_fetched_at` presente, leggibile, non nel futuro e
    non più vecchio di 60 giorni rispetto a `generated_at`. Le schede
    arricchite senza `detail_text` memorizzato producono un avviso (lo
    scrittore attuale lo salva nelle run future).
11. URL: nessun parametro di tracking (utm_*, fbclid, gclid, …); URL
    duplicati dopo la normalizzazione (fragment, tracking, slash finale,
    maiuscole su host) sono un avviso.

Esce con codice 1 se almeno un problema è trovato, 2 per errori di
configurazione (file mancante o JSON non valido), 0 se tutto è pulito.
Gli avvisi non cambiano il codice di uscita.
Integrabile in CI: ogni problema viene stampato con il prefisso ::error::,
ogni avviso con ::warning::.

Uso:
    python3 scripts/check_catalog_quality.py
    python3 scripts/check_catalog_quality.py --catalog path/to/bonuses.json
"""

from __future__ import annotations

import argparse
import datetime
import json
import re
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CATALOG = ROOT / "app/frontend/public/data/bonuses.json"

MONTHS = {
    "gennaio": 1, "febbraio": 2, "marzo": 3, "aprile": 4, "maggio": 5,
    "giugno": 6, "luglio": 7, "agosto": 8, "settembre": 9, "ottobre": 10,
    "novembre": 11, "dicembre": 12,
}

ISEE_NUM_RE = re.compile(
    r"isee[^.\n]{0,60}\d{3,6}|\d{3,6}[^.\n]{0,30}isee", re.IGNORECASE
)

VALID_TARGETS = {"persona", "impresa", "artigiano", "professionista"}
VALID_CRITERI_STATUS = {"strutturato", "parziale", "assente"}
CRITERI_META_KEYS = {"copertura", "fonte"}

TRACKING_PARAM_RE = re.compile(
    r"^(utm_[a-z0-9_]+|fbclid|gclid|gbraid|wbraid|yclid|mc_cid|mc_eid|_hsenc|_hsmi|igshid)$",
    re.IGNORECASE,
)
AMOUNT_TRACKING_RE = re.compile(
    r"[?&](utm_[a-z0-9_]+|fbclid|gclid|gbraid|wbraid|yclid|mc_cid|mc_eid|_hsenc|_hsmi|igshid)=",
    re.IGNORECASE,
)


def load_catalog(path: Path) -> dict:
    if not path.exists():
        raise FileNotFoundError(f"catalogo non trovato: {path}")
    with path.open(encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or not isinstance(data.get("bonuses"), list):
        raise ValueError(f"{path} non è un catalogo valido (manca 'bonuses')")
    return data


def bonus_text(bonus: dict) -> str:
    # Include titolo, ente e fonte: le citazioni brevi (es. "Provincia Autonoma
    # di Trento") compaiono spesso lì anche se non nei requisiti.
    parts = [
        bonus.get("title") or "",
        bonus.get("authority") or "",
        bonus.get("source_name") or "",
    ]
    parts.extend(bonus.get("requirements") or [])
    parts.append(bonus.get("summary") or "")
    parts.append(bonus.get("eligibility_reason") or "")
    se = bonus.get("source_excerpts")
    if isinstance(se, dict):
        for value in se.values():
            if isinstance(value, str):
                parts.append(value)
            elif isinstance(value, list):
                parts.extend(x for x in value if isinstance(x, str))
    # Testo integrale della pagina di dettaglio, se memorizzato (cataloghi
    # futuri): permette di verificare le citazioni estratte dalla pagina.
    detail_text = bonus.get("detail_text")
    if isinstance(detail_text, str) and detail_text.strip():
        parts.append(detail_text)
    return "\n".join(parts)


def parse_deadline(value: str) -> datetime.date | None:
    value = (value or "").strip()
    if not value:
        return None
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})", value)
    if m:
        try:
            return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    m = re.match(r"(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})", value)
    if m:
        try:
            return datetime.date(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        except ValueError:
            return None
    m = re.match(r"(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})", value)
    if m:
        month = MONTHS.get(m.group(2).lower())
        if month:
            try:
                return datetime.date(int(m.group(3)), month, int(m.group(1)))
            except ValueError:
                return None
    return None


def reference_date(data: dict) -> datetime.date:
    stamp = data.get("generated_at") or ""
    try:
        parsed = datetime.datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        return parsed.date()
    except ValueError:
        return datetime.date.today()


def iter_quotes(criteri) -> list[tuple[str, str]]:
    """Elenco (chiave, citazione) dei criteri strutturati."""
    quotes: list[tuple[str, str]] = []
    if not isinstance(criteri, dict):
        return quotes
    for key, value in criteri.items():
        if key in CRITERI_META_KEYS:
            continue
        if isinstance(value, dict):
            q = value.get("quote")
            if isinstance(q, str) and q.strip():
                quotes.append((key, q))
            for s in value.get("soglie") or []:
                if isinstance(s, dict):
                    sq = s.get("quote")
                    if isinstance(sq, str) and sq.strip():
                        quotes.append((f"{key}.soglie", sq))
        elif isinstance(value, list):
            for entry in value:
                if isinstance(entry, dict):
                    q = entry.get("quote")
                    if isinstance(q, str) and q.strip():
                        quotes.append((key, q))
    return quotes


def collect_quotes(criteri) -> list[str]:
    return [quote for _, quote in iter_quotes(criteri)]


def quote_traceable(quote: str, text: str) -> bool:
    """True se una finestra di 12 caratteri della citazione appare nel testo."""
    if len(quote) < 12:
        return quote in text
    for i in range(len(quote) - 11):
        window = quote[i : i + 12]
        if window in text:
            return True
    return False


def check_isee_cited(data: dict) -> list[str]:
    problems: list[str] = []
    for bonus in data.get("bonuses", []):
        text = bonus_text(bonus)
        if not ISEE_NUM_RE.search(text):
            continue
        criteri = bonus.get("criteri")
        has_isee = isinstance(criteri, dict) and isinstance(criteri.get("isee"), dict)
        if not has_isee:
            problems.append(
                f"ISEE citato con cifra ma senza criteri.isee: {bonus.get('id')} "
                f"({(bonus.get('title') or '')[:60]})"
            )
    return problems


DETAIL_TIMEOUT = 30.0       # secondi per ogni tentativo
DETAIL_ATTEMPTS = 3         # tentativi totali su errori di rete o 5xx
DETAIL_RETRY_DELAY = 1.5    # attesa crescente tra i tentativi


def load_detail_page(
    url: str,
    *,
    attempts: int = DETAIL_ATTEMPTS,
    timeout: float = DETAIL_TIMEOUT,
) -> str:
    """Scarica la pagina di dettaglio e ne restituisce il testo del corpo.

    Riprova su timeout ed errori di rete (i runner CI possono essere lenti).
    Un 4xx (tranne 408/429) non viene ritentato: la pagina non è leggibile.
    """
    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import scraper

    errors: list[str] = []
    for attempt in range(attempts):
        permanent = False
        for agent in (scraper.BROWSER_UA, scraper.USER_AGENT):
            try:
                html = scraper.fetch(url, user_agent=agent, timeout=timeout)
                return scraper.main_content(html)
            except scraper.FetchError as exc:
                errors.append(str(exc))
                if (
                    exc.status
                    and 400 <= exc.status < 500
                    and exc.status not in (408, 429)
                ):
                    permanent = True
                    break
        if permanent:
            break
        if attempt + 1 < attempts:
            time.sleep(DETAIL_RETRY_DELAY * (attempt + 1))
    raise RuntimeError(errors[-1] if errors else "errore sconosciuto")


def check_quote_consistency(data: dict, *, fetch_details: bool = True) -> list[str]:
    problems: list[str] = []
    # Testo della pagina di dettaglio per URL: (testo, errore di lettura).
    page_cache: dict[str, tuple[str, str]] = {}
    for bonus in data.get("bonuses", []):
        text = bonus_text(bonus)
        criteri = bonus.get("criteri")
        if not isinstance(criteri, dict):
            continue
        enriched = bool(bonus.get("detail_fetched_at"))
        detail_text = bonus.get("detail_text")
        has_detail_text = isinstance(detail_text, str) and bool(detail_text.strip())
        for quote in collect_quotes(criteri):
            if quote_traceable(quote, text):
                continue
            bonus_id = bonus.get("id")
            shown = f"«{quote[:70]}»"
            if not enriched:
                problems.append(
                    f"Citazione non rintracciabile nel testo: {bonus_id} {shown}"
                )
                continue
            # Scheda arricchita: la citazione deve stare nella pagina di
            # dettaglio. Se il testo memorizzato non la contiene (o è più
            # lungo del troncamento) si verifica sulla pagina reale.
            if has_detail_text:
                problems.append(
                    f"Citazione non presente nella pagina di dettaglio memorizzata: "
                    f"{bonus_id} {shown}"
                )
                continue
            url = (bonus.get("source_url") or "").strip()
            if not url:
                problems.append(
                    f"Citazione non verificabile (scheda senza source_url): "
                    f"{bonus_id} {shown}"
                )
                continue
            if not fetch_details:
                problems.append(
                    f"Citazione non verificabile (lettura pagina disattivata): "
                    f"{bonus_id} {shown}"
                )
                continue
            if url not in page_cache:
                try:
                    page_cache[url] = (load_detail_page(url), "")
                except Exception as exc:  # FetchError, rete, timeout…
                    page_cache[url] = ("", str(exc))
            page_text, error = page_cache[url]
            if error:
                problems.append(
                    f"Citazione non verificabile (pagina non scaricabile: {error}): "
                    f"{bonus_id} {shown}"
                )
            elif not quote_traceable(quote, page_text):
                problems.append(
                    f"Citazione non presente nella pagina di dettaglio ({url}): "
                    f"{bonus_id} {shown}"
                )
    return problems


def check_deadlines(data: dict) -> list[str]:
    problems: list[str] = []
    ref = reference_date(data)
    closed_states = {"closed", "expired", "scaduto", "chiuso"}
    for bonus in data.get("bonuses", []):
        status = (bonus.get("status") or "").lower()
        deadline_raw = bonus.get("deadline") or ""
        parsed = parse_deadline(deadline_raw)
        if status == "open":
            if deadline_raw.strip() and parsed is None:
                problems.append(
                    f"Scadenza non leggibile per bando open: {bonus.get('id')} "
                    f"({deadline_raw!r})"
                )
            elif parsed is not None and parsed < ref:
                problems.append(
                    f"Bando open con scadenza passata: {bonus.get('id')} "
                    f"(scadenza {parsed}, riferimento {ref})"
                )
        elif status in closed_states:
            if parsed is not None and parsed >= ref:
                problems.append(
                    f"Bando chiuso con scadenza futura: {bonus.get('id')} "
                    f"(scadenza {parsed}, riferimento {ref})"
                )
    return problems


def check_duplicates(data: dict) -> list[str]:
    problems: list[str] = []

    # id univoci tra le tre sezioni
    all_ids: list[str] = []
    for section in ("bonuses", "quarantine", "news"):
        for item in data.get(section) or []:
            if isinstance(item, dict) and item.get("id"):
                all_ids.append(str(item["id"]))
    id_counts = Counter(all_ids)
    for value, count in id_counts.items():
        if count > 1:
            problems.append(f"Id duplicato tra le sezioni: {value} ({count} volte)")

    # titoli normalizzati ripetuti (solo tra i bandi pubblicati)
    def norm_title(text: str) -> str:
        return re.sub(r"\s+", " ", (text or "").strip().lower())

    title_counts = Counter(
        norm_title(b.get("title", "")) for b in data.get("bonuses", [])
        if b.get("title")
    )
    for value, count in title_counts.items():
        if count > 1:
            problems.append(f"Titolo normalizzato duplicato: {value!r} ({count} volte)")

    # source_url ripetuti
    url_counts = Counter(
        (b.get("source_url") or "").strip()
        for b in data.get("bonuses", [])
        if (b.get("source_url") or "").strip()
    )
    for value, count in url_counts.items():
        if count > 1:
            problems.append(f"source_url duplicato: {value} ({count} volte)")

    # titolo + ente ripetuti
    pair_counts = Counter(
        (norm_title(b.get("title", "")), (b.get("authority") or "").strip().lower())
        for b in data.get("bonuses", [])
        if b.get("title")
    )
    for (title, authority), count in pair_counts.items():
        if count > 1:
            problems.append(
                f"Coppia titolo+ente duplicata: {title!r} / {authority!r} ({count} volte)"
            )

    return problems


def parse_amount_value(amount: str) -> float | None:
    """Prima cifra dell'importo interpretata come euro (milioni/mila inclusi)."""
    m = re.search(r"\d[\d.,]*", amount or "")
    if not m:
        return None
    token = m.group(0).rstrip(".,")
    if "," in token and "." in token:
        token = token.replace(".", "").replace(",", ".")
    elif token.count(".") > 1:
        token = token.replace(".", "")
    elif "," in token:
        token = token.replace(",", ".")
    elif re.match(r"^\d{1,3}\.\d{3}$", token):
        token = token.replace(".", "")
    try:
        value = float(token)
    except ValueError:
        return None
    tail = (amount or "")[m.end() : m.end() + 15].lower()
    if re.match(r"\s*milion", tail):
        value *= 1_000_000
    elif re.match(r"\s*mila", tail):
        value *= 1_000
    return value


def check_amounts(data: dict) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    warnings: list[str] = []
    for bonus in data.get("bonuses", []):
        amount = (bonus.get("amount") or "").strip()
        if not amount:
            continue
        value = parse_amount_value(amount)
        if value is None:
            problems.append(
                f"Importo senza cifra leggibile: {bonus.get('id')} ({amount!r})"
            )
        elif value <= 0:
            problems.append(
                f"Importo non positivo: {bonus.get('id')} ({amount!r})"
            )
        elif value > 1_000_000_000_000:
            problems.append(
                f"Importo irrealistico (> 1000 miliardi di euro): {bonus.get('id')} "
                f"({amount!r})"
            )
    return problems, warnings


def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_bound(
    bonus_id: str, label: str, value, low: float, high: float, problems: list[str]
) -> bool:
    if value is None:
        return True
    if not _is_number(value):
        problems.append(f"{label} non numerico: {bonus_id} ({value!r})")
        return False
    if value < low or value > high:
        problems.append(
            f"{label} fuori intervallo [{low:g}, {high:g}]: {bonus_id} ({value!r})"
        )
        return False
    return True


def check_criteri_plausibility(data: dict) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    warnings: list[str] = []
    for bonus in data.get("bonuses", []):
        bonus_id = bonus.get("id")
        criteri = bonus.get("criteri")
        status = bonus.get("criteri_status")
        if status is not None and status not in VALID_CRITERI_STATUS:
            problems.append(
                f"criteri_status non valido: {bonus_id} ({status!r})"
            )
        if criteri is not None and not isinstance(criteri, dict):
            problems.append(f"criteri non è un oggetto: {bonus_id}")
            continue
        substantive = (
            [k for k in criteri if k not in CRITERI_META_KEYS]
            if isinstance(criteri, dict)
            else []
        )
        if status in ("strutturato", "parziale") and not substantive:
            problems.append(
                f"criteri_status {status!r} senza criteri strutturati: {bonus_id}"
            )
        if status == "assente" and substantive:
            problems.append(
                f"criteri_status 'assente' con criteri presenti: {bonus_id} "
                f"({', '.join(sorted(substantive))})"
            )
        if substantive and status is None:
            problems.append(f"Criteri presenti ma criteri_status mancante: {bonus_id}")
        if not isinstance(criteri, dict):
            continue

        isee = criteri.get("isee")
        if isee is not None:
            if not isinstance(isee, dict):
                problems.append(f"criteri.isee non è un oggetto: {bonus_id}")
            else:
                ok_min = _check_bound(bonus_id, "ISEE minimo", isee.get("min"), 0, 150000, problems)
                ok_max = _check_bound(bonus_id, "ISEE massimo", isee.get("max"), 0, 150000, problems)
                if ok_min and ok_max and isee.get("min") is not None and isee.get("max") is not None:
                    if isee["min"] > isee["max"]:
                        problems.append(
                            f"ISEE minimo maggiore del massimo: {bonus_id} "
                            f"({isee['min']} > {isee['max']})"
                        )
                soglie = isee.get("soglie")
                if soglie is not None and not isinstance(soglie, list):
                    problems.append(f"criteri.isee.soglie non è una lista: {bonus_id}")
                    soglie = None
                if isee.get("min") is None and isee.get("max") is None and not soglie:
                    problems.append(f"criteri.isee senza alcuna soglia: {bonus_id}")
                for index, soglia in enumerate(soglie or []):
                    label = f"ISEE soglia #{index + 1}"
                    if not isinstance(soglia, dict):
                        problems.append(f"{label} non è un oggetto: {bonus_id}")
                        continue
                    ok_min = _check_bound(bonus_id, f"{label} minimo", soglia.get("min"), 0, 150000, problems)
                    ok_max = _check_bound(bonus_id, f"{label} massimo", soglia.get("max"), 0, 150000, problems)
                    if ok_min and ok_max and soglia.get("min") is not None and soglia.get("max") is not None:
                        if soglia["min"] > soglia["max"]:
                            problems.append(
                                f"{label} con minimo maggiore del massimo: {bonus_id} "
                                f"({soglia['min']} > {soglia['max']})"
                            )
                    if soglia.get("min") is None and soglia.get("max") is None:
                        problems.append(f"{label} senza alcun limite: {bonus_id}")
                    figli_min, figli_max = soglia.get("figli_min"), soglia.get("figli_max")
                    if figli_min is not None and (not _is_int(figli_min) or figli_min < 0):
                        problems.append(
                            f"{label} figli_min non valido: {bonus_id} ({figli_min!r})"
                        )
                    if figli_max is not None and (not _is_int(figli_max) or figli_max < 0):
                        problems.append(
                            f"{label} figli_max non valido: {bonus_id} ({figli_max!r})"
                        )
                    if _is_int(figli_min) and _is_int(figli_max) and figli_min > figli_max:
                        problems.append(
                            f"{label} con figli_min maggiore di figli_max: {bonus_id}"
                        )

        eta = criteri.get("eta")
        if eta is not None:
            entries = eta if isinstance(eta, list) else [eta]
            if not entries:
                problems.append(f"criteri.eta vuoto: {bonus_id}")
            for entry in entries:
                if not isinstance(entry, dict):
                    problems.append(f"criteri.eta non è un oggetto: {bonus_id}")
                    continue
                if entry.get("min") is None and entry.get("max") is None:
                    problems.append(f"criteri.eta senza limite di età: {bonus_id}")
                ok_min = _check_bound(bonus_id, "Età minima", entry.get("min"), 0, 120, problems)
                ok_max = _check_bound(bonus_id, "Età massima", entry.get("max"), 0, 120, problems)
                if ok_min and ok_max and entry.get("min") is not None and entry.get("max") is not None:
                    if entry["min"] > entry["max"]:
                        problems.append(
                            f"Età minima maggiore della massima: {bonus_id} "
                            f"({entry['min']} > {entry['max']})"
                        )

        nucleo = criteri.get("nucleo")
        if nucleo is not None and not isinstance(nucleo, dict):
            problems.append(f"criteri.nucleo non è un oggetto: {bonus_id}")

        destinatari = criteri.get("destinatari")
        if destinatari is not None:
            if not isinstance(destinatari, dict):
                problems.append(f"criteri.destinatari non è un oggetto: {bonus_id}")
            else:
                valori = destinatari.get("valori")
                if not isinstance(valori, list) or not valori:
                    problems.append(f"criteri.destinatari senza valori: {bonus_id}")
                else:
                    for value in valori:
                        if value not in VALID_TARGETS:
                            problems.append(
                                f"criteri.destinatari con valore non valido: {bonus_id} "
                                f"({value!r})"
                            )

        lavoro = criteri.get("lavoro")
        if lavoro is not None:
            if not isinstance(lavoro, dict):
                problems.append(f"criteri.lavoro non è un oggetto: {bonus_id}")
            elif not isinstance(lavoro.get("stati"), list) or not lavoro.get("stati"):
                problems.append(f"criteri.lavoro senza stati: {bonus_id}")

        territorio = criteri.get("territorio")
        if territorio is not None:
            if not isinstance(territorio, dict):
                problems.append(f"criteri.territorio non è un oggetto: {bonus_id}")
            elif not any(territorio.get(k) for k in ("regione", "comune", "provincia")):
                problems.append(f"criteri.territorio senza area indicata: {bonus_id}")

        altri = criteri.get("altri")
        if altri is not None:
            if not isinstance(altri, list) or not altri or not all(
                isinstance(x, str) and x.strip() for x in altri
            ):
                problems.append(f"criteri.altri deve essere una lista di testi: {bonus_id}")

    return problems, warnings


def check_targets(data: dict) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    warnings: list[str] = []
    for bonus in data.get("bonuses", []):
        bonus_id = bonus.get("id")
        target = bonus.get("target")
        if not isinstance(target, list) or not target:
            problems.append(f"target mancante o non valido: {bonus_id}")
            target = []
        invalid = [v for v in target if v not in VALID_TARGETS]
        if invalid:
            problems.append(
                f"target con valori non canonici: {bonus_id} ({invalid!r})"
            )
        criteri = bonus.get("criteri")
        if isinstance(criteri, dict) and isinstance(criteri.get("destinatari"), dict):
            valori = criteri["destinatari"].get("valori") or []
            if target and valori and not set(target) & set(valori):
                warnings.append(
                    f"Destinatari criteri {sorted(set(valori))} non coerenti con target "
                    f"{sorted(set(target))}: {bonus_id}"
                )
    return problems, warnings


def check_dates(data: dict) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    warnings: list[str] = []
    ref = reference_date(data)
    for bonus in data.get("bonuses", []):
        bonus_id = bonus.get("id")
        opening_raw = (bonus.get("opening_date") or "").strip()
        deadline_raw = (bonus.get("deadline") or "").strip()
        opening = parse_deadline(opening_raw)
        deadline = parse_deadline(deadline_raw)
        if opening_raw and opening is None:
            problems.append(
                f"Data di apertura non leggibile: {bonus_id} ({opening_raw!r})"
            )
        if opening is not None and opening.year > ref.year + 2:
            problems.append(
                f"Data di apertura troppo lontana: {bonus_id} ({opening}, riferimento {ref})"
            )
        if opening is not None and deadline is not None and deadline < opening:
            problems.append(
                f"Scadenza precedente alla data di apertura: {bonus_id} "
                f"(apertura {opening}, scadenza {deadline})"
            )
        if deadline is not None:
            if deadline.year >= 2090:
                warnings.append(
                    f"Scadenza segnaposto (anno {deadline.year}): {bonus_id} ({deadline_raw!r})"
                )
            elif deadline.year > ref.year + 50:
                problems.append(
                    f"Scadenza irrealistica (> 50 anni nel futuro): {bonus_id} "
                    f"({deadline_raw!r}, riferimento {ref})"
                )
    return problems, warnings


DIRTY_QUOTE_PATTERNS = (
    (re.compile(r"[\x00-\x1f\x7f]"), "caratteri di controllo"),
    (re.compile(r"<[^>]+>|&[a-zA-Z]+;|&#\d+;"), "HTML non risolto"),
    (re.compile(r"[\u200b-\u200f\ufeff]"), "caratteri invisibili"),
    (re.compile(r"\s{2,}"), "spazi multipli"),
)


def check_quote_hygiene(data: dict) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    warnings: list[str] = []
    quote_ids: dict[str, set[str]] = defaultdict(set)
    for bonus in data.get("bonuses", []):
        bonus_id = bonus.get("id")
        criteri = bonus.get("criteri")
        if not isinstance(criteri, dict):
            continue
        pairs = iter_quotes(criteri)
        for key, quote in pairs:
            if quote != quote.strip():
                problems.append(
                    f"Citazione con spazi ai bordi ({key}): {bonus_id} «{quote[:50]}»"
                )
            for pattern, label in DIRTY_QUOTE_PATTERNS:
                if pattern.search(quote):
                    problems.append(
                        f"Citazione con {label} ({key}): {bonus_id} «{quote[:50]}»"
                    )
            if len(quote.strip()) < 15:
                problems.append(
                    f"Citazione troppo breve ({key}, {len(quote.strip())} caratteri): "
                    f"{bonus_id} «{quote.strip()}»"
                )
            if len(quote) > 2000:
                problems.append(
                    f"Citazione troppo lunga ({key}, {len(quote)} caratteri): {bonus_id}"
                )
            quote_ids[quote.strip().lower()].add(str(bonus_id))
    for norm, ids in quote_ids.items():
        if len(ids) > 3:
            problems.append(
                f"Citazione boilerplate ripetuta su {len(ids)} bandi: «{norm[:60]}»"
            )
    return problems, warnings


def check_freshness(data: dict) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    warnings: list[str] = []
    ref = reference_date(data)
    missing_detail_text = 0
    max_age_days = 60
    for bonus in data.get("bonuses", []):
        bonus_id = bonus.get("id")
        stamp = (bonus.get("detail_fetched_at") or "").strip()
        if not stamp:
            problems.append(f"Scheda senza detail_fetched_at: {bonus_id}")
            continue
        try:
            fetched = datetime.datetime.fromisoformat(
                stamp.replace("Z", "+00:00")
            ).date()
        except ValueError:
            problems.append(
                f"detail_fetched_at non leggibile: {bonus_id} ({stamp!r})"
            )
            continue
        if fetched > ref + datetime.timedelta(days=1):
            problems.append(
                f"detail_fetched_at nel futuro: {bonus_id} ({stamp}, riferimento {ref})"
            )
        elif (ref - fetched).days > max_age_days:
            problems.append(
                f"Scheda non aggiornata da {(ref - fetched).days} giorni "
                f"(> {max_age_days}): {bonus_id} ({stamp})"
            )
        detail_text = bonus.get("detail_text")
        if not (isinstance(detail_text, str) and detail_text.strip()):
            missing_detail_text += 1
    if missing_detail_text:
        warnings.append(
            f"{missing_detail_text} schede arricchite senza detail_text memorizzato "
            "(lo salveranno le prossime run dello scraper)"
        )
    return problems, warnings


def normalize_url(url: str) -> str:
    parts = urlsplit((url or "").strip())
    query = [
        (key, value)
        for key, value in parse_qsl(parts.query, keep_blank_values=True)
        if not TRACKING_PARAM_RE.match(key)
    ]
    path = parts.path.rstrip("/") or "/"
    return urlunsplit(
        (parts.scheme.lower(), parts.netloc.lower(), path, urlencode(query), "")
    )


def check_urls(data: dict) -> tuple[list[str], list[str]]:
    problems: list[str] = []
    warnings: list[str] = []
    by_norm: dict[str, list[dict]] = defaultdict(list)
    for bonus in data.get("bonuses", []):
        bonus_id = bonus.get("id")
        url = (bonus.get("source_url") or "").strip()
        if not url:
            problems.append(f"Scheda senza source_url: {bonus_id}")
            continue
        if AMOUNT_TRACKING_RE.search(url):
            problems.append(f"URL con parametri di tracking: {bonus_id} ({url})")
        by_norm[normalize_url(url)].append(bonus)
    for norm, items in by_norm.items():
        if len(items) < 2:
            continue
        raw_urls = {(item.get("source_url") or "").strip() for item in items}
        if len(raw_urls) < 2:
            continue  # URL identici: già segnalati da check_duplicates
        ids = ", ".join(str(item.get("id")) for item in items)
        warnings.append(
            f"URL duplicati dopo normalizzazione ({len(items)} schede: {ids}): {norm}"
        )
    return problems, warnings


def main() -> int:
    parser = argparse.ArgumentParser(description="Controlli di qualità del catalogo BonusRadar")
    parser.add_argument(
        "--catalog",
        type=Path,
        default=DEFAULT_CATALOG,
        help=f"percorso del catalogo (default: {DEFAULT_CATALOG})",
    )
    parser.add_argument(
        "--no-fetch-detail",
        action="store_true",
        help="non scaricare le pagine di dettaglio (uso offline; le citazioni non verificate diventano problemi)",
    )
    args = parser.parse_args()

    try:
        data = load_catalog(args.catalog)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"::error::catalogo non leggibile: {exc}", file=sys.stderr)
        return 2

    problems: list[str] = []
    warnings: list[str] = []
    problems.extend(check_isee_cited(data))
    problems.extend(
        check_quote_consistency(data, fetch_details=not args.no_fetch_detail)
    )
    problems.extend(check_deadlines(data))
    problems.extend(check_duplicates(data))
    for check in (
        check_amounts,
        check_criteri_plausibility,
        check_targets,
        check_dates,
        check_quote_hygiene,
        check_freshness,
        check_urls,
    ):
        found, notes = check(data)
        problems.extend(found)
        warnings.extend(notes)

    print("=== Controlli di qualità del catalogo ===")
    print(f"Bandi analizzati: {len(data.get('bonuses', []))}")
    print(f"Problemi trovati: {len(problems)}")
    print(f"Avvisi: {len(warnings)}")
    print()
    if warnings:
        for warning in warnings:
            print(f"::warning::{warning}")
        print()
    if problems:
        for problem in problems:
            print(f"::error::{problem}")
        print()
        print(f"✗ {len(problems)} problemi di qualità del catalogo.")
        return 1
    print("✓ Nessun problema di qualità del catalogo.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
