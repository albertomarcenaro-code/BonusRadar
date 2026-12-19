#!/usr/bin/env python3
"""Alert se il file di import MIMIT manca, è vuoto o è troppo vecchio.

Il passo 1d dello scraper legge `app/frontend/public/data/incentivi_import.json`
(open data MIMIT — Incentivi Italia). L'host `incentivitalia.gov.it` rifiuta le
connessioni da reti non italiane: da GitHub Actions il download diretto va in
timeout. Il workflow ripristina l'ultima copia buona dal bucket
`catalog-imports`, ma se la copia invecchia il catalogo resta fermo su dati
vecchi senza che nessuno lo veda.

Questo controllo fallisce (step rosso in Actions) quando il file manca, non è
leggibile o supera `MAX_AGE_DAYS` giorni. Il commit del catalogo avviene lo
stesso, perché lo step ha `if: !cancelled()`.

Uso:
    python3 scripts/check_import_freshness.py
    MAX_MIMIT_AGE_DAYS=30 python3 scripts/check_import_freshness.py
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

IMPORT_PATH = (
    Path(__file__).resolve().parent.parent
    / "app/frontend/public/data/incentivi_import.json"
)
# Una run a settimana: con 9 giorni una sola run senza refresh è tollerata,
# la seconda (file di 14 giorni) fa scattare l'alert.
MAX_AGE_DAYS = int(os.environ.get("MAX_MIMIT_AGE_DAYS", "9"))


def main() -> int:
    if not IMPORT_PATH.exists():
        print(
            f"::error::fonte MIMIT assente: {IMPORT_PATH.name} non trovato "
            "(download fallito e nessuna copia nel bucket catalog-imports)"
        )
        return 1
    try:
        payload = json.loads(IMPORT_PATH.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        print(f"::error::fonte MIMIT illeggibile: {IMPORT_PATH.name} ({exc})")
        return 1
    rows = payload.get("bonuses") if isinstance(payload, dict) else None
    if not isinstance(rows, list) or not rows:
        print(f"::error::fonte MIMIT vuota: {IMPORT_PATH.name} senza bandi")
        return 1
    stamp = payload.get("generated_at") or ""
    try:
        generated = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    except ValueError:
        print(f"::error::fonte MIMIT senza data valida: generated_at={stamp!r}")
        return 1
    if generated.tzinfo is None:
        generated = generated.replace(tzinfo=timezone.utc)
    age_days = (datetime.now(timezone.utc) - generated).days
    print(
        f"fonte MIMIT: {len(rows)} bandi · generata il {stamp} "
        f"({age_days} giorni fa)"
    )
    if age_days > MAX_AGE_DAYS:
        print(
            f"::error::fonte MIMIT ferma da {age_days} giorni "
            f"(limite {MAX_AGE_DAYS}): il download aggiornato non riesce da "
            "GitHub Actions. Aggiorna incentivi_import.json da una rete "
            "italiana e caricalo nel bucket catalog-imports."
        )
        return 1
    print("fonte MIMIT aggiornata: ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
