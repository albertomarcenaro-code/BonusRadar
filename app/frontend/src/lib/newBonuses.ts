/**
 * Nuovi bandi dall'ultimo accesso.
 *
 * La data dell'ultima visita vive solo nel browser (`localStorage`), come tutto
 * il resto del profilo: nessun dato personale passa dal server.
 */
import { calculateBonusMatch } from "@/lib/matching";
import type { Bonus, UserProfile } from "@/lib/types";

/** Chiave in localStorage con l'ISO dell'ultimo accesso con profilo pronto. */
export const LAST_VISIT_KEY = "br_last_visit";

export function readLastVisit(): string | null {
  try {
    return localStorage.getItem(LAST_VISIT_KEY);
  } catch {
    // storage negato (modalità privata): nessun confronto, nessun banner
    return null;
  }
}

export function writeLastVisit(iso: string = new Date().toISOString()): void {
  try {
    localStorage.setItem(LAST_VISIT_KEY, iso);
  } catch {
    // niente da salvare
  }
}

/**
 * Quanti bandi sono stati scoperti dopo `since` e sono compatibili col profilo.
 *
 * Il campo della scheda è `discovered_at` (la colonna `created_at` del
 * database, mappata in `api.ts`): una data non parsabile non conta come nuova,
 * così un catalogo vecchio o malformato non genera avvisi falsi.
 */
export function countNewCompatible(
  bonuses: Bonus[],
  profile: UserProfile | null,
  since: string,
): number {
  const from = Date.parse(since);
  if (Number.isNaN(from)) return 0;
  return bonuses.filter((bonus) => {
    const seen = Date.parse(bonus.discovered_at);
    if (Number.isNaN(seen) || seen <= from) return false;
    return calculateBonusMatch(profile, bonus).status === "eligible";
  }).length;
}
