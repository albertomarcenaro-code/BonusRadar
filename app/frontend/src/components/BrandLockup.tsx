import { cn } from "@/lib/utils";
import LogoMark from "@/components/LogoMark";

/**
 * Marchio ufficiale: glifo radar su riquadro gradiente + "BonusRadar" bianco.
 * Un unico componente per header, footer e shell dell'app.
 */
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
      <LogoMark size={s.mark} />
      <span
        className={cn("font-display font-bold leading-none tracking-tight text-white", s.text)}
        data-testid={nameTestId}
      >
        BonusRadar
      </span>
    </span>
  );
}
