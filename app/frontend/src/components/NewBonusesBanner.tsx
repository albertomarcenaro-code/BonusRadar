import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Sparkles, X } from "lucide-react";
import { useAuth } from "@/lib/authStore";
import { useBonuses } from "@/lib/queries";
import { countNewCompatible, notifyNewCompatible, readLastVisit, writeLastVisit } from "@/lib/newBonuses";

/**
 * Banner "Ci sono X nuovi bandi…": confronta il catalogo con la data
 * dell'ultimo accesso salvata nel browser. Si valuta una sola volta per
 * caricamento (il catalogo può essere riletto più volte) e solo con un profilo
 * pronto, altrimenti non c'è nulla con cui fare il matching.
 */
export default function NewBonusesBanner() {
  const { token, profile } = useAuth();
  const { data: bonuses } = useBonuses(false);
  const [count, setCount] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const evaluated = useRef(false);

  useEffect(() => {
    if (evaluated.current || !token || !profile || !bonuses?.length) return;
    evaluated.current = true;
    const since = readLastVisit();
    // Primo accesso in assoluto: si fissa il riferimento senza annunciare
    // l'intero catalogo come "nuovo".
    if (since) {
      const nuovi = countNewCompatible(bonuses, profile, since);
      if (nuovi > 0) {
        setCount(nuovi);
        void notifyNewCompatible(nuovi);
      }
    }
    writeLastVisit();
  }, [token, profile, bonuses]);

  if (count === 0 || dismissed) return null;

  return (
    <div
      className="flex items-center justify-center gap-3 border-b border-accent/25 bg-accent/[0.08] px-4 py-2.5 text-sm text-ink"
      role="status"
      data-testid="new-bonuses-banner"
    >
      <Sparkles className="size-4 shrink-0 text-accent" />
      <p>
        Ci sono <strong className="text-accent">{count}</strong> nuovi bandi che potrebbero fare per te!
      </p>
      <Link to="/bonus" className="ml-1 shrink-0 font-semibold text-accent hover:underline">
        Vedi
      </Link>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Chiudi avviso"
        className="shrink-0 text-dim transition-colors hover:text-ink"
        data-testid="new-bonuses-dismiss"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
