/**
 * Stato di autenticazione dell'app: utente Google, access token e profilo.
 *
 * Il profilo non passa da un database: `signIn` lo legge dal Drive dell'utente
 * e `updateProfile` lo riscrive lì. L'access token vive in `sessionStorage`,
 * quindi si perde alla chiusura della scheda (e scade comunque dopo un'ora).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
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
        if (active) setProfile(p);
      })
      .catch(() => {
        if (!active) return;
        clearSession();
        setToken(null);
        setUser(null);
        setProfile(null);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const signIn = useCallback(async () => {
    setIsLoading(true);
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
    () => ({ user, token, profile, isLoading, signIn, signOut, updateProfile }),
    [user, token, profile, isLoading, signIn, signOut, updateProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth va usato dentro <AuthProvider>.");
  return ctx;
}
