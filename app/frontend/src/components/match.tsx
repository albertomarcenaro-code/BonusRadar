import { AlertTriangle, Check, Info, UserRound, X } from "lucide-react";
import { Link } from "react-router-dom";
import {
  CHECK_STATE_LABEL,
  MATCH_CLASS,
  MATCH_DESCRIPTION,
  MATCH_LABEL,
} from "@/lib/matching";
import type { MatchCheck, MatchField, MatchResult, MatchStatus } from "@/lib/matching";
import { cn } from "@/lib/utils";

/**
 * Dove portare l'utente quando manca un dato nel profilo. Il link apre la
 * sezione giusta e mette il fuoco sul campo (`?section=…&focus=…`).
 */
const MISSING_FIELD_META: Record<MatchField, { cta: string; to: string }> = {
  residence: { cta: "Inserisci il comune", to: "/profile?section=0&focus=city" },
  birth_date: { cta: "Inserisci la data di nascita", to: "/profile?section=0&focus=birth_date" },
  isee_value: { cta: "Inserisci l'ISEE", to: "/profile?section=2&focus=isee_value" },
  employment_status: { cta: "Indica la condizione lavorativa", to: "/profile?section=2&focus=employment_status" },
  family: { cta: "Compila il nucleo familiare", to: "/profile?section=1" },
  disability: { cta: "Indica la disabilità", to: "/profile?section=0&focus=requester_disabled" },
  education: { cta: "Indica il titolo di studio", to: "/profile?section=0&focus=education" },
  citizenship: { cta: "Indica la cittadinanza", to: "/profile?section=0&focus=citizenship" },
  housing: { cta: "Indica l'abitazione", to: "/profile?section=2&focus=housing" },
  business: { cta: "Inserisci i dati impresa", to: "/profile?section=2&focus=business" },
};

/**
 * Badge di idoneità personalizzato derivato dal matching profilo ↔ bando.
 * Stati: IDONEO (verde), PROBABILE (ciano), VERIFICA DETTAGLI (giallo),
 * NON IDONEO (rosso), PROFILO INCOMPLETO (grigio). Include la percentuale di affinità.
 */
export function MatchBadge({
  result,
  size = "default",
  testId = "match-badge",
}: {
  result: MatchResult;
  size?: "default" | "lg";
  testId?: string;
}) {
  const description = MATCH_DESCRIPTION[result.status];
  return (
    <span
      className={cn(
        "shrink-0 rounded-full border font-semibold",
        size === "lg" ? "px-3 py-1 text-sm" : "px-2.5 py-0.5 text-xs",
        MATCH_CLASS[result.status],
      )}
      data-testid={testId}
      data-match-status={result.status}
      title={description}
      aria-label={`${MATCH_LABEL[result.status]}${result.status !== "unknown" && result.score > 0 ? `, affinità ${result.score}%` : ""}: ${description}`}
    >
      {MATCH_LABEL[result.status]}
      {result.status !== "unknown" && result.score > 0 && (
        <span className="ml-1.5 font-mono">{result.score}%</span>
      )}
    </span>
  );
}

/**
 * Icona per il singolo check. Il colore non basta da solo: ogni icona ha un
 * simbolo diverso e la riga porta il testo per screen reader.
 */
function CheckIcon({ state }: { state: MatchCheck["state"] }) {
  if (state === "ok") return <Check className="size-4 shrink-0 text-positive" aria-hidden="true" />;
  if (state === "missing")
    return <UserRound className="size-4 shrink-0 text-signal" aria-hidden="true" />;
  if (state === "warn") return <AlertTriangle className="size-4 shrink-0 text-signal" aria-hidden="true" />;
  if (state === "info") return <Info className="size-4 shrink-0 text-dim" aria-hidden="true" />;
  return <X className="size-4 shrink-0 text-negative" aria-hidden="true" />;
}

const STATE_TEXT: Record<MatchCheck["state"], string> = {
  ok: "text-muted",
  missing: "text-signal",
  warn: "text-signal",
  info: "text-dim",
  fail: "text-muted",
};

/**
 * Dettaglio delle verifiche del matching (es. "✓ ISEE ok", "✓ Residenza Genova ok",
 * "⚠ Età figli da confermare"). I dati mancanti hanno un link diretto al campo
 * del profilo; i requisiti da verificare sulla fonte restano distinti.
 */
