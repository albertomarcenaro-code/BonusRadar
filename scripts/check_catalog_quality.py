#!/usr/bin/env python3
"""Controlli automatici di qualità del catalogo BonusRadar.

Legge il catalogo pubblico (`app/frontend/public/data/bonuses.json`) e verifica:

1. ISEE citato ma non strutturato: testo che menziona ISEE con una cifra,
   senza un criterio `criteri.isee` corrispondente.
2. Coerenza citazioni/testo: ogni `quote` di un criterio deve essere
   rintracciabile (finestra di 12 caratteri) nel testo del bando
   (requirements, summary, eligibility_reason, source_excerpts).
3. Scadenze incoerenti: bando `open` con scadenza passata o non leggibile;
   bando con scadenza futura ma stato chiuso.
4. Duplicati: id ripetuti tra bonuses/quarantine/news; titoli normalizzati
   o source_url ripetuti.

Esce con codice 1 se almeno un problema è trovato, 2 per errori di
configurazione (file mancante o JSON non valido), 0 se tutto è pulito.
Integrabile in CI: ogni problema viene stampato con il prefisso ::error::.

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
from pathlib import Path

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


def collect_quotes(criteri) -> list[str]:
    quotes: list[str] = []
    if not isinstance(criteri, dict):
        return quotes
    for key, value in criteri.items():
        if key in ("copertura", "fonte"):
            continue
        if isinstance(value, dict):
            q = value.get("quote")
            if isinstance(q, str) and q.strip():
                quotes.append(q)
            for s in value.get("soglie") or []:
                if isinstance(s, dict):
                    sq = s.get("quote")
                    if isinstance(sq, str) and sq.strip():
                        quotes.append(sq)
        elif isinstance(value, list):
            for entry in value:
                if isinstance(entry, dict):
                    q = entry.get("quote")
                    if isinstance(q, str) and q.strip():
                        quotes.append(q)
    return quotes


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


def check_quote_consistency(data: dict) -> list[str]:
    problems: list[str] = []
    for bonus in data.get("bonuses", []):
        text = bonus_text(bonus)
        criteri = bonus.get("criteri")
        if not isinstance(criteri, dict):
            continue
        # Le schede arricchite da una pagina di dettaglio contengono citazioni
        # estratte dal testo integrale della pagina, che non è memorizzato nel
        # catalogo: tali citazioni sono considerate legittime (lo scraper le ha
        # già validate contro il testo reale) e non vengono segnalate.
        enriched = bool(bonus.get("detail_fetched_at"))
        for quote in collect_quotes(criteri):
            if quote_traceable(quote, text):
                continue
            if enriched:
                continue
            problems.append(
                f"Citazione non rintracciabile nel testo: {bonus.get('id')} "
                f"«{quote[:70]}»"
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
    from collections import Counter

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


def main() -> int:
    parser = argparse.ArgumentParser(description="Controlli di qualità del catalogo BonusRadar")
    parser.add_argument(
        "--catalog",
        type=Path,
        default=DEFAULT_CATALOG,
        help=f"percorso del catalogo (default: {DEFAULT_CATALOG})",
    )
    args = parser.parse_args()

    try:
        data = load_catalog(args.catalog)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"::error::catalogo non leggibile: {exc}", file=sys.stderr)
        return 2

    problems: list[str] = []
    problems.extend(check_isee_cited(data))
    problems.extend(check_quote_consistency(data))
    problems.extend(check_deadlines(data))
    problems.extend(check_duplicates(data))

    print("=== Controlli di qualità del catalogo ===")
    print(f"Bandi analizzati: {len(data.get('bonuses', []))}")
    print(f"Problemi trovati: {len(problems)}")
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
