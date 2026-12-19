#!/usr/bin/env python3
"""Alert quando la copertura dei criteri del match scende (R5).

Legge il catalogo pubblico (`app/frontend/public/data/bonuses.json`) e misura
quanto i bandi aperti sono decidibili dal motore match:

- `criteri_pct`: percentuale di bandi aperti con almeno un criterio decisivo
  (destinatari, territorio, ISEE, età, nucleo, lavoro, disabilità, altri…);
- `strutturati_pct`: percentuale di bandi aperti con almeno due criteri
  decisivi, cioè con IDONEO possibile;
- `non_valutabili`: bandi aperti con meno di due criteri decisivi.

Confronta i valori con il catalogo del commit precedente (`HEAD`, oppure un
file indicato con `--baseline`) e esce con codice 1 se la copertura scende
oltre le soglie. In GitHub Actions lo step fallisce e il catalogo viene
comunque committato dallo step successivo (`if: !cancelled()`).

Uso:
    python3 scripts/check_criteri_coverage.py
    python3 scripts/check_criteri_coverage.py --current FILE --baseline FILE
    python3 scripts/check_criteri_coverage.py --baseline ""   # solo stampa
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CATALOG = ROOT / "app/frontend/public/data/bonuses.json"

# Soglie di allarme: un calo entro queste misure è rumore del catalogo.
MAX_CRITERI_PCT_DROP = 2.0  # punti percentuali
MAX_STRUTTURATI_PCT_DROP = 2.0  # punti percentuali
MAX_NON_VALUTABILI_GROWTH = 5  # bandi


def decisivi(bonus: dict) -> int:
    criteri = bonus.get("criteri")
    copertura = criteri.get("copertura") if isinstance(criteri, dict) else None
    if not isinstance(copertura, dict):
        return 0
    try:
        return int(copertura.get("decisivi") or 0)
    except (TypeError, ValueError):
        return 0


def measure(data: dict) -> dict:
    """Misure di copertura calcolate sull'elenco dei bandi del catalogo."""
    bonuses = data.get("bonuses") or []
    aperti = [b for b in bonuses if b.get("status") == "open"]
    totale_aperti = len(aperti)
    con_criteri = sum(1 for b in aperti if decisivi(b) >= 1)
    strutturati = sum(1 for b in aperti if decisivi(b) >= 2)
    non_valutabili = totale_aperti - strutturati

    def pct(parte: int, tutto: int) -> float:
        return round(parte / tutto * 100, 1) if tutto else 0.0

    return {
        "bandi": len(bonuses),
        "aperti": totale_aperti,
        "con_criteri": con_criteri,
        "strutturati": strutturati,
        "non_valutabili": non_valutabili,
        "criteri_pct": pct(con_criteri, totale_aperti),
        "strutturati_pct": pct(strutturati, totale_aperti),
    }


def load_catalog(path: Path) -> dict:
    with path.open(encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or not isinstance(data.get("bonuses"), list):
        raise ValueError(f"{path} non è un catalogo valido (manca l'elenco 'bonuses')")
    return data


def previous_from_git(path: Path) -> dict | None:
    """Catalogo del commit precedente (HEAD), se il file è tracciato da git."""
    try:
        rel = path.resolve().relative_to(ROOT)
    except ValueError:
        return None
    try:
        raw = subprocess.run(
            ["git", "show", f"HEAD:{rel.as_posix()}"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        ).stdout
        data = json.loads(raw)
        return data if isinstance(data, dict) and isinstance(data.get("bonuses"), list) else None
    except Exception:
        return None


def compare(current: dict, previous: dict | None) -> list[str]:
    """Elenco degli allarmi: vuoto se la copertura non è scesa oltre soglia."""
    alerts: list[str] = []
    if not previous:
        return alerts
    prev = measure(previous)

    drop_criteri = prev["criteri_pct"] - current["criteri_pct"]
    if drop_criteri > MAX_CRITERI_PCT_DROP:
        alerts.append(
            f"criteri_pct in calo: {prev['criteri_pct']}% → {current['criteri_pct']}% "
            f"(-{drop_criteri:.1f} punti, soglia {MAX_CRITERI_PCT_DROP})"
        )

    drop_strutturati = prev["strutturati_pct"] - current["strutturati_pct"]
    if drop_strutturati > MAX_STRUTTURATI_PCT_DROP:
        alerts.append(
            f"strutturati_pct in calo: {prev['strutturati_pct']}% → {current['strutturati_pct']}% "
            f"(-{drop_strutturati:.1f} punti, soglia {MAX_STRUTTURATI_PCT_DROP})"
        )

    crescita = current["non_valutabili"] - prev["non_valutabili"]
    if crescita > MAX_NON_VALUTABILI_GROWTH:
        alerts.append(
            f"non_valutabili in crescita: {prev['non_valutabili']} → {current['non_valutabili']} "
            f"(+{crescita}, soglia {MAX_NON_VALUTABILI_GROWTH})"
        )

    return alerts


def render(current: dict, previous: dict | None, alerts: list[str]) -> str:
    lines = ["### Copertura criteri del match", ""]
    lines.append("| Misura | Valore | Precedente |")
    lines.append("| --- | --- | --- |")
    prev = measure(previous) if previous else None

    def row(label: str, key: str, suffix: str = "") -> str:
        val = f"{current[key]}{suffix}"
        old = f"{prev[key]}{suffix}" if prev else "—"
        return f"| {label} | {val} | {old} |"

    lines.append(row("Bandi aperti", "aperti"))
    lines.append(row("Aperti con ≥1 criterio", "con_criteri"))
    lines.append(row("Aperti con ≥2 criteri (strutturati)", "strutturati"))
    lines.append(row("Aperti non valutabili (<2 criteri)", "non_valutabili"))
    lines.append(row("Copertura (≥1 criterio)", "criteri_pct", "%"))
    lines.append(row("Copertura strutturata (≥2 criteri)", "strutturati_pct", "%"))
    lines.append("")
    if prev is None:
        lines.append("Nessun catalogo precedente da confrontare: controllo stampato senza allarmi.")
    elif alerts:
        lines.append("**ALERT copertura criteri in calo:**")
        lines.extend(f"- {a}" for a in alerts)
    else:
        lines.append("Nessun calo oltre soglia rispetto al catalogo precedente.")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Alert sulla copertura dei criteri del match.")
    parser.add_argument("--current", type=Path, default=DEFAULT_CATALOG, help="catalogo da controllare")
    parser.add_argument(
        "--baseline",
        default=None,
        help="catalogo di riferimento (default: quello del commit HEAD; stringa vuota = nessun confronto)",
    )
    args = parser.parse_args()

    try:
        current = measure(load_catalog(args.current))
    except Exception as e:  # file assente o JSON rotto: errore di configurazione
        print(f"check_criteri_coverage: {e}", file=sys.stderr)
        return 2

    baseline_data: dict | None = None
    if args.baseline is None:
        baseline_data = previous_from_git(args.current)
    elif args.baseline:  # "" = nessun confronto
        try:
            baseline_data = load_catalog(Path(args.baseline))
        except Exception as e:
            print(f"check_criteri_coverage: baseline non leggibile: {e}", file=sys.stderr)
            return 2

    alerts = compare(current, baseline_data)
    report = render(current, baseline_data, alerts)
    print(report)

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        try:
            with open(summary, "a", encoding="utf-8") as fh:
                fh.write("\n" + report + "\n")
        except OSError:
            pass
    if alerts:
        for a in alerts:
            print(f"::error::{a}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
