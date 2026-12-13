import { useEffect, useRef } from "react";
import { useAuth } from "@/lib/authStore";
import { notifyDueSoon } from "@/lib/deadlineReminders";
import type { Bonus } from "@/lib/types";

/**
 * Controlla le scadenze imminenti e mostra la notifica locale, se l'utente ha
 * attivato i promemoria e concesso il permesso. Non renderizza nulla.
 *
 * Riceve le scadenze già caricate dalla pagina (la dashboard): così non aggiunge
 * una richiesta dati sulle altre pagine.
 */
export default function DeadlineReminders({ deadlines }: { deadlines: Bonus[] }) {
  const { token, profile } = useAuth();
  const checked = useRef(false);

  useEffect(() => {
    if (checked.current || !token || !profile) return;
    checked.current = true;
    void notifyDueSoon(deadlines);
  }, [token, profile, deadlines]);

  return null;
}
