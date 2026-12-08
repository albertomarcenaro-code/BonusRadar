#!/usr/bin/env python3
"""Verifica locale riproducibile della pipeline del catalogo BonusRadar.

Il seme è fisso e vive nel repository: il catalogo pubblico
(`app/frontend/public/data/bonuses.json`) più i due file di import. Lo scraper
gira con `--offline`, quindi non contatta i portali, non rigenera i file di
import e non parla con Supabase: gli unici input sono quei tre file.

    python3 scripts/verify_pipeline.py                 # crea data/verify e controlla
    python3 scripts/verify_pipeline.py --work /tmp/v   # cartella di lavoro diversa
    python3 scripts/verify_pipeline.py --incentivi ... --opendata ...

I conteggi attesi di gate, import (1d/1e) e deduplica (1f) sono legati
all'impronta dei tre file di input: se il seme o gli import cambiano, i numeri
cambiano di conseguenza e questo script lo dice invece di fingere che tornino.
I due file di import non stanno in git: si scaricano dal bucket con
`python3 scripts/import_store.py download app/frontend/public/data/incentivi_import.json`
e lo stesso per `opendata_import.json`. Lo script non li rigenera: senza di loro
la verifica si ferma invece di misurare numeri diversi dai conteggi attesi.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_DIR = ROOT / "app/frontend/public/data"
SEED_CATALOG = PUBLIC_DIR / "bonuses.json"
SCRAPER = ROOT / "scripts/scraper.py"
DEFAULT_WORK = ROOT / "data/verify"

INCENTIVI_NAME = "incentivi_import.json"
OPENDATA_NAME = "opendata_import.json"

# Conteggi attesi, per impronta degli input (vedi `fingerprint()` sotto).
#
# Baseline 92d5c239d4159531 (8 dicembre 2026): catalogo pubblico da 82 schede,
# incentivi_import.json da 571 bandi (e2a8336d…), opendata_import.json da 123
# bandi (88 KB). Il passo 1f resta a 0 accorpamenti: è il suo comportamento
# atteso quando le schede importate hanno già identità forte.
EXPECTED: dict[str, dict[str, tuple[int, ...]]] = {
    "92d5c239d4159531": {
        "gate": (73, 41, 32, 82, 0, 0),
        "import_1d": (545, 26),
        "import_1e": (122, 1),
        "deduplica_1f": (0, 740),
    },
    "fda9f7f3b9645690": {
        "gate": (190, 159, 31, 59, 0, 0),
        "import_1d": (544, 27),
        "import_1e": (0, 123),
        "deduplica_1f": (0, 734),
    },
}

PATTERNS = {
    "gate": re.compile(
        r"Gate qualità: (\d+) bandi in catalogo \((\d+) aperti, (\d+) senza scadenza\)"
        r" · (\d+) in quarantena · (\d+) notizie · (\d+) scaduti"
    ),
    "import_1d": re.compile(
        r"Import Incentivi Italia \(incentivi_import\.json\): (\d+) nuove · (\d+) aggiornate"
    ),
    "import_1e": re.compile(
        r"Import open data \(opendata_import\.json\): (\d+) nuove · (\d+) aggiornate"
    ),
    "deduplica_1f": re.compile(
        r"Deduplica dopo gli import: (\d+) doppioni accorpati \((\d+) bandi in catalogo\)"
    ),
}

LABELS = {
    "gate": "gate (bandi, aperti, senza scadenza, quarantena, notizie, scaduti)",
    "import_1d": "import 1d (nuove, aggiornate)",
    "import_1e": "import 1e (nuove, aggiornate)",
    "deduplica_1f": "deduplica 1f (accorpati, bandi finali)",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fingerprint(digests: list[tuple[str, str]]) -> str:
    """Impronta stabile degli input, indipendente dal percorso."""
    parts = [f"{name}:{digest}" for name, digest in digests]
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()[:16]


def run_scraper(work: Path) -> str:
    # `--offline` azzera da sé le credenziali Supabase e salta ripristino dal
    # bucket, refresh dei portali e backup: non serve manipolare l'ambiente.
    result = subprocess.run(
        [
            sys.executable,
            "-u",
            str(SCRAPER),
            "--json",
            str(work / "bonuses.json"),
            "--status",
            str(work / "scraper_status.json"),
            "--no-archive",
            "--offline",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    output = result.stdout + result.stderr
    if result.returncode != 0:
        print(output)
        sys.exit(f"scraper uscito con codice {result.returncode}")
    return output


def measure(output: str) -> dict[str, tuple[int, ...]]:
    found: dict[str, tuple[int, ...]] = {}
    for name, pattern in PATTERNS.items():
        match = pattern.search(output)
        found[name] = tuple(int(g) for g in match.groups()) if match else ()
    return found


def main() -> int:
    ap = argparse.ArgumentParser(description="Verifica locale riproducibile della pipeline")
    ap.add_argument("--work", default=str(DEFAULT_WORK), help=f"cartella di lavoro (default: {DEFAULT_WORK})")
    ap.add_argument("--incentivi", default="", help=f"file di import MIMIT (default: {PUBLIC_DIR / INCENTIVI_NAME})")
    ap.add_argument("--opendata", default="", help=f"file di import open data (default: {PUBLIC_DIR / OPENDATA_NAME})")
    args = ap.parse_args()

    # Gli input si validano prima di toccare la cartella di lavoro: una verifica
    # che si ferma non deve lasciare dietro un seme a metà.
    if not SEED_CATALOG.exists():
        sys.exit(f"manca il catalogo pubblico {SEED_CATALOG.relative_to(ROOT)}")
    incentivi = Path(args.incentivi) if args.incentivi else PUBLIC_DIR / INCENTIVI_NAME
    if not incentivi.exists():
        sys.exit(
            f"manca {incentivi}: senza il file di import MIMIT il passo 1d non gira "
            f"e i conteggi attesi non valgono.\n"
            f"Scaricalo con: python3 scripts/import_store.py download {incentivi}\n"
            f"Oppure passa un altro file con --incentivi <percorso>."
        )
    opendata = Path(args.opendata) if args.opendata else PUBLIC_DIR / OPENDATA_NAME
    if not opendata.exists():
        sys.exit(
            f"manca {opendata}: senza il file open data il passo 1e non gira "
            f"e i conteggi attesi non valgono.\n"
            f"Scaricalo con: python3 scripts/import_store.py download {opendata}\n"
            f"Oppure passa un altro file con --opendata <percorso>."
        )

    work = Path(args.work)
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True, exist_ok=True)
    for source, name in (
        (SEED_CATALOG, SEED_CATALOG.name),
        (incentivi, INCENTIVI_NAME),
        (opendata, OPENDATA_NAME),
    ):
        shutil.copy2(source, work / name)
    inputs = [work / SEED_CATALOG.name, work / INCENTIVI_NAME, work / OPENDATA_NAME]

    print(f"→ Seme: {SEED_CATALOG.relative_to(ROOT)} ({len(json.loads((work / 'bonuses.json').read_text())['bonuses'])} schede)")
    print(f"→ Cartella di lavoro: {work.relative_to(ROOT)}")
    print()

    # L'impronta va presa prima della run: lo scraper riscrive il catalogo
    # dentro la cartella di lavoro, quindi un digest calcolato dopo sarebbe
    # quello dell'output.
    digests = [(path.name, sha256(path)) for path in inputs]
    fp = fingerprint(digests)

    output = run_scraper(work)
    print(output)

    measured = measure(output)
    expected = EXPECTED.get(fp)

    print("\n=== Conteggi della verifica ===")
    print(f"impronta inputs: {fp}")
    for name, digest in digests:
        print(f"  {name}: {digest[:16]}…")
    mismatches: list[str] = []
    for name, label in LABELS.items():
        got = measured[name]
        got_text = " · ".join(str(v) for v in got) or "n/d"
        if expected is None:
            print(f"  {label}: {got_text}")
            continue
        want = expected[name]
        want_text = " · ".join(str(v) for v in want)
        ok = got == want
        print(f"  {'✓' if ok else '✗'} {label}: {got_text} (attesi: {want_text})")
        if not ok:
            mismatches.append(name)

    if expected is None:
        print(
            "\nNessun conteggio atteso registrato per questi input: la pipeline gira,\n"
            "ma i numeri qui sopra non sono ancora una baseline. Per fissarli aggiungi\n"
            "in scripts/verify_pipeline.py:\n"
            f'EXPECTED["{fp}"] = {{'
            + ", ".join(f'"{k}": {measured[k]}' for k in LABELS)
            + "}"
        )
        return 2

    if mismatches:
        print(f"\n✗ Verifica fallita: {len(mismatches)} conteggi diversi dagli attesi.")
        return 1
    print("\n✓ Verifica superata: gate, import e deduplica tornano sui conteggi attesi.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
