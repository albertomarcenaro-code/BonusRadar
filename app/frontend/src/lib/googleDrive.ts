/**
 * Accesso Google e archiviazione del profilo nel Drive dell'utente.
 *
 * Il profilo (ISEE, nucleo familiare, residenza…) non viene mai inviato a un
 * server dell'app: vive in un unico file JSON dentro `appDataFolder`, la
 * cartella privata dell'app che nessun altro client Drive può leggere.
 *
 * Flusso: Google Identity Services (script `gsi/client` in index.html) rilascia
 * un access token con scope `drive.appdata`; tutte le chiamate Drive usano
 * `fetch` nativo con quell'header Authorization — nessuna dipendenza npm.
 */
import type { UserProfile } from "@/lib/types";

export type { UserProfile };

export interface GoogleUser {
  name: string;
  email: string;
  picture: string;
}

export interface GoogleTokenResponse {
  access_token?: string;
  /** Presente solo se Google lo rilascia insieme al token (scope `openid`). */
  id_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/** Errore di credenziali: token scaduto o revocato (HTTP 401). */
export class GoogleAuthError extends Error {
  constructor(message = "Sessione Google scaduta.") {
    super(message);
    this.name = "GoogleAuthError";
  }
}

export const isGoogleAuthError = (e: unknown): e is GoogleAuthError => e instanceof GoogleAuthError;

interface TokenClient {
  requestAccessToken(overrides?: { prompt?: string; login_hint?: string }): void;
}

interface GoogleOAuth2 {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (response: GoogleTokenResponse) => void;
    error_callback?: (error: { type?: string; message?: string }) => void;
  }): TokenClient;
  revoke(token: string, done?: () => void): void;
}

declare global {
  interface Window {
    google?: { accounts?: { oauth2?: GoogleOAuth2 } };
  }
}

const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const USERINFO = "https://www.googleapis.com/oauth2/v3/userinfo";

/** Nome del file di profilo nella cartella privata dell'app. */
export const PROFILE_FILE_NAME = "bonusradar-profile.json";

/** Nome del file con preferiti e scarti, accanto al profilo. */
export const USER_DATA_FILE_NAME = "bonusradar-user-data.json";

/** Preferiti e bonus scartati salvati nel Drive dell'utente. */
export interface GoogleUserData {
  favorites: string[];
  discarded: string[];
}

/** Chiave di `sessionStorage` con access token e dati dell'utente Google. */
export const SESSION_STORAGE_KEY = "br_session";

/** Access token della sessione Google corrente, `null` se non autenticato. */
export function readStoredToken(): string | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: unknown };
    return typeof parsed.token === "string" && parsed.token ? parsed.token : null;
  } catch {
    return null;
  }
}

/** Aggiorna solo il token (dopo un refresh), conservando i dati dell'utente. */
export function updateStoredToken(token: string): void {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ ...parsed, token }));
  } catch {
    // sessionStorage negato: la sessione vive solo in memoria
  }
}

/**
 * `drive.appdata` dà accesso solo ai file creati da questa app; `openid email
 * profile` servono a mostrare nome, email e immagine dell'utente.
 */
const SCOPES = [
  "https://www.googleapis.com/auth/drive.appdata",
  "openid",
  "email",
  "profile",
].join(" ");

function clientId(): string {
  const id = import.meta.env.VITE_GOOGLE_CLIENT_ID;
  if (!id) {
    throw new Error(
      "Accesso con Google non configurato: manca VITE_GOOGLE_CLIENT_ID nelle variabili d'ambiente del build.",
    );
  }
  return id;
}

/** Lo script GSI è `async defer`: attende che esponga `google.accounts.oauth2`. */
function waitForGsi(timeoutMs = 10_000): Promise<GoogleOAuth2> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const oauth2 = window.google?.accounts?.oauth2;
      if (oauth2) {
        resolve(oauth2);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error("Google Identity Services non è disponibile: ricarica la pagina e riprova."));
        return;
      }
      window.setTimeout(tick, 100);
    };
    tick();
  });
}

/** base64url → UTF-8 (i nomi possono contenere accenti). */
function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1] ?? "";
  if (!part) throw new Error("Token Google non valido.");
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

function userFromIdToken(idToken: string): GoogleUser {
  const claims = decodeJwtPayload(idToken);
  const email = typeof claims.email === "string" ? claims.email : "";
  return {
    name: typeof claims.name === "string" && claims.name ? claims.name : email,
    email,
    picture: typeof claims.picture === "string" ? claims.picture : "",
  };
}

/**
 * Dati dell'utente dall'endpoint userinfo.
 * `initTokenClient` restituisce un access token e non sempre un id_token:
 * questo è il percorso usato quando il JWT non c'è.
 */
async function userFromAccessToken(token: string): Promise<GoogleUser> {
  const res = await fetch(USERINFO, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error("Google non ha restituito i dati dell'utente.");
  const info = (await res.json()) as { name?: string; email?: string; picture?: string };
  const email = info.email ?? "";
  return { name: info.name || email, email, picture: info.picture ?? "" };
}

/** Un giro di consenso: popup (o silenzioso se il consenso è già dato). */
async function requestToken(): Promise<GoogleTokenResponse> {
  const oauth2 = await waitForGsi();
  return new Promise<GoogleTokenResponse>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId(),
      scope: SCOPES,
      callback: (r) => (r.error ? reject(new Error(r.error_description || r.error)) : resolve(r)),
      error_callback: (e) => reject(new Error(e?.message || "Accesso con Google annullato.")),
    });
    client.requestAccessToken({ prompt: "" });
  });
}

