/**
 * Cittadini vs imprese: la scelta di ingresso del sito.
 *
 * Il profilo conserva il pubblico in `type` (persona / impresa / artigiano /
 * professionista). Qui quel valore viene ridotto alle due sezioni della
 * landing, così landing, catalogo e panoramica parlano la stessa lingua.
 *
 * La scelta fatta dalle card della landing viene ricordata in locale finché
 * il profilo non viene salvato: è il ponte tra "Sono un'impresa" e la
 * precompilazione del profilo.
 */
import { normalizeTarget } from "@/lib/matching";
import type { BonusTarget } from "@/lib/types";

export type UserKind = "persona" | "impresa";

/** Target di catalogo corrispondente alla sezione. */
export const KIND_AUDIENCE: Record<UserKind, BonusTarget> = {
  persona: "persona",
  impresa: "impresa",
};

/** Etichette delle due sezioni, condivise da landing e profilo. */
export const KIND_LABEL: Record<UserKind, string> = {
  persona: "Cittadino",
  impresa: "Impresa",
};

/**
 * Pubblico del profilo o del catalogo → sezione. `artigiano` e
 * `professionista` hanno partita IVA e ricadono nella sezione imprese.
 */
export function kindFromTarget(value?: string | null): UserKind | null {
  const target = normalizeTarget(value);
  if (!target) return null;
  return target === "persona" ? "persona" : "impresa";
}

const PENDING_KEY = "bonusradar.user-kind";

/** Sezione scelta dalla landing e non ancora salvata nel profilo. */
export function getPendingKind(): UserKind | null {
  try {
    const value = localStorage.getItem(PENDING_KEY);
    return value === "persona" || value === "impresa" ? value : null;
  } catch {
    return null; // storage non disponibile: nessuna preferenza
  }
}

export function setPendingKind(kind: UserKind): void {
  try {
    localStorage.setItem(PENDING_KEY, kind);
  } catch {
    // storage non disponibile: la scelta vale solo per la navigazione in corso
  }
}

export function clearPendingKind(): void {
  try {
    localStorage.removeItem(PENDING_KEY);
  } catch {
    // nulla da fare
  }
}
