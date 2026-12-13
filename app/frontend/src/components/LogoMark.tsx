import { cn } from "@/lib/utils";

/**
 * Gradiente del marchio, campionato dallo sfondo dell'icona: azzurro → blu.
 * Lo usano il logo, la colonna di /auth e le pagine pubbliche.
 */
export const BRAND_GRADIENT = "linear-gradient(135deg, #3aa5f5 0%, #1f63e8 55%, #1c3cb8 100%)";

/**
 * Glifo radar bianco su un riquadro con il gradiente del marchio.
 * Unico punto in cui il segno viene disegnato: header, footer, /auth e schede
 * usano questo componente, così non nascono varianti.
 */
export default function LogoMark({
  size = 32,
  className,
  glyphRatio = 0.68,
  shadow = true,
}: {
  size?: number;
  className?: string;
  /** Lato del glifo rispetto al riquadro. */
  glyphRatio?: number;
  /** Alone morbido sotto il riquadro. */
  shadow?: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn("grid shrink-0 place-items-center", className)}
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.3),
        backgroundImage: BRAND_GRADIENT,
        boxShadow: shadow
          ? "inset 0 1px 0 rgba(255,255,255,0.35), 0 8px 18px -10px rgba(28,96,215,0.9)"
          : undefined,
      }}
    >
      <span
        style={{
          width: `${glyphRatio * 100}%`,
          height: `${glyphRatio * 100}%`,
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
  );
}
