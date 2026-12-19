import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Download,
  FileSignature,
  FileText,
  Heart,
  Radar,
  Sparkles,
  UserCheck,
} from "lucide-react";
import { toast } from "sonner";
import DeadlineReminders from "@/components/DeadlineReminders";
import { Button, buttonVariants } from "@/components/ui/button";
import { MatchBadge } from "@/components/match";
import { useComuniReady } from "@/hooks/useComuni";
import { useMatchReports } from "@/hooks/useMatchReports";
import { calculateBonusMatch } from "@/lib/matching";
import { missingFieldImpact, profileCompleteness } from "@/lib/profileCompleteness";
import { compareRecommended } from "@/lib/ranking";
import { falseEligibleIds } from "@/lib/matchFeedback";
import { buildResultRows, buildResultsHtml, downloadResultsCsv, resultsFileName } from "@/lib/exportResults";
import { openPrintWindow } from "@/lib/docgen";
import { useBonuses, useDashboard, useDiscarded, useFavorites, useScanStatus } from "@/lib/queries";
import { useAuth } from "@/lib/authStore";
import { kindFromTarget } from "@/lib/userType";
import { fmtDate, fmtDateTime } from "@/lib/format";
import type { Bonus, UserProfile } from "@/lib/types";
import { cn } from "@/lib/utils";

