#!/usr/bin/env python3
"""
BonusRadar Italia — controllo diagnostico delle fonti (`catalog_sources`).

Legge le fonti dal registro centrale su Supabase, verifica che rispondano e
scrive l'esito nella tabella: `status` ('ok' | 'slow' | 'down'), `last_checked`,
`last_http`, `last_latency_ms` e `status_detail`. Il campo `note` (le note
manuali dell'admin) non viene mai toccato.

Lo scraper visita solo le fonti con `status = 'ok'`: una fonte che qui risulta
`down` viene saltata nella run successiva, senza fermare le altre.

Classificazione di una fonte:

  ok    risposta HTTP 2xx/3xx e latenza sotto la soglia (default 3000 ms)
  slow  risposta valida ma latenza sopra la soglia
  down  errore di rete, timeout o status HTTP >= 400

Il controllo usa una richiesta HEAD e, se il server non la supporta (405, 403,
400, 501) o la rifiuta, riprova con GET limitata ai primi byte: molti CDN
rispondono 403 a HEAD ma servono la pagina a GET.

Un contenuto che è un file (PDF, ZIP, immagine…) non viene mai decodificato
come pagina: la fonte risulta `down` con il tipo ricevuto, perché lo scraper
non saprebbe leggerla. Anche `status_detail` viene ripulito da NUL, controlli
C0 e surrogati isolati prima del PATCH: una sola stringa così farebbe
rispondere a PostgREST 22P05 facendo perdere l'intera riga.

Uso:
    python3 scripts/check_sources.py --dry-run     # legge e stampa, non scrive
    python3 scripts/check_sources.py               # controlla e aggiorna Supabase
    python3 scripts/check_sources.py --limit 5     # solo le prime 5 fonti
    python3 scripts/check_sources.py --only inps --only comune-genova
    python3 scripts/check_sources.py --url https://www.inps.it/  # prova libera

Variabili d'ambiente:
    SUPABASE_URL (o VITE_SUPABASE_URL)     https://<ref>.supabase.co
    SUPABASE_SERVICE_ROLE_KEY              scrittura su catalog_sources

Solo libreria standard (Python 3.10+).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

# User-Agent identici a quelli dello scraper: la diagnostica deve vedere la
# stessa risposta che vedrà la scansione (alcuni portali filtrano per UA).
sys.path.insert(0, str(Path(__file__).resolve().parent))
from scraper import (  # noqa: E402
    BROWSER_UA,
    USER_AGENT,
    binary_body,
    clean_db_text,
    clean_db_value,
)

DEFAULT_TIMEOUT = 10
DEFAULT_SLOW_MS = 3000
DEFAULT_WORKERS = 6
# Codici con cui un server dice "HEAD non ti serve": si riprova con GET.
HEAD_FALLBACK_CODES = {400, 403, 405, 406, 501}
TABLE = "catalog_sources"


# ---------------------------------------------------------------
# Supabase (PostgREST)
# ---------------------------------------------------------------


def project_origin(value: str) -> str:
    """Sola origine del progetto: un URL con `/rest/v1` spezzerebbe i percorsi."""
    origin = (value or "").strip().rstrip("/")
    for suffix in ("/rest/v1",):
        if origin.endswith(suffix):
            origin = origin[: -len(suffix)]
    return origin


def config() -> tuple[str, str]:
    url = project_origin(
        os.environ.get("SUPABASE_URL") or os.environ.get("VITE_SUPABASE_URL") or ""
    )
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or ""
    return url, key


def rest(
    url: str,
    key: str,
    path: str,
    method: str = "GET",
    payload: dict | None = None,
    timeout: int = 20,
) -> tuple[int, str]:
    if payload is not None:
        # Unico punto di scrittura: NUL, controlli C0 e surrogati isolati
        # fanno rifiutare l'intero corpo da Postgres (22P05), quindi spariscono
        # qui una volta per tutte.
        payload = clean_db_value(payload)
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
    }
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}", headers=headers, data=data, method=method
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:200]
        return exc.code, body


def load_sources(url: str, key: str, only: list[str], all_sources: bool) -> list[dict]:
    fields = "slug,name,url,list_url,status,last_checked,enabled"
    path = f"{TABLE}?select={fields}&order=priority.asc"
    if not all_sources:
        path += "&enabled=is.true"
    if only:
        path += "&slug=in.(" + ",".join(only) + ")"
    code, body = rest(url, key, path, timeout=30)
    if code != 200:
        raise RuntimeError(f"lettura {TABLE} fallita: HTTP {code} {body}")
    rows = json.loads(body or "[]")
    return [row for row in rows if isinstance(row, dict) and row.get("slug")]


def save_status(url: str, key: str, slug: str, result: dict, checked_at: str) -> tuple[bool, str]:
    payload = {
        "status": result["status"],
        "last_checked": checked_at,
        "last_http": result["http"],
        "last_latency_ms": result["latency_ms"],
        # Il dettaglio è testo libero costruito dagli errori di rete: prima di
        # finire nel database va ripulito, o il PATCH della riga fallisce.
        "status_detail": clean_db_text(result["detail"] or "").strip()[:200],
    }
    code, body = rest(
        url, key, f"{TABLE}?slug=eq.{urllib.parse.quote(slug)}", "PATCH", payload
    )
    if code in (200, 204):
        return True, ""
    return False, f"HTTP {code} {body}"


# ---------------------------------------------------------------
# Controllo di una singola fonte
# ---------------------------------------------------------------


def _request(
    target: str, method: str, timeout: int, user_agent: str
) -> tuple[int, float, str | None]:
    """Esegue HEAD o GET (pochi byte): (status, latenza_ms, tipo binario).

    Il terzo valore è il Content-Type quando la risposta è un file (PDF, ZIP,
    immagine…): un elenco servito come PDF non è una pagina leggibile, e il suo
    corpo non va mai decodificato come testo.
    """
    headers = {
        "User-Agent": user_agent,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "it-IT,it;q=0.9",
    }
    if method == "GET":
        # Non serve il corpo: si chiedono solo i primi byte.
        headers["Range"] = "bytes=0-2047"
    req = urllib.request.Request(target, headers=headers, method=method)
    started = time.monotonic()
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        content_type = (resp.headers.get_content_type() or "").lower()
        body = resp.read(2048) if method == "GET" else b""
        code = resp.status
    binary = content_type if binary_body(body, content_type) else None
    return code, int((time.monotonic() - started) * 1000), binary


def _try(
    target: str, method: str, timeout: int, user_agent: str
) -> tuple[int | None, int | None, str | None, str | None]:
    """(status, latenza_ms, errore, tipo binario) di un tentativo: non solleva mai."""
    try:
        code, latency, binary = _request(target, method, timeout, user_agent)
        return code, latency, None, binary
    except urllib.error.HTTPError as exc:
        return exc.code, None, None, None
    except Exception as exc:  # timeout, DNS, TLS, connessione chiusa
        return None, None, _short_error(exc, timeout), None


def check_url(target: str, timeout: int, slow_ms: int) -> dict:
    """Classifica una URL: {'status', 'http', 'latency_ms', 'detail'}.

    Stessa strategia dello scraper: prima con lo User-Agent bot, poi con quello
    da browser (molti portali filtrano i bot e rispondono 403/406), infine GET
    limitata ai primi byte se il server non supporta HEAD. Non solleva mai:
    ogni problema diventa `status = 'down'` con il motivo.
    """
    attempts: list[str] = []

    for label, agent in (("HEAD UA bot", USER_AGENT), ("HEAD UA browser", BROWSER_UA)):
        code, latency, error, binary = _try(target, "HEAD", timeout, agent)
        if error:
            attempts.append(f"{label}: {error}")
            continue
        if code is not None and code < 400:
            if binary:
                return _binary_verdict(code, latency, binary, label)
            return _verdict(code, latency, slow_ms, f"{label} {code} in {latency} ms")
        attempts.append(f"{label} HTTP {code}")
        if code not in HEAD_FALLBACK_CODES:
            # Errore "vero" (404, 500…): il browser non cambierebbe la risposta.
            return _verdict(code or 0, latency, slow_ms, f"{label} HTTP {code}")

    # Fallback GET: alcuni portali rifiutano HEAD ma servono la pagina.
    code, latency, error, binary = _try(target, "GET", timeout, BROWSER_UA)
    note = f" ({'; '.join(attempts)})" if attempts else ""
    if error:
        return {
            "status": "down",
            "http": None,
            "latency_ms": None,
            "detail": f"GET UA browser: {error}{note}"[:200],
        }
    if binary and code is not None and code < 400:
        return _binary_verdict(code, latency, binary, f"GET UA browser{note}")
    return _verdict(code or 0, latency, slow_ms, f"GET UA browser {code} in {latency} ms{note}")


def _verdict(code: int, latency: int | None, slow_ms: int, detail: str) -> dict:
    if code >= 400:
        status = "down"
    elif latency is not None and latency >= slow_ms:
        status = "slow"
    else:
        status = "ok"
    return {"status": status, "http": code, "latency_ms": latency, "detail": detail}


def _binary_verdict(code: int, latency: int | None, content_type: str, label: str) -> dict:
    """Una risposta che è un file (PDF…) non è una pagina della fonte.

    Lo scraper la scarterebbe comunque (`fetch` rifiuta i binari): segnarla
    `down` la tiene fuori dalla scansione invece di farla sembrare utilizzabile.
    """
    return {
        "status": "down",
        "http": code,
        "latency_ms": latency,
        "detail": f"{label}: HTTP {code}, risposta non testuale ({content_type or 'tipo sconosciuto'})",
    }


def _short_error(exc: Exception, timeout: int) -> str:
    text = str(getattr(exc, "reason", exc)) or exc.__class__.__name__
    if isinstance(exc, TimeoutError) or "timed out" in text.lower():
        return f"timeout dopo {timeout}s"
    return f"errore di rete: {text}"[:120]


# ---------------------------------------------------------------
# Programma principale
# ---------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Controllo diagnostico delle fonti BonusRadar")
    ap.add_argument("--dry-run", action="store_true", help="non scrive su Supabase")
    ap.add_argument("--limit", type=int, default=0, help="controlla solo le prime N fonti")
    ap.add_argument("--only", action="append", default=[], metavar="SLUG", help="controlla solo questo slug (ripetibile)")
    ap.add_argument("--all-sources", action="store_true", help="include anche le fonti disattivate")
    ap.add_argument("--url", action="append", default=[], metavar="URL", help="prova una URL libera, senza Supabase (ripetibile)")
    ap.add_argument("--slow-ms", type=int, default=DEFAULT_SLOW_MS, help=f"soglia 'slow' in ms (default {DEFAULT_SLOW_MS})")
    ap.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help=f"timeout per richiesta in secondi (default {DEFAULT_TIMEOUT})")
    ap.add_argument("--workers", type=int, default=DEFAULT_WORKERS, help=f"controlli in parallelo (default {DEFAULT_WORKERS})")
    args = ap.parse_args(argv)

    checked_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    started = time.monotonic()

    # Modalità libera: solo URL passate a mano, nessun database.
    if args.url:
        rows = [{"slug": f"url-{i}", "name": u, "list_url": u} for i, u in enumerate(args.url, 1)]
        url = key = ""
    else:
        url, key = config()
        if not url or not key:
            print(
                "::error::SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY sono richiesti per "
                "leggere e aggiornare catalog_sources (vedi i secrets del repository).",
                file=sys.stderr,
            )
            return 1
        try:
            rows = load_sources(url, key, args.only, args.all_sources)
        except Exception as exc:
            print(f"::error::Impossibile leggere {TABLE}: {exc}", file=sys.stderr)
            return 1

    if args.limit > 0:
        rows = rows[: args.limit]
    if not rows:
        print(f"Nessuna fonte da controllare in {TABLE}.")
        return 0

    print(
        f"BonusRadar — controllo di {len(rows)} fonti "
        f"(timeout {args.timeout}s, soglia slow {args.slow_ms} ms)"
        + (" [dry-run: nessuna scrittura]" if args.dry_run else "")
        + "\n"
    )

    targets = [
        (row, (row.get("list_url") or row.get("url") or "").strip()) for row in rows
    ]
    targets = [(row, target) for row, target in targets if target]
    results: dict[str, dict] = {}

    def run(item: tuple[dict, str]) -> tuple[str, dict]:
        row, target = item
        return row["slug"], check_url(target, args.timeout, args.slow_ms)

    # Un sito lento o irraggiungibile non deve bloccare gli altri: ogni
    # controllo è isolato e restituisce comunque un esito.
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(run, item) for item in targets]
        for future in as_completed(futures):
            try:
                slug, result = future.result()
            except Exception as exc:  # difensivo: non deve fermare il giro
                print(f"⚠︎ controllo fallito: {exc}", file=sys.stderr)
                continue
            results[slug] = result
            print(
                f"{result['status']:5} {result['detail']:<48} "
                f"{(row_name(rows, slug))[:34]}",
                flush=True,
            )

    counts = {"ok": 0, "slow": 0, "down": 0}
    for result in results.values():
        counts[result["status"]] = counts.get(result["status"], 0) + 1

    written = failed = 0
    if not args.dry_run and not args.url:
        for row, target in targets:
            result = results.get(row["slug"])
            if result is None:
                continue
            done, error = save_status(url, key, row["slug"], result, checked_at)
            if done:
                written += 1
            else:
                failed += 1
                print(f"⚠︎ {row['slug']}: stato non aggiornato ({error})", file=sys.stderr)

    print(
        f"\n→ Esito: {counts['ok']} ok · {counts['slow']} slow · {counts['down']} down"
        + (f" · {written} righe aggiornate" if written or failed else "")
        + (f" · {failed} errori di scrittura" if failed else "")
        + f" · {int(time.monotonic() - started)}s"
    )
    if args.dry_run:
        print("  (dry-run: catalog_sources non modificata)")
    elif not args.url and written == 0 and failed > 0:
        print(
            "::error::Nessuna fonte aggiornata su Supabase: controlla chiave e policy.",
            file=sys.stderr,
        )
        return 1
    return 0


def row_name(rows: list[dict], slug: str) -> str:
    for row in rows:
        if row["slug"] == slug:
            return row.get("name") or slug
    return slug


if __name__ == "__main__":
    raise SystemExit(main())
