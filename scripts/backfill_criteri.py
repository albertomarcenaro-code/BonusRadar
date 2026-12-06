#!/usr/bin/env python3
"""Ricalcola i criteri strutturati del catalogo JSON, senza toccare Supabase.

Uso:
    python3 scripts/backfill_criteri.py --offline --dry-run
    python3 scripts/backfill_criteri.py            # legge le pagine dei bandi

Scrive solo i campi additivi `criteri` e `criteri_status` (e, se il bando
dichiara i destinatari in una frase di eligibilità, corregge `target`). Nessuna
scrittura su database: le colonne di `bonuses` restano quelle attuali.

`--offline` lavora sui soli campi già nel catalogo (requisiti, titolo,
sommario): serve a misurare quanto è estrattibile senza rileggere le fonti.
Senza `--offline` legge la pagina di ogni bando con lo stesso fetcher dello
scraper e scarta i criteri la cui citazione non è contenuta nel testo.
"""
from __future__ import annotations

import argparse
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import scraper  # noqa: E402

DEFAULT_JSON = Path(__file__).resolve().parent.parent / "app/frontend/public/data/bonuses.json"


def _decisivi(criteri: dict | None) -> int:
    return ((criteri or {}).get("copertura") or {}).get("decisivi", 0)


def _target_change(bonus: dict, criteri: dict | None) -> str:
    destinatari = (criteri or {}).get("destinatari") or {}
    valori = list(destinatari.get("valori") or [])
    if valori and valori != list(bonus.get("target") or []):
        return ", ".join(valori)
    return ""


CRITERI_KEYS = ("destinatari", "territorio", "isee", "nucleo", "lavoro", "disabilita")


def _items(criteri: dict | None) -> list[tuple[str, dict]]:
    """Coppie (chiave, criterio) di una scheda, età compresa."""
    out: list[tuple[str, dict]] = []
    for key, value in (criteri or {}).items():
        if key in ("copertura", "fonte", "altri"):
            continue
        for item in value if isinstance(value, list) else [value]:
            if isinstance(item, dict) and item.get("quote"):
                out.append((key, item))
    return out


def _drop_repeated(
    all_criteri: list[dict | None], min_bandi: int = 3
) -> tuple[list[dict | None], int]:
    """Toglie le citazioni identiche ripetute su più schede.

    "Residenza nel Comune di Milano" compare uguale in ogni avviso della stessa
    pagina-elenco: è testo del sito, non il requisito del singolo bando. Una
    frase che prova lo stesso criterio su tre bandi diversi non prova nulla.
    """
    counts: dict[str, int] = {}
    for criteri in all_criteri:
        for _, item in _items(criteri):
            quote = " ".join(str(item["quote"]).lower().split())
            counts[quote] = counts.get(quote, 0) + 1
    repeated = {q for q, n in counts.items() if n >= min_bandi}
    if not repeated:
        return all_criteri, 0

    cleaned: list[dict | None] = []
    dropped = 0
    for criteri in all_criteri:
        if not criteri:
            cleaned.append(criteri)
            continue
        kept = dict(criteri)
        for key, item in _items(criteri):
            if " ".join(str(item["quote"]).lower().split()) not in repeated:
                continue
            dropped += 1
            if key == "eta":
                eta = [e for e in kept.get("eta") or [] if e is not item]
                if eta:
                    kept["eta"] = eta
                else:
                    kept.pop("eta", None)
            else:
                kept.pop(key, None)
        decisivi = sum(1 for k in CRITERI_KEYS if k in kept) + len(kept.get("eta") or [])
        if decisivi == 0:
            cleaned.append(None)
            continue
        kept["copertura"] = {"decisivi": decisivi, "morbidi": 0, "citazioni": decisivi}
        cleaned.append(kept)
    return cleaned, dropped


