import { cn } from "@/lib/utils";

/**
 * Marchio ufficiale: glifo radar nel gradiente bianco → azzurro della landing
 * e "BonusRadar" in bianco pieno, senza sfondo (prende quello del contenitore,
 * niente bordo e niente riquadro).
 *
 * Un unico componente per header e footer (e per la shell dell'app), così il
 * logo non ha varianti: stesso glifo, stesso testo, stesso fondo.
 */
/** Stesso gradiente di `.text-gradient` (index.css): bianco → azzurro. */
const BRAND_GRADIENT = "linear-gradient(100deg, #eaf3ff 0%, #7fe6f5 45%, #4f8bff 100%)";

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
      {/* Il PNG bianco fa da maschera: sopra ci va il gradiente del brand. */}
      <span
        aria-hidden
        className="shrink-0"
        style={{
          width: s.mark,
          height: s.mark,
          backgroundImage: BRAND_GRADIENT,
          WebkitMaskImage: "url(/logo/logo-mark-white.png)",
          maskImage: "url(/logo/logo-mark-white.png)",
          WebkitMaskSize: "contain",
          maskSize: "contain",
          WebkitMaskRepeat: "no-repeat",
          maskRepeat: "no-repeat",
          WebkitMaskPosition: "center",
          maskPosition: "center",
        }}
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
