/**
 * Esportazione del riepilogo esiti match per il commercialista (R4).
 *
 * Due formati, generati nel browser senza backend:
 *  - CSV (`;` come separatore, BOM UTF-8) pronto per Excel;
 *  - PDF tramite la finestra di stampa A4 (Salva come PDF), come `docgen.ts`.
 * Le righe contengono solo dati del bando e l'esito del match: nessun dato
 * personale oltre al nome nel PDF.
 */
import { CATEGORY_LABEL } from "@/lib/format";
import { CHECK_STATE_LABEL, MATCH_LABEL } from "@/lib/matching";
import type { MatchResult, MatchStatus } from "@/lib/matching";
import { STATUS_ORDER } from "@/lib/ranking";
import type { Bonus, Profile } from "@/lib/types";

export interface ResultRow {
  bonusId: string;
  title: string;
  authority: string;
  categoryLabel: string;
  deadline: string;
  amount: string;
  status: MatchStatus;
  statusLabel: string;
  score: number;
  /** Criteri decisivi verificati / totali (solo percorso strutturato). */
  criteria: string;
  /** Verifiche non soddisfatte o da controllare, in breve. */
  notes: string;
  sourceUrl: string;
}

function notesOf(match: MatchResult): string {
  const pending = match.checks
    .filter((c) => c.state === "fail" || c.state === "warn" || c.state === "missing")
    .map((c) => `${CHECK_STATE_LABEL[c.state]}: ${c.label}`);
  return pending.length > 0 ? pending.join(" | ") : "Nessuna verifica in sospeso";
}

/** Righe del riepilogo, ordinate come «Consigliati» (esito, poi affinità). */
export function buildResultRows(items: readonly { bonus: Bonus; match: MatchResult }[]): ResultRow[] {
  return items
    .map(({ bonus: b, match }) => ({
      bonusId: b.id,
      title: b.title,
      authority: b.authority,
      categoryLabel: CATEGORY_LABEL[b.category] ?? b.category,
      deadline: b.deadline || "",
      amount: b.amount || "",
      status: match.status,
      statusLabel: MATCH_LABEL[match.status],
      score: match.score,
      criteria: match.criteria ? `${match.criteria.verified}/${match.criteria.total}` : "—",
      notes: notesOf(match),
      sourceUrl: b.source_url || "",
    }))
    .sort(
      (a, b) =>
        STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
        b.score - a.score ||
        a.title.localeCompare(b.title, "it") ||
        (a.bonusId < b.bonusId ? -1 : a.bonusId > b.bonusId ? 1 : 0),
    );
}

const CSV_HEADER = [
  "Bando",
  "Ente",
  "Categoria",
  "Esito",
  "Affinità %",
  "Scadenza",
  "Importo",
  "Criteri verificati",
  "Note verifiche",
  "Fonte",
] as const;

