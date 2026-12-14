import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  ArrowLeft,
  Ban,
  Check,
  LayoutDashboard,
  ListTree,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fmtDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { AdminDashboard } from "@/components/admin/AdminDashboard";

/** Sezioni dell'area admin: in cima su desktop, nella barra in basso su mobile. */
const ADMIN_TABS = [
  { id: "Dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "Fonti", label: "Fonti", icon: ListTree },
  { id: "Importa", label: "Importa", icon: Upload },
  { id: "Aggiungi", label: "Aggiungi", icon: Plus },
] as const;
type AdminTab = (typeof ADMIN_TABS)[number]["id"];

/**
 * /admin/sources — registro centrale delle fonti (`catalog_sources`).
 *
 * La pagina non parla mai direttamente con Supabase: chiama `/api/admin/*`,
 * gestite dal Worker (`deploy/worker.js`), che verifica la password, imposta un
 * cookie di sessione HttpOnly e usa la service role key lato server. Nel bundle
 * del browser non finiscono né la password né la chiave.
 */

type SourceStatus = "ok" | "slow" | "down" | "unknown";

type SourceRow = {
  slug: string;
  name: string;
  url: string;
  list_url: string;
  status: SourceStatus;
  status_detail: string;
  last_checked: string | null;
  min_evidence: number;
  trusted: boolean;
  note: string;
  enabled: boolean;
  priority: number;
};

/** Contatori del database: gli stessi numeri della landing (`catalog_stats()`). */
type AdminStats = {
  bonuses: number;
  active: number;
  sources: number;
};

/** Esito dell'import massivo: i doppioni (nome, URL o dominio) non si scrivono. */
type SourceImportReport = {
  aggiunte: number;
  aggiornate: number;
  presenti: number;
  non_valide: number;
  presenti_nomi?: string[];
  duplicati?: number;
  duplicati_nomi?: string[];
  scartate?: { name: string; motivo: string }[];
};

/** Anteprima dell'upload: cosa entrerà, cosa è già in catalogo, cosa è doppio. */
type SourcePreview = {
  totali: number;
  nuove: { name: string; url: string }[];
  presenti: string[];
  duplicati: string[];
  scartate: { name: string; motivo: string }[];
};

type Draft = {
  name: string;
  url: string;
  list_url: string;
  status: SourceStatus;
  min_evidence: number;
  trusted: boolean;
  note: string;
  enabled: boolean;
};

/** Fonti per richiesta di verifica: il Worker ne accetta al massimo 6. */
const CHECK_CHUNK = 6;

const STATUS_LABEL: Record<SourceStatus, string> = {
  ok: "ok",
  slow: "slow",
  down: "down",
  unknown: "da verificare",
};

const STATUS_CLASS: Record<SourceStatus, string> = {
  ok: "border-positive/30 bg-positive/10 text-positive",
  slow: "border-signal/30 bg-signal/10 text-signal",
  down: "border-negative/30 bg-negative/10 text-negative",
  unknown: "border-line bg-white/5 text-dim",
};

const EMPTY_DRAFT: Draft = {
  name: "",
  url: "",
  list_url: "",
  status: "ok",
  min_evidence: 2,
  trusted: false,
  note: "",
  enabled: true,
};

/** Chiamata all'API admin. Un corpo non JSON significa che il Worker non c'è. */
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
      throw new Error(
        "API admin non disponibile: serve il Worker deployato (in anteprima locale Vite /api/admin non esiste).",
      );
    }
  }
  if (!response.ok) {
    const message = (data as { error?: string } | null)?.error;
    throw new Error(message || `Richiesta non riuscita (HTTP ${response.status}).`);
  }
  return data as T;
}

function draftFrom(row: SourceRow): Draft {
  return {
    name: row.name,
    url: row.url,
    list_url: row.list_url,
    status: row.status,
    min_evidence: row.min_evidence,
    trusted: row.trusted,
    note: row.note ?? "",
    enabled: row.enabled,
  };
}

