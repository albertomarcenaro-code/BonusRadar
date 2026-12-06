#!/usr/bin/env python3
"""Pilota LLM: estrae criteri strutturati solo dai bandi con copertura < 2.

Non tocca Supabase. Di default scrive proposte in un file separato
(`--out`), senza modificare il catalogo: serve a misurare la qualità
prima di applicare. Con `--apply` aggiorna `criteri`/`criteri_status`
nel catalogo JSON.

Configurazione (variabili d'ambiente, come nello scraper):
  LLM_BASE_URL + LLM_API_KEY + LLM_MODEL   (priorità)
  GEMINI_API_KEY                           (fallback, modello gemini-3.5-flash-lite)

Uso:
    python3 scripts/llm_criteri_pilot.py --dry-run
    python3 scripts/llm_criteri_pilot.py --limit 10 --out /tmp/pilot.json
    python3 scripts/llm_criteri_pilot.py --apply
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import scraper  # noqa: E402

DEFAULT_JSON = Path(__file__).resolve().parent.parent / "app/frontend/public/data/bonuses.json"
DEFAULT_OUT = Path(__file__).resolve().parent / "llm_pilot_output.json"

VALID_TARGETS = {"persona", "impresa", "artigiano", "professionista"}
VALID_WORK = {"disoccupato", "dipendente", "autonomo", "studente", "pensionato", "casalingo"}
VALID_ETA_SUBJECT = {"richiedente", "figlio"}
MIN_QUOTE_LEN = 8

SYSTEM_PROMPT = """Sei un estrattore di requisiti per bandi italiani.
Rispondi SOLO con un oggetto JSON valido, senza markdown, senza commenti.
Schema (tutti i campi opzionali; ometti quelli non verificabili):
{
  "destinatari": {"valori": ["persona"|"impresa"|"artigiano"|"professionista"], "quote": "frase verbatim della fonte"},
  "territorio": {"regione": "nome regione o null", "comune": "nome comune o null", "provincia": "nome provincia o null", "quote": "..."},
  "isee": {"max": numero, "quote": "..."},
  "eta": [{"min": numero|null, "max": numero|null, "soggetto": "richiedente"|"figlio", "quote": "..."}],
  "nucleo": {"figli_min": numero|null, "minori": true|false|null, "prima_infanzia": true|false|null, "quote": "..."},
  "lavoro": {"stati": ["disoccupato"|"dipendente"|"autonomo"|"studente"|"pensionato"|"casalingo"], "quote": "..."},
  "disabilita": {"soggetto": "richiedente"|"familiare", "quote": "..."},
  "altri": ["requisiti riconosciuti ma non mappati"]
}
Regole:
- Ogni criterio DEVE avere "quote": la frase ESATTA della fonte, copiata carattere per carattere, senza parafrasi.
- Se non c'è una frase che giustifica il criterio, omettilo.
- Non inventare numeri, luoghi o soggetti.
- "min"/"max" di eta sono anni interi.
- "max" di isee è in euro.
"""


def _llm_config() -> tuple[str, str, str]:
    base = os.environ.get("LLM_BASE_URL")
    key = os.environ.get("LLM_API_KEY")
    model = os.environ.get("LLM_MODEL")
    if base and key:
        return base.rstrip("/") + "/", key, (model or "gpt-4o-mini")
    gemini = os.environ.get("GEMINI_API_KEY")
    if gemini:
        return (
            "https://generativelanguage.googleapis.com/v1beta/openai/",
            gemini,
            (model or "gemini-3.5-flash-lite"),
        )
    raise RuntimeError(
        "Nessuna chiave LLM: imposta LLM_BASE_URL+LLM_API_KEY+LLM_MODEL "
        "oppure GEMINI_API_KEY"
    )


def _chat(messages: list[dict], base: str, key: str, model: str) -> str:
    url = base + "chat/completions"
    body = {"model": model, "messages": messages, "temperature": 0.0}
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    return str(payload["choices"][0]["message"]["content"])


def _normalize_ws(s: str) -> str:
    return " ".join(s.split())


def _quote_ok(quote: str, haystack: str) -> bool:
    q = _normalize_ws(quote)
    h = _normalize_ws(haystack)
    return len(q) >= MIN_QUOTE_LEN and q in h


def _strip_fence(text: str) -> str:
    text = text.strip()
    m = re.match(r"^```(?:json)?\s*(.*)\s*```$", text, re.S)
    return m.group(1).strip() if m else text


def _decisivi(criteri: dict | None) -> int:
    if not criteri:
        return 0
    n = 0
    for key in ("destinatari", "territorio", "isee", "nucleo", "lavoro", "disabilita"):
        if criteri.get(key):
            n += 1
    n += len(criteri.get("eta") or [])
    return n


def _validate(raw: dict, haystack: str) -> tuple[dict | None, list[str]]:
    """Restituisce (criteri validati, lista di scarti)."""
    notes: list[str] = []
    out: dict = {}
    # destinatari
    d = raw.get("destinatari")
    if isinstance(d, dict):
        valori = [v for v in (d.get("valori") or []) if v in VALID_TARGETS]
        quote = str(d.get("quote") or "")
        if valori and _quote_ok(quote, haystack):
            out["destinatari"] = {"valori": valori, "quote": quote.strip()}
        else:
            notes.append("destinatari scartato (quote non verbatim o valori invalidi)")
    # territorio
    t = raw.get("territorio")
    if isinstance(t, dict):
        quote = str(t.get("quote") or "")
        regione = t.get("regione")
        comune = t.get("comune")
        provincia = t.get("provincia")
        if _quote_ok(quote, haystack) and (regione or comune or provincia):
            out["territorio"] = {
                "regione": regione if regione else None,
                "comune": comune if comune else None,
                "provincia": provincia if provincia else None,
                "quote": quote.strip(),
            }
        else:
            notes.append("territorio scartato")
    # isee
    i = raw.get("isee")
    if isinstance(i, dict):
        maxv = i.get("max")
        quote = str(i.get("quote") or "")
        if isinstance(maxv, (int, float)) and maxv > 0 and _quote_ok(quote, haystack):
            out["isee"] = {"max": float(maxv), "quote": quote.strip()}
        else:
            notes.append("isee scartato")
    # eta
    eta_list = []
    for e in raw.get("eta") or []:
        if not isinstance(e, dict):
            continue
        quote = str(e.get("quote") or "")
        soggetto = e.get("soggetto")
        if soggetto not in VALID_ETA_SUBJECT:
            continue
        if not _quote_ok(quote, haystack):
            notes.append("eta scartata (quote)")
            continue
        eta_list.append(
            {
                "min": e.get("min"),
                "max": e.get("max"),
                "soggetto": soggetto,
                "quote": quote.strip(),
            }
        )
    if eta_list:
        out["eta"] = eta_list
    # nucleo
    n = raw.get("nucleo")
    if isinstance(n, dict):
        quote = str(n.get("quote") or "")
        if _quote_ok(quote, haystack):
            out["nucleo"] = {
                "figli_min": n.get("figli_min"),
                "minori": n.get("minori"),
                "prima_infanzia": n.get("prima_infanzia"),
                "quote": quote.strip(),
            }
        else:
            notes.append("nucleo scartato")
    # lavoro
    l = raw.get("lavoro")
    if isinstance(l, dict):
        stati = [s for s in (l.get("stati") or []) if s in VALID_WORK]
        quote = str(l.get("quote") or "")
        if stati and _quote_ok(quote, haystack):
            out["lavoro"] = {"stati": stati, "quote": quote.strip()}
        else:
            notes.append("lavoro scartato")
    # disabilita
    dis = raw.get("disabilita")
    if isinstance(dis, dict):
        soggetto = dis.get("soggetto")
        quote = str(dis.get("quote") or "")
        if soggetto in ("richiedente", "familiare") and _quote_ok(quote, haystack):
            out["disabilita"] = {"soggetto": soggetto, "quote": quote.strip()}
        else:
            notes.append("disabilita scartato")
    # altri
    altri = [str(x) for x in (raw.get("altri") or []) if x]
    if altri:
        out["altri"] = altri
    if not out:
        return None, notes
    decisivi = _decisivi(out)
    out["copertura"] = {"decisivi": decisivi, "morbidi": 0, "citazioni": decisivi}
    out["fonte"] = "llm"
    return out, notes


def _fetch_text(bonus: dict) -> str:
    url = str(bonus.get("source_url") or "")
    try:
        html = scraper.fetch(url)
        page = scraper.main_content(html)
        fields = scraper.extract_detail_fields(html)
        reqs = list(dict.fromkeys(list(bonus.get("requirements") or []) + list(fields.get("requirements") or [])))
        return f"{bonus.get('title', '')}\n{bonus.get('summary', '')}\n" + "\n".join(reqs) + "\n" + page[:15000]
    except Exception:
        return " ".join(
            [str(bonus.get("title") or ""), str(bonus.get("summary") or ""), *list(bonus.get("requirements") or [])]
        )


def _process(bonus: dict, base: str, key: str, model: str) -> dict:
    text = _fetch_text(bonus)
    user_msg = (
        "BANDO:\n"
        f"Titolo: {bonus.get('title')}\n"
        f"Ente: {bonus.get('authority')}\n\n"
        "TESTO DELLA FONTE:\n" + text[:18000]
    )
    try:
        content = _chat(
            [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user_msg}],
            base,
            key,
            model,
        )
        raw = json.loads(_strip_fence(content))
        if not isinstance(raw, dict):
            raise ValueError("risposta non è un oggetto JSON")
        criteri, notes = _validate(raw, text)
    except Exception as exc:
        return {"id": bonus["id"], "title": bonus.get("title"), "error": str(exc)[:200], "proposed": None}
    return {
        "id": bonus["id"],
        "title": bonus.get("title"),
        "proposed": criteri,
        "decisivi": _decisivi(criteri),
        "notes": notes,
    }


def _drop_repeated(results: list[dict], min_bandi: int = 3) -> int:
    counts: dict[str, int] = {}
    for r in results:
        c = r.get("proposed")
        if not c:
            continue
        for _, item in _items_dict(c):
            q = _normalize_ws(str(item.get("quote", ""))).lower()
            counts[q] = counts.get(q, 0) + 1
    repeated = {q for q, n in counts.items() if n >= min_bandi}
    dropped = 0
    for r in results:
        c = r.get("proposed")
        if not c:
            continue
        for key, item in list(_items_dict(c)):
            q = _normalize_ws(str(item.get("quote", ""))).lower()
            if q not in repeated:
                continue
            dropped += 1
            if key == "eta":
                c["eta"] = [e for e in c.get("eta") or [] if e is not item]
                if not c["eta"]:
                    c.pop("eta", None)
            else:
                c.pop(key, None)
        if _decisivi(c) == 0:
            r["proposed"] = None
        else:
            c["copertura"] = {"decisivi": _decisivi(c), "morbidi": 0, "citazioni": _decisivi(c)}
    return dropped


def _items_dict(criteri: dict) -> list[tuple[str, dict]]:
    out = []
    for key, value in criteri.items():
        if key in ("copertura", "fonte", "altri"):
            continue
        for item in value if isinstance(value, list) else [value]:
            if isinstance(item, dict) and item.get("quote"):
                out.append((key, item))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Pilota LLM criteri strutturati (solo JSON)")
    ap.add_argument("--json", default=str(DEFAULT_JSON))
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--apply", action="store_true", help="scrive nel catalogo JSON")
    ap.add_argument("--dry-run", action="store_true", help="non scrive nulla")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=3)
    args = ap.parse_args()

    try:
        base, key, model = _llm_config()
    except RuntimeError as exc:
        print(f"ERRORE: {exc}", file=sys.stderr)
        return 2

    data = json.loads(Path(args.json).read_text(encoding="utf-8"))
    rows = list(data.get("bonuses") or [])
    # solo bandi con copertura < 2
    selected = [b for b in rows if _decisivi(b.get("criteri")) < 2]
    if args.limit:
        selected = selected[: args.limit]

    print(f"bandi selezionati (copertura<2): {len(selected)}")

    results = []
    if args.workers <= 1:
        for b in selected:
            results.append(_process(b, base, key, model))
            time.sleep(0.5)
    else:
        with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
            results = list(pool.map(lambda b: _process(b, base, key, model), selected))

    dropped = _drop_repeated(results)
    with_criteri = sum(1 for r in results if r.get("proposed"))
    total_dec = sum((r.get("decisivi") or 0) for r in results)
    print(f"proposte con criteri: {with_criteri} · decisivi totali: {total_dec}")
    print(f"citazioni ripetute scartate: {dropped}")
    errors = [r for r in results if r.get("error")]
    if errors:
        print(f"errori LLM: {len(errors)}")
        for r in errors[:5]:
            print(f"  · {r['title'][:50]}: {r['error']}")

    out_path = Path(args.out)
    out_path.write_text(json.dumps({"results": results}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"✓ proposte scritte in {out_path}")

    if args.dry_run or not args.apply:
        print("dry-run/nessun --apply: catalogo non modificato")
        return 0

    # apply
    by_id = {b["id"]: b for b in rows}
    applied = 0
    for r in results:
        if not r.get("proposed"):
            continue
        b = by_id.get(r["id"])
        if not b:
            continue
        b["criteri"] = r["proposed"]
        b["criteri_status"] = scraper.criteri_status(r["proposed"])
        applied += 1
    Path(args.json).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"✓ applicati {applied} criteri al catalogo {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
PY