import { cn } from "@/lib/utils";

/**
 * Marchio ufficiale: glifo radar bianco su un riquadro con il gradiente
 * azzurro → blu dell'icona dell'app, e "BonusRadar" in bianco pieno.
 *
 * Un unico componente per header, footer, shell dell'app e pagina di accesso,
 * così il logo non ha varianti.
 */
/** Gradiente del marchio: campionato dallo sfondo dell'icona (azzurro → blu). */
export const BRAND_GRADIENT = "linear-gradient(135deg, #3aa5f5 0%, #1f63e8 55%, #1c3cb8 100%)";

const SIZES = {
  md: { box: "gap-2.5 rounded-xl px-3 py-2", mark: 32, text: "text-lg" },
  sm: { box: "gap-2 rounded-lg px-2.5 py-1.5", mark: 24, text: "text-sm" },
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
      {/* Il PNG bianco fa da maschera: sopra ci va il bianco pieno del glifo. */}
      <span
        aria-hidden
        className="grid shrink-0 place-items-center"
        style={{
          width: s.mark,
          height: s.mark,
          borderRadius: Math.round(s.mark * 0.3),
          backgroundImage: BRAND_GRADIENT,
          boxShadow: "inset 0 1px 0 rgba(255,255,255,0.35), 0 8px 18px -10px rgba(28,96,215,0.9)",
        }}
      >
        <span
          style={{
            width: "68%",
            height: "68%",
            backgroundColor: "#ffffff",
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
      </span>
      <span
        className={cn("font-display font-bold leading-none tracking-tight text-white", s.text)}
        data-testid={nameTestId}
      >
        BonusRadar
      </span>
    </span>
  );
}
