import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

type ScraperStatus = {
  generated_at: string;
  run: { ok: boolean; exit_code: number; llm_chiamate: number; llm_budget: number };
  catalog: {
    estratti: number;
    in_catalogo: number;
    quarantena: number;
    notizie: number;
    scaduti: number;
    righe_in_bonuses: number;
  };
  sources: { totali: number; scansionate: number; mute: string[]; senza_candidati: string[] };
  supabase: { configurato: boolean; scrittura_ok: boolean; dettaglio: string };
};

type SourceRow = { name: string; status: "ok" | "slow" | "down" | "unknown" };

type BonusRow = {
  requirements?: unknown[];
  deadline?: string | null;
  amount?: string | null;
  source_name?: string | null;
  criteri_status?: "strutturato" | "parziale" | "assente";
};

type CriteriStats = { strutturato: number; parziale: number; assente: number; totale: number };

const CIRC = 289;

function categorizeSource(name: string): "ministeriale" | "regionale" | "ente" | "opendata" {
  const n = name.toLowerCase();
  if (
    n.includes("regione") || n.includes("lombardia") || n.includes("piemonte") ||
    n.includes("veneto") || n.includes("toscana") || n.includes("liguria") ||
    n.includes("emilia") || n.includes("sicilia") || n.includes("campania")
  )
    return "regionale";
  if (n.includes("incentivi") || n.includes("opencoesione") || n.includes("open data") || n.includes("dati.gov"))
    return "opendata";
  if (
    n.includes("ministero") || n.includes("inps") || n.includes("inail") ||
    n.includes("mimit") || n.includes("mef") || n.includes("presidenza")
  )
    return "ministeriale";
  return "ente";
}

function fmtDate(value: string | null): string {
  if (!value) return "—";
  try {
    return new Date(value).toLocaleString("it-IT");
  } catch {
    return value;
  }
}

