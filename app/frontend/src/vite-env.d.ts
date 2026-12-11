/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** URL del progetto Supabase, es. https://abcd1234.supabase.co */
  readonly VITE_SUPABASE_URL?: string;
  /** Chiave anon pubblica (RLS protegge i dati) */
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /** Client ID OAuth Google (pubblico): accesso e file in appDataFolder */
  readonly VITE_GOOGLE_CLIENT_ID?: string;
  /** Istante ISO del build: è la data di pubblicazione mostrata nel footer */
  readonly VITE_BUILD_TIME?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