function SourceFields({
  draft,
  onChange,
  idPrefix,
}: {
  draft: Draft;
  onChange: (patch: Partial<Draft>) => void;
  idPrefix: string;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <Label htmlFor={`${idPrefix}-name`}>Nome</Label>
        <Input
          id={`${idPrefix}-name`}
          value={draft.name}
          onChange={(e) => onChange({ name: e.target.value })}
          placeholder="Comune di Bologna"
          className="mt-1"
        />
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-url`}>URL ufficiale</Label>
        <Input
          id={`${idPrefix}-url`}
          value={draft.url}
          onChange={(e) => onChange({ url: e.target.value })}
          placeholder="https://www.comune.bologna.it/"
          className="mt-1"
        />
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-list`}>Pagina scansionata</Label>
        <Input
          id={`${idPrefix}-list`}
          value={draft.list_url}
          onChange={(e) => onChange({ list_url: e.target.value })}
          placeholder="https://www.comune.bologna.it/novita/avvisi"
          className="mt-1"
        />
        <p className="mt-1 text-xs text-dim">Vuota = uguale all'URL ufficiale.</p>
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-status`}>Stato</Label>
        <select
          id={`${idPrefix}-status`}
          value={draft.status}
          onChange={(e) => onChange({ status: e.target.value as SourceStatus })}
          className="mt-1 h-9 w-full rounded-md border border-line bg-white/[0.03] px-3 text-sm text-ink outline-none focus:border-accent/60"
        >
          {(Object.keys(STATUS_LABEL) as SourceStatus[]).map((status) => (
            <option key={status} value={status} className="bg-canvas">
              {STATUS_LABEL[status]}
            </option>
          ))}
        </select>
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-evidence`}>Evidenze minime</Label>
        <Input
          id={`${idPrefix}-evidence`}
          type="number"
          min={1}
          max={10}
          value={draft.min_evidence}
          onChange={(e) => onChange({ min_evidence: Number(e.target.value) })}
          className="mt-1"
        />
        <p className="mt-1 text-xs text-dim">1 = fonte ufficiale con schede sintetiche.</p>
      </div>
      <div className="sm:col-span-2">
        <Label htmlFor={`${idPrefix}-note`}>Note</Label>
        <Input
          id={`${idPrefix}-note`}
          value={draft.note}
          onChange={(e) => onChange({ note: e.target.value })}
          placeholder="Note manuali: non vengono mai sovrascritte dalla diagnostica"
          className="mt-1"
        />
      </div>
      <div className="flex flex-wrap items-center gap-5 sm:col-span-2">
        <label className="flex items-center gap-2 text-sm text-muted">
          <input
            type="checkbox"
            checked={draft.trusted}
            onChange={(e) => onChange({ trusted: e.target.checked })}
            className="size-4 accent-[var(--accent)]"
          />
          Fonte affidabile (l'URL conta come prova)
        </label>
        <label className="flex items-center gap-2 text-sm text-muted">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => onChange({ enabled: e.target.checked })}
            className="size-4 accent-[var(--accent)]"
          />
          Attiva nello scraping
        </label>
      </div>
    </div>
  );
}

