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

/** Viste della lista «I tuoi bandi»: una sola lista con schede. */
type BonusesTab = "top" | "favorites" | "deadlines";

const TAB_TARGET: Record<BonusesTab, string> = {
  top: "in-evidenza",
  favorites: "preferiti",
  deadlines: "scadenze",
};

const QUICK_LINK_CLS =
  "inline-flex h-9 items-center justify-center rounded-lg border border-white/12 bg-white/[0.04] px-3 text-[0.8125rem] font-semibold text-ink transition-colors duration-150 hover:border-white/25 hover:bg-white/[0.08]";

/** Data leggibile: ISO → gg/mm/aaaa, altrimenti il testo del bando (es. "31/12/2026"). */
function deadlineLabel(raw: string | null | undefined): string {
  const formatted = fmtDate(raw);
  return formatted !== "—" ? formatted : raw || "—";
}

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

  // Scheda attiva della lista e scorrimento alla sezione scelta.
  const [tab, setTab] = useState<BonusesTab>("top");
  const goToTab = (next: BonusesTab) => {
    setTab(next);
    requestAnimationFrame(() =>
      document.getElementById(TAB_TARGET[next])?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
  };

  const runMatch = () => {
    if (matching) return;
    setMatching(true);
    setMatched(false);
    matchTimer.current = window.setTimeout(() => {
      setMatching(false);
      setMatched(true);
      goToTab("top");
    }, 1200);
  };

  const firstName = (profile?.full_name || user?.name || "").trim().split(" ")[0];
  const favoritesTotal = d?.favorites_total ?? (d?.favorite_bonuses ?? []).length;
  const deadlines = d?.upcoming_deadlines ?? [];
  const nextDeadline = deadlines[0];

  return (
    <div>
      {/* Promemoria delle scadenze: usa i dati già caricati da questa pagina. */}
      <DeadlineReminders deadlines={deadlines} />

      {/* 1 · Testata corta: saluto + stato in una riga */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-accent">Panoramica</p>
          <h1
            className="mt-2 font-display text-3xl font-bold leading-[1.08] text-ink sm:text-4xl"
            data-testid="dashboard-title"
          >
            {firstName ? `Ciao ${firstName}. ` : "Benvenuto in BonusRadar. "}
            <span className="text-gradient">
              {profile
                ? eligibleCount > 0
                  ? `${eligibleCount} ${isBusiness ? (eligibleCount === 1 ? "incentivo è" : "incentivi sono") : eligibleCount === 1 ? "bando è" : "bandi sono"} per te.`
                  : isBusiness
                    ? "Scopri gli incentivi per te."
                    : "Scopri i bonus per te."
                : isBusiness
                  ? "Trova gli incentivi per la tua attività."
                  : "Trova i bonus per te."}
            </span>
          </h1>
        </div>
        {!isLoading && profile && (
          <div className="flex flex-wrap items-center gap-2">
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
              <FileText className="size-4" /> PDF
            </Button>
            <Link to="/profile" className={buttonVariants({ size: "sm" })}>
              {impact.length > 0 ? `Completa profilo · ${completeness.percent}%` : `Profilo · ${completeness.percent}%`}
            </Link>
          </div>
        )}
      </div>

      {/* 2 · Blocco unico: profilo e scansione affiancati */}
      <section className="panel mt-5 overflow-hidden">
        <div className="grid grid-cols-1 xl:grid-cols-[1.15fr_1fr]">
          {isLoading ? (
            <div className="min-w-0 p-6 sm:p-7 xl:border-r xl:border-line">
              <div className="h-4 w-28 animate-pulse rounded bg-white/[0.06]" aria-hidden />
              <div className="mt-3 h-7 w-64 max-w-full animate-pulse rounded bg-white/[0.06]" aria-hidden />
              <div className="mt-5 h-10 w-44 animate-pulse rounded-xl bg-white/[0.06]" aria-hidden />
            </div>
          ) : profile ? (
            <div
              className="min-w-0 border-b border-line p-6 sm:p-7 xl:border-b-0 xl:border-r"
              data-testid="dashboard-match-summary"
            >
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-dim">Il tuo profilo</p>
              <h2 className="mt-2 font-display text-xl font-bold leading-tight text-ink sm:text-2xl">
                {impact.length > 0 ? (
                  <>
                    Ti {impact.length === 1 ? "manca 1 dato" : `mancano ${impact.length} dati`} per un match completo.
                  </>
                ) : (
                  "Profilo completo per il match."
                )}
              </h2>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <div
                  className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-white/[0.08]"
                  role="progressbar"
                  aria-valuenow={completeness.percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label="Completamento del profilo per il match"
                >
                  <div className="h-full rounded-full bg-accent" style={{ width: `${completeness.percent}%` }} />
                </div>
                <span className="text-xs text-dim">Profilo completo al {completeness.percent}%</span>
              </div>
              {impact.length > 0 ? (
                <ul className="mt-4 flex flex-wrap gap-2" data-testid="dashboard-missing-fields">
                  {impact.slice(0, 4).map((i) => (
                    <li key={i.field}>
                      <Link
                        to={i.to}
                        className="flex min-h-8 items-center gap-1.5 rounded-full border border-signal/40 bg-signal/10 px-3 py-1 text-xs font-semibold text-signal transition-colors duration-150 hover:border-accent/50 hover:text-accent"
                        data-testid={`dashboard-missing-${i.field}`}
                      >
                        {i.label}
                        <span className="font-mono text-[11px] font-normal">
                          · {i.bandi} {i.bandi === 1 ? "bando" : "bandi"}
                        </span>
                        <ArrowRight className="size-3.5" />
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-4 text-sm text-muted">
                  Nessun dato mancante: il profilo copre tutti i requisiti riconosciuti nei bandi.
                </p>
              )}
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <Link to="/profile" className={buttonVariants({ size: "sm" })} data-testid="dashboard-quick-profile">
                  {impact.length > 0 ? "Completa il profilo" : "Modifica profilo"}
                </Link>
                <Link to="/bonus?filtro=eligible" className={QUICK_LINK_CLS} data-testid="dashboard-quick-eligible">
                  Idonei per me ({eligibleCount})
                </Link>
                <Link to="/bonus?filtro=probable" className={QUICK_LINK_CLS} data-testid="dashboard-quick-probable">
                  Probabili ({probableCount})
                </Link>
              </div>
              <p className="mt-3 text-xs text-dim" data-testid="dashboard-export-hint">
                Riepilogo esiti per il commercialista: CSV o PDF con tutti i bandi del catalogo, esclusi gli scartati.
              </p>
            </div>
          ) : (
            <div className="min-w-0 border-b border-line p-6 sm:p-7 xl:border-b-0 xl:border-r" data-testid="dashboard-no-profile-banner">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-dim">Il tuo profilo</p>
              <h2 className="mt-2 font-display text-xl font-bold leading-tight text-ink sm:text-2xl">
                {isBusiness ? "Completa il profilo della tua attività." : "Completa il tuo profilo."}
              </h2>
              <p className="mt-2 text-sm text-signal">
                {isBusiness
                  ? "Completa il profilo dell'attività per verificare quali incentivi ti spettano: sede, settore e fatturato."
                  : "Completa il tuo profilo per verificare se hai diritto ai bonus del catalogo: ISEE, residenza e nucleo familiare."}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Link to="/profile" className={buttonVariants({ size: "lg" })} data-testid="cta-start-questionnaire">
                  <UserCheck className="size-4" /> Completa il tuo profilo
                </Link>
                <Link
                  to="/profile"
                  className="text-sm font-semibold text-accent hover:underline"
                  data-testid="dashboard-link-profile"
                >
                  Completa il profilo →
                </Link>
              </div>
            </div>
          )}

          <div className="flex min-w-0 flex-col justify-center gap-4 p-6 sm:p-7">
            {!isLoading && profile && (
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={runMatch}
                  disabled={matching}
                  aria-label="Scansiona il catalogo e confrontalo con il tuo profilo"
                  data-testid="cta-radar-match"
                  className={cn(
                    "group relative grid size-14 shrink-0 place-items-center overflow-hidden rounded-full text-white transition duration-200",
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
                  <p className="font-display text-sm font-bold text-ink">
                    {matching
                      ? "Scansione in corso…"
                      : matched
                        ? `${eligibleCount} idonei e ${probableCount} probabili per te`
                        : "Scansiona e trova i tuoi bonus"}
                  </p>
                  <p className="mt-0.5 text-xs text-muted">
                    {matching
                      ? "Confronto tra catalogo e profilo…"
                      : matched
                        ? "Risultati qui sotto, in evidenza."
                        : "Confrontiamo ogni bando con i tuoi dati."}
                  </p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-3 gap-2.5">
              <Stat
                testId="stat-eligible"
                label="Idonei"
                value={eligibleCount || d?.bonus_eligible}
                accent="text-positive"
                icon={CheckCircle2}
                to="/bonus?filtro=eligible"
              />
              <Stat
                testId="stat-probable"
                label="Probabili"
                value={probableCount}
                accent="text-accent"
                icon={Sparkles}
                to="/bonus?filtro=probable"
              />
              <Stat
                testId="stat-bonus-total"
                label="Catalogo"
                value={d?.bonus_total}
                accent="text-ink"
                icon={FileText}
                to="/bonus"
              />
            </div>

            {/* Registro scansione, compatto sotto i numeri */}
            <div className="flex flex-col gap-2 border-t border-line pt-4" data-testid="dashboard-scan-log">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-dim">Registro scansione</p>
                <span
                  className={cn(
                    "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold",
                    running ? "border-accent/40 bg-accent/10 text-accent" : "border-positive/30 bg-positive/10 text-positive",
                  )}
                  data-testid="dashboard-scan-status"
                >
                  {running ? "Aggiornamento in corso" : "Aggiornamento settimanale"}
                </span>
              </div>
              <p className="text-[13px] text-muted" data-testid="dashboard-last-scan">
                Ultima: {fmtDateTime(d?.last_scan_at ?? scan?.last_run_at)}
              </p>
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
          </div>
        </div>
      </section>

      {/* 3 · Una sola lista con schede: niente sezioni ripetute */}
      <div className="mb-3.5 mt-6 flex flex-wrap items-center gap-2">
        <h2 className="mr-2 font-display text-lg font-bold text-ink">I tuoi bandi</h2>
        {(
          [
            { id: "top", label: "In evidenza" },
            { id: "favorites", label: `Preferiti · ${favoritesTotal}` },
            { id: "deadlines", label: `Scadenze · ${deadlines.length}` },
          ] as { id: BonusesTab; label: string }[]
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            aria-pressed={tab === t.id}
            className={cn(
              "inline-flex h-8 items-center rounded-full border px-3 text-xs font-semibold transition-colors duration-150",
              tab === t.id
                ? "border-accent/45 bg-accent/10 text-[#8fc2ff]"
                : "border-line bg-white/[0.04] text-muted hover:border-line-strong hover:text-ink",
            )}
          >
            {t.label}
          </button>
        ))}
        <Link
          to={isBusiness ? "/bonus?audience=impresa" : "/bonus"}
          className="ml-auto flex items-center gap-1 text-sm font-semibold text-accent hover:underline"
          data-testid="link-all-bonus"
        >
          {isBusiness ? "Catalogo imprese" : "Apri catalogo"} <ArrowRight className="size-4" />
        </Link>
      </div>

      <section id="in-evidenza" className={cn("scroll-mt-24", tab !== "top" && "hidden")}>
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
      <section id="preferiti" className={cn("scroll-mt-24", tab !== "favorites" && "hidden")}>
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
        <div className="mt-3 flex justify-end">
          <Link
            to="/bonus"
            className="flex items-center gap-1 text-sm font-semibold text-accent hover:underline"
            data-testid="link-favorites-bonus"
          >
            Gestisci nel catalogo <ArrowRight className="size-4" />
          </Link>
        </div>
      </section>

      {/* Scadenze imminenti */}
      <section id="scadenze" className={cn("scroll-mt-24", tab !== "deadlines" && "hidden")}>
        <div className="flex flex-col gap-2" data-testid="dashboard-deadlines">
          {deadlines.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line bg-white/[0.03] p-6 text-sm text-muted">
              Nessuna scadenza entro 60 giorni con data dichiarata dai bandi.
            </div>
          ) : (
            deadlines.map((b) => (
              <Link
                key={b.id}
                to={`/bonus?bonus=${b.id}`}
                className="panel interactive flex items-center gap-3.5 rounded-2xl px-4 py-3.5"
                data-testid={`dashboard-deadline-${b.id}`}
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-signal/30 bg-signal/10">
                  <CalendarClock className="size-[18px] text-signal" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[15px] font-semibold text-ink">{b.title}</p>
                  <p className="mt-0.5 truncate text-[13px] text-muted">{b.authority}</p>
                </div>
                <span className="shrink-0 rounded-full border border-signal/30 bg-signal/10 px-2.5 py-0.5 text-xs font-semibold text-signal">
                  entro {deadlineLabel(b.deadline)}
                </span>
              </Link>
            ))
          )}
        </div>
      </section>

      {/* 4 · Tre schede in fondo: scadenza, documenti, preferiti */}
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="panel flex flex-col rounded-2xl p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">Prossima scadenza</p>
            <CalendarClock className="size-4 text-dim" />
          </div>
          {nextDeadline ? (
            <>
              <Link
                to={`/bonus?bonus=${nextDeadline.id}`}
                className="mt-2 truncate text-[15px] font-semibold text-ink hover:text-accent"
              >
                {nextDeadline.title}
              </Link>
              <p className="mt-0.5 truncate text-xs text-dim">
                {nextDeadline.authority} · entro {deadlineLabel(nextDeadline.deadline)}
              </p>
            </>
          ) : (
            <p className="mt-2 text-sm text-muted">Nessuna scadenza entro 60 giorni.</p>
          )}
          <button
            type="button"
            onClick={() => goToTab("deadlines")}
            className="mt-2 self-start text-xs font-semibold text-accent hover:underline"
          >
            Vedi scadenze →
          </button>
        </div>
        <Stat
          testId="stat-docs-to-sign"
          label="Documenti da firmare"
          value={d?.documents_to_sign}
          accent="text-accent"
          icon={FileSignature}
          to="/profile"
          hint="Apri profilo →"
        />
        <Stat
          testId="stat-favorites"
          label="Preferiti salvati"
          value={d?.favorites_total}
          accent="text-signal"
          icon={Heart}
          onSelect={() => goToTab("favorites")}
          hint="Vedi preferiti →"
        />
      </div>
    </div>
  );
}

/** Riga bonus con badge di matching: porta al catalogo aprendo la scheda del bonus. */
function BonusMatchRow({ bonus: b, match }: { bonus: Bonus; match: ReturnType<typeof calculateBonusMatch> }) {
  const tone =
    match.status === "eligible"
      ? "border-positive/30 bg-positive/10 text-positive"
      : match.status === "probable"
        ? "border-accent/35 bg-accent/10 text-[#8fc2ff]"
        : match.status === "maybe"
          ? "border-signal/30 bg-signal/10 text-signal"
          : "border-line bg-white/[0.04] text-muted";
  const Icon = match.status === "eligible" ? CheckCircle2 : match.status === "unknown" ? FileText : Sparkles;

  return (
    <Link
      to={`/bonus?bonus=${b.id}`}
      className="panel interactive flex items-center gap-3.5 rounded-2xl px-4 py-3.5"
      data-testid={`dashboard-bonus-${b.id}`}
    >
      <span className={cn("grid size-10 shrink-0 place-items-center rounded-xl border", tone)}>
        <Icon className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold text-ink">{b.title}</p>
        <p className="mt-0.5 truncate text-[13px] text-muted">
          {b.authority}
          {b.amount && <span> · {b.amount}</span>}
          {match.checks.length > 0 && (
            <span className="ml-2 hidden text-xs text-dim sm:inline">· {match.checks[0].label}</span>
          )}
        </p>
      </div>
      <MatchBadge result={match} />
    </Link>
  );
}

/**
 * Riquadro numerico cliccabile: `to` porta a un'altra pagina, `onSelect`
 * esegue un'azione nella stessa dashboard (apre una scheda e scorre).
 */
function Stat({
  label,
  value,
  accent,
  icon: Icon,
  testId,
  to,
  onSelect,
  hint,
}: {
  label: string;
  value: number | undefined;
  accent: string;
  icon: typeof Radar;
  testId: string;
  to?: string;
  onSelect?: () => void;
  hint?: string;
}) {
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">{label}</p>
        <Icon className="size-4 text-dim" />
      </div>
      <p className={cn("mt-2 font-display text-[28px] font-bold leading-none", accent)} data-testid={testId}>
        {value ?? "—"}
      </p>
      {hint && <p className="mt-2 text-xs font-semibold text-accent">{hint}</p>}
    </>
  );
  const cls = "panel interactive block w-full rounded-2xl p-4 text-left";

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
      onClick={onSelect}
      className={cls}
      data-testid={`${testId}-card`}
      aria-label={`${label}: vai alla sezione`}
    >
      {body}
    </button>
  );
}
