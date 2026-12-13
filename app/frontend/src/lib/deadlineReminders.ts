/**
 * Promemoria delle scadenze.
 *
 * Il promemoria è una notifica locale della PWA: non c'è un server che invia
 * push, quindi l'avviso compare quando l'app viene aperta. La preferenza e le
 * notifiche già mostrate vivono solo nel browser (`localStorage`), come il
 * resto dei dati dell'utente.
 */
import { findDeadline } from "@/lib/matching";
import type { Bonus } from "@/lib/types";

/** Chiave in localStorage: "on" attiva i promemoria. */
export const REMINDERS_KEY = "br_deadline_reminders";
const NOTIFIED_KEY = "br_deadline_notified";
/** Anticipo del promemoria, in giorni. */
export const REMINDER_DAYS = 7;
const MS_DAY = 86_400_000;

export function remindersEnabled(): boolean {
  try {
    return localStorage.getItem(REMINDERS_KEY) === "on";
  } catch {
    return false;
  }
}

export function setRemindersEnabled(on: boolean): void {
  try {
    if (on) localStorage.setItem(REMINDERS_KEY, "on");
    else localStorage.removeItem(REMINDERS_KEY);
  } catch {
    // storage negato: la preferenza vale solo per questa pagina
  }
}

/** Giorni che mancano alla scadenza: 0 = oggi, null = data assente o passata. */
export function daysLeft(bonus: Pick<Bonus, "deadline">): number | null {
  const date = findDeadline(bonus);
  if (!date) return null;
  const today = new Date();
  const days = Math.floor(
    (Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) -
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) /
      MS_DAY,
  );
  return days >= 0 ? days : null;
}

/** Scadenze entro `days` giorni, dalla più vicina alla più lontana. */
export function dueSoon(bonuses: Bonus[], days: number = REMINDER_DAYS): Bonus[] {
  return bonuses
    .map((bonus) => ({ bonus, days: daysLeft(bonus) }))
    .filter((entry): entry is { bonus: Bonus; days: number } => entry.days !== null && entry.days <= days)
    .sort((a, b) => a.days - b.days)
    .map((entry) => entry.bonus);
}

/** Giorno locale in formato AAAA-MM-GG: deduplica una notifica al giorno. */
function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Id già avvisati oggi. Le voci vecchie si scartano. */
function alreadyNotified(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(NOTIFIED_KEY) || "{}") as Record<string, string>;
    const today = todayKey();
    const ids = new Set(Object.entries(parsed).filter(([, day]) => day === today).map(([id]) => id));
    localStorage.setItem(
      NOTIFIED_KEY,
      JSON.stringify(Object.fromEntries([...ids].map((id) => [id, today]))),
    );
    return ids;
  } catch {
    return new Set();
  }
}

function markNotified(ids: string[]): void {
  try {
    const parsed = JSON.parse(localStorage.getItem(NOTIFIED_KEY) || "{}") as Record<string, string>;
    const today = todayKey();
    for (const id of ids) parsed[id] = today;
    localStorage.setItem(NOTIFIED_KEY, JSON.stringify(parsed));
  } catch {
    // storage negato: al massimo la notifica ricompare al prossimo accesso
  }
}

/**
 * Mostra una notifica per le scadenze entro una settimana, al massimo una
 * volta al giorno per bando. Stessa strategia di `notifyNewCompatible`: il
 * service worker della PWA dove `new Notification()` non funziona (Chrome
 * Android), il costruttore come ripiego su desktop.
 */
export async function notifyDueSoon(bonuses: Bonus[]): Promise<number> {
  if (!remindersEnabled()) return 0;
  if (!("Notification" in window) || Notification.permission !== "granted") return 0;

  const notified = alreadyNotified();
  const pending = dueSoon(bonuses).filter((bonus) => !notified.has(bonus.id));
  if (pending.length === 0) return 0;

  const first = pending[0];
  const days = daysLeft(first) ?? 0;
  const title =
    pending.length === 1
      ? "BonusRadar: scadenza entro una settimana"
      : `BonusRadar: ${pending.length} scadenze entro una settimana`;
  const when = days === 0 ? "oggi" : days === 1 ? "domani" : `tra ${days} giorni`;
  const body =
    pending.length === 1
      ? `${first.title} scade ${when}. Apri l'app per non perdere il termine.`
      : `La più vicina: ${first.title}, ${when}. Apri l'app per vedere tutte le scadenze.`;
  const options: NotificationOptions = {
    body,
    icon: "/icon-192.png",
    tag: "deadline-reminders",
  };

  let shown = false;
  if ("serviceWorker" in navigator) {
    const registration = await navigator.serviceWorker.getRegistration();
    if (registration) {
      try {
        await registration.showNotification(title, options);
        shown = true;
      } catch {
        // Service worker registrato ma non attivo: si prova il costruttore.
      }
    }
  }
  if (!shown) {
    try {
      new Notification(title, options);
      shown = true;
    } catch {
      return 0;
    }
  }

  markNotified(pending.map((bonus) => bonus.id));
  return pending.length;
}
