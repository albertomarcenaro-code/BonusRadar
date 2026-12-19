import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AlertTriangle, ArrowUpDown, CalendarClock, Check, ExternalLink, FileText, Heart, Loader2, MessageSquareWarning, RefreshCw, RotateCcw, Search, UserRound, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import PageHeader from "@/components/PageHeader";
import { MatchBadge, MatchChecks, MatchFallbackCta, MatchLegend } from "@/components/match";
import { useComuniReady } from "@/hooks/useComuni";
import { MATCH_DESCRIPTION, calculateBonusMatch, findDeadline, normalizeTarget } from "@/lib/matching";
import { kindFromTarget } from "@/lib/userType";
import type { MatchStatus } from "@/lib/matching";
import { compareRecommended } from "@/lib/ranking";
import { defaultReportReason, falseEligibleIds, MATCH_REPORT_LABEL, type MatchReportReason } from "@/lib/matchFeedback";
import { useMatchReports } from "@/hooks/useMatchReports";
import { searchLocalBonuses } from "@/lib/webSearch";
import { useBonuses, useDashboard, useDiscarded, useDocuments, useFavorites, useGenerateDocs, useScanStatus, useScraperCatalog, useToggleDiscarded, useToggleFavorite, useWebSearch } from "@/lib/queries";
import { useAuth } from "@/lib/authStore";
import { CATEGORY_LABEL, fmtDateTime } from "@/lib/format";
import type { Bonus, BonusTarget, Profile as UserProfile } from "@/lib/types";
import { cn } from "@/lib/utils";
import { trackBonusOpen, trackFilter, trackSearch } from "@/lib/analytics";

/** Filtri di idoneità basati sul matching con il profilo dell'utente. */
const FILTERS: { key: "all" | MatchStatus; label: string }[] = [
  { key: "eligible", label: "Idonei per me" },
  { key: "probable", label: "Probabili" },
  { key: "maybe", label: "Da verificare" },
  { key: "all", label: "Tutti" },
  { key: "not_eligible", label: "Non idonei" },
];

/** Destinatario del bando: il target arriva dalla fonte che lo ha pubblicato. */
type Audience = "tutti" | BonusTarget;

const AUDIENCES: { key: Audience; label: string }[] = [
  { key: "tutti", label: "Tutti i destinatari" },
  { key: "persona", label: "Persone fisiche" },
  { key: "impresa", label: "Imprese" },
  { key: "artigiano", label: "Artigiani" },
  { key: "professionista", label: "Professionisti" },
];

/**
 * True se il bando è per il destinatario scelto. Un bando senza `target` vale
 * per tutti, così le schede raccolte prima dell'etichetta non spariscono.
 */
function matchesAudience(bonus: Bonus, audience: Audience): boolean {
  if (audience === "tutti") return true;
  const target = (bonus.target ?? ["persona", "impresa"])
    .map((t) => normalizeTarget(t))
    .filter((t): t is BonusTarget => t !== null);
  return target.includes(audience);
}

/** Ricerche rapide: cambiano con il pubblico scelto, per non mescolare i due mondi. */
const QUICK_FILTERS: Record<"persona" | "impresa", { label: string; q: string }[]> = {
  persona: [
    { label: "Pannelli solari", q: "pannelli solari" },
    { label: "Ristrutturazioni", q: "ristrutturazione casa" },
    { label: "Asilo nido", q: "asilo nido" },
    { label: "Affitto giovani", q: "affitto giovani" },
    { label: "Disoccupazione", q: "disoccupazione" },
    { label: "Mobilità elettrica", q: "mobilità elettrica" },
  ],
  impresa: [
    { label: "Digitalizzazione", q: "digitalizzazione imprese" },
    { label: "Nuove imprese", q: "nuova impresa" },
    { label: "Credito d'imposta", q: "credito d'imposta" },
    { label: "Internazionalizzazione", q: "internazionalizzazione" },
    { label: "Artigianato", q: "artigianato" },
    { label: "Formazione", q: "formazione professionale" },
  ],
};

const GRID = "grid gap-4 grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]";

/** Schede disegnate per volta: il catalogo MIMIT completo ne ha centinaia. */
const PAGE_SIZE = 24;

/** Ordine scelto dall'utente per la griglia. */
type SortKey = "consigliato" | "scadenza" | "affinita" | "novita";

const SORTS: { key: SortKey; label: string }[] = [
  { key: "consigliato", label: "Consigliati" },
  { key: "scadenza", label: "Scadenza più vicina" },
  { key: "affinita", label: "Affinità col profilo" },
  { key: "novita", label: "Novità" },
];

/** Giorni al termine: negativo se è passato, null se la data non si legge. */
function deadlineDays(deadline?: string | null): number | null {
  const end = findDeadline({ deadline: deadline ?? "" });
  if (!end) return null;
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((end.getTime() - today) / 86_400_000);
}

type BonusStatus = "open" | "soon" | "closed";

/** Filtro sulla scadenza: gli aperti comprendono quelli in scadenza. */
type DeadlineFilter = "tutti" | "aperti" | "chiusi";

const DEADLINES: { key: DeadlineFilter; label: string }[] = [
  { key: "tutti", label: "Tutti gli stati" },
  { key: "aperti", label: "Aperti" },
  { key: "chiusi", label: "Chiusi" },
];

/** Un bando senza data leggibile non è né aperto né chiuso. */
function matchesDeadline(bonus: Bonus, deadline: DeadlineFilter): boolean {
  if (deadline === "tutti") return true;
  const status = bonusStatus(bonus.deadline);
  if (!status) return false;
  return deadline === "chiusi" ? status.key === "closed" : status.key !== "closed";
}

/** Stato leggibile del bando, ricavato dalla sola data di scadenza. */
function bonusStatus(deadline?: string | null): { key: BonusStatus; label: string } | null {
  const days = deadlineDays(deadline);
  if (days === null) return null;
  if (days < 0) return { key: "closed", label: "Chiuso" };
  if (days === 0) return { key: "soon", label: "Scade oggi" };
  if (days <= 14) return { key: "soon", label: `Scade tra ${days} ${days === 1 ? "giorno" : "giorni"}` };
  return { key: "open", label: "Aperto" };
}

const STATUS_TONE: Record<BonusStatus, string> = {
  closed: "bg-negative/10 text-negative",
  soon: "bg-signal/10 text-signal",
  open: "bg-white/[0.06] text-muted",
};

/** Etichetta compatta dello stato; verde riservato al badge «Nuovo». */
function StatusBadge({ deadline, testId }: { deadline?: string | null; testId: string }) {
  const status = bonusStatus(deadline);
  if (!status) return null;
  return (
    <span
      className={cn("rounded-md px-2 py-1 font-medium", STATUS_TONE[status.key])}
      data-testid={testId}
      data-status={status.key}
    >
      {status.label}
    </span>
  );
}