export function MatchChecks({ result, className }: { result: MatchResult; className?: string }) {
  if (result.checks.length === 0) return null;
  return (
    <div className={cn("space-y-2", className)} data-testid="match-checks">
      <ul className="space-y-2 text-sm">
        {result.checks.map((c, i) => {
          const meta = c.state === "missing" && c.missingField ? MISSING_FIELD_META[c.missingField] : null;
          return (
            <li key={i} className="flex flex-col gap-0.5" data-state={c.state} data-testid="match-check">
              <div className="flex items-start gap-2">
                <CheckIcon state={c.state} />
                <div className="min-w-0 flex-1">
                  <span className={STATE_TEXT[c.state]}>
                    <span className="sr-only">{CHECK_STATE_LABEL[c.state]}: </span>
                    {c.label}
                  </span>
                  {meta && (
                    <Link
                      to={meta.to}
                      className="ml-2 inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-accent/40 bg-accent/10 px-2.5 py-0.5 text-xs font-semibold text-accent transition-colors duration-150 hover:bg-accent/20"
                      data-testid="match-check-cta"
                    >
                      {meta.cta} →
                    </Link>
                  )}
                  {c.state === "warn" && (
                    <span
                      className="ml-2 inline-flex items-center rounded-full border border-signal/30 bg-signal/10 px-2 py-0.5 text-[11px] font-semibold text-signal"
                      data-testid="match-check-warn-tag"
                    >
                      Da verificare sulla fonte
                    </span>
                  )}
                </div>
              </div>
              {c.quote && (
                <p className="ml-6 break-words text-xs italic text-dim" data-testid="match-check-quote">
                  «{c.quote}»
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {result.criteria && result.criteria.total > 0 && (
        <p className="text-xs font-medium text-dim" data-testid="match-criteria-count">
          {result.criteria.verified} {result.criteria.verified === 1 ? "criterio verificato" : "criteri verificati"} su {result.criteria.total}
        </p>
      )}
    </div>
  );
}

/** Legenda richiudibile: spiega badge, segni e cosa fare per ogni stato. */
export function MatchLegend({ className }: { className?: string }) {
  return (
    <details
      className={cn("rounded-lg border border-line bg-white/[0.02] px-3 py-2 text-xs", className)}
      data-testid="match-legend"
    >
      <summary className="cursor-pointer select-none font-medium text-muted hover:text-ink">
        Come leggere badge e verifiche
      </summary>
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <div>
          <p className="mb-2 font-semibold uppercase tracking-wider text-dim">Stati del badge</p>
          <ul className="space-y-2 text-muted">
            {(Object.keys(MATCH_LABEL) as MatchStatus[]).map((s) => (
              <li key={s} className="flex items-start gap-2">
                <span
                  className={cn(
                    "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                    MATCH_CLASS[s],
                  )}
                >
                  {MATCH_LABEL[s]}
                </span>
                <span>{MATCH_DESCRIPTION[s]}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <p className="mb-2 font-semibold uppercase tracking-wider text-dim">Segni nelle verifiche</p>
          <ul className="space-y-2 text-muted">
            <li className="flex items-start gap-2">
              <Check className="mt-0.5 size-3.5 shrink-0 text-positive" aria-hidden="true" />
              <span>Soddisfatto con i dati del profilo.</span>
            </li>
            <li className="flex items-start gap-2">
              <UserRound className="mt-0.5 size-3.5 shrink-0 text-signal" aria-hidden="true" />
              <span>Dato mancante: il pulsante accanto porta al campo da compilare.</span>
            </li>
            <li className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-signal" aria-hidden="true" />
              <span>Da verificare sulla fonte: nessun dato del profilo decide questo requisito.</span>
            </li>
            <li className="flex items-start gap-2">
              <X className="mt-0.5 size-3.5 shrink-0 text-negative" aria-hidden="true" />
              <span>Non soddisfatto con i dati attuali del profilo.</span>
            </li>
          </ul>
        </div>
        <p className="text-dim sm:col-span-2">
          Ordinamento «Consigliati»: prima l&apos;esito del match, poi l&apos;affinità.
          I preferiti salgono; un match segnalato come «falso idoneo» scende. Gli scartati restano nel loro pannello.
        </p>
      </div>
    </details>
  );
}

/**
 * Fallback quando l'utente non ha ancora un profilo: invito chiaro a
 * completarlo prima di valutare l'idoneità al bonus.
 */
export function MatchFallbackCta({ compact = false }: { compact?: boolean }) {
  if (compact) {
    return (
      <Link
        to="/profile"
        className="inline-flex items-center gap-1.5 rounded-full border border-line bg-white/[0.05] px-3 py-1 text-xs font-semibold text-muted transition-colors duration-150 hover:border-accent/40 hover:text-ink"
        data-testid="match-fallback-compact"
      >
        <UserRound className="size-3.5" /> Completa il profilo per la valutazione
      </Link>
    );
  }
  return (
    <div className="mt-4 flex flex-col gap-2 rounded-xl border border-line bg-white/[0.03] p-3 sm:flex-row sm:items-center sm:justify-between" data-testid="match-fallback">
      <p className="flex items-center gap-2 text-sm text-muted">
        <UserRound className="size-4 shrink-0 text-dim" />
        Completa il tuo profilo per verificare se hai diritto a questo bonus.
      </p>
      <Link
        to="/profile"
        className="shrink-0 rounded-lg bg-[linear-gradient(180deg,#2a6fe0,#1c60d7_45%,#123f92)] px-3 py-1.5 text-center text-sm font-semibold text-white transition-all duration-150 hover:brightness-105"
        data-testid="match-fallback-cta"
      >
        Completa il profilo
      </Link>
    </div>
  );
}
