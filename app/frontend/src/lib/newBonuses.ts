/**
 * Nuovi bandi dall'ultimo accesso.
 *
 * La data dell'ultima visita vive solo nel browser (`localStorage`), come tutto
 * il resto del profilo: nessun dato personale passa dal server.
 */
import { calculateBonusMatch } from "@/lib/matching";
import type { Bonus, UserProfile } from "@/lib/types";

/** Chiave in localStorage con l'ISO dell'ultimo accesso con profilo pronto. */
export const LAST_VISIT_KEY = "br_last_visit";

export function readLastVisit(): string | null {
  try {
    return localStorage.getItem(LAST_VISIT_KEY);
  } catch {
    // storage negato (modalità privata): nessun confronto, nessun banner
    return null;
  }
}

export function writeLastVisit(iso: string = new Date().toISOString()): void {
  try {
    localStorage.setItem(LAST_VISIT_KEY, iso);
  } catch {
    // niente da salvare
  }
}

/**
 * Quanti bandi sono stati scoperti dopo `since` e sono compatibili col profilo.
 *
 * Il campo della scheda è `discovered_at` (la colonna `created_at` del
 * database, mappata in `api.ts`): una data non parsabile non conta come nuova,
 * così un catalogo vecchio o malformato non genera avvisi falsi.
 */
export function countNewCompatible(
  bonuses: Bonus[],
  profile: UserProfile | null,
  since: string,
): number {
  const from = Date.parse(since);
  if (Number.isNaN(from)) return 0;
  return bonuses.filter((bonus) => {
    const seen = Date.parse(bonus.discovered_at);
    if (Number.isNaN(seen) || seen <= from) return false;
    const status = calculateBonusMatch(profile, bonus).status;
    return status === "eligible" || status === "probable";
  }).length;
}

/**
 * Notifica locale (Strategia A) per i nuovi bandi compatibili.
 *
 * Su Chrome Android (e sugli altri browser mobili) `new Notification()` lancia
 * un `TypeError`: le notifiche vanno mostrate dal service worker della PWA con
 * `showNotification`. Il costruttore resta solo come ripiego per i browser
 * desktop senza service worker attivo (primo caricamento, http, Firefox
 * desktop). Il `tag` fa sostituire la notifica precedente invece di
 * accumularle; se non si può mostrare nulla resta il banner in pagina.
 */
export async function notifyNewCompatible(count: number): Promise<void> {
  if (count <= 0) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;

  const title = `BonusRadar: ${count} ${count === 1 ? "nuovo bando compatibile" : "nuovi bandi compatibili"}!`;
  const options: NotificationOptions = {
    body: "Apri l'app per vedere i dettagli.",
    icon: "/icon-192.png",
    tag: "new-bonuses",
  };

  if ("serviceWorker" in navigator) {
    const registration = await navigator.serviceWorker.getRegistration();
    if (registration) {
      try {
        await registration.showNotification(title, options);
        return;
      } catch {
        // Service worker registrato ma non attivo (o notifica rifiutata):
        // si prova comunque il costruttore qui sotto.
      }
    }
  }

  try {
    new Notification(title, options);
  } catch {
    // Nessun service worker e costruttore non supportato: banner soltanto.
  }
}
