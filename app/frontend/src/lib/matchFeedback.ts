/**
 * Segnalazioni di match errato (R4).
 *
 * Le segnalazioni restano nel browser dell'utente (`localStorage`), come le
 * notifiche e l'ultima visita: nessun dato personale parte verso il server.
 * Servono a ricordare cosa ha segnalato e a far scendere in classifica un
 * bando segnalato come «falso idoneo».
 */
export type MatchReportReason = "falso_idoneo" | "falso_non_idoneo";

export interface MatchReport {
  bonusId: string;
  bonusTitle: string;
  /** Stato del match al momento della segnalazione (es. "eligible"). */
  reportedStatus: string;
  reason: MatchReportReason;
  note: string;
  createdAt: string;
}

/** Chiave di localStorage con l'elenco delle segnalazioni. */
export const MATCH_REPORTS_KEY = "br_match_reports";

/** Evento interno: chi ascolta (catalogo, dashboard) si aggiorna subito. */
export const MATCH_REPORTS_EVENT = "br-match-reports";

export const MATCH_REPORT_LABEL: Record<MatchReportReason, string> = {
  falso_idoneo: "Falso idoneo: il bando non fa per me",
  falso_non_idoneo: "Falso non idoneo: il bando fa per me",
};

/** Motivo più probabile da proporre, dato lo stato del match. */
export function defaultReportReason(status: string): MatchReportReason {
  return status === "not_eligible" ? "falso_non_idoneo" : "falso_idoneo";
}

/** Elenco delle segnalazioni da testo JSON; dati non validi si scartano. */
export function parseMatchReports(raw: string | null | undefined): MatchReport[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: MatchReport[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (typeof r.bonusId !== "string" || !r.bonusId) continue;
      if (r.reason !== "falso_idoneo" && r.reason !== "falso_non_idoneo") continue;
      out.push({
        bonusId: r.bonusId,
        bonusTitle: typeof r.bonusTitle === "string" ? r.bonusTitle : "",
        reportedStatus: typeof r.reportedStatus === "string" ? r.reportedStatus : "",
        reason: r.reason,
        note: typeof r.note === "string" ? r.note : "",
        createdAt: typeof r.createdAt === "string" ? r.createdAt : "",
      });
    }
    return out;
  } catch {
    // storage corrotto: meglio nessuna segnalazione che un errore in pagina
    return [];
  }
}

function readRaw(): string | null {
  try {
    return localStorage.getItem(MATCH_REPORTS_KEY);
  } catch {
    return null;
  }
}

function writeRaw(reports: MatchReport[]): void {
  try {
    localStorage.setItem(MATCH_REPORTS_KEY, JSON.stringify(reports));
  } catch {
    // storage negato (modalità privata): la segnalazione vale per la sessione
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(MATCH_REPORTS_EVENT));
}

/** Segnalazioni salvate in questo browser. */
export function readMatchReports(): MatchReport[] {
  return parseMatchReports(readRaw());
}

/**
 * Salva (o sostituisce) la segnalazione di un bando. Ritorna l'elenco
 * aggiornato.
 */
export function saveMatchReport(
  input: Omit<MatchReport, "createdAt"> & { createdAt?: string },
): MatchReport[] {
  const reports = readMatchReports().filter((r) => r.bonusId !== input.bonusId);
  reports.push({
    bonusId: input.bonusId,
    bonusTitle: input.bonusTitle,
    reportedStatus: input.reportedStatus,
    reason: input.reason,
    note: (input.note ?? "").trim(),
    createdAt: input.createdAt ?? new Date().toISOString(),
  });
  writeRaw(reports);
  return reports;
}

/** Toglie la segnalazione di un bando; ritorna l'elenco aggiornato. */
export function removeMatchReport(bonusId: string): MatchReport[] {
  const reports = readMatchReports().filter((r) => r.bonusId !== bonusId);
  writeRaw(reports);
  return reports;
}

/** Id dei bandi segnalati come «falso idoneo» (segnale di ordinamento). */
export function falseEligibleIds(reports: readonly MatchReport[]): Set<string> {
  return new Set(reports.filter((r) => r.reason === "falso_idoneo").map((r) => r.bonusId));
}
