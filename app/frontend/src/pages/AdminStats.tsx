import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, BarChart3, Download, Loader2, LogOut, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

/**
 * /admin/stats — statistiche anonime del sito.
 *
 * Legge solo gli aggregati giornalieri (`analytics_daily`) tramite il Worker:
 * nessun evento grezzo, nessun dato personale, nessun cookie di tracciamento.
 * La sessione admin è la stessa di /admin/sources (cookie HttpOnly `br_admin`).
 * Il conteggio è per visitatore unico al giorno: lo stesso browser che torna
 * tre volte nello stesso giorno conta 1.
 */

type DailyRow = {
  day: string;
  sessions: number;
  events: number;
  page_views: number;
  searches: number;
  bonus_opens: number;
  auth_starts: number;
  profile_saves: number;
  categories: Record<string, number>;
  audiences: Record<string, number>;
  countries: Record<string, number>;
  durations: Record<string, number>;
};

type Auth = "checking" | "in" | "anon";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/admin${path}`, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("API admin non disponibile: serve il Worker deployato.");
    }
  }
  if (!response.ok) {
    const message = (data as { error?: string } | null)?.error;
    throw new Error(message || `Richiesta non riuscita (HTTP ${response.status}).`);
  }
  return data as T;
}

const PERIODS = [7, 30, 90] as const;
const DURATION_LABEL: Record<string, string> = {
  "0-30s": "meno di 30 secondi",
  "30s-2m": "30 secondi – 2 minuti",
  "2m-5m": "2 – 5 minuti",
  "5m+": "oltre 5 minuti",
};
const AUDIENCE_LABEL: Record<string, string> = { persona: "Privati", impresa: "Imprese" };

function sum(rows: DailyRow[], key: keyof DailyRow): number {
  return rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
}

function mergeMaps(rows: DailyRow[], key: "categories" | "audiences" | "countries" | "durations") {
  const out: Record<string, number> = {};
  for (const row of rows) {
    for (const [name, count] of Object.entries(row[key] ?? {})) {
      out[name] = (out[name] ?? 0) + Number(count || 0);
    }
  }
  return Object.entries(out).sort((a, b) => b[1] - a[1]);
}

function fmtDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  return date.toLocaleDateString("it-IT", { day: "2-digit", month: "short", timeZone: "UTC" });
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="panel-sub p-4">
      <p className="text-xs uppercase tracking-wide text-dim">{label}</p>
      <p className="mt-1 text-2xl font-semibold text-ink">{value}</p>
      {hint ? <p className="mt-1 text-xs text-dim">{hint}</p> : null}
    </div>
  );
}

function Breakdown({
  title,
  rows,
  labels,
  empty,
}: {
  title: string;
  rows: [string, number][];
  labels?: Record<string, string>;
  empty: string;
}) {
  const max = rows[0]?.[1] ?? 0;
  return (
    <div className="panel-sub p-4">
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-dim">{empty}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {rows.slice(0, 8).map(([name, count]) => (
            <li key={name} className="text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="truncate text-muted">{labels?.[name] ?? name}</span>
                <span className="tabular-nums text-ink">{count}</span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                <div
                  className="h-full rounded-full bg-accent"
                  style={{ width: `${max ? Math.max(4, (count / max) * 100) : 0}%` }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function AdminStats() {
  const [auth, setAuth] = useState<Auth>("checking");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [days, setDays] = useState<(typeof PERIODS)[number]>(30);
  const [rows, setRows] = useState<DailyRow[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (period: number) => {
    setLoading(true);
    setError("");
    try {
      const data = await api<{ rows: DailyRow[] }>(`/analytics?days=${period}`);
      setRows(data.rows ?? []);
      setAuth("in");
    } catch (e) {
      const message = e instanceof Error ? e.message : "Lettura delle statistiche non riuscita.";
      if (message.toLowerCase().includes("sessione")) setAuth("anon");
      else setError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api<{ authenticated: boolean }>("/session");
        if (cancelled) return;
        if (data.authenticated) await load(days);
        else setAuth("anon");
      } catch {
        if (!cancelled) setAuth("anon");
      }
    })();
    return () => {
      cancelled = true;
    };
    // Solo al primo montaggio: il periodo si ricarica con il selettore.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/login", { method: "POST", body: JSON.stringify({ password }) });
      setPassword("");
      await load(days);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Accesso non riuscito.");
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    try {
      await api("/logout", { method: "POST" });
    } catch {
      // Sessione comunque scaduta lato client.
    }
    setRows([]);
    setAuth("anon");
  };

  const totals = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    const todayRow = rows.find((row) => row.day === today);
    const last7 = rows.slice(-7);
    const durations = mergeMaps(rows, "durations");
    return {
      today: todayRow?.sessions ?? 0,
      week: sum(last7, "sessions"),
      month: sum(rows.slice(-30), "sessions"),
      bonusOpens: sum(rows, "bonus_opens"),
      searches: sum(rows, "searches"),
      topDuration: durations[0]?.[0] ?? "",
    };
  }, [rows]);

  const categories = useMemo(() => mergeMaps(rows, "categories"), [rows]);
  const audiences = useMemo(() => mergeMaps(rows, "audiences"), [rows]);
  const countries = useMemo(() => mergeMaps(rows, "countries"), [rows]);
  const durations = useMemo(() => mergeMaps(rows, "durations"), [rows]);
  const maxSessions = useMemo(
    () => rows.reduce((max, row) => Math.max(max, row.sessions), 0),
    [rows],
  );

  const exportCsv = () => {
    const header = "giorno,visitatori,eventi,pagine_viste,ricerche,aperture_bando,accessi,profili_salvati";
    const lines = rows.map((row) =>
      [
        row.day,
        row.sessions,
        row.events,
        row.page_views,
        row.searches,
        row.bonus_opens,
        row.auth_starts,
        row.profile_saves,
      ].join(","),
    );
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `bonusradar-utenti-${days}gg.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (auth === "checking") {
    return (
      <div className="grid min-h-svh place-items-center bg-canvas">
        <Loader2 className="size-6 animate-spin text-dim" />
      </div>
    );
  }

  if (auth === "anon") {
    return (
      <div className="grid min-h-svh place-items-center bg-canvas px-4">
        <form onSubmit={login} className="panel w-full max-w-sm p-6">
          <h1 className="text-lg font-semibold text-ink">Statistiche utenti</h1>
          <p className="mt-1 text-sm text-muted">Area riservata. Inserisci la password admin.</p>
          <div className="mt-5 space-y-2">
            <Label htmlFor="admin-password">Password</Label>
            <Input
              id="admin-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          {error ? <p className="mt-3 text-sm text-negative">{error}</p> : null}
          <Button type="submit" className="mt-5 w-full" disabled={busy || !password}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : "Entra"}
          </Button>
          <Link to="/" className="mt-4 block text-center text-sm text-accent hover:underline">
            Torna al sito
          </Link>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-svh bg-canvas px-4 py-6 sm:px-6">
      <div className="mx-auto max-w-5xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <Link
              to="/admin/sources"
              className="inline-flex items-center gap-1 text-sm text-accent hover:underline"
            >
              <ArrowLeft className="size-4" /> Fonti
            </Link>
            <h1 className="mt-1 flex items-center gap-2 text-xl font-semibold text-ink">
              <BarChart3 className="size-5 text-accent" /> Statistiche utenti
            </h1>
            <p className="mt-1 text-sm text-dim">
              Visitatori unici al giorno: lo stesso browser conta una volta sola, anche con più
              visite. Nessun cookie e nessun dato personale.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => void load(days)} disabled={loading}>
              {loading ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
              Aggiorna
            </Button>
            <Button variant="ghost" size="sm" onClick={logout}>
              <LogOut className="size-4" /> Esci
            </Button>
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-2">
          {PERIODS.map((period) => (
            <button
              key={period}
              type="button"
              onClick={() => {
                setDays(period);
                void load(period);
              }}
              className={cn(
                "rounded-lg border px-3 py-1.5 text-sm transition",
                days === period
                  ? "border-accent/40 bg-accent/15 text-ink"
                  : "border-white/10 text-muted hover:text-ink",
              )}
            >
              {period} giorni
            </button>
          ))}
          <Button variant="ghost" size="sm" onClick={exportCsv} disabled={!rows.length}>
            <Download className="size-4" /> CSV
          </Button>
        </div>

        {error ? <p className="text-sm text-negative">{error}</p> : null}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <StatCard label="Visitatori oggi" value={String(totals.today)} hint="giorno UTC" />
          <StatCard label="Visitatori ultimi 7 giorni" value={String(totals.week)} hint="somma dei giorni" />
          <StatCard label="Visitatori ultimi 30 giorni" value={String(totals.month)} hint="somma dei giorni" />
          <StatCard label="Aperture bando" value={String(totals.bonusOpens)} hint={`ultimi ${days} giorni`} />
          <StatCard label="Ricerche" value={String(totals.searches)} hint={`ultimi ${days} giorni`} />
          <StatCard
            label="Durata più frequente"
            value={totals.topDuration ? (DURATION_LABEL[totals.topDuration] ?? totals.topDuration) : "—"}
          />
        </div>

        <div className="panel-sub p-4">
          <h3 className="text-sm font-semibold text-ink">Visitatori unici per giorno</h3>
          {rows.length === 0 ? (
            <p className="mt-2 text-sm text-dim">
              Nessun dato ancora. Gli aggregati compaiono dopo la prima visita.
            </p>
          ) : (
            <div className="mt-4 flex h-40 items-end gap-1">
              {rows.map((row) => (
                <div key={row.day} className="group relative flex-1">
                  <div
                    className="w-full rounded-t bg-accent/70 transition group-hover:bg-accent"
                    style={{ height: `${maxSessions ? Math.max(2, (row.sessions / maxSessions) * 150) : 2}px` }}
                    title={`${row.day}: ${row.sessions} visitatori unici`}
                  />
                </div>
              ))}
            </div>
          )}
          {rows.length > 0 ? (
            <div className="mt-2 flex justify-between text-xs text-dim">
              <span>{fmtDay(rows[0].day)}</span>
              <span>{fmtDay(rows[rows.length - 1].day)}</span>
            </div>
          ) : null}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Breakdown title="Categorie più viste" rows={categories} empty="Nessuna categoria registrata." />
          <Breakdown
            title="Privati e imprese"
            rows={audiences}
            labels={AUDIENCE_LABEL}
            empty="Nessuna scelta di pubblico registrata."
          />
          <Breakdown title="Paesi" rows={countries} empty="Nessun paese registrato." />
          <Breakdown
            title="Tempo nella sessione"
            rows={durations}
            labels={DURATION_LABEL}
            empty="Nessuna durata registrata."
          />
        </div>

        <p className="pb-6 text-xs text-dim">
          Dati aggregati per giorno. Ogni browser conta una volta al giorno, quindi un visitatore
          che torna in giorni diversi compare in ogni giorno. I totali su 7 e 30 giorni sommano i
          giorni e possono contare più volte la stessa persona. Gli eventi grezzi si cancellano
          dopo 30 giorni, gli aggregati dopo 400. Chi usa Do Not Track o Global Privacy Control non
          viene contato.
        </p>
      </div>
    </div>
  );
}
