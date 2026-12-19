/**
 * Ordinamento «Consigliati» con il feedback dell'utente (R4).
 *
 * Preferiti, scartati e segnalazioni «falso idoneo» sono segnali di
 * ordinamento, non filtri: cambiano il posto di un bando nella lista, mai la
 * sua presenza (gli scartati restano esclusi dalla griglia per scelta
 * dell'utente, nel contenitore «Scartati»).
 *
 * Ordine: prima lo stato del match (IDONEO → PROBABILE → VERIFICA DETTAGLI →
 * PROFILO INCOMPLETO → NON IDONEO), poi l'affinità corretta dal segnale, infine
 * l'id, così due bandi a pari punteggio non si scambiano di posto tra due
 * visite.
 */
import type { MatchResult, MatchStatus } from "@/lib/matching";

/** Punti di affinità aggiunti o tolti dal feedback. */
export const FAVORITE_BOOST = 15;
export const DISCARD_PENALTY = 30;
export const FALSE_ELIGIBLE_PENALTY = 30;

/** Ordine degli stati dal più utile al meno utile per l'utente. */
export const STATUS_ORDER: Record<MatchStatus, number> = {
  eligible: 0,
  probable: 1,
  maybe: 2,
  unknown: 3,
  not_eligible: 4,
};

export interface RankingContext {
  /** Esito del match per id bando. */
  results: ReadonlyMap<string, Pick<MatchResult, "status" | "score">>;
  favorites?: ReadonlySet<string>;
  discarded?: ReadonlySet<string>;
  reportedFalseEligible?: ReadonlySet<string>;
}

/** Affinità corretta dal feedback: preferito sale, scartato e segnalato scendono. */
function rankingScore(score: number, id: string, ctx: RankingContext): number {
  if (ctx.favorites?.has(id)) score += FAVORITE_BOOST;
  if (ctx.discarded?.has(id)) score -= DISCARD_PENALTY;
  if (ctx.reportedFalseEligible?.has(id)) score -= FALSE_ELIGIBLE_PENALTY;
  return score;
}

/** Comparatore stabile per l'ordinamento «Consigliati». */
export function compareRecommended(aId: string, bId: string, ctx: RankingContext): number {
  const idTie = aId < bId ? -1 : aId > bId ? 1 : 0;
  const ra = ctx.results.get(aId);
  const rb = ctx.results.get(bId);
  // Senza esito per uno dei due, l'ordine resta quello dei dati: nessun bando
  // sparisce o salta per un esito mancante.
  if (!ra || !rb) return ra ? -1 : rb ? 1 : idTie;

  const statusDiff = STATUS_ORDER[ra.status] - STATUS_ORDER[rb.status];
  if (statusDiff !== 0) return statusDiff;

  const scoreDiff = rankingScore(rb.score, bId, ctx) - rankingScore(ra.score, aId, ctx);
  return scoreDiff !== 0 ? scoreDiff : idTie;
}
