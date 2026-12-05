import { useEffect, useState } from "react";
import { ArrowDownToLine } from "lucide-react";

/**
 * `beforeinstallprompt` non è nella lib DOM: è l'evento Chromium che consente
 * di rimandare il prompt nativo e riaprirlo al click sull'icona dell'app.
 */
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

function isStandalone() {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    // Safari iOS non supporta display-mode: usa la sua flag.
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

/**
 * Due modi di installare la stessa PWA: su Android/Chrome il prompt nativo
 * (catturato e riaperto dal pulsante), su iOS le istruzioni di Safari, che non
 * espone alcuna API di installazione programmatica.
 */
export default function PwaInstall({ className }: { className?: string }) {
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(isStandalone);
  const [hint, setHint] = useState<"android" | "apple" | null>(null);

  useEffect(() => {
    const onPrompt = (e: Event) => {
      // Senza preventDefault Chromium mostra il suo mini-infobar e l'evento
      // non può più essere riaperto dal nostro pulsante.
      e.preventDefault();
      setPromptEvent(e as InstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setPromptEvent(null);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const installAndroid = async () => {
    if (installed) return;
    if (!promptEvent) {
      setHint("android");
      return;
    }
    await promptEvent.prompt();
    await promptEvent.userChoice;
    // Un prompt consumato non è riutilizzabile: se l'utente annulla, il
    // prossimo click mostra le istruzioni del menu del browser.
    setPromptEvent(null);
  };

  return (
    <div className={className} data-testid="landing-pwa">
      <h3 className="font-display text-xl font-bold text-ink sm:text-2xl">Porta il radar sempre con te.</h3>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted">
        BonusRadar è una PWA: si installa dal browser, senza store e gratis. Ti avvisa quando un nuovo bando
        corrisponde al tuo profilo.
      </p>

      <div className="mx-auto mt-6 grid max-w-2xl gap-3 text-left sm:grid-cols-2">
        <InstallCard
          os="Android"
          available="dal browser"
          hint="Apri il menu ⋮ di Chrome e tocca «Installa app»."
          hintOpen={hint === "android"}
          installed={installed}
          onClick={() => void installAndroid()}
          testId="landing-pwa-android"
        />
        <InstallCard
          os="iPhone e iPad"
          available="da Safari"
          hint="Tocca Condividi, poi «Aggiungi alla schermata Home»."
          hintOpen={hint === "apple"}
          installed={installed}
          onClick={() => setHint((h) => (h === "apple" ? null : "apple"))}
          testId="landing-pwa-apple"
        />
      </div>
    </div>
  );
}

function InstallCard({
  os,
  available,
  hint,
  hintOpen,
  installed,
  onClick,
  testId,
}: {
  os: string;
  available: string;
  hint: string;
  hintOpen: boolean;
  installed: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <div className="panel flex items-start gap-4 rounded-2xl p-5" data-testid={testId}>
      <button
        type="button"
        onClick={onClick}
        disabled={installed}
        aria-label={`Installa BonusRadar su ${os}`}
        className="group relative shrink-0 rounded-[1.35rem] transition-transform duration-200 hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-default disabled:hover:translate-y-0"
      >
        <img
          src="/icon-192.png"
          alt=""
          aria-hidden="true"
          width={64}
          height={64}
          className="size-16 rounded-[1.35rem] shadow-[0_10px_28px_rgba(0,0,0,0.45)] ring-1 ring-white/15"
        />
        {!installed && (
          <span className="absolute -bottom-1.5 -right-1.5 grid size-6 place-items-center rounded-full bg-accent text-[#04060d] ring-2 ring-[#060a14]">
            <ArrowDownToLine className="size-3.5" strokeWidth={2.4} />
          </span>
        )}
      </button>

      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 font-display text-base font-bold text-ink">
          {os}
          <span className="rounded-full border border-accent/25 bg-accent/10 px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.12em] text-accent">
            Gratis
          </span>
        </p>
        <p className="mt-1 text-sm leading-relaxed text-muted">
          {installed ? "Già installata su questo dispositivo." : `Installa ${available}: un tap e ricevi le notifiche dei nuovi match.`}
        </p>
        <p
          className={hintOpen ? "mt-2 text-xs leading-relaxed text-accent" : "hidden"}
          role="status"
          data-testid={`${testId}-hint`}
        >
          {hint}
        </p>
      </div>
    </div>
  );
}