function Card({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-xl border border-white/[0.08] bg-[#0a1121] p-5", className)}>
      <h3 className="mb-4 font-display text-sm font-semibold uppercase tracking-wider text-dim">{title}</h3>
      {children}
    </div>
  );
}

function PipelineSchema({ status, pubblicati }: { status: ScraperStatus; pubblicati: number }) {
  const totali = status.sources.totali;
  const conCandidati = totali - (status.sources.senza_candidati?.length ?? 0);
  const estrattiDb = status.catalog.righe_in_bonuses;
  const max = Math.max(totali, conCandidati, estrattiDb, pubblicati, 1);
  const nodes = [
    { label: "Fonti registrate", value: totali, color: "#1c60d7" },
    { label: "Con candidati", value: conCandidati, color: "#14b8a6" },
    { label: "Estratti in DB", value: estrattiDb, color: "#5b93f0" },
    { label: "Pubblicati", value: pubblicati, color: "#34d399" },
  ];
  const llmPct = status.run.llm_budget > 0 ? (status.run.llm_chiamate / status.run.llm_budget) * 100 : 0;
  const llmColor = llmPct > 90 ? "text-negative" : llmPct >= 70 ? "text-signal" : "text-positive";
  const llmBar = llmPct > 90 ? "bg-negative" : llmPct >= 70 ? "bg-signal" : "bg-positive";
  return (
    <Card title="Pipeline importazione">
      <div className="space-y-3">
        {nodes.map((n) => (
          <div key={n.label}>
            <div className="mb-1 flex items-center justify-between text-sm">
              <span className="text-muted">{n.label}</span>
              <span className="font-mono text-ink">{n.value}</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
              <div className="h-full rounded-full" style={{ width: `${(n.value / max) * 100}%`, background: n.color }} />
            </div>
          </div>
        ))}
      </div>
      <div className="mt-4 flex items-center justify-between text-xs">
        <span className="text-dim">Chiamate LLM</span>
        <span className={cn("font-mono", llmColor)}>
          {status.run.llm_chiamate} / {status.run.llm_budget} ({llmPct.toFixed(0)}%)
        </span>
      </div>
      <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
        <div className={cn("h-full rounded-full", llmBar)} style={{ width: `${Math.min(100, llmPct)}%` }} />
      </div>
      <div className="mt-3 text-xs text-dim">
        Stato run: {status.run.ok ? "OK" : "ERRORE"} · exit {status.run.exit_code} · Supabase:{" "}
        {status.supabase.scrittura_ok ? "scrittura OK" : status.supabase.dettaglio}
      </div>
    </Card>
  );
}

/** Un punto dello storico: i conteggi della pipeline a una certa data. */
type HistoryPoint = {
  at: string;
  fonti: number;
  con_candidati: number;
  estratti_db: number;
  pubblicati: number;
};

/** Le stesse quattro tappe della scheda «Pipeline importazione». */
const TREND_SERIES = [
  { key: "fonti", label: "Fonti registrate", color: "#1c60d7" },
  { key: "con_candidati", label: "Con candidati", color: "#14b8a6" },
  { key: "estratti_db", label: "Estratti in DB", color: "#5b93f0" },
  { key: "pubblicati", label: "Pubblicati", color: "#34d399" },
] as const;

const TREND_W = 720;
const TREND_H = 280;
const TREND_PAD = { top: 12, right: 16, bottom: 34, left: 44 };

function fmtDay(ts: number): string {
  return new Date(ts).toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit" });
}

function PipelineTrend({ points, error }: { points: HistoryPoint[]; error: string | null }) {
  if (error || points.length === 0) {
    return (
      <Card title="Andamento pipeline" className="md:col-span-2">
        <div className="text-sm text-muted">{error ?? "Storico non disponibile."}</div>
        <div className="mt-2 text-xs text-dim">
          Lo storico cresce con ogni run dello scraper (<code>scraper_history.json</code>).
        </div>
      </Card>
    );
  }

  const innerW = TREND_W - TREND_PAD.left - TREND_PAD.right;
  const innerH = TREND_H - TREND_PAD.top - TREND_PAD.bottom;
  const times = points.map((p) => Date.parse(p.at));
  const tMin = Math.min(...times);
  const tMax = Math.max(...times);
  // Asse X sul tempo vero: due run ravvicinate restano ravvicinate.
  const px = (t: number) =>
    TREND_PAD.left + (tMax === tMin ? innerW / 2 : ((t - tMin) / (tMax - tMin)) * innerW);

  const maxValue = Math.max(
    ...points.flatMap((p) => TREND_SERIES.map((s) => Number(p[s.key]) || 0)),
    1,
  );
  // Passo «tondo» per l'asse Y: 4 tacche circa, con numeri leggibili.
  const rawStep = maxValue / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step = Math.max(1, Math.ceil(rawStep / magnitude) * magnitude);
  const top = step * Math.ceil(maxValue / step);
  const py = (v: number) => TREND_PAD.top + innerH - (v / top) * innerH;
  const ticks: number[] = [];
  for (let i = 0; i * step <= top + 0.001; i++) ticks.push(i * step);

  // Etichette X: prima, metà e ultima. Due run ravvicinate darebbero etichette
  // sovrapposte, quindi una data si scrive solo se c'è spazio.
  const labelIdx: number[] = [];
  for (const i of [0, Math.floor((points.length - 1) / 2), points.length - 1]) {
    const close = labelIdx.some((j) => Math.abs(px(times[i]) - px(times[j])) < 70);
    if (!close) labelIdx.push(i);
  }

  return (
    <Card title="Andamento pipeline" className="md:col-span-2">
      <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${TREND_W} ${TREND_H}`} className="w-full min-w-[560px]" role="img" aria-label="Andamento dei conteggi della pipeline nel tempo">
        {ticks.map((v) => (
          <g key={v}>
            <line
              x1={TREND_PAD.left}
              x2={TREND_W - TREND_PAD.right}
              y1={py(v)}
              y2={py(v)}
              stroke="rgba(255,255,255,0.07)"
              strokeWidth={1}
            />
            <text x={TREND_PAD.left - 8} y={py(v) + 4} textAnchor="end" className="fill-dim font-mono text-[11px]">
              {v}
            </text>
          </g>
        ))}
        {labelIdx.map((i) => (
          <text
            key={`x-${i}`}
            x={px(times[i])}
            y={TREND_H - 12}
            textAnchor={i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"}
            className="fill-dim font-mono text-[11px]"
          >
            {fmtDay(times[i])}
          </text>
        ))}
        {TREND_SERIES.map((s) => {
          const path = points
            .map((p, i) => `${i === 0 ? "M" : "L"}${px(times[i]).toFixed(1)} ${py(Number(p[s.key]) || 0).toFixed(1)}`)
            .join(" ");
          return (
            <g key={s.key}>
              <path d={path} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              {points.map((p, i) => (
                <circle
                  key={`${s.key}-${p.at}`}
                  cx={px(times[i])}
                  cy={py(Number(p[s.key]) || 0)}
                  r={2.5}
                  fill={s.color}
                >
                  <title>{`${s.label}: ${Number(p[s.key]) || 0} — ${new Date(times[i]).toLocaleString("it-IT")}`}</title>
                </circle>
              ))}
            </g>
          );
        })}
      </svg>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-xs">
        {TREND_SERIES.map((s) => {
          const last = Number(points[points.length - 1][s.key]) || 0;
          return (
            <span key={s.key} className="flex items-center gap-2 text-muted">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: s.color }} />
              {s.label}
              <span className="font-mono text-ink">{last}</span>
            </span>
          );
        })}
        <span className="text-dim">{points.length} run registrate</span>
      </div>
    </Card>
  );
}

function CatalogDonut({
  status,
  openDataCount,
  quality,
}: {
  status: ScraperStatus;
  openDataCount: number;
  quality: { requirements: number; deadline: number; amount: number } | null;
}) {
  const aperti = Math.max(0, status.catalog.estratti - status.catalog.notizie);
  const segments = [
    { label: "Aperti", value: aperti, color: "#34d399" },
    { label: "Open data incentivi", value: openDataCount, color: "#5b93f0" },
    { label: "Quarantena", value: status.catalog.quarantena, color: "#f6a723" },
    { label: "Scaduti", value: status.catalog.scaduti, color: "#fb7185" },
    { label: "Notizie", value: status.catalog.notizie, color: "#1c60d7" },
  ];
  // Il totale è la somma degli spicchi: `righe_in_bonuses` conta anche righe
  // fuori da queste categorie e lascerebbe un vuoto nell'anello.
  const total = segments.reduce((sum, seg) => sum + seg.value, 0);
  let offset = 0;
  const circles = segments.map((seg) => {
    const frac = total > 0 ? seg.value / total : 0;
    const dash = frac * CIRC;
    const circle = (
      <circle
        key={seg.label}
        cx={50}
        cy={50}
        r={46}
        fill="none"
        stroke={seg.color}
        strokeWidth={8}
        strokeDasharray={`${dash} ${CIRC - dash}`}
        strokeDashoffset={-offset}
        transform="rotate(-90 50 50)"
      />
    );
    offset += dash;
    return circle;
  });
  const qualityItems = [
    { label: "Requisiti", value: quality?.requirements ?? null },
    { label: "Scadenza", value: quality?.deadline ?? null },
    { label: "Importo", value: quality?.amount ?? null },
  ];
  const qColor = (v: number | null) => {
    if (v === null) return "text-dim";
    if (v >= 80) return "text-positive";
    if (v >= 50) return "text-signal";
    return "text-negative";
  };
  return (
    <Card title="Stato catalogo">
      <div className="flex flex-col items-center gap-4 sm:flex-row">
        <svg viewBox="0 0 100 100" className="h-32 w-32 shrink-0">
          <circle cx={50} cy={50} r={46} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth={8} />
          {total > 0 ? circles : null}
          <text x={50} y={52} textAnchor="middle" className="fill-ink font-mono text-[12px]">
            {total}
          </text>
        </svg>
        <div className="w-full space-y-1 text-xs">
          {segments.map((seg) => (
            <div key={seg.label} className="flex items-center justify-between">
              <span className="flex items-center gap-2 text-muted">
                <span className="inline-block h-2 w-2 rounded-full" style={{ background: seg.color }} />
                {seg.label}
              </span>
              <span className="font-mono text-ink">{seg.value}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="mt-4 space-y-2">
        {qualityItems.map((q) => (
          <div key={q.label}>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-muted">{q.label}</span>
              <span className={cn("font-mono", qColor(q.value))}>
                {q.value === null ? "N/A" : `${q.value.toFixed(0)}%`}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
              <div
                className={cn("h-full rounded-full", q.value === null ? "bg-white/20" : q.value >= 80 ? "bg-positive" : q.value >= 50 ? "bg-signal" : "bg-negative")}
                style={{ width: `${q.value ?? 0}%` }}
              />
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

function SourcesDistribution({
  sources,
  senzaCandidati,
}: {
  sources: SourceRow[];
  senzaCandidati: string[];
}) {
  const cats: Record<string, number> = { ministeriale: 0, regionale: 0, ente: 0, opendata: 0 };
  for (const s of sources) cats[categorizeSource(s.name)]++;
  const maxCat = Math.max(...Object.values(cats), 1);
  const statusCounts = { ok: 0, slow: 0, down: 0, unknown: 0 };
  for (const s of sources) statusCounts[s.status] = (statusCounts[s.status] ?? 0) + 1;
  const total = sources.length || 1;
  return (
    <Card title="Distribuzione fonti">
      <div className="space-y-2">
        {Object.entries(cats).map(([cat, val]) => (
          <div key={cat}>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-muted capitalize">{cat}</span>
              <span className="font-mono text-ink">{val}</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
              <div className="h-full rounded-full bg-brand" style={{ width: `${(val / maxCat) * 100}%` }} />
            </div>
          </div>
        ))}
      </div>
      <div className="mt-4">
        <div className="mb-1 text-xs text-dim">Stato fonti</div>
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-white/[0.06]">
          <div className="bg-positive" style={{ width: `${(statusCounts.ok / total) * 100}%` }} />
          <div className="bg-signal" style={{ width: `${(statusCounts.slow / total) * 100}%` }} />
          <div className="bg-negative" style={{ width: `${(statusCounts.down / total) * 100}%` }} />
          <div className="bg-gray-500" style={{ width: `${(statusCounts.unknown / total) * 100}%` }} />
        </div>
        <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-dim">
          <span>ok {statusCounts.ok}</span>
          <span>slow {statusCounts.slow}</span>
          <span>down {statusCounts.down}</span>
          <span>unknown {statusCounts.unknown}</span>
        </div>
      </div>
      {senzaCandidati?.length > 0 && (
        <div className="mt-4">
          <div className="mb-2 text-xs text-dim">Fonti senza candidati</div>
          <div className="flex flex-wrap gap-1">
            {senzaCandidati.map((m) => (
              <span key={m} className="rounded-full border border-red-400/30 bg-negative/10 px-2 py-0.5 text-[11px] text-negative">
                {m}
              </span>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

function CriteriSchema({ stats, error }: { stats: CriteriStats | null; error: string | null }) {
  if (error || !stats) {
    return (
      <Card title="Criteri & match">
        <div className="text-sm text-muted">
          {error ? error : "Dati non disponibili."}
        </div>
        <div className="mt-2 text-xs text-dim">
          La lettura di <code>bonuses.json</code> non è riuscita.
        </div>
      </Card>
    );
  }
  if (stats.totale === 0) {
    return (
      <Card title="Criteri & match">
        <div className="text-sm text-muted">Nessun bando con criteri_status in bonuses.json.</div>
        <div className="mt-2 text-xs text-dim">
          I conteggi arrivano dalle run dello scraper che scrivono <code>criteri_status</code>.
        </div>
      </Card>
    );
  }
  const total = stats.totale || 1;
  const items = [
    { label: "Strutturato", value: stats.strutturato, color: "#34d399" },
    { label: "Parziale", value: stats.parziale, color: "#f6a723" },
    { label: "Assente", value: stats.assente, color: "#fb7185" },
  ];
  return (
    <Card title="Criteri & match">
      <div className="space-y-3">
        {items.map((it) => (
          <div key={it.label}>
            <div className="mb-1 flex items-center justify-between text-sm">
              <span className="text-muted">{it.label}</span>
              <span className="font-mono text-ink">
                {it.value} ({((it.value / total) * 100).toFixed(0)}%)
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
              <div className="h-full rounded-full" style={{ width: `${(it.value / total) * 100}%`, background: it.color }} />
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3 text-xs text-dim">Totale bandi con criteri_status: {stats.totale}</div>
    </Card>
  );
}

export function AdminDashboard() {
  const [status, setStatus] = useState<ScraperStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [sources, setSources] = useState<SourceRow[]>([]);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [criteri, setCriteri] = useState<CriteriStats | null>(null);
  const [criteriError, setCriteriError] = useState<string | null>(null);
  const [publishedCount, setPublishedCount] = useState(0);
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [openDataCount, setOpenDataCount] = useState(0);
  const [quality, setQuality] = useState<{ requirements: number; deadline: number; amount: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    setLoading(true);
    setStatusError(null);
    setSourcesError(null);
    setCriteriError(null);
    setHistoryError(null);
    const [statusRes, sourcesRes, bonusesRes, historyRes] = await Promise.allSettled([
      fetch("/data/scraper_status.json"),
      fetch("/api/admin/sources", { credentials: "include" }),
      fetch("/data/bonuses.json"),
      fetch("/data/scraper_history.json"),
    ]);

    if (historyRes.status === "fulfilled" && historyRes.value.ok) {
      try {
        const data = await historyRes.value.json();
        const pts: HistoryPoint[] = Array.isArray(data.points) ? data.points : [];
        setHistory(pts.filter((p) => p && typeof p.at === "string"));
      } catch {
        setHistory([]);
        setHistoryError("Impossibile leggere scraper_history.json");
      }
    } else {
      setHistory([]);
      setHistoryError("Storico delle run non ancora disponibile");
    }

    if (statusRes.status === "fulfilled" && statusRes.value.ok) {
      try {
        const data = await statusRes.value.json();
        setStatus(data);
        setLastUpdated(data.generated_at ?? null);
      } catch {
        setStatusError("Impossibile leggere scraper_status.json");
      }
    } else {
      setStatusError("Nessuna esecuzione ancora");
    }

    if (sourcesRes.status === "fulfilled" && sourcesRes.value.ok) {
      try {
        const data = await sourcesRes.value.json();
        setSources(data.sources ?? []);
      } catch {
        setSourcesError("Errore lettura fonti");
      }
    } else {
      setSourcesError("Errore lettura fonti");
    }

    if (bonusesRes.status === "fulfilled" && bonusesRes.value.ok) {
      try {
        const data = await bonusesRes.value.json();
        const arr: BonusRow[] = Array.isArray(data.bonuses) ? data.bonuses : [];
        setPublishedCount(Number.isFinite(Number(data.count)) ? Number(data.count) : arr.length);
        // `criteri_status` vive nel catalogo pubblicato: la tabella `bonuses`
        // non ha la colonna, quindi i conteggi si fanno qui.
        const criteriCounts: CriteriStats = { strutturato: 0, parziale: 0, assente: 0, totale: arr.length };
        for (const b of arr) {
          const value = b.criteri_status;
          if (value === "strutturato" || value === "parziale" || value === "assente") criteriCounts[value] += 1;
        }
        setCriteri(criteriCounts);
        setCriteriError(null);
        const total = arr.length || 1;
        const req = arr.filter((b) => Array.isArray(b.requirements) && b.requirements.length > 0).length;
        const dl = arr.filter((b) => b.deadline && String(b.deadline).trim()).length;
        const am = arr.filter((b) => b.amount && String(b.amount).trim()).length;
        setQuality({ requirements: (req / total) * 100, deadline: (dl / total) * 100, amount: (am / total) * 100 });
        setOpenDataCount(arr.filter((b) => String(b.source_name || "").toLowerCase().includes("incentivi")).length);
      } catch {
        setQuality(null);
        setCriteri(null);
        setCriteriError("Lettura di bonuses.json non riuscita.");
      }
    } else {
      setCriteri(null);
      setCriteriError("Lettura di bonuses.json non riuscita.");
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    refetch();
  }, [refetch]);

  if (loading) {
    return (
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-48 animate-pulse rounded-xl border border-white/[0.08] bg-[#0a1121]" />
        ))}
      </div>
    );
  }

  if (statusError && !status) {
    return (
      <Card title="Dashboard">
        <div className="text-sm text-muted">Nessuna esecuzione ancora. Avvia lo scraper per generare i dati.</div>
      </Card>
    );
  }

  if (!status) return null;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-dim">Dati al: {fmtDate(lastUpdated)}</div>
        <button
          type="button"
          onClick={refetch}
          className="inline-flex h-9 items-center gap-2 rounded-md border border-white/[0.08] px-3 text-sm text-muted transition-colors hover:text-ink"
        >
          <RefreshCw className="size-4" /> Aggiorna
        </button>
      </div>
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        <PipelineTrend points={history} error={historyError} />
        <PipelineSchema status={status} pubblicati={publishedCount} />
        <CatalogDonut status={status} openDataCount={openDataCount} quality={quality} />
        {sourcesError ? (
          <Card title="Distribuzione fonti">
            <div className="text-sm text-negative">{sourcesError}</div>
          </Card>
        ) : (
          <SourcesDistribution sources={sources} senzaCandidati={status.sources.senza_candidati ?? []} />
        )}
        <CriteriSchema stats={criteri} error={criteriError} />
      </div>
    </div>
  );
}