export default function AdminSources() {
  const [auth, setAuth] = useState<"checking" | "anon" | "in">("checking");
  const [password, setPassword] = useState("");
  const [rows, setRows] = useState<SourceRow[]>([]);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingRows, setLoadingRows] = useState(false);
  const [filter, setFilter] = useState<SourceStatus | null>(null);
  const [activeTab, setActiveTab] = useState<AdminTab>("Dashboard");

  const [creating, setCreating] = useState(false);
  const [newDraft, setNewDraft] = useState<Draft>(EMPTY_DRAFT);
  const [editing, setEditing] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Draft>(EMPTY_DRAFT);
  const editPanelRef = useRef<HTMLDivElement>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkProgress, setCheckProgress] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<SourcePreview | null>(null);
  const [pendingCsv, setPendingCsv] = useState<string | null>(null);
  const [bulkImporting, setBulkImporting] = useState(false);
  const [bulkReport, setBulkReport] = useState<SourceImportReport | null>(null);

  const counts = useMemo(() => {
    const out: Record<SourceStatus, number> = { ok: 0, slow: 0, down: 0, unknown: 0 };
    for (const row of rows) out[row.status] = (out[row.status] ?? 0) + 1;
    return out;
  }, [rows]);

  const visibleRows = useMemo(
    () => (filter ? rows.filter((row) => row.status === filter) : rows),
    [rows, filter],
  );

  const loadRows = useCallback(async () => {
    setLoadingRows(true);
    setError("");
    try {
      // I contatori arrivano dalla RPC del database: se manca (migrazione non
      // eseguita) la tabella fonti resta lo stesso leggibile.
      const [data, counters] = await Promise.all([
        api<{ sources: SourceRow[] }>("/sources"),
        api<AdminStats>("/stats").catch(() => null),
      ]);
      setRows(data.sources ?? []);
      setStats(counters);
      setAuth("in");
    } catch (e) {
      const message = e instanceof Error ? e.message : "Lettura delle fonti non riuscita.";
      if (message.toLowerCase().includes("sessione")) {
        setAuth("anon");
      } else {
        setError(message);
      }
    } finally {
      setLoadingRows(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api<{ authenticated: boolean }>("/session");
        if (cancelled) return;
        if (data.authenticated) {
          await loadRows();
        } else {
          setAuth("anon");
        }
      } catch {
        if (!cancelled) setAuth("anon");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadRows]);

  // Il modulo di modifica vive sotto la tabella: con molte fonti resta fuori
  // schermo e il click sulla matita sembrerebbe non fare nulla. Si porta in
  // vista e si mette il focus sul nome, così la modifica è subito evidente.
  useEffect(() => {
    if (!editing) return;
    const panel = editPanelRef.current;
    if (!panel) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    panel.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    panel.querySelector<HTMLInputElement>("#edit-name")?.focus({ preventScroll: true });
  }, [editing]);

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/login", { method: "POST", body: JSON.stringify({ password }) });
      setPassword("");
      setNotice("");
      await loadRows();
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
      // La sessione è comunque scaduta lato client: si torna al login.
    }
    setRows([]);
    setEditing(null);
    setAuth("anon");
  };

  const reload = async () => {
    setNotice("");
    await loadRows();
  };

  const createSource = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const payload = { ...newDraft, list_url: newDraft.list_url || newDraft.url };
      await api("/sources", { method: "POST", body: JSON.stringify(payload) });
      setNewDraft(EMPTY_DRAFT);
      setCreating(false);
      setNotice("Fonte aggiunta.");
      await loadRows();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Aggiunta non riuscita.");
    } finally {
      setBusy(false);
    }
  };

  const importJson = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setImporting(true);
    setError("");
    setNotice("");
    setImportResult("");
    try {
      if (file.size > 6 * 1024 * 1024) throw new Error("File troppo grande (massimo 6 MB).");
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("Il file non è JSON valido.");
      }
      const data = await api<{
        sources?: SourceImportReport;
        bonuses?: { inseriti: number; duplicati: number; non_validi: number };
      }>("/import", { method: "POST", body: JSON.stringify({ json: parsed }) });
      const parts: string[] = [];
      if (data.sources) {
        parts.push(
          `Fonti: ${data.sources.aggiunte} aggiunte, ${data.sources.aggiornate} aggiornate, ${data.sources.presenti} già presenti, ${data.sources.duplicati ?? 0} doppioni, ${data.sources.non_valide} scartate`,
        );
      }
      if (data.bonuses) {
        parts.push(
          `Bandi: ${data.bonuses.inseriti} inseriti, ${data.bonuses.duplicati} già presenti, ${data.bonuses.non_validi} scartati`,
        );
      }
      setImportResult(parts.join(" · ") || "Nessun dato importato.");
      await loadRows();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import non riuscito.");
    } finally {
      setImporting(false);
    }
  };

  const pickCsv = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setPreviewing(true);
    setError("");
    setPreview(null);
    setBulkReport(null);
    setPendingCsv(null);
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("File troppo grande (massimo 5 MB).");
      const text = await file.text();
      const data = await api<{ preview: SourcePreview }>("/import", {
        method: "POST",
        body: JSON.stringify({ csv: text, preview: true }),
      });
      setPendingCsv(text);
      setPreview(data.preview);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Anteprima CSV non riuscita.");
    } finally {
      setPreviewing(false);
    }
  };

  const confirmCsv = async () => {
    if (!pendingCsv) return;
    setBulkImporting(true);
    setError("");
    try {
      const data = await api<{ sources: SourceImportReport }>("/import", {
        method: "POST",
        body: JSON.stringify({ csv: pendingCsv }),
      });
      setBulkReport(data.sources);
      setPreview(null);
      setPendingCsv(null);
      await loadRows();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import CSV non riuscito.");
    } finally {
      setBulkImporting(false);
    }
  };

  const cancelCsv = () => {
    setPreview(null);
    setPendingCsv(null);
  };

  const toggleSelected = (slug: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setSelected((prev) => {
      const allSelected = visibleRows.length > 0 && visibleRows.every((row) => prev.has(row.slug));
      const next = new Set(prev);
      if (allSelected) visibleRows.forEach((row) => next.delete(row.slug));
      else visibleRows.forEach((row) => next.add(row.slug));
      return next;
    });
  };

  const bulkSetEnabled = async (enabled: boolean) => {
    const slugs = [...selected];
    if (!slugs.length) return;
    setBulkBusy(true);
    setError("");
    try {
      const data = await api<{ updated: number; enabled: boolean }>("/sources", {
        method: "PATCH",
        body: JSON.stringify({ slugs, enabled }),
      });
      setNotice(
        `${data.updated} ${data.updated === 1 ? "fonte" : "fonti"} ${enabled ? "attivate" : "disattivate"}.`,
      );
      setSelected(new Set());
      await loadRows();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Operazione in blocco non riuscita.");
    } finally {
      setBulkBusy(false);
    }
  };

  /**
   * Verifica delle fonti selezionate: la pagina chiama il Worker a blocchi
   * piccoli (il Worker ne accetta al massimo 6 per richiesta, per non superare
   * il limite di subrequest dell'invocazione) e aggiorna la tabella man mano.
   */
  const checkSelected = async () => {
    const slugs = [...selected];
    if (!slugs.length) return;
    setChecking(true);
    setError("");
    setNotice("");
    const totals: Record<string, number> = { ok: 0, slow: 0, down: 0 };
    let failure = "";
    try {
      for (let i = 0; i < slugs.length; i += CHECK_CHUNK) {
        const chunk = slugs.slice(i, i + CHECK_CHUNK);
        setCheckProgress(`${Math.min(i + chunk.length, slugs.length)}/${slugs.length}`);
        const data = await api<{
          checked_at: string;
          results: { slug: string; status: SourceStatus; detail: string; enabled: boolean }[];
          failed: { slug: string; error: string }[];
        }>("/check-sources", {
          method: "POST",
          body: JSON.stringify({ slugs: chunk }),
        });
        for (const result of data.results ?? []) {
          totals[result.status] = (totals[result.status] ?? 0) + 1;
        }
        const bySlug = new Map((data.results ?? []).map((result) => [result.slug, result]));
        setRows((prev) =>
          prev.map((row) => {
            const result = bySlug.get(row.slug);
            return result
              ? {
                  ...row,
                  status: result.status,
                  status_detail: result.detail ?? "",
                  last_checked: data.checked_at,
                  enabled: result.enabled ?? row.enabled,
                }
              : row;
          }),
        );
        if (data.failed?.length) {
          totals.failed = (totals.failed ?? 0) + data.failed.length;
        }
      }
      const verified = (totals.ok ?? 0) + (totals.slow ?? 0) + (totals.down ?? 0);
      setNotice(
        `Verifica completata: ${verified} ${verified === 1 ? "fonte" : "fonti"} · ${totals.ok ?? 0} ok · ${totals.slow ?? 0} slow · ${totals.down ?? 0} down` +
          (totals.failed ? ` · ${totals.failed} non aggiornate` : "") +
          (totals.ok ? ` · ${totals.ok} ${totals.ok === 1 ? "attivata" : "attivate"} in automatico` : "") +
          ".",
      );
    } catch (e) {
      failure = e instanceof Error ? e.message : "Verifica non riuscita.";
    } finally {
      setChecking(false);
      setCheckProgress("");
      await loadRows();
      if (failure) setError(failure);
    }
  };

  const saveSource = async (slug: string) => {
    setBusy(true);
    setError("");
    try {
      const payload = { ...editDraft, list_url: editDraft.list_url || editDraft.url };
      await api(`/sources/${encodeURIComponent(slug)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      setEditing(null);
      setNotice("Fonte aggiornata.");
      await loadRows();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Salvataggio non riuscito.");
    } finally {
      setBusy(false);
    }
  };

  const toggleSource = async (row: SourceRow) => {
    setBusy(true);
    setError("");
    try {
      await api(`/sources/${encodeURIComponent(row.slug)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !row.enabled }),
      });
      await loadRows();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Modifica non riuscita.");
    } finally {
      setBusy(false);
    }
  };

  const removeSource = async (row: SourceRow) => {
    if (!window.confirm(`Eliminare definitivamente la fonte «${row.name}»?`)) return;
    setBusy(true);
    setError("");
    try {
      await api(`/sources/${encodeURIComponent(row.slug)}`, { method: "DELETE" });
      setNotice("Fonte eliminata.");
      await loadRows();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Eliminazione non riuscita.");
    } finally {
      setBusy(false);
    }
  };

  // La tab Aggiungi serve solo a creare una fonte: il modulo si apre subito,
  // senza un secondo click sul pulsante.
  const selectTab = (tab: AdminTab) => {
    setActiveTab(tab);
    if (tab === "Aggiungi") {
      setCreating(true);
      setNewDraft(EMPTY_DRAFT);
    }
  };

  return (
    <div className="min-h-svh bg-canvas px-4 pt-8 pb-28 sm:px-8 sm:pt-12 lg:pb-12">
      <div className="mx-auto max-w-6xl">
        <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="eyebrow">Amministrazione</p>
            <h1 className="mt-2 font-display text-3xl font-bold text-ink">Fonti monitorate</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted">
              Registro centrale <code className="text-ink">catalog_sources</code>: lo scraper visita
              solo le fonti con stato <strong className="text-ink">ok</strong> e attive.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link
              to="/"
              className="inline-flex h-9 items-center gap-2 rounded-md border border-line px-3 text-sm text-muted transition-colors hover:text-ink"
            >
              <ArrowLeft className="size-4" /> Sito
            </Link>
            {auth === "in" && (
              <>
                <Button variant="outline" size="sm" onClick={reload} disabled={loadingRows || busy}>
                  <RefreshCw className={cn("size-4", loadingRows && "animate-spin")} /> Aggiorna
                </Button>
                <Button variant="outline" size="sm" asChild>
                  <Link to="/admin/stats">
                    <Activity className="size-4" /> Utenti
                  </Link>
                </Button>
                <Button variant="outline" size="sm" onClick={logout}>
                  <LogOut className="size-4" /> Esci
                </Button>
              </>
            )}
          </div>
        </div>

        {error && (
          <div className="mb-6 rounded-lg border border-negative/30 bg-negative/10 p-3 text-sm text-negative" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="mb-6 rounded-lg border border-positive/30 bg-positive/10 p-3 text-sm text-positive" role="status">
            {notice}
          </div>
        )}

        {auth === "checking" && (
          <div className="flex items-center gap-2 text-sm text-muted">
            <Loader2 className="size-4 animate-spin" /> Verifica della sessione…
          </div>
        )}

        {auth === "anon" && (
          <form
            onSubmit={login}
            className="max-w-sm rounded-xl border border-line bg-white/[0.03] p-6"
            data-testid="admin-login"
          >
            <h2 className="font-display text-lg font-semibold text-ink">Accesso riservato</h2>
            <p className="mt-1 text-sm text-muted">
              La password è verificata dal Worker: non viene mai inviata nel bundle del sito.
            </p>
            <div className="mt-5">
              <Label htmlFor="admin-password">Password</Label>
              <Input
                id="admin-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1"
                required
              />
            </div>
            <Button type="submit" className="mt-4 w-full" disabled={busy || !password}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
              Entra
            </Button>
          </form>
        )}

        {auth === "in" && (
          <>
            <div className="mb-6 hidden flex-wrap gap-2 border-b border-line pb-3 lg:flex">
              {ADMIN_TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => selectTab(t.id)}
                  aria-pressed={activeTab === t.id}
                  className={cn(
                    "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                    activeTab === t.id ? "bg-white/10 text-ink" : "text-muted hover:bg-white/5 hover:text-ink",
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {activeTab === "Dashboard" && <AdminDashboard />}

            {activeTab === "Fonti" && (
              <>
            <div className="mb-6 flex flex-wrap items-center gap-2 text-xs">
              {(["ok", "slow", "down", "unknown"] as SourceStatus[]).map((status) => {
                const active = filter === status;
                return (
                  <button
                    key={status}
                    type="button"
                    onClick={() => setFilter(active ? null : status)}
                    aria-pressed={active}
                    title={
                      active
                        ? "Mostra tutte le fonti"
                        : `Mostra solo le fonti con stato ${STATUS_LABEL[status]}`
                    }
                    className={cn(
                      "rounded-full border px-2.5 py-1 font-medium transition-colors hover:border-ink/40",
                      STATUS_CLASS[status],
                      active && "ring-2 ring-accent/60 ring-offset-1 ring-offset-canvas",
                    )}
                  >
                    {counts[status]} {STATUS_LABEL[status]}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setFilter(null)}
                aria-pressed={filter === null}
                title="Mostra tutte le fonti"
                className={cn(
                  "rounded-full border border-line px-2.5 py-1 text-dim transition-colors hover:border-ink/40 hover:text-ink",
                  filter === null && "ring-2 ring-accent/60 ring-offset-1 ring-offset-canvas",
                )}
              >
                {rows.length} fonti totali
              </button>
              {stats && (
                <span
                  className="rounded-full border border-accent/30 bg-accent/10 px-2.5 py-1 font-medium text-accent"
                  title="Bandi in vigore nel database (is_active = true): gli stessi che conta la home"
                >
                  {stats.active} bandi attivi
                </span>
              )}
            </div>

              </>
            )}

            {activeTab === "Importa" && (
              <>
            <div className="mb-6 rounded-xl border border-line bg-white/[0.03] p-5">
              <h2 className="font-display text-lg font-semibold text-ink">Upload massivo di fonti</h2>
              <p className="mt-1 max-w-2xl text-sm text-muted">
                Carica un CSV di fonti: intestazioni riconosciute ({" "}
                <code className="text-ink">nome; area; url; descrizione; destinatari</code>) oppure
                righe senza intestazione, con l'URL riconosciuto automaticamente. Prima di inserire
                vedi l'anteprima: i doppioni per nome, URL o dominio vengono saltati e le fonti nuove
                entrano come <strong className="text-ink">da verificare</strong>, disattivate finché
                non le attivi.
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <label
                  htmlFor="import-csv"
                  className={cn(
                    "inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-line px-3 text-sm text-muted transition-colors hover:text-ink",
                    (previewing || bulkImporting) && "pointer-events-none opacity-60",
                  )}
                >
                  {previewing ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Upload className="size-4" />
                  )}
                  {previewing ? "Analisi…" : "Scegli file CSV"}
                </label>
                <input
                  id="import-csv"
                  type="file"
                  accept="text/csv,.csv"
                  onChange={pickCsv}
                  disabled={previewing || bulkImporting}
                  className="sr-only"
                />
                <span className="text-xs text-dim">Max 5 MB</span>
              </div>

              {preview && (
                <div className="mt-4 rounded-lg border border-line bg-canvas/40 p-4">
                  <p className="text-sm text-muted">
                    <strong className="text-ink">{preview.totali}</strong> righe:{" "}
                    <strong className="text-positive">{preview.nuove.length}</strong> nuove ·{" "}
                    <strong className="text-signal">{preview.presenti.length}</strong> già presenti ·{" "}
                    <strong className="text-signal">{preview.duplicati.length}</strong> doppioni ·{" "}
                    <strong>{preview.scartate.length}</strong> scartate
                  </p>

                  {preview.nuove.length > 0 && (
                    <div className="mt-3">
                      <h3 className="text-xs font-medium uppercase tracking-wider text-dim">
                        Nuove fonti (da verificare)
                      </h3>
                      <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto text-xs text-muted">
                        {preview.nuove.map((row) => (
                          <li key={row.url}>
                            {row.name} — <span className="text-dim">{row.url}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {preview.presenti.length > 0 && (
                    <div className="mt-3">
                      <h3 className="text-xs font-medium uppercase tracking-wider text-dim">Già presenti (saltate)</h3>
                      <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto text-xs text-signal">
                        {preview.presenti.map((name) => (
                          <li key={name}>{name}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {preview.duplicati.length > 0 && (
                    <div className="mt-3">
                      <h3 className="text-xs font-medium uppercase tracking-wider text-dim">Doppioni (saltati)</h3>
                      <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto text-xs text-signal">
                        {preview.duplicati.map((name) => (
                          <li key={name}>{name}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {preview.scartate.length > 0 && (
                    <div className="mt-3">
                      <h3 className="text-xs font-medium uppercase tracking-wider text-dim">Scartate</h3>
                      <ul className="mt-1 space-y-0.5 text-xs text-signal">
                        {preview.scartate.map((row) => (
                          <li key={`${row.name}-${row.motivo}`}>
                            {row.name}: {row.motivo}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="mt-4 flex flex-wrap gap-2">
                    <Button
                      onClick={confirmCsv}
                      disabled={bulkImporting || preview.nuove.length === 0}
                    >
                      {bulkImporting ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Upload className="size-4" />
                      )}
                      Conferma e importa
                    </Button>
                    <Button variant="outline" onClick={cancelCsv} disabled={bulkImporting}>
                      Annulla
                    </Button>
                  </div>
                  <p className="mt-2 text-xs text-dim">
                    Le nuove fonti vengono inserite con stato «da verificare» e disattivate: la
                    scansione parte solo dopo che le attivi.
                  </p>
                </div>
              )}

              {bulkReport && (
                <div className="mt-3 space-y-1 text-sm" role="status">
                  <p className="text-positive">
                    {bulkReport.aggiunte} aggiunte (da verificare) · {bulkReport.presenti} già presenti ·{" "}
                    {bulkReport.duplicati ?? 0} doppioni · {bulkReport.non_valide} scartate
                  </p>
                  {!!bulkReport.presenti_nomi?.length && (
                    <p className="text-xs text-dim">
                      Già presenti: {bulkReport.presenti_nomi.join(", ")}
                      {(bulkReport.presenti_nomi.length ?? 0) < bulkReport.presenti ? " …" : ""}
                    </p>
                  )}
                  {!!bulkReport.duplicati_nomi?.length && (
                    <p className="text-xs text-dim">
                      Doppioni: {bulkReport.duplicati_nomi.join(", ")}
                      {(bulkReport.duplicati_nomi.length ?? 0) < (bulkReport.duplicati ?? 0) ? " …" : ""}
                    </p>
                  )}
                  {!!bulkReport.scartate?.length && (
                    <ul className="space-y-0.5 text-xs text-signal">
                      {bulkReport.scartate.map((row) => (
                        <li key={`${row.name}-${row.motivo}`}>
                          {row.name}: {row.motivo}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            <div className="mb-6 rounded-xl border border-line bg-white/[0.03] p-5">
              <h2 className="font-display text-lg font-semibold text-ink">Importa JSON</h2>
              <p className="mt-1 max-w-2xl text-sm text-muted">
                Bande o fonti: accetta <code className="text-ink">{`{ "bonuses": [ … ] }`}</code>{" "}
                (es. <code className="text-ink">incentivi_import.json</code>),{" "}
                <code className="text-ink">{`{ "sources": [ … ] }`}</code> o un elenco di fonti con{" "}
                <code className="text-ink">name</code> e <code className="text-ink">url</code>. I bandi
                già presenti (stesso titolo) vengono saltati; le fonti già presenti vengono aggiornate
                senza toccare le note.
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <label
                  htmlFor="import-json"
                  className={cn(
                    "inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-line px-3 text-sm text-muted transition-colors hover:text-ink",
                    importing && "pointer-events-none opacity-60",
                  )}
                >
                  {importing ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}
                  {importing ? "Importazione…" : "Scegli file JSON"}
                </label>
                <input
                  id="import-json"
                  type="file"
                  accept="application/json,.json"
                  onChange={importJson}
                  disabled={importing}
                  className="sr-only"
                />
                <span className="text-xs text-dim">Max 6 MB</span>
              </div>
              {importResult && (
                <p className="mt-3 text-sm text-positive" role="status">
                  {importResult}
                </p>
              )}
              <p className="mt-2 text-xs text-dim">
                I bandi importati vanno nel database: il file pubblico{" "}
                <code>bonuses.json</code> si aggiorna alla run successiva dello scraper.
              </p>
            </div>

              </>
            )}

            {activeTab === "Aggiungi" && (
              <>
            <div className="mb-6">
              {!creating ? (
                <Button onClick={() => { setCreating(true); setNewDraft(EMPTY_DRAFT); }}>
                  <Plus className="size-4" /> Aggiungi fonte
                </Button>
              ) : (
                <form onSubmit={createSource} className="rounded-xl border border-line bg-white/[0.03] p-5">
                  <div className="mb-4 flex items-center justify-between">
                    <h2 className="font-display text-lg font-semibold text-ink">Nuova fonte</h2>
                    <button
                      type="button"
                      onClick={() => setCreating(false)}
                      className="text-muted transition-colors hover:text-ink"
                      aria-label="Chiudi"
                    >
                      <X className="size-5" />
                    </button>
                  </div>
                  <SourceFields
                    draft={newDraft}
                    idPrefix="new"
                    onChange={(patch) => setNewDraft((prev) => ({ ...prev, ...patch }))}
                  />
                  <div className="mt-5 flex gap-2">
                    <Button type="submit" disabled={busy}>
                      {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                      Aggiungi
                    </Button>
                    <Button type="button" variant="outline" onClick={() => setCreating(false)}>
                      Annulla
                    </Button>
                  </div>
                </form>
              )}
            </div>

              </>
            )}

            {activeTab === "Fonti" && (
              <>
            {selected.size > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-accent/30 bg-accent/5 p-3 text-sm">
                <span className="mr-1 text-muted">
                  <strong className="text-ink">{selected.size}</strong>{" "}
                  {selected.size === 1 ? "fonte selezionata" : "fonti selezionate"}
                </span>
                <Button size="sm" onClick={() => bulkSetEnabled(true)} disabled={bulkBusy || checking}>
                  {bulkBusy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
                  Attiva
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => bulkSetEnabled(false)}
                  disabled={bulkBusy || checking}
                >
                  Disattiva
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={checkSelected}
                  disabled={bulkBusy || checking}
                  title="Controlla le URL selezionate, aggiorna stato e ultimo check e attiva in automatico le fonti ok (slow e down restano disattivate)"
                >
                  {checking ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Activity className="size-4" />
                  )}
                  {checking ? `Verifica ${checkProgress}…` : "Verifica ora"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setSelected(new Set())}
                  disabled={bulkBusy || checking}
                >
                  Deseleziona
                </Button>
              </div>
            )}

            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="w-full min-w-[880px] border-collapse text-sm">
                <thead>
                  <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-dim">
                    <th className="p-3">
                      <input
                        type="checkbox"
                        checked={
                          visibleRows.length > 0 &&
                          visibleRows.every((row) => selected.has(row.slug))
                        }
                        onChange={toggleAllVisible}
                        aria-label="Seleziona tutte le fonti visibili"
                        title="Seleziona tutte le fonti visibili"
                        className="size-4 accent-[var(--accent)]"
                      />
                    </th>
                    <th className="p-3 font-medium">Nome</th>
                    <th className="p-3 font-medium">Stato</th>
                    <th className="p-3 font-medium">Ultimo check</th>
                    <th className="p-3 font-medium">Evidenze</th>
                    <th className="p-3 font-medium">Affidabile</th>
                    <th className="p-3 font-medium">Note</th>
                    <th className="p-3 font-medium text-right">Azioni</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-muted">
                        Nessuna fonte in <code>catalog_sources</code>: esegui la migrazione e lo
                        scraper inserirà quelle del codice.
                      </td>
                    </tr>
                  )}
                  {rows.length > 0 && visibleRows.length === 0 && (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-muted">
                        Nessuna fonte con stato{" "}
                        <strong className="text-ink">{filter && STATUS_LABEL[filter]}</strong>.{" "}
                        <button
                          type="button"
                          onClick={() => setFilter(null)}
                          className="underline decoration-line hover:text-accent"
                        >
                          Mostra tutte
                        </button>
                      </td>
                    </tr>
                  )}
                  {visibleRows.map((row) => (
                    <tr key={row.slug} className={cn("border-b border-line/60 align-top", !row.enabled && "opacity-55")}>
                      <td className="p-3">
                        <input
                          type="checkbox"
                          checked={selected.has(row.slug)}
                          onChange={() => toggleSelected(row.slug)}
                          aria-label={`Seleziona ${row.name}`}
                          className="size-4 accent-[var(--accent)]"
                        />
                      </td>
                      <td className="p-3">
                        <div className="font-medium text-ink">{row.name}</div>
                        <a
                          href={row.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs text-muted underline decoration-line hover:text-accent"
                        >
                          {row.url}
                        </a>
                        {row.list_url && row.list_url !== row.url && (
                          <div className="mt-1 text-[11px] text-dim">scansiona {row.list_url}</div>
                        )}
                        {!row.enabled && <div className="mt-1 text-[11px] text-signal">disattivata</div>}
                      </td>
                      <td className="p-3">
                        <span className={cn("rounded-full border px-2 py-0.5 text-xs font-medium", STATUS_CLASS[row.status])}>
                          {STATUS_LABEL[row.status]}
                        </span>
                        {row.status_detail && (
                          <div className="mt-1 max-w-[220px] text-[11px] text-dim">{row.status_detail}</div>
                        )}
                      </td>
                      <td className="p-3 text-muted">{fmtDateTime(row.last_checked)}</td>
                      <td className="p-3 text-muted">{row.min_evidence}</td>
                      <td className="p-3 text-muted">{row.trusted ? "sì" : "no"}</td>
                      <td className="p-3 max-w-[220px] text-xs text-dim">{row.note || "—"}</td>
                      <td className="p-3">
                        <div className="flex justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => { setEditing(row.slug); setEditDraft(draftFrom(row)); }}
                            className="rounded-md p-1.5 text-muted transition-colors hover:bg-white/5 hover:text-ink"
                            aria-label={`Modifica ${row.name}`}
                          >
                            <Pencil className="size-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleSource(row)}
                            disabled={busy}
                            className="rounded-md p-1.5 text-muted transition-colors hover:bg-white/5 hover:text-signal"
                            aria-label={row.enabled ? `Disattiva ${row.name}` : `Attiva ${row.name}`}
                          >
                            <Ban className="size-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeSource(row)}
                            disabled={busy}
                            className="rounded-md p-1.5 text-muted transition-colors hover:bg-white/5 hover:text-negative"
                            aria-label={`Elimina ${row.name}`}
                          >
                            <Trash2 className="size-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {editing && (
              <div
                ref={editPanelRef}
                className="mt-6 scroll-mt-6 rounded-xl border border-accent/30 bg-white/[0.03] p-5"
              >
                <div className="mb-4 flex items-center justify-between">
                  <h2 className="font-display text-lg font-semibold text-ink">
                    Modifica «{rows.find((row) => row.slug === editing)?.name ?? editing}»
                  </h2>
                  <button
                    type="button"
                    onClick={() => setEditing(null)}
                    className="text-muted transition-colors hover:text-ink"
                    aria-label="Chiudi"
                  >
                    <X className="size-5" />
                  </button>
                </div>
                <SourceFields
                  draft={editDraft}
                  idPrefix="edit"
                  onChange={(patch) => setEditDraft((prev) => ({ ...prev, ...patch }))}
                />
                <div className="mt-5 flex gap-2">
                  <Button onClick={() => saveSource(editing)} disabled={busy}>
                    {busy ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
                    Salva
                  </Button>
                  <Button variant="outline" onClick={() => setEditing(null)}>
                    Annulla
                  </Button>
                </div>
              </div>
            )}
              </>
            )}

            {/* Navigazione in basso su mobile, come nella shell dell'app. */}
            <nav
              aria-label="Sezioni amministrazione"
              className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-white/10 bg-[#04070f]/90 backdrop-blur-xl lg:hidden"
            >
              {ADMIN_TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => selectTab(t.id)}
                  aria-pressed={activeTab === t.id}
                  data-testid={`admin-nav-${t.id}`}
                  className={cn(
                    "flex min-h-14 flex-col items-center justify-center gap-1 text-[11px] transition-colors duration-150",
                    activeTab === t.id
                      ? "text-accent [filter:drop-shadow(0_0_6px_rgba(28,96,215,0.7))]"
                      : "text-dim",
                  )}
                >
                  <t.icon className="size-5" />
                  {t.label}
                </button>
              ))}
            </nav>
          </>
        )}
      </div>
    </div>
  );
}