export default function Dashboard() {
  const { data: d } = useDashboard();
  const { data: scan } = useScanStatus();
  const { data: bonuses } = useBonuses(false);
  const { data: favorites } = useFavorites();
  const { data: discarded } = useDiscarded();
  // Segnalazioni «falso idoneo» e preferiti: segnali di ordinamento (R4).
  const { reports } = useMatchReports();
  const favSet = useMemo(() => new Set(favorites ?? []), [favorites]);
  const discSet = useMemo(() => new Set(discarded ?? []), [discarded]);
  const falseEligibleSet = useMemo(() => falseEligibleIds(reports), [reports]);
  // Profilo e utente arrivano dal Google Drive dell'utente (nessun dato sul server).
  const { profile, user, isLoading } = useAuth();
  // Imprese e privati vedono la stessa pagina con contenuti e link diversi.
  const isBusiness = kindFromTarget(profile?.type) === "impresa";

  // Il matching confronta i comuni per codice ISTAT: si ricalcola quando
  // l'elenco (chunk a parte) è pronto.
  const comuniReady = useComuniReady();

  /** Matching profilo ↔ catalogo, calcolato una sola volta. */
  const matches = useMemo(() => {
    const map = new Map<string, ReturnType<typeof calculateBonusMatch>>();
    for (const b of bonuses ?? []) map.set(b.id, calculateBonusMatch((profile ?? null) as UserProfile | null, b));
    return map;
    // `comuniReady` non si legge nel corpo: cambia quando l'elenco ISTAT è
    // pronto e deve forzare il ricalcolo del matching.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bonuses, profile, comuniReady]);

  const eligibleCount = useMemo(
    () => [...matches.values()].filter((m) => m.status === "eligible").length,
    [matches],
  );
  const probableCount = useMemo(
    () => [...matches.values()].filter((m) => m.status === "probable").length,
    [matches],
  );
  const savedProfile = (profile ?? null) as UserProfile | null;
  // Completamento del profilo e bandi in attesa di un dato mancante.
  const completeness = useMemo(() => profileCompleteness(savedProfile), [savedProfile]);
  const impact = useMemo(() => missingFieldImpact(matches, savedProfile), [matches, savedProfile]);

  // Riepilogo esiti per il commercialista: tutti i bandi del catalogo tranne gli scartati.
  const exportRows = useMemo(
    () =>
      buildResultRows(
        (bonuses ?? []).flatMap((b) => {
          const match = matches.get(b.id);
          return !discSet.has(b.id) && match ? [{ bonus: b, match }] : [];
        }),
      ),
    [bonuses, discSet, matches],
  );
  const exportCsv = () => {
    downloadResultsCsv(exportRows, resultsFileName("csv"));
    toast.success("Riepilogo esiti esportato in CSV");
  };
  const exportPdf = () => {
    openPrintWindow(buildResultsHtml(exportRows, savedProfile));
  };

  const rankCtx = useMemo(
    () => ({ results: matches, favorites: favSet, discarded: discSet, reportedFalseEligible: falseEligibleSet }),
    [matches, favSet, discSet, falseEligibleSet],
  );

  // In evidenza: idonei, probabili e "da verificare" ordinati come «Consigliati»
  // (esito, affinità, preferiti e segnalazioni). Gli scartati restano fuori.
  const top = useMemo(() => {
    const pool = (bonuses ?? []).filter((b) => {
      if (discSet.has(b.id)) return false;
      const s = matches.get(b.id)?.status;
      return s === "eligible" || s === "probable" || s === "maybe";
    });
    const sorted = pool.sort((a, b) => compareRecommended(a.id, b.id, rankCtx));
    if (sorted.length > 0) return sorted.slice(0, 4);
    // senza profilo: mostra comunque gli ultimi inseriti (mai gli scartati)
    return (bonuses ?? []).filter((b) => !discSet.has(b.id)).slice(0, 4);
  }, [bonuses, matches, discSet, rankCtx]);

  const running = scan?.running ?? false;

  // Match on demand: il radar mostra il confronto in corso e poi porta ai
  // risultati. I dati sono gli stessi che la pagina calcola già; l'attesa
  // copre il passaggio e rende evidente cosa è appena successo.
  const [matching, setMatching] = useState(false);
  const [matched, setMatched] = useState(false);
  const matchTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (matchTimer.current) window.clearTimeout(matchTimer.current);
    },
    [],
  );

  const runMatch = () => {
    if (matching) return;
    setMatching(true);
    setMatched(false);
    matchTimer.current = window.setTimeout(() => {
      setMatching(false);
      setMatched(true);
      document.getElementById("in-evidenza")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 1200);
  };

  return (
    <div>
      {/* Promemoria delle scadenze: usa i dati già caricati da questa pagina. */}
      <DeadlineReminders deadlines={d?.upcoming_deadlines ?? []} />
      <section className="panel relative overflow-hidden p-6 pb-5 sm:p-10 sm:pb-6 animate-rise">
        <div className="bg-grid-paper absolute inset-0" />
        <div className="pointer-events-none absolute -right-24 -top-24 size-80 rounded-full border border-accent/15">
          <div className="absolute inset-8 rounded-full border border-accent/15" />
          <div className="absolute inset-16 rounded-full border border-accent/20" />
          <div
            className={cn("absolute inset-0 rounded-full", running && "animate-radar")}
            style={{ background: "conic-gradient(from 0deg, rgba(28,96,215,0.18), transparent 25%)" }}
          />
        </div>
        <div className="relative max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-accent">
            {profile?.full_name || user?.name
              ? `Buongiorno, ${(profile?.full_name || user?.name || "").split(" ")[0]}`
              : "Benvenuto in BonusRadar"}
          </p>
          <h1 className="mt-3 font-display text-4xl font-bold leading-[1.05] text-ink sm:text-5xl" data-testid="dashboard-title">
            <span className="text-gradient">
              {isBusiness ? "Incentivi, contributi, scadenze." : "Pratiche, preferiti, scadenze."}
            </span>
          </h1>
          <p className="mt-4 text-muted">
            {isBusiness
              ? "Confrontiamo ogni settimana i bandi per imprese con i dati della tua attività: qui trovi gli incentivi più compatibili, i preferiti e le scadenze imminenti."
              : "Confrontiamo ogni settimana i requisiti dei bandi con il tuo profilo: qui trovi i bonus più compatibili, i preferiti e le scadenze imminenti."}
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-4">
            {isLoading ? (
              // Profilo in lettura dal Drive: niente CTA "completa il profilo",
              // che sparirebbe un istante dopo.
              <div className="h-11 w-52 animate-pulse rounded-md bg-white/[0.06]" aria-hidden />
            ) : !profile ? (
              <Link to="/profile" className={buttonVariants({ size: "lg" })} data-testid="cta-start-questionnaire">
                <UserCheck className="size-4" /> Completa il tuo profilo
              </Link>
            ) : (
              <>
                <button
                  type="button"
                  onClick={runMatch}
                  disabled={matching}
                  aria-label="Scansiona il catalogo e confrontalo con il tuo profilo"
                  data-testid="cta-radar-match"
                  className={cn(
                    "group relative grid size-16 shrink-0 place-items-center overflow-hidden rounded-full text-white transition duration-200",
                    "bg-[linear-gradient(180deg,#2a6fe0_0%,#1c60d7_45%,#123f92_100%)] shadow-[0_10px_30px_-12px_rgba(28,96,215,0.85)]",
                    "hover:brightness-105 hover:shadow-[0_14px_34px_-10px_rgba(28,96,215,0.9)] active:brightness-95",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas",
                    matching ? "cursor-progress" : "cursor-pointer",
                  )}
                >
                  {(matching || running) && (
                    <span
                      className="pointer-events-none absolute inset-0 animate-radar rounded-full"
                      style={{ background: "conic-gradient(from 0deg, rgba(255,255,255,0.6), transparent 30%)" }}
                    />
                  )}
                  <Radar className={cn("relative size-6", matching && "animate-pulse")} />
                </button>
                <div className="min-w-0" aria-live="polite" data-testid="dashboard-match-caption">
                  <p className="font-display text-base font-bold text-ink">
                    {matching
                      ? "Scansione in corso…"
                      : matched
                        ? `${eligibleCount} idonei e ${probableCount} probabili per te`
                        : "Scansiona e trova i tuoi bonus"}
                  </p>
                  <p className="mt-0.5 text-sm text-muted">
                    {matching
                      ? "Confronto tra catalogo e profilo…"
                      : matched
                        ? "Risultati qui sotto, in evidenza."
                        : "Confrontiamo ogni bando con i tuoi dati."}
                  </p>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Registro scansione, inglobato nell'hero: una riga compatta */}
        <div
          className="relative mt-10 flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-center sm:gap-6"
          data-testid="dashboard-scan-log"
        >
        <div className="shrink-0">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-dim">Registro scansione</p>
          <p className="text-[13px] text-muted" data-testid="dashboard-last-scan">
            Ultima: {fmtDateTime(d?.last_scan_at ?? scan?.last_run_at)}
          </p>
        </div>
        <div className="min-w-0 flex-1 border-line sm:border-l sm:pl-6">
          {running ? (
            <p className="truncate font-mono text-[11px] text-accent" data-testid="dashboard-scan-phase-log">
              {scan?.phase || "Scansione in corso…"}
            </p>
          ) : (scan?.log ?? []).length > 0 ? (
            <p className="truncate font-mono text-[11px] text-muted" data-testid="dashboard-scan-last-line">
              {(scan?.log ?? [])[(scan?.log ?? []).length - 1]}
            </p>
          ) : (
            <p className="truncate font-mono text-[11px] text-dim" data-testid="dashboard-scan-idle">
              Scansione automatica settimanale dello scraper · nessuna esecuzione manuale
            </p>
          )}
        </div>
        <span
          className={cn(
            "shrink-0 self-start rounded-full border px-2.5 py-0.5 text-[11px] font-semibold sm:self-center",
            running ? "border-accent/40 bg-accent/10 text-accent" : "border-positive/30 bg-positive/10 text-positive",
          )}
          data-testid="dashboard-scan-status"
        >
          {running ? "Aggiornamento in corso" : "Aggiornamento settimanale"}
        </span>
        </div>
      </section>

      <section className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat testId="stat-eligible" label="Idonei per te" value={eligibleCount || d?.bonus_eligible} accent="text-positive" icon={CheckCircle2} to="/bonus?filtro=eligible" />
        <Stat testId="stat-favorites" label="Preferiti salvati" value={d?.favorites_total} accent="text-signal" icon={Heart} scrollTo="preferiti" />
        <Stat testId="stat-docs-to-sign" label="Documenti da firmare" value={d?.documents_to_sign} accent="text-accent" icon={FileSignature} to="/profile" />
        <Stat testId="stat-bonus-total" label="Bonus nel catalogo" value={d?.bonus_total} accent="text-ink" icon={Sparkles} to="/bonus" />
      </section>

      {!isLoading && profile && (
        <section
          className="mt-6 rounded-2xl border border-line bg-white/[0.03] p-4 sm:p-5"
          data-testid="dashboard-match-summary"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold uppercase tracking-[0.16em] text-accent">Match col profilo</p>
              <h2 className="mt-1 font-display text-lg font-bold text-ink">
                Profilo completo al {completeness.percent}% · {eligibleCount} idonei, {probableCount} probabili
              </h2>
              <div
                className="mt-3 h-2 max-w-md rounded-full bg-white/[0.08]"
                role="progressbar"
                aria-valuenow={completeness.percent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Completamento del profilo per il match"
              >
                <div className="h-2 rounded-full bg-accent" style={{ width: `${completeness.percent}%` }} />
              </div>
              {impact.length > 0 ? (
                <ul className="mt-3 flex flex-wrap gap-2" data-testid="dashboard-missing-fields">
                  {impact.slice(0, 4).map((i) => (
                    <li key={i.field}>
                      <Link
                        to={i.to}
                        className="flex min-h-8 items-center gap-1.5 rounded-full border border-signal/40 bg-signal/10 px-3 py-1 text-xs font-semibold text-signal transition-colors duration-150 hover:border-accent/50 hover:text-accent"
                        data-testid={`dashboard-missing-${i.field}`}
                      >
                        {i.label}
                        <span className="font-mono text-[11px] font-normal">· {i.bandi} {i.bandi === 1 ? "bando" : "bandi"}</span>
                        <ArrowRight className="size-3.5" />
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 text-sm text-muted">
                  Nessun dato mancante: il profilo copre tutti i requisiti riconosciuti nei bandi.
                </p>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to="/bonus?filtro=eligible"
                className={buttonVariants({ size: "sm" })}
                data-testid="dashboard-quick-eligible"
              >
                Idonei per me ({eligibleCount})
              </Link>
              <Link
                to="/bonus?filtro=probable"
                className={buttonVariants({ variant: "outline", size: "sm" })}
                data-testid="dashboard-quick-probable"
              >
                Probabili ({probableCount})
              </Link>
              <Link
                to="/profile"
                className={buttonVariants({ variant: "outline", size: "sm" })}
                data-testid="dashboard-quick-profile"
              >
                Modifica profilo
              </Link>
              <Button
                variant="outline"
                size="sm"
                onClick={exportCsv}
                disabled={exportRows.length === 0}
                title="Scarica il riepilogo esiti in CSV per il commercialista"
                data-testid="btn-export-results-csv"
              >
                <Download className="size-4" /> Esporta CSV
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={exportPdf}
                disabled={exportRows.length === 0}
                title="Stampa o salva in PDF il riepilogo esiti"
                data-testid="btn-export-results-pdf"
              >
                <FileText className="size-4" /> Esporta PDF
              </Button>
            </div>
          </div>
          <p className="mt-3 text-xs text-dim" data-testid="dashboard-export-hint">
            Riepilogo esiti per il commercialista: CSV o PDF con tutti i bandi del catalogo, esclusi gli scartati.
          </p>
        </section>
      )}

      {!isLoading && !profile && (
        <section className="mt-6" data-testid="dashboard-no-profile-banner">
          <div className="rounded-2xl border border-signal/30 bg-signal/10 p-4 sm:flex sm:items-center sm:justify-between">
            <p className="text-sm text-signal">
              {isBusiness
                ? "Completa il profilo dell'attività per verificare quali incentivi ti spettano: sede, settore e fatturato."
                : "Completa il tuo profilo per verificare se hai diritto ai bonus del catalogo: ISEE, residenza e nucleo familiare."}
            </p>
            <Link to="/profile" className="mt-3 block shrink-0 text-sm font-semibold text-accent hover:underline sm:mt-0" data-testid="dashboard-link-profile">
              Completa il profilo →
            </Link>
          </div>
        </section>
      )}

      <section id="in-evidenza" className="mt-8 scroll-mt-24">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-display text-xl font-bold text-ink">In evidenza per te</h2>
          <Link
            to={isBusiness ? "/bonus?audience=impresa" : "/bonus"}
            className="flex items-center gap-1 text-sm text-accent hover:underline"
            data-testid="link-all-bonus"
          >
            {isBusiness ? "Catalogo imprese" : "Tutto il catalogo"} <ArrowRight className="size-4" />
          </Link>
        </div>
        <div className="flex flex-col gap-2" data-testid="dashboard-top-bonus">
          {top.length === 0 && (
            <div className="rounded-xl border border-dashed border-line bg-white/[0.03] p-6 text-sm text-muted">
              Catalogo in aggiornamento: torna tra poco.
            </div>
          )}
          {top.map((b) => (
            <BonusMatchRow
              key={b.id}
              bonus={b}
              match={matches.get(b.id) ?? calculateBonusMatch((profile ?? null) as UserProfile | null, b)}
            />
          ))}
        </div>
      </section>

      {/* Preferiti con matching */}
      <section className="mt-8">
        <div id="preferiti" className="mb-3 flex scroll-mt-24 items-center justify-between">
          <h2 className="font-display text-xl font-bold text-ink">I tuoi preferiti</h2>
          <Link to="/bonus" className="flex items-center gap-1 text-sm text-accent hover:underline" data-testid="link-favorites-bonus">
            Gestisci nel catalogo <ArrowRight className="size-4" />
          </Link>
        </div>
        <div className="flex flex-col gap-2" data-testid="dashboard-favorites">
          {(d?.favorite_bonuses ?? []).length === 0 ? (
            <div className="rounded-xl border border-dashed border-line bg-white/[0.03] p-6 text-sm text-muted">
              Nessun preferito salvato: nel catalogo premi l'icona ♥ sui bonus che ti interessano.
            </div>
          ) : (
            d?.favorite_bonuses.map((b) => (
              <BonusMatchRow
                key={b.id}
                bonus={b}
                match={matches.get(b.id) ?? calculateBonusMatch((profile ?? null) as UserProfile | null, b)}
              />
            ))
          )}
        </div>
      </section>

      {/* Scadenze imminenti */}
      <section id="scadenze" className="mt-8 scroll-mt-24">
        <h2 className="font-display text-xl font-bold text-ink">Scadenze imminenti</h2>
        <div className="mt-3 flex flex-col gap-2" data-testid="dashboard-deadlines">
          {(d?.upcoming_deadlines ?? []).length === 0 ? (
            <div className="rounded-xl border border-dashed border-line bg-white/[0.03] p-6 text-sm text-muted">
              Nessuna scadenza entro 60 giorni con data dichiarata dai bandi.
            </div>
          ) : (
            d?.upcoming_deadlines.map((b) => (
              <Link
                key={b.id}
                to={`/bonus?bonus=${b.id}`}
                className="panel interactive flex items-center gap-4 rounded-xl p-4"
                data-testid={`dashboard-deadline-${b.id}`}
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-signal/10">
                  <CalendarClock className="size-5 text-signal" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-ink">{b.title}</p>
                  <p className="text-sm text-muted">{b.authority}</p>
                </div>
                <span className="shrink-0 rounded-full border border-signal/30 bg-signal/10 px-2.5 py-0.5 text-xs font-semibold text-signal">
                  entro {fmtDate(b.deadline)}
                </span>
              </Link>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

/** Riga bonus con badge di matching: porta al catalogo aprendo la scheda del bonus. */
function BonusMatchRow({ bonus: b, match }: { bonus: Bonus; match: ReturnType<typeof calculateBonusMatch> }) {
  return (
    <Link
      to={`/bonus?bonus=${b.id}`}
      className="panel interactive group flex items-center justify-between gap-4 rounded-xl p-4"
      data-testid={`dashboard-bonus-${b.id}`}
    >
      <div className="min-w-0">
        <p className="truncate font-medium text-ink">{b.title}</p>
        <p className="truncate text-sm text-muted">
          {b.authority}
          {match.checks.length > 0 && (
            <span className="ml-2 hidden text-xs text-dim sm:inline">
              · {match.checks[0].label}
            </span>
          )}
        </p>
      </div>
      <MatchBadge result={match} />
    </Link>
  );
}

/**
 * Riquadro numerico cliccabile: `to` porta a un'altra pagina, `scrollTo`
 * scorre alla sezione della stessa dashboard (preferiti, in evidenza…).
 */
function Stat({
  label,
  value,
  accent,
  icon: Icon,
  testId,
  to,
  scrollTo,
}: {
  label: string;
  value: number | undefined;
  accent: string;
  icon: typeof Radar;
  testId: string;
  to?: string;
  scrollTo?: string;
}) {
  const body = (
    <>
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted">{label}</p>
        <Icon className="size-4 text-dim" />
      </div>
      <p className={cn("mt-3 font-display text-3xl font-bold", accent)} data-testid={testId}>
        {value ?? "—"}
      </p>
    </>
  );
  const cls = "panel interactive block w-full rounded-xl p-4 text-left transition-colors duration-150";

  if (to) {
    return (
      <Link to={to} className={cls} data-testid={`${testId}-card`} aria-label={`${label}: apri`}>
        {body}
      </Link>
    );
  }
  return (
    <button
      type="button"
      onClick={() => document.getElementById(scrollTo ?? "")?.scrollIntoView({ behavior: "smooth", block: "start" })}
      className={cls}
      data-testid={`${testId}-card`}
      aria-label={`${label}: vai alla sezione`}
    >
      {body}
    </button>
  );
}
