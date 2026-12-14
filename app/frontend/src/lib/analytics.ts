/**
 * Statistiche anonime di BonusRadar.
 *
 * Regole fisse:
 *   · nessun cookie: solo un id casuale per giorno in localStorage. Lo stesso
 *     browser conta una volta al giorno, anche con più visite;
 *   · nessun dato personale: niente IP (lo vede solo il Worker), email, nome,
 *     testo libero delle ricerche oltre i 40 caratteri normalizzati;
 *   · Do Not Track e Global Privacy Control disattivano tutto;
 *   · in sviluppo non si invia nulla e un errore di rete non si vede mai.
 *
 * L'endpoint è `POST /api/stats/collect` (deploy/worker.js).
 */

const ENDPOINT = "/api/stats/collect";
const VISITOR_KEY = "br_stats_visitor";
const FLUSH_AFTER = 10;
const FLUSH_DELAY_MS = 5000;

type EventName = "page_view" | "search" | "filter" | "bonus_open" | "auth_start" | "profile_saved";

type Payload = {
  session: string;
  event: EventName;
  path?: string;
  category?: string;
  audience?: "persona" | "impresa";
  duration?: "0-30s" | "30s-2m" | "2m-5m" | "5m+";
};

const PATHS = new Set(["/", "/auth", "/dashboard", "/profile", "/bonus", "/bandi"]);

let sessionId = "";
let enabledCache: boolean | null = null;
const startedAt = Date.now();
let queue: Payload[] = [];
let timer: number | null = null;
let durationSent = false;
const sentSearches = new Set<string>();

function enabled(): boolean {
  if (enabledCache !== null) return enabledCache;
  if (import.meta.env.DEV || typeof window === "undefined") {
    enabledCache = false;
    return false;
  }
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (nav.doNotTrack === "1" || nav.globalPrivacyControl === true) {
    enabledCache = false;
    return false;
  }
  try {
    window.sessionStorage.setItem("br_stats_probe", "1");
    window.sessionStorage.removeItem("br_stats_probe");
    enabledCache = true;
  } catch {
    enabledCache = false;
  }
  return enabledCache;
}

/** Id casuale: `crypto.randomUUID` manca nei browser più vecchi. */
function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Id del visitatore per il giorno corrente: `giorno|id` in localStorage.
 * All'inizio di un nuovo giorno UTC l'id cambia, quindi il Worker calcola un
 * hash diverso e le visite ripetute dello stesso browser contano una volta.
 * Se lo storage è bloccato resta un id in memoria, che muore con la pagina.
 */
function getSession(): string {
  if (sessionId) return sessionId;
  const today = new Date().toISOString().slice(0, 10);
  try {
    const saved = window.localStorage.getItem(VISITOR_KEY);
    if (saved) {
      const [day, id] = saved.split("|");
      if (day === today && id && /^[a-z0-9-]{8,64}$/i.test(id)) {
        sessionId = id;
        return sessionId;
      }
    }
    sessionId = newId();
    window.localStorage.setItem(VISITOR_KEY, `${today}|${sessionId}`);
  } catch {
    sessionId = newId();
  }
  return sessionId;
}

function durationBucket(): Payload["duration"] {
  const seconds = (Date.now() - startedAt) / 1000;
  if (seconds < 30) return "0-30s";
  if (seconds < 120) return "30s-2m";
  if (seconds < 300) return "2m-5m";
  return "5m+";
}

function flush(beacon = false) {
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
  for (const payload of batch) {
    const body = JSON.stringify(payload);
    try {
      if (beacon && navigator.sendBeacon) {
        navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" }));
      } else {
        void fetch(ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          keepalive: true,
          credentials: "omit",
        }).catch(() => {});
      }
    } catch {
      // Silenzio: la pagina non deve accorgersi della raccolta.
    }
  }
}

function track(event: EventName, extra: Omit<Payload, "session" | "event"> = {}) {
  if (!enabled()) return;
  queue.push({ session: getSession(), event, ...extra });
  if (queue.length >= FLUSH_AFTER) {
    flush();
    return;
  }
  if (timer === null) {
    timer = window.setTimeout(() => flush(), FLUSH_DELAY_MS);
  }
}

/** Testo della ricerca normalizzato: minuscolo, senza numeri, massimo 40 caratteri. */
export function normalizeSearch(term: string): string {
  return term
    .toLowerCase()
    .replace(/[0-9]/g, " ")
    .replace(/[^a-zàèéìòùç\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

export function trackPageView(path: string) {
  if (!PATHS.has(path)) return;
  track("page_view", { path });
}

export function trackSearch(term: string, category?: string, audience?: "persona" | "impresa") {
  const clean = normalizeSearch(term);
  if (clean.length < 2 || sentSearches.has(clean)) return;
  sentSearches.add(clean);
  track("search", { category, audience });
}

export function trackFilter(category?: string, audience?: "persona" | "impresa") {
  track("filter", { category, audience });
}

export function trackBonusOpen(category?: string, audience?: "persona" | "impresa") {
  track("bonus_open", { category, audience });
}

export function trackAuthStart() {
  track("auth_start", { path: "/auth" });
}

export function trackProfileSaved() {
  track("profile_saved", { path: "/profile" });
}

/** Da chiamare una volta all'avvio: invia la durata quando la pagina si chiude. */
export function initAnalytics() {
  if (!enabled()) return;
  const sendDuration = () => {
    if (durationSent) return;
    durationSent = true;
    track("page_view", { path: undefined, duration: durationBucket() });
    flush(true);
  };
  window.addEventListener("pagehide", sendDuration);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") sendDuration();
  });
}