def build(bonus: dict, *, fetch: bool) -> tuple[dict | None, str]:
    """(criteri, errore) di una scheda.

    Se la pagina non si legge, o dice meno dei campi già in catalogo, vince il
    risultato più ricco: il backfill non deve mai togliere criteri che c'erano.
    """
    requirements = list(bonus.get("requirements") or [])
    text = " ".join(
        [
            str(bonus.get("title") or ""),
            str(bonus.get("summary") or ""),
            *[str(r) for r in requirements],
        ]
    )
    offline = scraper.extract_criteri(text, requirements)
    if not fetch:
        return offline, ""

    url = str(bonus.get("source_url") or "")
    try:
        html = scraper.fetch(url)
    except Exception as exc:  # rete, 404, timeout: la scheda resta com'è
        return offline, f"{type(exc).__name__}: {str(exc)[:70]}"
    page = scraper.main_content(html)
    fields = scraper.extract_detail_fields(html)
    detail_requirements = list(
        dict.fromkeys(requirements + list(fields.get("requirements") or []))
    )
    fetched = scraper.extract_criteri(
        f"{bonus.get('title', '')} {page[:12000]} {' '.join(detail_requirements)}",
        detail_requirements,
    )
    criteri = fetched if _decisivi(fetched) >= _decisivi(offline) else offline
    return criteri, ""


def main() -> int:
    ap = argparse.ArgumentParser(description="Backfill criteri strutturati (solo JSON)")
    ap.add_argument("--json", default=str(DEFAULT_JSON), help="catalogo da aggiornare")
    ap.add_argument("--offline", action="store_true", help="non rileggere le pagine")
    ap.add_argument("--dry-run", action="store_true", help="misura senza scrivere")
    ap.add_argument("--quarantine", action="store_true", help="includi la quarantena")
    ap.add_argument("--limit", type=int, default=0, help="massimo schede (0 = tutte)")
    ap.add_argument("--workers", type=int, default=4, help="letture in parallelo")
    args = ap.parse_args()

    path = Path(args.json)
    data = json.loads(path.read_text(encoding="utf-8"))
    rows: list[dict] = list(data.get("bonuses") or [])
    if args.quarantine:
        rows += list(data.get("quarantine") or [])
    if args.limit:
        rows = rows[: args.limit]

    def work(bonus: dict) -> tuple[dict, dict | None, str]:
        criteri, error = build(bonus, fetch=not args.offline)
        return bonus, criteri, error

    results = []
    if args.offline:
        results = [work(b) for b in rows]
    else:
        with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
            results = list(pool.map(work, rows))

    criteri_list, repeated = _drop_repeated([criteri for _, criteri, _ in results])

    by_status: dict[str, int] = {}
    decisivi = 0
    fetched_errors = 0
    target_changes: list[tuple[str, str, str]] = []
    for (bonus, _, error), criteri in zip(results, criteri_list):
        if error:
            fetched_errors += 1
        if criteri:
            decisivi += criteri["copertura"]["decisivi"]
        status = scraper.criteri_status(criteri)
        by_status[status] = by_status.get(status, 0) + 1
        target = _target_change(bonus, criteri)
        if not args.dry_run:
            bonus["criteri"] = criteri
            bonus["criteri_status"] = status
            if target:
                target_changes.append(
                    (str(bonus.get("title") or ""), ", ".join(bonus.get("target") or []), target)
                )
                bonus["target"] = [t.strip() for t in target.split(",") if t.strip()]

    with_criteri = sum(1 for c in criteri_list if c)
    print(f"schede: {len(results)} · con criteri: {with_criteri} · decisivi totali: {decisivi}")
    print("per stato: " + ", ".join(f"{k}={v}" for k, v in sorted(by_status.items())))
    if repeated:
        print(f"citazioni ripetute su più schede scartate: {repeated}")
    if not args.offline:
        print(f"letture non riuscite: {fetched_errors}")
    if target_changes:
        print(f"target corretti dalla citazione: {len(target_changes)}")
        for title, before, after in target_changes[:8]:
            print(f"  · {title[:60]}: [{before}] → [{after}]")
    if args.dry_run:
        print("dry-run: nessun file scritto")
        return 0
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"✓ scritto {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