/**
 * Apre il popup di consenso Google e restituisce access token + utente.
 * Va chiamata da un gesto dell'utente (click), altrimenti il browser blocca il popup.
 */
export async function signInWithGoogle(): Promise<{ token: string; user: GoogleUser }> {
  const response = await requestToken();
  const token = response.access_token;
  if (!token) throw new Error("Google non ha restituito un token di accesso.");
  const user = response.id_token ? userFromIdToken(response.id_token) : await userFromAccessToken(token);
  return { token, user };
}

/**
 * Nuovo access token senza interazione, per i token scaduti dopo un'ora.
 * Restituisce `null` se Google richiede di nuovo il consenso: chi chiama
 * decide di sloggare e chiedere un accesso esplicito.
 */
export async function refreshAccessToken(): Promise<string | null> {
  try {
    const response = await requestToken();
    return response.access_token ?? null;
  } catch {
    return null;
  }
}

/** Messaggio leggibile di un errore Drive (`{ error: { message } }`). */
async function driveError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (body.error?.message) return `Google Drive: ${body.error.message}`;
  } catch {
    // corpo non JSON: si usa lo status
  }
  return `Google Drive ha risposto ${res.status}.`;
}

async function driveFetch(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  // 401 = token scaduto o revocato: chi chiama prova un refresh prima di sloggare.
  if (res.status === 401) throw new GoogleAuthError();
  if (!res.ok) throw new Error(await driveError(res));
  return res;
}

/** Id di un file in appDataFolder, se esiste già. */
async function findFileId(token: string, name: string): Promise<string | null> {
  const q = encodeURIComponent(`name='${name}'`);
  const fields = encodeURIComponent("files(id,name)");
  const url = `${DRIVE_FILES}?spaces=appDataFolder&q=${q}&fields=${fields}&pageSize=10`;
  const res = await driveFetch(url, token);
  const body = (await res.json()) as { files?: { id?: string }[] };
  return body.files?.[0]?.id ?? null;
}

/** Crea o sostituisce un file JSON in appDataFolder. */
async function writeAppDataFile(token: string, name: string, content: string): Promise<void> {
  const existingId = await findFileId(token, name);

  if (existingId) {
    // uploadType=media sostituisce il contenuto; i metadati (nome, cartella) restano.
    await driveFetch(`${DRIVE_UPLOAD}/${existingId}?uploadType=media&fields=id`, token, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: content,
    });
    return;
  }

  const boundary = `bonusradar-${Date.now().toString(36)}`;
  const metadata = JSON.stringify({ name, parents: ["appDataFolder"], mimeType: "application/json" });
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    metadata,
    `--${boundary}`,
    "Content-Type: application/json",
    "",
    content,
    `--${boundary}--`,
    "",
  ].join("\r\n");

  await driveFetch(`${DRIVE_UPLOAD}?uploadType=multipart&fields=id`, token, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
}

/** Contenuto di un file di appDataFolder; `null` se il file non esiste. */
async function readAppDataFile(token: string, name: string): Promise<string | null> {
  const id = await findFileId(token, name);
  if (!id) return null;
  const res = await driveFetch(`${DRIVE_FILES}/${id}?alt=media`, token);
  return res.text();
}

/** Scrive il profilo nel Drive dell'utente: aggiorna il file esistente o lo crea. */
export async function saveProfile(token: string, profile: UserProfile): Promise<void> {
  await writeAppDataFile(token, PROFILE_FILE_NAME, JSON.stringify(profile, null, 2));
}

/** Legge il profilo dal Drive dell'utente; `null` al primo accesso. */
export async function loadProfile(token: string): Promise<UserProfile | null> {
  const text = await readAppDataFile(token, PROFILE_FILE_NAME);
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text) as UserProfile;
  } catch {
    throw new Error("Il profilo salvato su Google Drive non è leggibile.");
  }
}

/** Preferiti e scarti dal Drive; liste vuote al primo accesso. */
export async function loadUserData(token: string): Promise<GoogleUserData> {
  const text = await readAppDataFile(token, USER_DATA_FILE_NAME);
  if (!text || !text.trim()) return { favorites: [], discarded: [] };
  try {
    const parsed = JSON.parse(text) as Partial<GoogleUserData>;
    const list = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    return { favorites: list(parsed.favorites), discarded: list(parsed.discarded) };
  } catch {
    throw new Error("I preferiti salvati su Google Drive non sono leggibili.");
  }
}

/** Salva preferiti e scarti nel Drive dell'utente. */
export async function saveUserData(token: string, data: GoogleUserData): Promise<void> {
  await writeAppDataFile(token, USER_DATA_FILE_NAME, JSON.stringify(data, null, 2));
}

/** Revoca l'access token: il consenso resta, ma il token non è più valido. */
export function signOut(token: string): void {
  window.google?.accounts?.oauth2?.revoke(token, () => {});
}
