import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Building2,
  LogIn,
  Sparkles,
  UserPlus,
  UserRound,
} from "lucide-react";
import BrandLockup from "@/components/BrandLockup";
import PwaInstall from "@/components/PwaInstall";
import { Button, buttonVariants } from "@/components/ui/button";
import { Reveal } from "@/components/Reveal";
import LiveScan, { demoMatches } from "@/pages/LiveScan";
import { MatchBadge, MatchChecks } from "@/components/match";
import { useCatalogStats, useScraperCatalog } from "@/lib/queries";
import type { CatalogSource } from "@/lib/types";
import { fmtDate } from "@/lib/format";
import { usePrefersReducedMotion, useScrollProgress } from "@/hooks/motion";
import { setPendingKind, type UserKind } from "@/lib/userType";
import { cn } from "@/lib/utils";

/**
 * Fonti di riserva: si usano solo finché il catalogo non espone `sources`.
 * L'elenco vero viaggia con lo snapshot dello scraper, così schede e numeri
 * della landing seguono ogni run senza modifiche al bundle.
 */
export const FALLBACK_SOURCES: CatalogSource[] = [
  { name: "INPS", scope: "Prestazioni e sussidi nazionali", url: "https://www.inps.it" },
  { name: "Agenzia delle Entrate", scope: "Detrazioni e agevolazioni fiscali", url: "https://www.agenziaentrate.gov.it" },
  { name: "Comune di Genova", scope: "Avvisi e bandi comunali", url: "https://www.comune.genova.it" },
  { name: "Regione Liguria", scope: "Bandi e avvisi regionali", url: "https://www.regione.liguria.it" },
  { name: "incentivi.gov.it", scope: "Incentivi nazionali per imprese e cittadini", url: "https://incentivi.gov.it" },
];

/** Sezioni della storytelling (ordine = Parte 2.1, 4 chiare + 4 scure). */
const RAIL = [
  { id: "hero", label: "Radar" },
  { id: "problema", label: "Problema" },
  { id: "metodo", label: "Metodo" },
  { id: "scansione", label: "Scansione" },
  { id: "profilo", label: "Profilo" },
  { id: "privacy", label: "Privacy" },
  { id: "inizia", label: "Inizia" },
];

