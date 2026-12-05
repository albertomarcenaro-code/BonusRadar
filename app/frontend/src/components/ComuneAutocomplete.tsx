import { useId, useMemo, useState } from "react";
import { Check, MapPin } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useComuniReady } from "@/hooks/useComuni";
import { findComuneByCode, searchComuni, type Comune } from "@/lib/comuni";
import { cn } from "@/lib/utils";

interface ComuneAutocompleteProps {
  label: string;
  /** Nome del comune come è salvato nel profilo (scelto o digitato). */
  city: string;
  /** Codice ISTAT salvato: assente finché l'utente non sceglie dall'elenco. */
  code?: string;
  placeholder?: string;
  testId?: string;
  /** Testo digitato senza una scelta valida: resta nel profilo come fallback. */
  onText: (text: string) => void;
  onSelect: (comune: Comune) => void;
}

/**
 * Comune del profilo con autocomplete sull'elenco ISTAT. Scegliere una voce
 * salva codice ISTAT, provincia e regione: il matching confronta i codici, non
 * le stringhe, e i refusi non entrano nel profilo.
 */
export function ComuneAutocomplete({
  label,
  city,
  code,
  placeholder,
  testId,
  onText,
  onSelect,
}: ComuneAutocompleteProps) {
  const id = useId();
  const [query, setQuery] = useState(city);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  // L'elenco ISTAT arriva in un chunk separato: finché non è pronto non si
  // mostra la tendina (niente "nessun comune trovato" prima del tempo).
  const ready = useComuniReady();
  const selected = code ? findComuneByCode(code) : null;
  const results = useMemo(() => (open && ready ? searchComuni(query, 8) : []), [open, ready, query]);
  const showList = open && ready && query.trim().length >= 2;

  const choose = (comune: Comune) => {
    setQuery(comune.name);
    setOpen(false);
    onSelect(comune);
  };

  return (
    <div className="relative flex flex-col gap-1.5">
      <Label htmlFor={id} className="text-xs font-semibold uppercase tracking-wider text-muted">
        {label}
      </Label>
      <Input
        id={id}
        role="combobox"
        aria-expanded={showList}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={showList && results[active] ? `${id}-opt-${active}` : undefined}
        autoComplete="off"
        value={query}
        placeholder={placeholder}
        className="h-11"
        data-testid={testId}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          setActive(0);
          onText(e.target.value);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter") {
            if (showList && results[active]) {
              e.preventDefault();
              choose(results[active]);
            }
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
      />

      {showList && (
        <ul
          id={`${id}-list`}
          role="listbox"
          className="absolute top-full z-50 mt-1 max-h-72 w-full overflow-auto rounded-xl border border-white/12 bg-[#0b1220]/95 p-1 text-sm shadow-2xl backdrop-blur-xl"
        >
          {results.length === 0 ? (
            <li className="px-3 py-2 text-muted">Nessun comune trovato: controlla la grafia.</li>
          ) : (
            results.map((comune, i) => (
              <li
                key={comune.code}
                id={`${id}-opt-${i}`}
                role="option"
                aria-selected={i === active}
                // Il preventDefault tiene il focus sull'input: il click arriva
                // prima del blur che chiuderebbe la lista.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(comune)}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2",
                  i === active ? "bg-accent/12 text-accent" : "text-ink",
                )}
              >
                <MapPin className="size-3.5 shrink-0 text-dim" />
                <span className="truncate">{comune.name}</span>
                <span className="ml-auto shrink-0 font-mono text-[11px] text-muted">
                  {comune.province} · {comune.region}
                </span>
              </li>
            ))
          )}
        </ul>
      )}

      {selected ? (
        <p className="flex items-center gap-1.5 font-mono text-[11px] text-muted">
          <Check className="size-3 text-positive" /> ISTAT {selected.code} · {selected.province} · {selected.region}
        </p>
      ) : query.trim() ? (
        <p className="text-[11px] text-signal">
          Scegli un comune dall'elenco: così il matching usa il codice ISTAT, non il testo.
        </p>
      ) : null}
    </div>
  );
}
