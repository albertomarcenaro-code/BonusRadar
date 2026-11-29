import { cn } from "@/lib/utils";

/**
 * Marchio ufficiale: glifo radar bianco + "BonusRadar" bianco senza sfondo,
 * così prende sempre il colore del contenitore (niente bordo, niente riquadro).
 *
 * Un unico componente per header e footer (e per la shell dell'app), così il
 * logo non ha varianti: stesso glifo, stesso testo, stesso fondo.
 */
const SIZES = {
  md: { box: "gap-2.5 rounded-xl px-3 py-2", mark: 28, text: "text-lg" },
  sm: { box: "gap-2 rounded-lg px-2.5 py-1.5", mark: 20, text: "text-sm" },
} as const;

export default function BrandLockup({
  size = "md",
  nameTestId,
  className,
}: {
  size?: keyof typeof SIZES;
  /** Per i test che cercano il nome del prodotto (es. `app-name`). */
  nameTestId?: string;
  className?: string;
}) {
  const s = SIZES[size];
  return (
    <span
      className={cn("inline-flex items-center bg-transparent", s.box, className)}
      data-testid="brand-lockup"
    >
      <img
        src="/logo/logo-mark-white.png"
        alt=""
        width={s.mark}
        height={s.mark}
        className="shrink-0"
        style={{ width: s.mark, height: s.mark }}
      />
      <span
        className={cn("font-display font-bold leading-none tracking-tight text-white", s.text)}
        data-testid={nameTestId}
      >
        BonusRadar
      </span>
    </span>
  );
}