export default function Landing() {
  const nav = useNavigate();
  const reduced = usePrefersReducedMotion();
  const progress = useScrollProgress();
  const { data: catalog } = useScraperCatalog();
  // Memoizzato: un `?? []` inline creerebbe un array nuovo a ogni render e
  // invaliderebbe i useMemo dipendenti da `bonuses`.
  const bonuses = useMemo(() => catalog?.bonuses ?? [], [catalog]);
  // Fonti dell'ultimo snapshot: hero e sezione "Scansione" leggono il numero
  // di portali da qui.
  const sources = useMemo<CatalogSource[]>(
    () => (catalog?.sources?.length ? catalog.sources : FALLBACK_SOURCES),
    [catalog],
  );
  // Numeri veri: la RPC `catalog_stats()` legge il database (fonti abilitate e
  // `ok` in `catalog_sources`, bandi in `bonuses`) e si rilegge mentre la
  // pagina resta aperta. Se la RPC non risponde si usa lo snapshot dello
  // scraper, che conta le stesse fonti.
  const { data: stats } = useCatalogStats();
  const portalCount =
    stats?.sources_total ??
    catalog?.stats?.sources_total ??
    stats?.sources ??
    catalog?.stats?.sources ??
    sources.length;
  const openCount = stats?.active ?? catalog?.stats?.active ?? catalog?.count ?? bonuses.length;

  const [scrolled, setScrolled] = useState(false);
  const [showTop, setShowTop] = useState(false);
  useEffect(() => {
    const onScroll = () => {
      setScrolled(window.scrollY > 24);
      // Il pulsante "torna su" appare solo a pagina già scorsa,
      // così non copre i contenuti iniziali.
      setShowTop(window.scrollY > window.innerHeight * 0.8);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Scroll-spy del rail: la sezione attiva è quella al centro del viewport
  const [active, setActive] = useState("hero");
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const els = RAIL.map((r) => document.getElementById(r.id)).filter((el): el is HTMLElement => el !== null);
    if (els.length === 0) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setActive(e.target.id);
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);

  // La striscia mobile scorre da sola: la pillola della sezione attiva resta
  // sempre visibile al bordo sinistro. Si muove solo la striscia, mai la pagina.
  const stripRow = useRef<HTMLDivElement>(null);
  const pills = useRef<Record<string, HTMLAnchorElement | null>>({});
  useEffect(() => {
    const row = stripRow.current;
    const pill = pills.current[active];
    // Con la striscia nascosta (schermi larghi) non c'è niente da allineare.
    if (!row || !pill || row.clientWidth === 0) return;
    const offset = pill.getBoundingClientRect().left - row.getBoundingClientRect().left;
    // 16 px = padding sinistro della striscia (px-4).
    const left = row.scrollLeft + offset - 16;
    row.scrollTo({ left: Math.max(0, left), behavior: reduced ? "auto" : "smooth" });
  }, [active, reduced]);

  // Il titolo della scheda dice dove sei: utile a chi salva o condivide il link.
  useEffect(() => {
    const previous = document.title;
    return () => {
      document.title = previous;
    };
  }, []);
  useEffect(() => {
    const label = RAIL.find((r) => r.id === active)?.label;
    document.title = active === "hero" || !label ? "BonusRadar" : `BonusRadar — ${label}`;
  }, [active]);

  const activeIndex = Math.max(0, RAIL.findIndex((r) => r.id === active));
  const activeLabel = RAIL[activeIndex]?.label ?? RAIL[0].label;

  const profileMatches = useMemo(() => demoMatches(bonuses, 3), [bonuses]);

  return (
    <div className="min-h-svh bg-canvas text-ink">
      {/* Primo Tab da tastiera: salta le barre fisse e va al contenuto. */}
      <a
        href="#contenuto"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-lg focus:bg-accent focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white focus:outline-none"
        data-testid="landing-skip"
      >
        Vai al contenuto
      </a>
      {/* ================= HEADER FISSO ================= */}
      <header
        className={cn(
          "fixed inset-x-0 top-0 z-50 transition-all duration-300",
          scrolled ? "border-b border-white/10 bg-[#04070f]/85 backdrop-blur-xl" : "border-b border-transparent",
        )}
        data-testid="landing-header"
      >
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-4 sm:px-8">
          <a href="#hero" className="flex items-center" data-testid="landing-brand">
            <BrandLockup />
          </a>
          <nav
            aria-label="Segnalibri delle sezioni"
            className="hidden items-center gap-5 text-[0.8125rem] text-muted lg:flex"
            data-testid="landing-nav"
          >
            {RAIL.map((s) => (
              <a
                key={s.id}
                href={`#${s.id}`}
                aria-current={active === s.id ? "true" : undefined}
                className={cn(
                  "relative py-1 transition-colors hover:text-accent",
                  active === s.id &&
                    "font-semibold text-accent after:absolute after:inset-x-0 after:-bottom-0.5 after:h-px after:bg-accent",
                )}
                data-testid={`landing-nav-${s.id}`}
              >
                {s.label}
              </a>
            ))}
          </nav>
          <div className="flex items-center gap-2">
            <Link to={`/auth?returnTo=${encodeURIComponent("/dashboard")}`} data-testid="landing-login">
              <Button variant="ghost" size="sm">
                <LogIn className="size-4" /> Accedi
              </Button>
            </Link>
            <Link to={`/auth?returnTo=${encodeURIComponent("/dashboard")}&mode=signup`} data-testid="landing-signup">
              <Button size="sm">Registrati</Button>
            </Link>
          </div>
        </div>
        {/* Barra di progresso di lettura */}
        <div className="h-px w-full bg-white/5">
          <div
            className="h-px bg-[linear-gradient(90deg,#4c86e8,#1c60d7)] transition-[width] duration-150"
            style={{ width: `${progress * 100}%` }}
            data-testid="landing-progress"
          />
        </div>
        {/* Segnalibri: su schermi stretti il rail laterale non c'è, quindi le
            sezioni restano raggiungibili da qui. */}
        <nav
          aria-label="Vai a una sezione"
          className={cn(
            "border-t border-white/5 backdrop-blur-xl transition-colors duration-300 lg:hidden",
            scrolled ? "bg-[#04070f]/85" : "bg-[#04070f]/45",
          )}
          data-testid="landing-bookmarks"
        >
          <div
            ref={stripRow}
            className="mx-auto flex w-full max-w-6xl items-center gap-1.5 overflow-x-auto px-4 py-2 sm:px-8 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {RAIL.map((s) => {
              const on = active === s.id;
              return (
                <a
                  key={s.id}
                  ref={(el) => {
                    pills.current[s.id] = el;
                  }}
                  href={`#${s.id}`}
                  aria-current={on ? "true" : undefined}
                  className={cn(
                    "shrink-0 rounded-full border px-3 py-1 text-xs font-semibold transition-colors",
                    on
                      ? "border-accent/60 bg-accent/15 text-accent"
                      : "border-white/10 text-muted hover:border-accent/40 hover:text-accent",
                  )}
                  data-testid={`landing-bookmark-${s.id}`}
                >
                  {s.label}
                </a>
              );
            })}
          </div>
        </nav>
      </header>

      {/* ================= RAIL SEZIONI (destro) ================= */}
      {/* Da 1400 px: a 1280 il rail coprirebbe il testo (colonna larga 1152 px). */}
      <nav
        aria-label="Sezioni della pagina"
        className="fixed right-5 top-1/2 z-40 hidden -translate-y-1/2 flex-col items-end gap-2 min-[1400px]:flex"
        data-testid="landing-rail"
      >
        {RAIL.map((s) => {
          const on = active === s.id;
          return (
            <a
              key={s.id}
              href={`#${s.id}`}
              className="group flex items-center gap-3 rounded-full py-1.5 pl-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
              aria-current={on ? "true" : undefined}
            >
              <span
                className={cn(
                  "text-[0.6875rem] font-semibold uppercase tracking-[0.16em] transition-all duration-300",
                  on
                    ? "text-accent opacity-100"
                    : "text-dim opacity-60 group-hover:text-accent group-hover:opacity-100",
                )}
              >
                {s.label}
              </span>
              <span
                className={cn(
                  "rounded-full transition-all duration-300",
                  on ? "h-6 w-[6px] bg-accent shadow-[0_0_10px_rgba(28,96,215,0.8)]" : "h-[1.5px] w-4 bg-white/25",
                )}
              />
            </a>
          );
        })}
      </nav>

      <main id="contenuto" className="scroll-mt-24">
      {/* ================= SLIDE 1 · HERO (DARK) ================= */}
      <section id="hero" className="slide section-dark pt-28" data-testid="landing-hero">
        <div className="grid-fade pointer-events-none absolute inset-0" />
        {/* Orbe radar in parallasse a destra */}
        <div
          className={cn(
            "pointer-events-none absolute -right-24 top-1/2 hidden size-[26rem] -translate-y-1/2 lg:block",
            !reduced && "parallax-slow",
          )}
          aria-hidden="true"
        >
          <div className="absolute inset-0 rounded-full border border-accent/20" />
          <div className="absolute inset-[12%] rounded-full border border-accent/15" />
          <div className="absolute inset-[26%] rounded-full border border-accent/10" />
          <div className="absolute inset-0 overflow-hidden rounded-full">
            <div className="radar-sweep absolute inset-0 opacity-60" />
          </div>
          <span className="absolute left-[58%] top-[30%] size-2 animate-pulse rounded-full bg-accent shadow-[0_0_10px_rgba(28,96,215,0.9)]" />
          <span className="absolute left-[34%] top-[62%] size-1.5 animate-pulse rounded-full bg-positive" />
        </div>

        <div className="relative mx-auto w-full max-w-6xl px-4 sm:px-8">
          <Reveal>
            <span className="chip" data-testid="landing-eyebrow">
              <span className="size-1.5 animate-pulse-dot rounded-full bg-positive" />
              Bonus e bandi · Italia
            </span>
          </Reveal>

          <Reveal delay={90}>
            <h1
              className="mt-6 max-w-3xl font-display text-4xl font-bold leading-[1.06] text-ink sm:text-6xl"
              data-testid="landing-title"
            >
              Tutti i bonus a cui hai diritto,
              <br />
              <span className="text-gradient">senza perderti nessuno.</span>
            </h1>
          </Reveal>

          <Reveal delay={180}>
            <p className="mt-6 max-w-2xl text-lg leading-relaxed text-muted" data-testid="landing-subtitle">
              BonusRadar scansiona ogni settimana portali istituzionali, agenzie nazionali, regioni e comuni — filtra
              i bonus compatibili con il tuo profilo ISEE e prepara le domande precompilate pronte per la firma.
            </p>
          </Reveal>

          {/* Scelta immediata del pubblico: apre il catalogo già filtrato e
              ricorda la scelta per precompilare il profilo. */}
          <Reveal delay={320}>
            <div className="mt-8 grid max-w-xl gap-3 sm:grid-cols-2" data-testid="landing-audience">
              {(["persona", "impresa"] as UserKind[]).map((kind) => {
                const Icon = kind === "persona" ? UserRound : Building2;
                return (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => {
                      setPendingKind(kind);
                      nav(`/bonus?audience=${kind}`);
                    }}
                    className="panel interactive group flex h-full items-start gap-3 rounded-2xl p-5 text-left"
                    data-testid={`landing-audience-${kind}`}
                  >
                    <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-accent/10">
                      <Icon className="size-5 text-accent" />
                    </span>
                    <span className="min-w-0">
                      <span className="block font-display text-base font-bold text-ink">
                        {kind === "persona" ? "Sono un cittadino" : "Sono un'impresa"}
                      </span>
                      <span className="mt-1 block text-sm leading-relaxed text-muted">
                        {kind === "persona"
                          ? "Assegno unico, casa, figli e lavoro: i contributi per privati e famiglie."
                          : "Credito, voucher e contributi per aziende, artigiani e professionisti."}
                      </span>
                      <span className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-accent">
                        {kind === "persona" ? "Vedi i bandi per privati" : "Vedi i bandi per imprese"}
                        <ArrowRight className="size-3.5 transition-transform duration-150 group-hover:translate-x-0.5" />
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </Reveal>

          {/* CTA finali dello hero: qui la slide termina (niente statistiche) */}
          <Reveal delay={400}>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link to={`/auth?returnTo=${encodeURIComponent("/dashboard")}&mode=signup`} data-testid="landing-cta-signup">
                <Button size="lg">
                  <UserPlus className="size-4" /> Crea il tuo profilo
                </Button>
              </Link>
              <Link to="/bonus" data-testid="landing-cta-catalog">
                <Button variant="outline" size="lg">
                  <Sparkles className="size-4" /> Esplora il catalogo
                </Button>
              </Link>
            </div>
          </Reveal>
        </div>

        {/* Indicatore "Scorri" */}
        <a
          href="#problema"
          className="absolute bottom-6 left-1/2 flex -translate-x-1/2 flex-col items-center gap-1.5 text-[0.6875rem] uppercase tracking-[0.22em] text-dim transition-colors hover:text-accent"
          data-testid="landing-scroll-indicator"
        >
          Scorri
          <ArrowDown className={cn("size-4", !reduced && "animate-bounce")} />
        </a>
      </section>

      {/* ================= SLIDE 2 · PROBLEMA (LIGHT) ================= */}
      <section id="problema" className="slide-compact section-light" data-testid="landing-problema">
        <div className="mx-auto w-full max-w-6xl px-4 sm:px-8">
          <div className="grid items-center gap-10 lg:grid-cols-[1.3fr_1fr]">
            <div>
              <Reveal>
                <p className="eyebrow">Il problema</p>
              </Reveal>
              <Reveal delay={90}>
                <h2 className="mt-4 font-display text-3xl font-bold leading-[1.1] text-ink sm:text-5xl">
                  Ogni anno lasci sul tavolo migliaia di euro di bandi a cui hai già diritto.
                </h2>
              </Reveal>
              <Reveal delay={180}>
                <p className="mt-5 max-w-2xl text-lg leading-relaxed text-muted">
                  I bandi nascono su gare diverse, con scadenze diverse e linguaggi tecnici. Nessuno li raccoglie in un
                  posto solo: cercarli uno a uno richiede ore, e quasi sempre arrivi tardi.
                </p>
              </Reveal>
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1">
              {[
                { value: String(portalCount), label: "portali istituzionali scansionati" },
                { value: String(openCount), label: "bandi aperti" },
              ].map((f, i) => (
                <Reveal key={f.label} delay={i * 100}>
                  <div className="panel flex items-baseline gap-4 px-5 py-4 sm:flex-col sm:items-start sm:gap-1">
                    <span className="font-display text-4xl font-bold text-accent">{f.value}</span>
                    <span className="text-sm text-muted">{f.label}</span>
                  </div>
                </Reveal>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ================= SLIDE 3 · METODO (LIGHT) ================= */}
      <section id="metodo" className="slide-compact section-light" data-testid="landing-metodo">
        <div className="mx-auto w-full max-w-6xl px-4 sm:px-8">
          <Reveal>
            <p className="eyebrow">Il metodo</p>
          </Reveal>
          <Reveal delay={90}>
            <h2 className="mt-4 max-w-3xl font-display text-3xl font-bold leading-[1.1] text-ink sm:text-5xl" data-testid="landing-how-title">
              Tre passaggi. Nessun modulo da interpretare.
            </h2>
          </Reveal>
          <div className="mt-10 grid gap-4 md:grid-cols-3">
            {[
              {
                n: "01",
                title: "Radar settimanale",
                text: "Lo scraper rilegge i portali istituzionali, deduplica gli avvisi e verifica le scadenze: il catalogo si aggiorna da solo ogni lunedì.",
              },
              {
                n: "02",
                title: "Profilo & compatibilità",
                text: "ISEE, nucleo familiare, residenza e condizione lavorativa diventano un filtro: vedi solo i bonus per cui sei davvero idoneo.",
              },
              {
                n: "03",
                title: "Scadenze e documenti sempre sott'occhio",
                text: "Ogni bando riporta requisiti, importo e scadenza. La generazione automatica della domanda precompilata è in arrivo.",
              },
            ].map((s, i) => (
              <Reveal key={s.n} delay={i * 100}>
                <article className="panel interactive h-full rounded-2xl p-6" data-testid="landing-how-card">
                  <span className="font-mono text-sm font-semibold tracking-[0.2em] text-accent">{s.n}</span>
                  <h3 className="mt-3 font-display text-lg font-bold text-ink">{s.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted">{s.text}</p>
                </article>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* ================= SLIDE 4 · SCANSIONE (DARK — live scan) ================= */}
      <section id="scansione" className="slide section-dark" data-testid="landing-scansione">
        <div className="mx-auto w-full max-w-6xl px-4 sm:px-8">
          <div className="mb-8 max-w-3xl">
            <Reveal>
              <h2 className="font-display text-3xl font-bold leading-[1.1] text-ink sm:text-5xl" data-testid="landing-scan-title">
                Il radar che non dorme:
                <br />
                <span className="text-gradient">scansione in tempo reale.</span>
              </h2>
            </Reveal>
            <Reveal delay={100}>
              <p className="mt-4 max-w-2xl text-lg leading-relaxed text-muted">
                Ogni lunedì il terminale parte da solo: {portalCount} portali, deduplica, scadenze, confronto con il
                profilo. Qui sotto lo vedi girare.
              </p>
            </Reveal>
          </div>
          <Reveal delay={160}>
            <LiveScan bonuses={bonuses} sources={sources} quality={catalog?.quality} />
          </Reveal>
        </div>
      </section>

      {/* ================= SLIDE 5 · PROFILO (LIGHT) ================= */}
      <section id="profilo" className="slide section-light" data-testid="landing-profilo">
        <div className="mx-auto w-full max-w-6xl px-4 sm:px-8">
          <div className="grid items-start gap-10 lg:grid-cols-[0.9fr_1.1fr]">
            <div className="min-w-0">
              <Reveal>
                <h2 className="font-display text-3xl font-bold leading-[1.1] text-ink sm:text-5xl">
                  Il tuo profilo diventa un filtro intelligente.
                </h2>
              </Reveal>
              <Reveal delay={90}>
                <p className="mt-4 text-lg leading-relaxed text-muted">
                  Compili il profilo una volta sola: da quel momento ogni bando viene valutato contro i tuoi dati reali.
                </p>
              </Reveal>
              {/* Valori di esempio, non del visitatore: la slide spiega il filtro. */}
              <p className="mt-8 text-xs font-semibold uppercase tracking-[0.16em] text-dim">Esempio di profilo</p>
              <div className="mt-3 grid grid-cols-2 gap-3">
                {[
                  { k: "ISEE", v: "18.500 €", d: "soglia di accesso a quasi tutti i bonus" },
                  { k: "Nucleo", v: "3 persone · 1 figlio", d: "componenti e carichi a carico" },
                  { k: "Residenza", v: "Genova · Liguria", d: "comunale e regionale" },
                  { k: "Lavoro", v: "Dipendente", d: "condizione occupazionale" },
                ].map((f, i) => (
                  <Reveal key={f.k} delay={i * 90}>
                    <div className="panel-sub h-full px-4 py-3.5">
                      <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.16em] text-dim">{f.k}</p>
                      <p className="mt-1 font-display text-base font-bold text-ink">{f.v}</p>
                      <p className="mt-0.5 text-xs text-muted">{f.d}</p>
                    </div>
                  </Reveal>
                ))}
              </div>
            </div>

            <div className="min-w-0 flex flex-col gap-3">
              {profileMatches.map(({ bonus, result }, i) => (
                <Reveal key={bonus.id} delay={i * 100}>
                  <article className="panel interactive rounded-2xl p-5" data-testid="landing-profile-card">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate font-semibold text-ink">{bonus.title}</p>
                        <p className="mt-0.5 text-sm text-muted">{bonus.authority} · {bonus.amount}</p>
                      </div>
                      <MatchBadge result={result} />
                    </div>
                    <MatchChecks result={result} className="mt-3" />
                  </article>
                </Reveal>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ================= SLIDE · PRIVACY (DARK) ================= */}
      <section id="privacy" className="slide-compact section-dark" data-testid="landing-privacy">
        <div className="mx-auto w-full max-w-6xl px-4 sm:px-8">
          <Reveal>
            <p className="eyebrow">I tuoi dati</p>
          </Reveal>
          <Reveal delay={80}>
            <h2 className="mt-4 max-w-3xl font-display text-3xl font-bold leading-[1.1] text-ink sm:text-5xl">
              I tuoi dati restano a casa tua.<br />
              <span className="text-gradient">Sempre.</span>
            </h2>
          </Reveal>
          <Reveal delay={140}>
            <p className="mt-5 max-w-2xl text-lg leading-relaxed text-muted">
              ISEE, nucleo familiare, residenza: nessuno di questi dati transita o viene conservato sui server di BonusRadar.
              Il tuo profilo viene salvato direttamente nel tuo account Google Drive™ — in una cartella privata,
              invisibile anche in Drive, accessibile solo da questa app.
            </p>
          </Reveal>
          <Reveal delay={180}>
            <p className="mt-4 max-w-2xl text-sm leading-relaxed text-dim">
              Per contare i visitatori unici il sito salva nel browser un id anonimo giornaliero: dura un
              giorno, poi cambia, e non dice chi sei.
            </p>
          </Reveal>
          <div className="mt-10 grid gap-4 md:grid-cols-3">
            {[
              {
                icon: "🔒",
                title: "Zero dati sul server",
                text: "BonusRadar non ha un database con i tuoi dati personali. Non li vede, non li archivia, non li può perdere.",
              },
              {
                icon: <GoogleDriveIcon />,
                title: "Nel tuo Google Drive",
                text: "Il profilo è un file JSON nella tua cartella privata Drive. Se elimini l'app, i dati rimangono tuoi — o li cancelli tu.",
              },
              {
                icon: "🇪🇺",
                title: "GDPR by design",
                text: "Non esiste un 'diritto all'oblio' da esercitare: non abbiamo i tuoi dati. L'architettura è la garanzia.",
              },
            ].map((item, i) => (
              <Reveal key={item.title} delay={i * 100}>
                <article className="panel interactive h-full rounded-2xl p-6">
                  <span className="flex h-9 items-center text-3xl" role="img" aria-hidden="true">{item.icon}</span>
                  <h3 className="mt-3 font-display text-lg font-bold text-ink">{item.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted">{item.text}</p>
                </article>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* ================= SLIDE 6 · INIZIA (DARK) + FOOTER ================= */}
      <section id="inizia" className="slide section-dark" data-testid="landing-inizia">
        <div className="mx-auto w-full max-w-6xl px-4 text-center sm:px-8">
          <Reveal>
            <p className="eyebrow">Inizia ora</p>
          </Reveal>
          <Reveal delay={90}>
            <h2 className="mx-auto mt-4 max-w-3xl font-display text-3xl font-bold leading-[1.1] text-ink sm:text-5xl" data-testid="landing-final-title">
              Il prossimo bonus non deve
              <br />
              <span className="text-gradient">passarti accanto.</span>
            </h2>
          </Reveal>
          <Reveal delay={180}>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Link to={`/auth?returnTo=${encodeURIComponent("/dashboard")}&mode=signup`} data-testid="landing-final-cta-signup">
                <Button size="lg">
                  <UserPlus className="size-4" /> Crea il tuo profilo
                </Button>
              </Link>
              <Link to="/bonus" data-testid="landing-final-cta-catalog">
                <Button variant="outline" size="lg">
                  <Sparkles className="size-4" /> Esplora il catalogo
                </Button>
              </Link>
            </div>
          </Reveal>
          <Reveal delay={260}>
            <PwaInstall className="mx-auto mt-12" />
          </Reveal>
          <Reveal delay={320}>
            <p className="mt-5 text-sm text-dim">
              Nessuna carta richiesta · il tuo profilo è salvato sul tuo Google Drive, non sui nostri server
            </p>
          </Reveal>
        </div>
      </section>

      </main>

      {/* Torna su + posizione nella pagina: un solo comando, sempre nello stesso punto. */}
      <button
        type="button"
        onClick={() => window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" })}
        className={cn(
          "fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-4 z-40 flex items-center gap-2 rounded-full border border-white/10 bg-[#04070f]/85 px-3 py-2 text-xs font-semibold text-muted backdrop-blur-md transition-all duration-300 hover:border-accent/40 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:bottom-6 sm:right-6",
          showTop ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-2 opacity-0",
        )}
        aria-hidden={!showTop}
        tabIndex={showTop ? 0 : -1}
        aria-label={`Torna all'inizio. Sezione ${activeLabel}, ${activeIndex + 1} di ${RAIL.length}.`}
        data-testid="landing-back-to-top"
      >
        <ArrowUp className="size-3.5" aria-hidden="true" />
        <span className="font-mono tracking-[0.06em]" aria-hidden="true">
          {activeIndex + 1}/{RAIL.length}
        </span>
      </button>

      <Footer />
    </div>
  );
}

/**
 * Marchio Google Drive (logo ufficiale, non modificato) usato come indicazione
 * dell'integrazione: la guida Google per gli sviluppatori Drive consente l'uso
 * del logo senza approvazione preventiva, purché non venga alterato.
 */
function GoogleDriveIcon({ className = "size-[30px]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 87.3 78" className={className} aria-hidden="true" focusable="false">
      <path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z" fill="#0066da" />
      <path d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z" fill="#00ac47" />
      <path d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z" fill="#ea4335" />
      <path d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d" />
      <path d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc" />
      <path d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00" />
    </svg>
  );
}

/**
 * Forza il caricamento dell'ultima versione pubblicata: chiede al service
 * worker di aggiornarsi, poi ricarica scartando l'app-shell in cache
 * (chiave ?v= nuova ad ogni click).
 */
async function loadLatestVersion() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    // Non blocca la ricarica se la rete o il service worker non rispondono.
    if (reg) await Promise.race([reg.update(), new Promise((r) => setTimeout(r, 2500))]);
  } catch {
    /* nessun service worker: si ricarica comunque */
  }
  const url = new URL(window.location.href);
  url.searchParams.set("v", Date.now().toString(36));
  window.location.replace(url.toString());
}

/** Footer: riga principale + pulsante-data minimale (solo la data visibile). */
function Footer() {
  const { data: catalog } = useScraperCatalog();
  const [reloading, setReloading] = useState(false);

  // Data di pubblicazione: istante del build, così cambia a ogni deploy.
  // Solo in sviluppo (senza VITE_BUILD_TIME) si usa la data del catalogo.
  const publishedAt = import.meta.env.VITE_BUILD_TIME ?? catalog?.generated_at;
  const stamp = publishedAt ? fmtDate(publishedAt) : null;

  return (
    <footer className="border-t border-line bg-canvas-2/70" data-testid="landing-footer">
      <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-4 py-8 text-sm sm:flex-row sm:px-8">
        {/* Marchio + nome + payoff: il gradiente è lo stesso del titolo
            "passarti accanto", il testo resta testo (fuori dal logo). */}
        <Link
          to="/"
          className="flex shrink-0 flex-col items-start gap-2"
          data-testid="landing-footer-brand"
          aria-label="BonusRadar — home"
        >
          <BrandLockup />
          <span className="pl-1 text-[0.5625rem] font-semibold uppercase tracking-[0.22em] text-dim">
            Trova. Confronta. Ottieni.
          </span>
        </Link>
        <div className="flex flex-col items-center gap-1.5 text-center">
          <p className="text-muted">
            Indipendente dalle istituzioni: verifica sempre i bandi sui portali ufficiali.
          </p>
          {stamp && (
            <button
              type="button"
              onClick={() => {
                setReloading(true);
                void loadLatestVersion();
              }}
              disabled={reloading}
              title="Ricarica la pagina per scaricare l'ultima versione pubblicata"
              aria-label={`Ultimo aggiornamento ${stamp}. Ricarica l'ultima versione.`}
              data-testid="landing-reload"
              data-build-time={publishedAt ?? ""}
              className="rounded font-mono text-[0.6875rem] tracking-[0.06em] text-dim/80 underline-offset-4 transition-colors duration-200 hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60"
            >
              {stamp}
            </button>
          )}
        </div>
        <div className="flex items-center gap-3">
          <Link
            to="/admin/sources"
            className={buttonVariants({ variant: "link", size: "sm", className: "text-dim/80 hover:text-accent" })}
            data-testid="landing-footer-admin"
          >
            Admin
          </Link>
          <Link to="/auth" className={buttonVariants({ variant: "link", size: "sm" })} data-testid="landing-footer-login">
            Accedi / Registrati
          </Link>
        </div>
      </div>
    </footer>
  );
}
