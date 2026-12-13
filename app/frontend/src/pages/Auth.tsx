import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowRight, Loader2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import BrandLockup, { BRAND_GRADIENT } from "@/components/BrandLockup";
import { Button } from "@/components/ui/button";
import { PROFILE_LOAD_ERROR_MESSAGE, SESSION_EXPIRED_MESSAGE, useAuth } from "@/lib/authStore";

/** Fallback: destinazione dopo il login quando manca il parametro ?returnTo. */
export const AUTH_FALLBACK = "/dashboard";

/** Marchio Google in SVG: nessuna dipendenza né richiesta esterna. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden className="size-4 shrink-0">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59A14.5 14.5 0 0 1 9.77 24c0-1.6.27-3.14.76-4.59l-7.97-6.19A23.94 23.94 0 0 0 0 24c0 3.88.93 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

export default function Auth() {
  const { signIn, token, user, profile, isLoading, sessionExpired, profileError } = useAuth();
  const [pending, setPending] = useState(false);
  const nav = useNavigate();
  const [params] = useSearchParams();

  const returnTo = params.get("returnTo") || AUTH_FALLBACK;
  // Senza client ID configurato il pulsante non può aprire il popup: in quel
  // caso resta l'ingresso in modalità demo (dati solo in questo browser).
  const googleConfigured = Boolean(import.meta.env.VITE_GOOGLE_CLIENT_ID);

  // Accesso completato: primo accesso (profilo ancora assente su Drive) → /profile,
  // altrimenti si prosegue verso la destinazione richiesta.
  // Serve anche `user`: con la sessione salvata ma il profilo non ancora letto
  // (Drive irraggiungibile) l'utente resta qui invece di essere spostato.
  useEffect(() => {
    if (!token || !user || isLoading) return;
    nav(profile ? returnTo : "/profile", { replace: true });
  }, [token, user, profile, isLoading, nav, returnTo]);

  const handleSignIn = async () => {
    setPending(true);
    try {
      await signIn();
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : "Accesso con Google non riuscito.");
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="grid min-h-svh lg:grid-cols-[1fr_1.1fr]">
      {/* Colonna form */}
      <div className="flex flex-col px-5 py-6 sm:px-10 lg:px-16">
        <Link to="/" className="flex items-center gap-2.5 self-start" data-testid="auth-home-link">
          <BrandLockup />
        </Link>

        <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center py-10">
          <p className="eyebrow">Bentornato</p>
          <h1 className="mt-2 font-heading text-3xl font-bold text-ink sm:text-4xl" data-testid="auth-title">
            Accedi alla tua radar
          </h1>
          <p className="mt-2 text-sm text-muted">
            Il tuo profilo — ISEE, nucleo familiare, residenza — vive nel tuo Google Drive: non viene mai copiato sui
            nostri server.
          </p>

          {sessionExpired && (
            <div
              className="mt-6 rounded-lg border border-amber-400/25 bg-amber-400/[0.07] p-3 text-sm text-amber-200"
              role="status"
              data-testid="auth-session-expired"
            >
              {SESSION_EXPIRED_MESSAGE}.
            </div>
          )}

          {profileError && (
            <div
              className="mt-3 rounded-lg border border-amber-400/25 bg-amber-400/[0.07] p-3 text-sm text-amber-200"
              role="status"
              data-testid="profile-load-error"
            >
              {PROFILE_LOAD_ERROR_MESSAGE}.
            </div>
          )}

          <div className="mt-8 flex flex-col gap-4" data-testid="auth-form">
            <Button
              type="button"
              size="lg"
              onClick={handleSignIn}
              disabled={pending || isLoading}
              className="h-12 gap-3 bg-none bg-white text-[#1f1f1f] shadow-none hover:bg-white/90"
              data-testid="auth-google"
            >
              {pending ? <Loader2 className="size-4 animate-spin" /> : <GoogleMark />}
              {pending ? "Accesso in corso…" : "Accedi con Google"}
            </Button>

            <p className="flex items-start gap-2 text-xs text-muted">
              <ShieldCheck className="mt-0.5 size-5 shrink-0 text-accent" />
              <span>
                Chiediamo solo l'accesso ai file che BonusRadar crea nella sua cartella privata (<code>appDataFolder</code>
                ): il resto del tuo Drive non è visibile all'app.
              </span>
            </p>

            {!googleConfigured && (
              <div className="rounded-lg border border-amber-400/25 bg-amber-400/[0.07] p-3 text-xs text-amber-200">
                Accesso con Google non ancora configurato in questo ambiente.
                <Button type="button" variant="outline" size="lg" className="mt-3 w-full" onClick={() => nav(returnTo)} data-testid="auth-demo-entry">
                  Entra in modalità demo
                </Button>
              </div>
            )}
          </div>

          <p className="mt-6 text-sm text-muted" data-testid="auth-switch">
            Puoi revocare l'accesso in qualsiasi momento da{" "}
            <a
              href="https://myaccount.google.com/permissions"
              target="_blank"
              rel="noreferrer noopener"
              className="font-semibold text-accent hover:underline"
            >
              Sicurezza account Google
            </a>
            .
          </p>
        </div>

        <p className="flex items-center gap-2 text-xs text-dim">
          <ShieldCheck className="size-3.5" /> Profilo nel tuo Drive, catalogo pubblico in sola lettura.
        </p>
      </div>

      {/* Colonna visuale */}
      <div className="relative hidden overflow-hidden bg-canvas-2 lg:block" data-testid="auth-visual">
        <div className="bg-grid-paper absolute inset-0 opacity-40" />
        <div className="absolute inset-0 bg-gradient-to-t from-canvas-2 via-canvas-2/40 to-transparent" />
        <div className="relative flex h-full flex-col justify-end p-14 text-ink">
          <span
            className="grid size-14 place-items-center rounded-2xl"
            style={{
              backgroundImage: BRAND_GRADIENT,
              boxShadow: "inset 0 1px 0 rgba(255,255,255,0.35), 0 16px 34px -18px rgba(28,96,215,0.95)",
            }}
          >
            <span
              aria-hidden
              className="size-9"
              style={{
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
          <p className="mt-6 font-heading text-4xl font-bold leading-tight">
            Una radar sui bonus
            <br />
            <span className="text-gradient">che lavora per te.</span>
          </p>
          <p className="mt-4 max-w-md text-muted">
            Scansione settimanale dei portali istituzionali, filtraggio sul tuo profilo ISEE e pratiche precompilate pronte
            per la firma.
          </p>
          <Link to="/" className="mt-8 inline-flex w-fit items-center gap-2 text-sm font-semibold text-accent hover:underline">
            Torna alla home <ArrowRight className="size-4" />
          </Link>
        </div>
      </div>
    </div>
  );
}
