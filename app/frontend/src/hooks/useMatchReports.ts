/**
 * Segnalazioni di match errato con stato condiviso tra i componenti (R4):
 * un cambio in una scheda aggiorna subito anche l'ordinamento del catalogo.
 * Ogni scrittura emette `MATCH_REPORTS_EVENT`, quindi basta salvare e
 * lasciare che l'ascoltatore rilegga lo stato.
 */
import { useCallback, useEffect, useState } from "react";
import {
  MATCH_REPORTS_EVENT,
  readMatchReports,
  removeMatchReport,
  saveMatchReport,
  type MatchReport,
} from "@/lib/matchFeedback";

export function useMatchReports() {
  const [reports, setReports] = useState<MatchReport[]>(() => readMatchReports());

  useEffect(() => {
    const refresh = () => setReports(readMatchReports());
    window.addEventListener(MATCH_REPORTS_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(MATCH_REPORTS_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const report = useCallback((input: Omit<MatchReport, "createdAt"> & { createdAt?: string }) => {
    saveMatchReport(input);
  }, []);

  const remove = useCallback((bonusId: string) => {
    removeMatchReport(bonusId);
  }, []);

  return { reports, report, remove };
}
