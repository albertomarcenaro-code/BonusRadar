/**
 * Nuovi match rispetto all'ultima visita (R4).
 *
 * Lo snapshot degli id dei match (IDONEO o PROBABILE) vive solo nel browser
 * (`localStorage`), come tutto il resto del profilo lato client: nessun dato
 * personale passa dal server. Alla visita successiva si contano i match che
 * prima non c'erano: un bando nuovo, oppure un bando che è diventato
 * compatibile dopo un aggiornamento del profilo o del catalogo.
 */
import { calculateBonusMatch } from "@/lib/matching";
import type { Bonus, UserProfile } from "@/lib/types";

/** Chiave di localStorage con gli id dei match dell'ultima visita. */
const LAST_MATCHES_KEY = "br_last_matches";

/** Id dei match dell'ultima visita; `null` se manca o non è leggibile. */
export function readLastMatches(): string[] | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(LAST_MATCHES_KEY) ?? "null") as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    // storage negato (modalità privata) o dati corrotti: nessun confronto
    return null;
  }
}

/** Salva lo snapshot dei match della visita corrente. */
export function writeLastMatches(ids: readonly string[]): void {
  try {
    localStorage.setItem(LAST_MATCHES_KEY, JSON.stringify(ids));
  } catch {
    // niente da salvare
  }
}

/** Id dei bandi compatibili col profilo (IDONEO o PROBABILE). */
export function currentMatchedIds(bonuses: Bonus[], profile: UserProfile | null): string[] {
  if (!profile) return [];
  const out: string[] = [];
  for (const bonus of bonuses) {
    const status = calculateBonusMatch(profile, bonus).status;
    if (status === "eligible" || status === "probable") out.push(bonus.id);
  }
  return out;
}

/** Id della visita corrente che non c'erano nello snapshot precedente. */
export function newMatchIds(currentIds: readonly string[], previousIds: Iterable<string>): string[] {
  const seen = new Set(previousIds);
  return currentIds.filter((id) => !seen.has(id));
}

/**
 * Notifica locale (Strategia A) per i nuovi match.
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

  const title = `BonusRadar: ${count} ${count === 1 ? "nuovo match" : "nuovi match"}!`;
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
