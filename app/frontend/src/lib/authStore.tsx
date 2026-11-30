/**
 * Stato di autenticazione dell'app: utente Google, access token e profilo.
 *
 * Il profilo non passa da un database: `signIn` lo legge dal Drive dell'utente
 * e `updateProfile` lo riscrive lì. L'access token vive in `sessionStorage`,
 * quindi si perde alla chiusura della scheda (e scade comunque dopo un'ora).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  isGoogleAuthError,
  loadProfile,
  refreshAccessToken,
  saveProfile,
  signInWithGoogle,
  signOut as revokeGoogleToken,
  type GoogleUser,
  type UserProfile,
} from "@/lib/googleDrive";

const SESSION_KEY = "br_session";

/** Messaggio unico per il token scaduto (banner in /auth). */
export const SESSION_EXPIRED_MESSAGE = "Sessione scaduta, accedi di nuovo";

/** Drive irraggiungibile al mount: nessun logout forzato, solo un avviso. */
export const PROFILE_LOAD_ERROR_MESSAGE = "Impossibile caricare il profilo, riprova";

/**
 * Rotte dell'app (dentro AppShell). Solo da qui un token scaduto porta a /auth:
 * dalla landing o dalla pagina di accesso l'utente non viene spostato.
 */
const APP_PREFIXES = ["/dashboard", "/profile", "/bonus"];

function isAppRoute(pathname: string): boolean {
  return APP_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** Token e dati dell'utente: un solo oggetto in sessionStorage. */
interface StoredSession {
  token: string;
  user: GoogleUser;
}

export interface AuthState {
  user: GoogleUser | null;
  token: string | null;
  profile: UserProfile | null;
  isLoading: boolean;
  /** true quando il token salvato era scaduto: la pagina /auth mostra il banner. */
  sessionExpired: boolean;
  /** true quando il profilo non si è potuto leggere dal Drive (rete, Drive giù). */
  profileError: boolean;
  signIn(): Promise<void>;
  signOut(): void;
  updateProfile(p: UserProfile): Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

function readSession(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (!parsed.token) return null;
    return { token: parsed.token, user: parsed.user ?? { name: "", email: "", picture: "" } };
  } catch {
    return null;
  }
}

function writeSession(session: StoredSession): void {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // sessionStorage negato (modalità privata): la sessione vive solo in memoria
  }
}

function clearSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // niente da pulire
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<GoogleUser | null>(() => readSession()?.user ?? null);
  const [token, setToken] = useState<string | null>(() => readSession()?.token ?? null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState(() => Boolean(readSession()));
  const [sessionExpired, setSessionExpired] = useState(false);
  const [profileError, setProfileError] = useState(false);
  const navigate = useNavigate();

  // Sessione ripristinata: token in sessionStorage → profilo dal Drive.
  // Token scaduto o revocato: si pulisce tutto e si torna sloggati.
  useEffect(() => {
    const stored = readSession();
    if (!stored) {
      setIsLoading(false);
      return;
    }
    let active = true;
    loadProfile(stored.token)
      .then((p) => {
        if (!active) return;
        setProfile(p);
        // Notifiche locali (Strategia A): il permesso si chiede una volta sola e
        // solo se l'utente non ha ancora risposto, senza bloccare il render.
        if ("Notification" in window && Notification.permission === "default") {
          void Notification.requestPermission();
        }
      })
      .catch((e) => {
        if (!active) return;
        // Token scaduto o revocato (401): la sessione non vale più, si pulisce
        // e si torna all'accesso con un messaggio dedicato.
        if (isGoogleAuthError(e)) {
          clearSession();
          setToken(null);
          setUser(null);
          setProfile(null);
          setSessionExpired(true);
          // Il banner resta in /auth: si naviga solo se l'utente era già nell'app.
          if (isAppRoute(window.location.pathname)) navigate("/auth", { replace: true });
          return;
        }
        // Drive irraggiungibile o rete assente: la sessione in sessionStorage
        // resta, così un reload riprova davvero a leggere il profilo. Nessun
        // redirect: si resta dove si è, con l'avviso a schermo.
        setUser(null);
        setProfile(null);
        setProfileError(true);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [navigate]);

  const signIn = useCallback(async () => {
    setIsLoading(true);
    setSessionExpired(false);
    setProfileError(false);
    try {
      const { token: accessToken, user: account } = await signInWithGoogle();
      writeSession({ token: accessToken, user: account });
      setToken(accessToken);
      setUser(account);
      // Primo accesso: nessun file in appDataFolder ⇒ profilo nullo.
      // Un errore del Drive qui resta visibile: meglio un avviso che un profilo vuoto.
      setProfile(await loadProfile(accessToken));
    } finally {
      setIsLoading(false);
    }
  }, []);

  const signOut = useCallback(() => {
    if (token) revokeGoogleToken(token);
    clearSession();
    setSessionExpired(false);
    setProfileError(false);
    setToken(null);
    setUser(null);
    setProfile(null);
  }, [token]);

  const updateProfile = useCallback(
    async (p: UserProfile) => {
      if (!token) throw new Error("Accedi con Google per salvare il profilo nel tuo Drive.");

      try {
        await saveProfile(token, p);
      } catch (e) {
        // Token scaduto dopo un'ora: un refresh silenzioso, poi un solo nuovo
        // tentativo. Se Google richiede il consenso si sloggia, ma il form in
        // pagina conserva i dati appena inseriti.
        if (!isGoogleAuthError(e)) throw e;
        const fresh = await refreshAccessToken();
        if (!fresh) {
          clearSession();
          setToken(null);
          setUser(null);
          setProfile(null);
          throw new Error("Sessione Google scaduta: accedi di nuovo per salvare. I dati nel form sono ancora qui.");
        }
        await saveProfile(fresh, p);
        writeSession({ token: fresh, user: user ?? { name: "", email: "", picture: "" } });
        setToken(fresh);
      }

      setProfile(p);
    },
    [token, user],
  );

  const value = useMemo<AuthState>(
    () => ({ user, token, profile, isLoading, sessionExpired, profileError, signIn, signOut, updateProfile }),
    [user, token, profile, isLoading, sessionExpired, profileError, signIn, signOut, updateProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth va usato dentro <AuthProvider>.");
  return ctx;
}
