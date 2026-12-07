#!/usr/bin/env python3
"""
BonusRadar Italia — copia durevole dei file di import (Supabase Storage).

I file `incentivi_import.json` e `opendata_import.json` non stanno più in git:
sono un prodotto delle run, non codice, e un commit al giorno aggiungeva un
blob di qualche centinaio di KB a ogni modifica. Il bucket **privato**
`catalog-imports` tiene invece l'ultima copia buona:

  · la pipeline la carica dopo aver rigenerato i file (dallo scraper o dai
    workflow che li producono);
  · un checkout pulito — prima run, runner che non riesce a raggiungere i
    portali, ripristino dopo un archivio — la riscarica invece di partire
    senza import.

Il bucket non ha policy RLS: lo legge e lo scrive solo `service_role`, come le
tabelle di servizio. Un oggetto per file, nome = nome del file.

Solo libreria standard (Python 3.10+), come il resto della pipeline.
Fail-open: senza credenziali o con la rete giù `upload`/`download` restituiscono
False e la pipeline prosegue senza import. La chiave non viene mai stampata.

Uso:
    python3 scripts/import_store.py upload   app/frontend/public/data/opendata_import.json
    python3 scripts/import_store.py download app/frontend/public/data/opendata_import.json
    python3 scripts/import_store.py download --force app/frontend/public/data/incentivi_import.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

# Bucket privato dedicato: nessuna policy, accesso solo con la service role key.
BUCKET = "catalog-imports"
REQUEST_TIMEOUT = 30
# Sopra questa soglia non è un file di import ma qualcos'altro: meglio non
# scaricarlo (e non riempire il disco del runner).
MAX_BYTES = 32 * 1024 * 1024


def credentials() -> tuple[str, str]:
    """URL del progetto Supabase e service role key (stringa vuota se assenti)."""
    url = (
        os.environ.get("SUPABASE_URL")
        or os.environ.get("VITE_SUPABASE_URL")
        or ""
    ).rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or ""
    return url, key


def object_url(name: str) -> str:
    """URL Storage dell'oggetto `name` (solo il nome del file, niente percorsi)."""
    return f"{base_url()}/storage/v1/object/{BUCKET}/{quote(name, safe='')}"


def base_url() -> str:
    return credentials()[0]


def _request(method: str, url: str, data: bytes | None = None):
    """Richiesta autenticata allo Storage; None se le credenziali mancano."""
    _, key = credentials()
    if not base_url() or not key:
        return None
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "User-Agent": "BonusRadarBot/1.0 (+https://github.com/albertomarcenaro-code/BonusRadar)",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
        headers["x-upsert"] = "true"  # sovrascrive la copia precedente
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
        return response.read()


def upload(path: str | Path) -> bool:
    """Carica `path` nel bucket. True se la copia durevole è aggiornata."""
    local = Path(path)
    if not local.exists():
        print(f"  storage: {local.name} assente, niente da caricare")
        return False
    _, key = credentials()
    if not base_url() or not key:
        print("  storage: credenziali Supabase assenti, copia durevole saltata")
        return False
    try:
        _request("PUT", object_url(local.name), local.read_bytes())
    except urllib.error.HTTPError as exc:
        detail = exc.read()[:200].decode("utf-8", "replace")
        print(f"::warning::storage: upload di {local.name} fallito (HTTP {exc.code}) {detail}")
        return False
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        print(f"::warning::storage: upload di {local.name} fallito ({exc})")
        return False
    print(f"  storage: {local.name} caricato nel bucket {BUCKET}")
    return True


def download(path: str | Path, force: bool = False) -> bool:
    """Scarica la copia durevole in `path`. False se non c'è o non è valida.

    Il file esistente non viene toccato: si scrive su un temporaneo, si
    controlla che sia JSON con un elenco di bandi e solo allora si sostituisce.
    """
    target = Path(path)
    if target.exists() and not force:
        return False
    _, key = credentials()
    if not base_url() or not key:
        return False
    try:
        raw = _request("GET", object_url(target.name))
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            print(f"::warning::storage: download di {target.name} fallito (HTTP {exc.code})")
        return False
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        print(f"::warning::storage: download di {target.name} fallito ({exc})")
        return False
    if not raw:
        return False
    if len(raw) > MAX_BYTES:
        print(f"::warning::storage: {target.name} è {len(raw)} byte, oltre il limite: scartato")
        return False
    try:
        payload = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        print(f"::warning::storage: {target.name} non è JSON valido ({exc}): scartato")
        return False
    rows = payload.get("bonuses") if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        print(f"::warning::storage: {target.name} senza elenco bandi: scartato")
        return False

    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix(target.suffix + ".tmp")
    try:
        temp.write_bytes(raw)
        temp.replace(target)
    except OSError as exc:
        print(f"::warning::storage: scrittura di {target.name} fallita ({exc})")
        temp.unlink(missing_ok=True)
        return False
    print(f"  storage: {target.name} ripristinato dal bucket {BUCKET} ({len(rows)} bandi)")
    return True


def restore(paths: list[str | Path]) -> int:
    """Riprende dal bucket i file assenti. Restituisce quanti ne ha ripristinati."""
    return sum(1 for path in paths if download(path))


def backup(paths: list[str | Path]) -> int:
    """Aggiorna la copia durevole dei file indicati. Restituisce quanti caricati."""
    return sum(1 for path in paths if upload(path))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Copia durevole dei file di import su Supabase Storage."
    )
    parser.add_argument("action", choices=("upload", "download"))
    parser.add_argument("paths", nargs="+", help="file locali da caricare o scaricare")
    parser.add_argument(
        "--force",
        action="store_true",
        help="scarica anche se il file locale esiste già",
    )
    args = parser.parse_args(argv)

    if args.action == "upload":
        done = sum(1 for path in args.paths if upload(path))
        print(f"Caricati {done}/{len(args.paths)} file.")
    else:
        done = sum(1 for path in args.paths if download(path, force=args.force))
        print(f"Ripristinati {done}/{len(args.paths)} file.")
    # Fail-open: la copia durevole non deve mai far fallire il job che la chiama.
    return 0


if __name__ == "__main__":
    sys.exit(main())