function csvField(value: string | number): string {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

/** CSV con separatore `;` e BOM UTF-8 (Excel italiano). */
export function buildResultsCsv(rows: readonly ResultRow[]): string {
  const lines = [
    CSV_HEADER.map(csvField).join(";"),
    ...rows.map((r) =>
      [
        r.title,
        r.authority,
        r.categoryLabel,
        r.statusLabel,
        r.score,
        r.deadline,
        r.amount,
        r.criteria,
        r.notes,
        r.sourceUrl,
      ]
        .map(csvField)
        .join(";"),
    ),
  ];
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const STATUS_COLOR: Record<MatchStatus, string> = {
  eligible: "#15803D",
  probable: "#0369A1",
  maybe: "#B45309",
  unknown: "#4B5563",
  not_eligible: "#B91C1C",
};

function fmtDate(d: Date): string {
  return d.toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit", year: "numeric" });
}

/** HTML A4 per il PDF (finestra di stampa → Salva come PDF). */
export function buildResultsHtml(
  rows: readonly ResultRow[],
  profile: Pick<Profile, "full_name"> | null,
  generatedAt: Date = new Date(),
): string {
  const counts = new Map<MatchStatus, number>();
  for (const r of rows) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
  const summary = (Object.keys(MATCH_LABEL) as MatchStatus[])
    .filter((s) => (counts.get(s) ?? 0) > 0)
    .map((s) => `${counts.get(s)} ${MATCH_LABEL[s].toLowerCase()}`)
    .join(" · ");

  const bodyRows = rows
    .map(
      (r) => `<tr>
      <td><strong>${escHtml(r.title)}</strong><br /><span class="muted">${escHtml(r.authority)}${
        r.sourceUrl ? ` — <a href="${escHtml(r.sourceUrl)}">${escHtml(r.sourceUrl)}</a>` : ""
      }</span></td>
      <td><span class="badge" style="color:${STATUS_COLOR[r.status]};border-color:${STATUS_COLOR[r.status]}">${escHtml(
        r.statusLabel,
      )}</span><br /><span class="mono">${r.score}%</span></td>
      <td>${escHtml(r.criteria)}</td>
      <td>${escHtml(r.deadline || "—")}<br /><span class="muted">${escHtml(r.amount || "")}</span></td>
      <td class="notes">${escHtml(r.notes)}</td>
    </tr>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8" />
<title>Riepilogo esiti match — BonusRadar</title>
<style>
  @page { size: A4 landscape; margin: 1.4cm; }
  body { font-family: Georgia, 'Times New Roman', serif; font-size: 9.5pt; color: #111827; margin: 0; }
  h1 { font-size: 15pt; margin: 0 0 2pt; }
  .muted { color: #4B5563; font-size: 8pt; }
  .mono { font-family: 'Courier New', monospace; }
  table { width: 100%; border-collapse: collapse; margin-top: 4pt; }
  th, td { border: 0.5pt solid #CBD5E1; padding: 3pt 5pt; text-align: left; vertical-align: top; }
  th { background: #F1F5F9; font-size: 8pt; text-transform: uppercase; letter-spacing: 0.04em; }
  tr { page-break-inside: avoid; }
  .badge { display: inline-block; border: 0.5pt solid; border-radius: 6pt; padding: 1pt 5pt; font-size: 8pt; font-weight: bold; }
  .notes { font-size: 8pt; color: #374151; }
  .foot { margin-top: 12pt; font-size: 8pt; color: #4B5563; }
</style>
</head>
<body>
  <h1>Riepilogo esiti match</h1>
  <p class="muted">Profilo: ${escHtml(profile?.full_name || "non compilato")} · Generato il ${escHtml(
    fmtDate(generatedAt),
  )} da BonusRadar · ${rows.length} ${rows.length === 1 ? "bando" : "bandi"}${summary ? ` · ${escHtml(summary)}` : ""}</p>
  <table>
    <thead><tr><th>Bando</th><th>Esito</th><th>Criteri</th><th>Scadenza / importo</th><th>Verifiche da controllare</th></tr></thead>
    <tbody>
${bodyRows || '<tr><td colspan="5">Nessun bando nel riepilogo.</td></tr>'}
    </tbody>
  </table>
  <p class="foot">Riepilogo informativo generato con i dati del profilo e i requisiti letti nel catalogo BonusRadar. Non è una consulenza fiscale o legale: verificare sempre il testo ufficiale del bando e la fonte prima di presentare domanda.</p>
</body>
</html>`;
}

/** Nome del file: `bonusradar-esiti-AAAA-MM-GG.csv` (o `.pdf`). */
export function resultsFileName(kind: "csv" | "pdf", now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `bonusradar-esiti-${y}-${m}-${d}.${kind}`;
}

/** Avvia il download del CSV nel browser. */
export function downloadResultsCsv(rows: readonly ResultRow[], fileName: string = resultsFileName("csv")): void {
  const blob = new Blob([buildResultsCsv(rows)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
