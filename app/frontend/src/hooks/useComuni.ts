/**
 * Comuni ISTAT disponibili nel componente: avvia il caricamento del dataset
 * (chunk separato, import dinamico) e dice quando l'elenco è pronto, così il
 * primo caricamento dell'app non ne paga i ~93 KB gzip. Chi calcola qualcosa
 * con i comuni (autocomplete, matching) mette `ready` tra le dipendenze e
 * ricalcola quando arriva. `enabled` falso rimanda il download.
 */
import { useEffect, useState } from "react";
import { isComuniLoaded, loadComuni } from "@/lib/comuni";

export function useComuniReady(enabled = true): boolean {
  const [ready, setReady] = useState(isComuniLoaded);

  useEffect(() => {
    // `enabled` falso rimanda il download (es. sezione demo non ancora in viewport).
    if (!enabled || ready) return;
    let active = true;
    void loadComuni()
      .then(() => {
        if (active) setReady(true);
      })
      // Elenco non disponibile (rete): il matching ricade sul confronto testuale.
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [enabled, ready]);

  return ready;
}