export default function BonusCatalog() {
  const { data: catalog } = useScraperCatalog();
  const { data: scan } = useScanStatus();
  const running = scan?.running ?? false;
  const { data: bonuses, isError } = useBonuses(running);
  const { data: dash } = useDashboard();
  const { data: docs } = useDocuments();
  const { data: favorites } = useFavorites();
  const { data: discarded } = useDiscarded();
  // Profilo dal Google Drive dell'utente: il matching e il filtro pubblico lo usano.
  const { profile } = useAuth();
  const favSet = useMemo(() => new Set(favorites ?? []), [favorites]);
  const discSet = useMemo(() => new Set(discarded ?? []), [discarded]);
  // Segnalazioni «falso idoneo»: segnale di ordinamento (non filtro).
  const { reports } = useMatchReports();
  const falseEligibleSet = useMemo(() => falseEligibleIds(reports), [reports]);
  const [params, setParams] = useSearchParams();
  // Filtro di idoneità iniziale: può arrivare dalla Panoramica (`?filtro=eligible`).
  const [filter, setFilter] = useState<"all" | MatchStatus>(() => {
    const f = params.get("filtro");
    return f && FILTERS.some((x) => x.key === f) ? (f as "all" | MatchStatus) : "all";
  });
  const [sort, setSort] = useState<SortKey>("consigliato");
  // Ricerca, categoria e stato stanno nell'URL: un link condiviso riapre gli
  // stessi filtri. Un valore non valido torna al filtro neutro.
  const [category, setCategory] = useState(() => {
    const c = params.get("categoria");
    return c && c in CATEGORY_LABEL ? c : "tutte";
  });
  const [deadline, setDeadline] = useState<DeadlineFilter>(() => {
    const d = params.get("stato");
    return d === "aperti" || d === "chiusi" ? d : "tutti";
  });
  // Destinatario: arriva da ?audience= (scelta fatta in landing) oppure dal
  // pubblico del profilo. Assente = bandi per tutti.
  const [audience, setAudience] = useState<Audience>(() => normalizeTarget(params.get("audience")) ?? "tutti");
  // La ricerca rapida dalla landing arriva come ?q=...; ?bonus=<id> apre il drawer.
  const [q, setQ] = useState(params.get("q") ?? "");
  const openId = params.get("bonus");
  // La griglia disegna le schede a blocchi: con il catalogo importato per
  // intero (centinaia di bandi) montare tutte le card insieme bloccherebbe la
  // pagina, e nessuno legge oltre le prime schermate.
  const [visible, setVisible] = useState(PAGE_SIZE);
  // Preferiti e scartati stanno chiusi: la griglia parte subito sotto i filtri.
  const [openCollections, setOpenCollections] = useState<null | "favorites" | "discarded">(null);

  // Ricerca, categoria e stato viaggiano nell'URL insieme a destinatario e
  // bando aperto. Si scrive solo quando qualcosa cambia, senza aggiungere voci
  // alla cronologia.
  useEffect(() => {
    const next = new URLSearchParams(params);
    if (q.trim()) next.set("q", q.trim());
    else next.delete("q");
    if (category !== "tutte") next.set("categoria", category);
    else next.delete("categoria");
    if (deadline !== "tutti") next.set("stato", deadline);
    else next.delete("stato");
    if (filter !== "all") next.set("filtro", filter);
    else next.delete("filtro");
    if (next.toString() !== params.toString()) setParams(next, { replace: true });
  }, [q, category, deadline, filter, params, setParams]);

  // Senza indicazione nell'URL il catalogo segue il pubblico del profilo.
  useEffect(() => {
    if (params.get("audience")) return;
    const fromProfile = normalizeTarget(profile?.type);
    if (fromProfile) setAudience(fromProfile);
  }, [profile, params]);

  /** Cambio pubblico: aggiorna il filtro e lo riflette nell'URL. */
  const pickAudience = (value: Audience) => {
    setAudience(value);
    trackFilter(undefined, kindFromTarget(value) ?? undefined);
    const next = new URLSearchParams(params);
    next.set("audience", value);
    setParams(next, { replace: true });
  };

  // Pubblico attivo in forma ridotta (cittadino / impresa) per la copy contestuale.
  const audienceKind = kindFromTarget(audience);
  const quickFilters = QUICK_FILTERS[audienceKind ?? "persona"];

  // Statistica anonima: la ricerca si conta una volta, quando si smette di digitare.
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    const timer = window.setTimeout(() => {
      trackSearch(term, category !== "tutte" ? category : undefined, audienceKind ?? undefined);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [q, category, audienceKind]);

  // Ricerca locale "intelligente" (scoring con sinonimi, ordinata per rilevanza).
  const localMatches = useMemo(() => searchLocalBonuses(bonuses ?? [], q), [bonuses, q]);

  // Il matching confronta i comuni per codice ISTAT: si ricalcola quando
  // l'elenco (chunk a parte) è pronto.
  const comuniReady = useComuniReady();

  /** Matching calcolato una sola volta per bonus (profilo corrente). */
  const matchMap = useMemo(() => {
    const map = new Map<string, ReturnType<typeof calculateBonusMatch>>();
    for (const b of bonuses ?? []) map.set(b.id, calculateBonusMatch((profile ?? null) as UserProfile | null, b));
    return map;
    // `comuniReady` non si legge nel corpo: cambia quando l'elenco ISTAT è
    // pronto e deve forzare il ricalcolo del matching.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bonuses, profile, comuniReady]);

  const eligibleCount = useMemo(
    () => [...matchMap.values()].filter((m) => m.status === "eligible").length,
    [matchMap],
  );

  /** Rilevanza della ricerca per id: filtra e ordina senza una seconda mappa. */
  const relevance = useMemo(() => new Map(localMatches.map((r) => [r.bonus.id, r.relevance])), [localMatches]);
  /** Bandi che passano ricerca e scartati: base dei conteggi. */
  const afterSearch = useMemo(
    () => (bonuses ?? []).filter((b) => !discSet.has(b.id) && (!q.trim() || relevance.has(b.id))),
    [bonuses, discSet, q, relevance],
  );

  // I bonus scartati escono dalla griglia del catalogo: restano nel contenitore "Scartati".
  // Con una query attiva l'elenco è ordinato per rilevanza decrescente.
  const list = useMemo(() => {
    const base = afterSearch.filter(
      (b) =>
        (filter === "all" || matchMap.get(b.id)?.status === filter) &&
        (category === "tutte" || b.category === category) &&
        matchesDeadline(b, deadline) &&
        matchesAudience(b, audience),
    );
    // Ultimo criterio sempre l'id: due bandi a pari merito non si scambiano più
    // di posto tra una visita e l'altra (l'ordine del catalogo non è stabile).
    const byId = (a: Bonus, b: Bonus) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const ordered = q.trim()
      ? [...base].sort(
          (a, b) => (relevance.get(b.id) ?? 0) - (relevance.get(a.id) ?? 0) || byId(a, b),
        )
      : [...base].sort(byId);
    if (sort === "consigliato") {
      // Con una ricerca attiva vince la pertinenza; senza ricerca l'ordine
      // «Consigliati» usa esito, affinità, preferiti, scartati e segnalazioni.
      if (q.trim()) return ordered;
      const ctx = {
        results: matchMap,
        favorites: favSet,
        discarded: discSet,
        reportedFalseEligible: falseEligibleSet,
      };
      return ordered.sort((a, b) => compareRecommended(a.id, b.id, ctx));
    }
    const byDeadline = (a: Bonus, b: Bonus) => {
      // Chi non ha una data leggibile va dopo gli aperti; i chiusi in fondo.
      const rank = (d: number | null) => (d === null ? 1 : d >= 0 ? 0 : 2);
      const da = deadlineDays(a.deadline);
      const db = deadlineDays(b.deadline);
      return rank(da) - rank(db) || (da ?? 0) - (db ?? 0) || byId(a, b);
    };
    return [...ordered].sort((a, b) => {
      if (sort === "affinita")
        return (matchMap.get(b.id)?.score ?? 0) - (matchMap.get(a.id)?.score ?? 0) || byId(a, b);
      if (sort === "novita") return Number(Boolean(b.is_new)) - Number(Boolean(a.is_new)) || byDeadline(a, b);
      return byDeadline(a, b);
    });
  }, [afterSearch, filter, category, audience, deadline, q, relevance, sort, matchMap, favSet, discSet, falseEligibleSet]);

  /** Cambio di ricerca, filtri o ordine: si riparte dal primo blocco. */
  useEffect(() => setVisible(PAGE_SIZE), [filter, category, audience, deadline, q, sort]);
  const shown = useMemo(() => list.slice(0, visible), [list, visible]);

  // Conteggi contestuali: ogni numero dice quanti bandi darebbe quella scelta
  // con gli altri filtri già attivi, così non si clicca a vuoto.
  const contextBase = useMemo(
    () =>
      afterSearch.filter(
        (b) => (category === "tutte" || b.category === category) && matchesAudience(b, audience),
      ),
    [afterSearch, category, audience],
  );
  const count = (k: "all" | MatchStatus) =>
    k === "all" ? contextBase.length : contextBase.filter((b) => matchMap.get(b.id)?.status === k).length;

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const b of afterSearch) {
      if (!matchesAudience(b, audience)) continue;
      map.set(b.category, (map.get(b.category) ?? 0) + 1);
    }
    return map;
  }, [afterSearch, audience]);

  const deadlineCounts = useMemo(() => {
    const map = new Map<DeadlineFilter, number>();
    for (const b of contextBase) {
      for (const d of DEADLINES) {
        if (matchesDeadline(b, d.key)) map.set(d.key, (map.get(d.key) ?? 0) + 1);
      }
    }
    return map;
  }, [contextBase]);

  const audienceCounts = useMemo(() => {
    const map = new Map<Audience, number>();
    for (const b of afterSearch) {
      if (category !== "tutte" && b.category !== category) continue;
      for (const a of AUDIENCES) {
        if (matchesAudience(b, a.key)) map.set(a.key, (map.get(a.key) ?? 0) + 1);
      }
    }
    return map;
  }, [afterSearch, category]);

  // Il destinatario resta: è la scelta di catalogo (anche dal profilo), non un filtro da azzerare.
  const filtersActive =
    filter !== "all" || category !== "tutte" || deadline !== "tutti" || q.trim() !== "" || sort !== "consigliato";
  const resetFilters = () => {
    setFilter("all");
    setCategory("tutte");
    setDeadline("tutti");
    setSort("consigliato");
    setQ("");
  };
  const docBonusIds = new Set((docs ?? []).map((d) => d.bonus_id));
  const favoriteBonuses = (bonuses ?? []).filter((b) => favSet.has(b.id));
  const discardedBonuses = (bonuses ?? []).filter((b) => discSet.has(b.id));

  // ------------------------------------------------------------------
  // Ricerca nell'ultimo catalogo dello scraper settimanale
  // ------------------------------------------------------------------
  const { start: startWeb, reset: resetWeb, isScanning, result, webBonuses, lastQuery } = useWebSearch();
  /** Bandi in griglia, risultati web compresi. */
  const totalShown = list.length + (result ? webBonuses.length : 0);

  const runQuickFilter = (value: string) => {
    setQ(value);
    void startWeb(value);
  };

  // ------------------------------------------------------------------
  // Drawer dettaglio bonus (?bonus=<id>, aperto anche dalla Panoramica)
  // ------------------------------------------------------------------
  const openDetail = (id: string) => {
    trackBonusOpen(category !== "tutte" ? category : undefined, audienceKind ?? undefined);
    const next = new URLSearchParams(params);
    next.set("bonus", id);
    setParams(next);
  };
  const closeDetail = () => {
    const next = new URLSearchParams(params);
    next.delete("bonus");
    setParams(next, { replace: true });
  };

  useEffect(() => {
    if (!openId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDetail();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId, params]);

  /** Bonus aperto nel drawer: dal catalogo locale o dai risultati della scansione web. */
  const detail = useMemo(() => {
    if (!openId) return null;
    const inDb = (bonuses ?? []).find((b) => b.id === openId);
    if (inDb) {
      return {
        bonus: inDb,
        match: matchMap.get(inDb.id) ?? calculateBonusMatch((profile ?? null) as UserProfile | null, inDb),
        isLocal: true,
      };
    }
    const inWeb = webBonuses.find((w) => w.bonus.id === openId);
    if (inWeb) return { bonus: inWeb.bonus, match: inWeb.match, isLocal: false };
    return null;
  }, [openId, bonuses, matchMap, profile, webBonuses]);

  return (
    <div>
      <PageHeader
        eyebrow="Catalogo bonus"
        title="Bonus filtrati sul tuo profilo"
        description="Confrontiamo i requisiti di ogni bando con i dati tuoi e della tua famiglia: badge di idoneità, percentuale di affinità e verifiche nel dettaglio."
        testId="bonus-title"
        actions={
          <Button
            variant="outline"
            className="h-11"
            disabled
            title="La valutazione AI approfondita arriva con il motore di scansione"
            data-testid="btn-reevaluate"
          >
            Valutazione AI in arrivo
          </Button>
        }
      />

      {/* Un solo avviso, e solo se serve: prima il profilo, poi il pubblico. */}
      {!profile && dash && !dash.has_profile ? (
        <div className="mb-4 flex flex-col gap-2 rounded-xl border border-signal/30 bg-signal/10 px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="bonus-no-profile-banner">
          <p className="text-sm text-signal">Completa il profilo per sapere quali bonus sono tuoi.</p>
          <Link to="/profile" className="text-sm font-semibold text-accent hover:underline" data-testid="link-to-profile">
            Vai al profilo →
          </Link>
        </div>
      ) : profile && audienceKind && kindFromTarget(profile.type) !== audienceKind ? (
        <p className="mb-4 text-xs text-dim" data-testid="bonus-audience-mismatch">
          Stai vedendo i bandi per {audienceKind === "persona" ? "privati" : "imprese"}.
          <button
            type="button"
            className="ml-1 font-medium text-accent hover:underline"
            onClick={() => {
              const own = kindFromTarget(profile.type);
              if (own) pickAudience(own);
            }}
            data-testid="link-profile-audience"
          >
            Usa il pubblico del tuo profilo
          </button>
        </p>
      ) : null}

      {/* Un solo campo: digitando filtri il catalogo, con «Cerca» allarghi la
          ricerca all'ultimo catalogo aggiornato. I risultati restano in griglia. */}
      <div className="panel-sub mb-3 p-3 sm:p-4" data-testid="bonus-search-box">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="absolute left-4 top-1/2 size-4.5 -translate-y-1/2 text-dim" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && q.trim()) void startWeb(q);
              }}
              placeholder="Cerca un bando, un argomento o un ente…"
              className="h-12 rounded-xl bg-white/[0.04] pl-12 pr-10"
              aria-label="Cerca bonus nel catalogo e nell'ultimo aggiornamento"
              data-testid="bonus-search-input"
            />
            {q && (
              <button
                type="button"
                onClick={() => setQ("")}
                aria-label="Cancella la ricerca"
                className="absolute right-3 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-dim hover:bg-white/[0.06] hover:text-ink"
                data-testid="btn-clear-search"
              >
                <X className="size-4" />
              </button>
            )}
          </div>
          <Button
            className="h-12 shrink-0"
            disabled={!q.trim() || isScanning}
            onClick={() => void startWeb(q)}
            title="Cerca anche nell'ultimo catalogo aggiornato"
            data-testid="btn-web-scan"
          >
            {isScanning ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />}
            {isScanning ? "Cerco…" : "Cerca"}
          </Button>
        </div>
        {/* I chip vanno a capo: nessun chip tagliato sul bordo. */}
        <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="bonus-quick-filters">
          <span className="shrink-0 text-xs text-dim">Ricerche rapide:</span>
          {quickFilters.map((f) => (
            <button
              key={f.q}
              onClick={() => runQuickFilter(f.q)}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors duration-150",
                q === f.q
                  ? "border-accent/40 bg-accent/10 text-accent"
                  : "border-line bg-white/[0.03] text-muted hover:border-accent/30 hover:text-ink",
              )}
              data-testid={`bonus-quick-filter-${f.label.toLowerCase().replace(/\s+/g, "-")}`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Riga risultati: un solo conteggio, lo stato della ricerca e la data del catalogo. */}
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-dim" data-testid="bonus-results-bar">
        {running && (
          <span className="flex items-center gap-1.5 text-muted" data-testid="bonus-scan-running">
            <Loader2 className="size-3.5 animate-spin text-accent" />
            <span className="font-mono">{scan?.phase || "Analisi in corso…"}</span>
          </span>
        )}
        <span className="font-medium text-ink" data-testid="bonus-results-count">
          {totalShown} {totalShown === 1 ? "bando" : "bandi"}
        </span>
        {q.trim() && <span>per «{q.trim()}»</span>}
        {isScanning && (
          <span className="flex items-center gap-1.5 text-muted" data-testid="bonus-web-scan-status">
            <Loader2 className="size-3.5 animate-spin text-accent" /> Cerco nell'ultimo catalogo…
          </span>
        )}
        {result && !isScanning && (
          <span data-testid="bonus-web-catalog-date">catalogo aggiornato al {fmtDateTime(result.catalogGeneratedAt)}</span>
        )}
        {result && !isScanning && (
          <button type="button" onClick={resetWeb} className="text-accent hover:underline" data-testid="btn-close-web-results">
            Azzera i risultati aggiornati
          </button>
        )}
      </div>

      {/* Filtri e ordine: sopra la griglia, con i conteggi per ogni scelta. */}
      <div className="mb-4 flex flex-col gap-2">
        <div className="flex flex-wrap gap-1 rounded-lg bg-white/[0.05] p-1" data-testid="bonus-match-filters">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => setFilter(f.key)}
              className={cn(
                "min-h-9 shrink-0 rounded-md px-3 text-sm transition-colors duration-150",
                filter === f.key ? "bg-white/[0.1] font-semibold text-ink shadow-xs" : "text-muted hover:text-ink",
                // «Idonei per me» è il filtro rapido in evidenza: tinto d'accento
                // anche quando non è attivo, con il conteggio sempre visibile.
                f.key === "eligible" &&
                  (filter === f.key
                    ? "bg-positive/15 text-positive shadow-xs"
                    : "bg-positive/10 text-positive hover:bg-positive/15"),
              )}
              data-testid={`bonus-filter-eligibility-${f.key}`}
            >
              {f.label} <span className="font-mono text-xs text-dim">{count(f.key)}</span>
            </button>
          ))}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:flex lg:flex-row lg:items-center">
          <Select value={sort} onValueChange={(v: string) => setSort(v as SortKey)}>
            <SelectTrigger className="h-10 lg:w-52" aria-label="Ordina i bandi" data-testid="bonus-sort-select">
              <span className="flex min-w-0 items-center gap-1.5">
                <ArrowUpDown className="size-3.5 shrink-0 text-dim" />
                <SelectValue placeholder="Consigliati">
                  {SORTS.find((s) => s.key === sort)?.label ?? "Consigliati"}
                </SelectValue>
              </span>
            </SelectTrigger>
            <SelectContent>
              {SORTS.map((s) => (
                <SelectItem key={s.key} value={s.key}>{s.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={category} onValueChange={(v: string) => setCategory(v)}>
            <SelectTrigger className="h-10 lg:w-52" data-testid="bonus-filter-category-select">
              <SelectValue placeholder="Tutte le categorie">
                {category === "tutte" ? "Tutte le categorie" : CATEGORY_LABEL[category] ?? category}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="tutte">
                Tutte le categorie{" "}
                <span className="ml-auto font-mono text-xs text-dim">
                  {[...categoryCounts.values()].reduce((s, n) => s + n, 0)}
                </span>
              </SelectItem>
              {Object.entries(CATEGORY_LABEL).map(([k, l]) => (
                <SelectItem key={k} value={k}>
                  {l}{" "}
                  <span className="ml-auto font-mono text-xs text-dim">{categoryCounts.get(k) ?? 0}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={deadline} onValueChange={(v: string) => setDeadline(v as DeadlineFilter)}>
            <SelectTrigger className="h-10 lg:w-44" data-testid="bonus-filter-deadline-select">
              <SelectValue placeholder="Tutti gli stati">
                {DEADLINES.find((d) => d.key === deadline)?.label ?? "Tutti gli stati"}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {DEADLINES.map((d) => (
                <SelectItem key={d.key} value={d.key}>
                  {d.label}{" "}
                  <span className="ml-auto font-mono text-xs text-dim">{deadlineCounts.get(d.key) ?? 0}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={audience} onValueChange={(v: string) => pickAudience(v as Audience)}>
            <SelectTrigger className="h-10 lg:w-52" data-testid="bonus-filter-audience-select">
              <SelectValue placeholder="Tutti i destinatari">
                {AUDIENCES.find((a) => a.key === audience)?.label ?? "Tutti i destinatari"}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {AUDIENCES.map((a) => (
                <SelectItem key={a.key} value={a.key}>
                  {a.label}{" "}
                  <span className="ml-auto font-mono text-xs text-dim">{audienceCounts.get(a.key) ?? 0}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {filtersActive && (
            <button
              type="button"
              onClick={resetFilters}
              className="flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-white/[0.03] px-3 text-sm font-medium text-muted transition-colors duration-150 hover:border-accent/30 hover:text-ink"
              data-testid="btn-reset-filters"
            >
              <RotateCcw className="size-3.5" /> Azzera filtri
            </button>
          )}
        </div>
        <MatchLegend className="mt-1" />
      </div>

      {/* Preferiti e scartati: una riga sola, il pannello si apre a richiesta. */}
      <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="bonus-collections-bar">
        <button
          type="button"
          onClick={() => setOpenCollections(openCollections === "favorites" ? null : "favorites")}
          aria-expanded={openCollections === "favorites"}
          className={cn(
            "flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-150",
            openCollections === "favorites"
              ? "border-negative/40 bg-negative/10 text-negative"
              : "border-line bg-white/[0.03] text-muted hover:text-ink",
          )}
          data-testid="btn-open-favorites"
        >
          <Heart className={cn("size-3.5", favoriteBonuses.length > 0 && "fill-current")} />
          Preferiti <span className="font-mono">{favoriteBonuses.length}</span>
        </button>
        <button
          type="button"
          onClick={() => setOpenCollections(openCollections === "discarded" ? null : "discarded")}
          aria-expanded={openCollections === "discarded"}
          className={cn(
            "flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-150",
            openCollections === "discarded"
              ? "border-line-strong bg-white/[0.06] text-ink"
              : "border-line bg-white/[0.03] text-muted hover:text-ink",
          )}
          data-testid="btn-open-discarded"
        >
          <X className="size-3.5" /> Scartati <span className="font-mono">{discardedBonuses.length}</span>
        </button>
      </div>
      {openCollections && (
        <div className={`mb-4 ${GRID}`} data-testid="bonus-collections">
          {openCollections === "favorites" ? (
            <CollectionPanel
              title="I tuoi preferiti"
              icon={<Heart className="size-4" />}
              tone="favorite"
              testId="favorites-panel"
              items={favoriteBonuses}
              emptyHint="Nessun preferito: tocca il cuoricino su una scheda per salvarlo qui."
            />
          ) : (
            <CollectionPanel
              title="Scartati"
              icon={<X className="size-4" />}
              tone="discarded"
              testId="discarded-panel"
              items={discardedBonuses}
              emptyHint="Nessun bonus scartato: puoi escluderli dal catalogo con il pulsante × su ogni scheda."
            />
          )}
        </div>
      )}

      {isError && <p className="text-sm text-muted">Catalogo non disponibile al momento.</p>}
      <div className={GRID} data-testid="bonus-list">
        {/* I bandi trovati con «Cerca» entrano nella stessa griglia, in cima. */}
        {result &&
          webBonuses.map(({ bonus: b, match }, i) => (
            <BonusCard
              key={`web-${b.id}`}
              bonus={b}
              index={i}
              match={match}
              isFavorite={favSet.has(b.id)}
              onOpen={() => openDetail(b.id)}
              fromWeb
            />
          ))}
        {shown.map((b, i) => (
          <BonusCard
            key={b.id}
            bonus={b}
            index={i}
            match={matchMap.get(b.id) ?? calculateBonusMatch((profile ?? null) as UserProfile | null, b)}
            isFavorite={favSet.has(b.id)}
            onOpen={() => openDetail(b.id)}
          />
        ))}
        {bonuses && list.length === 0 && (
          <div className="rounded-xl border border-dashed border-line bg-white/[0.03] p-8 text-center text-sm text-muted md:col-span-2" data-testid="bonus-empty">
            {result && webBonuses.length === 0
              ? `Nessun bando nuovo nell'ultimo catalogo per «${lastQuery}». Prova con altre parole.`
              : q.trim()
                ? `Nessun risultato per «${q.trim()}». Premi «Cerca» per cercare anche nell'ultimo catalogo aggiornato.`
                : filter === "eligible" && eligibleCount === 0
                  ? "Nessun bonus risulta idoneo con i dati attuali del profilo: completa o aggiorna il tuo profilo, oppure esplora tutto il catalogo."
                  : "Nessun bonus corrisponde ai filtri attivi. Usa «Azzera filtri» per vedere tutto il catalogo."}
          </div>
        )}
      </div>

      {list.length > shown.length && (
        <div className="mt-6 flex flex-col items-center gap-2">
          <Button
            variant="outline"
            className="h-11"
            onClick={() => setVisible((n) => n + PAGE_SIZE)}
            data-testid="bonus-load-more"
          >
            Mostra altri {Math.min(PAGE_SIZE, list.length - shown.length)} bandi
          </Button>
          <span className="text-xs text-dim">
            {shown.length} di {list.length} bandi mostrati
          </span>
        </div>
      )}

      {/* Dati tecnici del catalogo: chiusi, sotto la griglia. */}
      {(catalog?.generated_at || catalog?.quality) && (
        <details className="mt-6 rounded-xl border border-line bg-white/[0.03] px-4 py-3" data-testid="bonus-catalog-info">
          <summary className="cursor-pointer text-sm font-semibold text-ink">Informazioni sul catalogo</summary>
          <div className="mt-3 space-y-2 text-xs">
            {catalog?.generated_at && (
              <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted" data-testid="bonus-last-update">
                <RefreshCw className="size-3.5" />
                <span>
                  Ultimo aggiornamento: <span className="font-medium text-ink">{fmtDateTime(catalog.generated_at)}</span>
                </span>
                <span className="text-dim">· scansione automatica delle fonti ufficiali (ogni lunedì)</span>
              </p>
            )}
            {catalog?.quality && (
              <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-dim" data-testid="bonus-quality">
                <span>
                  <span className="font-medium text-ink">{catalog.quality.verified}</span> bandi verificati
                </span>
                {catalog.quality.unknown_deadline > 0 && (
                  <span>· {catalog.quality.unknown_deadline} senza scadenza indicata</span>
                )}
                {catalog.quality.quarantine > 0 && (
                  <span>· {catalog.quality.quarantine} segnalazioni in verifica</span>
                )}
                {catalog.quality.news > 0 && <span>· {catalog.quality.news} notizie scartate</span>}
                <span className="text-dim/70">· ogni voce entra solo con scadenza, importo o requisiti verificabili</span>
              </p>
            )}
          </div>
        </details>
      )}

      {catalog?.quarantine && catalog.quarantine.length > 0 && (
        <details className="mt-6 rounded-xl border border-line bg-white/[0.03] p-4" data-testid="bonus-quarantine">
          <summary className="cursor-pointer text-sm font-semibold text-ink">
            Segnalazioni in verifica ({catalog.quarantine.length})
            <span className="ml-2 text-xs font-normal text-muted">
              avvisi trovati dalle fonti di cui non sono ancora disponibili scadenza, importo o requisiti
            </span>
          </summary>
          <p className="mt-3 text-xs text-muted">
            Restano fuori dal catalogo e dal matching finché la fonte non viene letta nel dettaglio: meglio
            nessun dato che un dato sbagliato. Puoi aprire la fonte e verificare tu.
          </p>
          <ul className="mt-3 divide-y divide-line/60">
            {catalog.quarantine.map((b) => (
              <li key={b.id} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="text-sm text-ink">
                  {b.title}
                  <span className="ml-2 text-xs text-dim">{b.source_name}</span>
                </span>
                <span className="flex items-center gap-3 text-xs">
                  <span className="text-signal/80">{b.gate_reason}</span>
                  <a
                    href={b.source_url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-accent hover:underline"
                  >
                    Apri la fonte <ExternalLink className="size-3" />
                  </a>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* Drawer di dettaglio: overlay con backdrop-blur che sfoca il catalogo */}
      {detail && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/40 backdrop-blur-md"
            onClick={closeDetail}
            aria-hidden
            data-testid="bonus-detail-backdrop"
          />
          <div
            className="pointer-events-none fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 sm:p-8"
            role="dialog"
            aria-modal="true"
            aria-label="Dettaglio bonus"
            onClick={closeDetail}
            data-testid="bonus-detail-drawer"
          >
            <BonusDetailPanel
              bonus={detail.bonus}
              match={detail.match}
              isLocal={detail.isLocal}
              isFavorite={favSet.has(detail.bonus.id)}
              hasDocs={docBonusIds.has(detail.bonus.id)}
              profile={(profile ?? null) as UserProfile | null}
              onClose={closeDetail}
            />
          </div>
        </>
      )}
    </div>
  );
}

function BonusCard({
  bonus: b,
  index,
  match,
  isFavorite,
  onOpen,
  fromWeb = false,
}: {
  bonus: Bonus;
  index: number;
  match: ReturnType<typeof calculateBonusMatch>;
  isFavorite: boolean;
  onOpen: () => void;
  fromWeb?: boolean;
}) {
  const fav = useToggleFavorite();
  const discard = useToggleDiscarded();
  // Riepilogo breve delle verifiche: il dettaglio ha l'elenco completo.
  const ok = match.checks.filter((c) => c.state === "ok").length;
  const missing = match.checks.filter((c) => c.state === "missing").length;
  const warn = match.checks.filter((c) => c.state === "warn").length;
  const fail = match.checks.filter((c) => c.state === "fail").length;
  return (
    <article
      className="panel interactive flex cursor-pointer flex-col rounded-2xl p-5 animate-rise"
      style={{ animationDelay: `${Math.min(index, 8) * 40}ms` }}
      onClick={onOpen}
      data-testid={fromWeb ? "bonus-web-result" : "bonus-card"}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-dim">
            {b.authority} · {CATEGORY_LABEL[b.category] ?? b.category}
          </p>
          <h3 className="mt-1 font-display text-lg font-bold leading-snug text-ink" data-testid="bonus-card-title">{b.title}</h3>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {/* Cuoricino: aggiunge/rimuove dai preferiti */}
          <button
            className={cn(
              "flex size-9 items-center justify-center rounded-full transition-colors duration-150",
              isFavorite ? "bg-negative/10 text-negative" : "text-dim hover:bg-white/[0.06] hover:text-negative",
            )}
            onClick={(e) => {
              e.stopPropagation();
              fav.mutate(b.id);
            }}
            aria-label={isFavorite ? "Rimuovi dai preferiti" : "Aggiungi ai preferiti"}
            aria-pressed={isFavorite}
            data-testid="btn-toggle-favorite"
          >
            <Heart className={cn("size-4.5", isFavorite && "fill-current")} />
          </button>
          {/* Scarta: esclude dal catalogo, resta nel contenitore "Scartati" */}
          <button
            className="flex size-9 items-center justify-center rounded-full text-dim transition-colors duration-150 hover:bg-white/[0.06] hover:text-ink"
            onClick={(e) => {
              e.stopPropagation();
              discard.mutate(b.id);
            }}
            aria-label="Scarta questo bonus"
            data-testid="btn-toggle-discard"
          >
            <X className="size-4.5" />
          </button>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <MatchBadge result={match} testId="bonus-eligibility-badge" />
      </div>
      <p className="mt-2 line-clamp-3 text-sm text-muted">{b.summary}</p>
      <div className="mt-3 flex flex-wrap gap-2 text-xs">
        {b.amount && (
          <span className="rounded-md bg-accent/10 px-2 py-1 font-mono font-medium text-accent" data-testid="bonus-amount-badge">
            {b.amount}
          </span>
        )}
        <StatusBadge deadline={b.deadline} testId="bonus-status-badge" />
        {b.deadline && (
          <span className="flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-1 text-muted" data-testid="bonus-deadline">
            <CalendarClock className="size-3" /> {b.deadline}
          </span>
        )}
        {b.is_new && (
          <span className="rounded-md bg-positive/10 px-2 py-1 font-semibold text-positive" data-testid="bonus-new-badge">
            Nuovo
          </span>
        )}
      </div>

      {/* Una riga di esito: chi vuole i dettagli apre la scheda. */}
      {ok + missing + warn + fail > 0 && (
        <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" data-testid="bonus-match-summary">
          {ok > 0 && (
            <span className="flex items-center gap-1 text-muted">
              <Check className="size-3.5 text-positive" aria-hidden="true" /> {ok} ok
            </span>
          )}
          {missing > 0 && (
            <span className="flex items-center gap-1 text-signal">
              <UserRound className="size-3.5" aria-hidden="true" /> {missing}{" "}
              {missing === 1 ? "dato mancante" : "dati mancanti"}
            </span>
          )}
          {warn > 0 && (
            <span className="flex items-center gap-1 text-signal">
              <AlertTriangle className="size-3.5" aria-hidden="true" /> {warn} da verificare
            </span>
          )}
          {fail > 0 && (
            <span className="flex items-center gap-1 text-negative">
              <X className="size-3.5" aria-hidden="true" /> {fail} non {fail === 1 ? "soddisfatto" : "soddisfatti"}
            </span>
          )}
        </p>
      )}

      <div className="mt-auto flex items-center justify-between gap-2 pt-4">
        <div className="flex items-center gap-1">
          {b.source_url ? (
            <a
              href={b.source_url}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 text-xs text-dim hover:text-ink"
              onClick={(e) => e.stopPropagation()}
              data-testid="bonus-source-link"
            >
              <ExternalLink className="size-3" /> Fonte
            </a>
          ) : null}
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          data-testid="btn-open-bonus"
        >
          Apri
        </Button>
      </div>
    </article>
  );
}

/**
 * Pannello di dettaglio del bonus nel drawer: badge grande, verifiche,
 * requisiti/documenti completi e azioni. Per i bandid scoperti dal web
 * (non ancora nel catalogo locale) mostra la sola CTA alla fonte ufficiale.
 */
function BonusDetailPanel({
  bonus: b,
  match,
  isLocal,
  isFavorite,
  hasDocs,
  profile,
  onClose,
}: {
  bonus: Bonus;
  match: ReturnType<typeof calculateBonusMatch>;
  isLocal: boolean;
  isFavorite: boolean;
  hasDocs: boolean;
  profile: UserProfile | null;
  onClose: () => void;
}) {
  const gen = useGenerateDocs();
  const fav = useToggleFavorite();
  // Segnalazione «match errato»: resta sul dispositivo e, per «falso idoneo»,
  // fa scendere il bando nell'ordinamento «Consigliati».
  const { reports, report, remove } = useMatchReports();
  const existingReport = reports.find((r) => r.bonusId === b.id) ?? null;
  const [openReport, setOpenReport] = useState(false);
  const [reportReason, setReportReason] = useState<MatchReportReason>(() => defaultReportReason(match.status));
  const [reportNote, setReportNote] = useState("");
  const openReportForm = () => {
    setReportReason(existingReport?.reason ?? defaultReportReason(match.status));
    setReportNote(existingReport?.note ?? "");
    setOpenReport(true);
  };
  return (
    <div
      className="panel pointer-events-auto relative mt-4 w-full max-w-2xl rounded-2xl p-6 animate-rise sm:mt-8"
      onClick={(e) => e.stopPropagation()}
      data-testid="bonus-detail-panel"
    >
      <button
        className="absolute right-4 top-4 flex size-9 items-center justify-center rounded-full text-dim transition-colors duration-150 hover:bg-white/[0.06] hover:text-ink"
        onClick={onClose}
        aria-label="Chiudi dettaglio"
        data-testid="btn-close-detail"
      >
        <X className="size-5" />
      </button>

      <p className="pr-12 text-xs font-semibold uppercase tracking-wider text-dim">
        {b.authority} · {CATEGORY_LABEL[b.category] ?? b.category}
      </p>
      <h2 className="mt-1 pr-12 font-display text-2xl font-bold leading-snug text-ink" data-testid="bonus-detail-title">
        {b.title}
      </h2>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <MatchBadge result={match} size="lg" testId="bonus-detail-badge" />
        <StatusBadge deadline={b.deadline} testId="bonus-detail-status" />
        {b.amount && <span className="rounded-md bg-accent/10 px-2 py-1 font-mono text-sm font-medium text-accent">{b.amount}</span>}
        {b.deadline && (
          <span className="flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-1 text-sm text-muted">
            <CalendarClock className="size-3.5" /> {b.deadline}
          </span>
        )}
        {!isLocal && <span className="rounded-md bg-positive/10 px-2 py-1 text-xs font-semibold text-positive">Dal catalogo aggiornato</span>}
      </div>

      <p className="mt-3 text-sm text-muted" data-testid="bonus-detail-match-explain">
        {MATCH_DESCRIPTION[match.status]}
      </p>
      <p className="mt-4 text-sm leading-relaxed text-muted">{b.summary}</p>

      {profile && match.checks.length > 0 && (
        <div className="mt-5 rounded-xl border border-line bg-white/[0.03] p-4" data-testid="bonus-detail-checks">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-dim">Verifiche sul tuo profilo</p>
          <MatchChecks result={match} />
          <MatchLegend className="mt-3" />
        </div>
      )}
      {!profile && <MatchFallbackCta />}

      {/* Feedback sul match: motivo + nota facoltativa, salvato nel browser. */}
      <div className="mt-4 rounded-xl border border-line bg-white/[0.02] p-4" data-testid="match-report-box">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-wider text-dim">Feedback sul match</p>
            {existingReport ? (
              <p className="mt-1 text-xs text-muted" data-testid="match-report-saved">
                Segnalazione salvata:{" "}
                <span className="font-medium text-ink">{MATCH_REPORT_LABEL[existingReport.reason]}</span>
                {existingReport.note && <span> — «{existingReport.note}»</span>}
              </p>
            ) : (
              <p className="mt-1 text-xs text-muted">
                Il badge non torna con il bando? Segnalalo: un «falso idoneo» scende tra i consigliati.
              </p>
            )}
          </div>
          {!openReport && (
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="outline" size="sm" onClick={openReportForm} data-testid="btn-report-match">
                <MessageSquareWarning className="size-3.5" />
                {existingReport ? "Modifica segnalazione" : "Segnala match errato"}
              </Button>
              {existingReport && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    remove(b.id);
                    toast.success("Segnalazione rimossa");
                  }}
                  data-testid="btn-remove-match-report"
                >
                  Rimuovi
                </Button>
              )}
            </div>
          )}
        </div>
        {openReport && (
          <form
            className="mt-3 space-y-3"
            data-testid="match-report-form"
            onSubmit={(e) => {
              e.preventDefault();
              report({ bonusId: b.id, bonusTitle: b.title, reportedStatus: match.status, reason: reportReason, note: reportNote });
              setOpenReport(false);
              toast.success("Segnalazione salvata");
            }}
          >
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-muted">Cosa non torna?</legend>
              {(Object.keys(MATCH_REPORT_LABEL) as MatchReportReason[]).map((r) => (
                <label key={r} className="flex cursor-pointer items-center gap-2 text-sm text-muted">
                  <input
                    type="radio"
                    name="match-report-reason"
                    value={r}
                    checked={reportReason === r}
                    onChange={() => setReportReason(r)}
                    data-testid={`match-report-reason-${r}`}
                  />
                  {MATCH_REPORT_LABEL[r]}
                </label>
              ))}
            </fieldset>
            <textarea
              value={reportNote}
              onChange={(e) => setReportNote(e.target.value)}
              rows={2}
              placeholder="Nota facoltativa: quale requisito è sbagliato?"
              aria-label="Nota sulla segnalazione"
              data-testid="match-report-note"
              className="w-full rounded-lg border border-line bg-white/[0.04] px-3 py-2 text-sm text-ink placeholder:text-dim focus:border-accent focus:outline-none"
            />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" data-testid="btn-report-submit">
                Invia segnalazione
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setOpenReport(false)} data-testid="btn-report-cancel">
                Annulla
              </Button>
            </div>
            <p className="text-[11px] text-dim">
              La segnalazione resta su questo dispositivo e non invia dati al server.
            </p>
          </form>
        )}
      </div>

      {b.eligibility_reason && (
        <div className="mt-4 rounded-lg border-l-2 border-accent bg-white/[0.03] p-3 text-sm text-muted">
          <span className="font-semibold text-ink">Analisi AI: </span>
          {b.eligibility_reason}
        </div>
      )}

      <div className="mt-5 grid gap-4 text-sm sm:grid-cols-2" data-testid="bonus-detail-requirements">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-dim">Requisiti ({b.requirements.length})</p>
          <ul className="mt-2 list-disc space-y-1 pl-4 text-muted">
            {b.requirements.length === 0 && <li>Nessun requisito dichiarato nel bando.</li>}
            {b.requirements.map((r) => <li key={r}>{r}</li>)}
          </ul>
        </div>
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-dim">Documenti ({b.required_documents.length})</p>
          <ul className="mt-2 list-disc space-y-1 pl-4 text-muted">
            {b.required_documents.length === 0 && <li>Nessun documento dichiarato nel bando.</li>}
            {b.required_documents.map((r) => <li key={r}>{r}</li>)}
          </ul>
        </div>
      </div>

      {b.source_excerpts && Object.keys(b.source_excerpts).length > 0 && (
        <div className="mt-5 rounded-xl border border-line bg-white/[0.02] p-4" data-testid="bonus-detail-provenance">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-dim">
            Dati letti dalla fonte
            {b.detail_fetched_at && <span className="ml-1 font-normal normal-case tracking-normal">· {fmtDateTime(b.detail_fetched_at)}</span>}
          </p>
          <ul className="space-y-1.5 text-xs text-muted">
            {(
              [
                ["deadline", "Scadenza"],
                ["amount", "Importo"],
                ["requirements", "Requisiti"],
                ["documents", "Documenti"],
              ] as const
            ).map(([key, label]) => {
              const quote = b.source_excerpts?.[key];
              if (!quote) return null;
              return (
                <li key={key}>
                  <span className="font-semibold text-ink">{label}: </span>
                  <span className="italic">«{quote}»</span>
                </li>
              );
            })}
          </ul>
          <a
            href={b.source_url}
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-flex items-center gap-1 text-xs text-accent hover:underline"
            data-testid="link-source-excerpt"
          >
            Verifica sulla fonte <ExternalLink className="size-3" />
          </a>
        </div>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-line pt-5">
        {isLocal ? (
          <>
            <Button
              variant={isFavorite ? "default" : "outline"}
              className="h-10"
              onClick={() => fav.mutate(b.id)}
              data-testid="btn-detail-favorite"
            >
              <Heart className={cn("size-4", isFavorite && "fill-current")} />
              {isFavorite ? "Nei preferiti" : "Aggiungi ai preferiti"}
            </Button>
            <Button
              className="h-10"
              disabled={!profile || gen.isPending || match.status === "not_eligible"}
              onClick={() => {
                if (profile) gen.mutate({ bonus: b, profile });
              }}
              data-testid="btn-detail-generate-docs"
            >
              {gen.isPending ? <Loader2 className="size-4 animate-spin" /> : <FileText className="size-4" />}
              {gen.isPending ? "Compilazione…" : hasDocs ? "Rigenera documenti" : "Prepara documenti"}
            </Button>
          </>
        ) : (
          <p className="text-sm text-dim">
            Bando ancora non presente nel catalogo locale: consultalo sul sito ufficiale dell'ente per candidarti.
          </p>
        )}
        {b.source_url && (
          <a
            href={b.source_url}
            target="_blank"
            rel="noreferrer"
            className={cn(
              "ml-auto flex items-center gap-1.5 rounded-lg border border-line bg-white/[0.04] px-3 py-2 text-sm font-medium text-ink transition-colors duration-150 hover:border-accent/40 hover:text-accent",
            )}
            data-testid="btn-detail-source"
          >
            <ExternalLink className="size-4" /> Fonte ufficiale
          </a>
        )}
      </div>
    </div>
  );
}

/** Contenitore compatto di preferiti/scartati sopra il catalogo. */
function CollectionPanel({
  title,
  icon,
  tone,
  testId,
  items,
  emptyHint,
}: {
  title: string;
  icon: ReactNode;
  tone: "favorite" | "discarded";
  testId: string;
  items: Bonus[];
  emptyHint: string;
}) {
  const fav = useToggleFavorite();
  const discard = useToggleDiscarded();
  const remove = tone === "favorite" ? fav : discard;
  return (
    <section
      className="rounded-xl border border-line bg-white/[0.03] p-4"
      data-testid={testId}
      aria-label={title}
    >
      <header className="flex items-center gap-2">
        <span className={cn("flex size-7 items-center justify-center rounded-md", tone === "favorite" ? "bg-negative/10 text-negative" : "bg-white/[0.06] text-dim")}>
          {icon}
        </span>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <span className="font-mono text-xs text-dim" data-testid={`${testId}-count`}>{items.length}</span>
      </header>
      {items.length === 0 ? (
        <p className="mt-2 text-xs text-dim">{emptyHint}</p>
      ) : (
        <ul className="mt-3 space-y-1.5">
          {items.map((b) => (
            <li
              key={b.id}
              className="flex min-w-0 items-center gap-2 rounded-lg border border-line/60 bg-white/[0.02] px-3 py-2"
              data-testid={`${testId}-item`}
            >
              <span className="min-w-0 flex-1 truncate text-sm text-ink" title={b.title}>{b.title}</span>
              <button
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-md transition-colors duration-150",
                  tone === "favorite"
                    ? "text-negative hover:bg-negative/10"
                    : "text-dim hover:bg-white/[0.06] hover:text-ink",
                )}
                onClick={() => remove.mutate(b.id)}
                aria-label={tone === "favorite" ? "Rimuovi dai preferiti" : "Ripristina tra i bonus del catalogo"}
                data-testid={tone === "favorite" ? "btn-remove-favorite" : "btn-restore-discarded"}
              >
                {tone === "favorite" ? <Heart className="size-4 fill-current" /> : <RotateCcw className="size-4" />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
