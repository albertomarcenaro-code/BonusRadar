/**
 * Motore di Matching Automatico profilo ↔ catalogo bonus.
 *
 * Analizza i requisiti testuali del bando (requirements + title/summary) e li
 * confronta con i dati del profilo utente per produrre:
 *   - uno stato: "eligible" (IDONEO), "maybe" (VERIFICA DETTAGLI),
 *     "not_eligible" (NON IDONEO), "unknown" (profilo incompleto / nessun criterio);
 *   - una percentuale di affinità 0–100;
 *   - il dettaglio delle verifiche superate/da verificare/fallite.
 *
 * Nessuna dipendenza esterna: solo regex e aritmetica, così è testabile e
 * riutilizzabile sia lato client che in eventuali job futuri.
 *
 * Criteri coperti:
 *   destinatari (persona / impresa / artigiano / professionista) · ISEE ·
 *   residenza (comune o regione) · età del richiedente · età dei figli
 *   (asilo nido 0–3 anni, figli minorenni) · numero di figli / nucleo ·
 *   condizione lavorativa · disabilità · termine di scadenza.
 *
 * Regole di decisione (evitano gli "IDONEO" senza requisiti):
 *   · i requisiti si leggono nelle frasi di requisito, non nel sommario o in
 *     una menzione incidentale del testo;
 *   · i controlli `gate` sono requisiti essenziali: senza almeno uno
 *     verificato positivamente lo stato è al massimo "maybe";
 *   · i controlli `info` (scadenza, pubblico generico) non decidono nulla e
 *     non entrano nel punteggio.
 */
import { findComuneByCode, findComuniByName, findProvinceSigla } from "@/lib/comuni";
import type { Bonus, BonusTarget, Citizenship, Criteri, EducationLevel, FamilyMember, Profile } from "@/lib/types";

export type MatchStatus = "eligible" | "probable" | "maybe" | "not_eligible" | "unknown";

/**
 * Campo del profilo che serve per decidere. La UI lo usa per la CTA
 * «Completa il profilo» accanto al check (es. `isee_value` → sezione ISEE).
 */
export type MatchField =
  | "residence"
  | "birth_date"
  | "isee_value"
  | "employment_status"
  | "family"
  | "disability"
  | "education"
  | "citizenship"
  | "housing"
  | "business";

/** Etichette dei valori del profilo usate da profilo e matching. */
export const EDUCATION_LABEL: Record<EducationLevel, string> = {
  media: "Licenza media",
  diploma: "Diploma di maturità",
  its: "Diploma ITS Academy",
  laurea: "Laurea",
  post_laurea: "Master o dottorato",
};

export const CITIZENSHIP_LABEL: Record<Citizenship, string> = {
  italiana: "Italiana",
  ue: "Altro Paese dell'Unione Europea",
  extra_ue_permesso: "Paese non UE, con permesso di soggiorno per lavoro",
  extra_ue_senza_permesso: "Paese non UE, senza permesso di soggiorno per lavoro",
};

export interface MatchCheck {
  /** Etichetta mostrata nella UI (es. "ISEE ok"). */
  label: string;
  /**
   * Stato della verifica:
   *  - `missing`: manca un dato nel profilo (l'utente può risolverlo);
   *  - `warn`: c'è un requisito che va verificato sulla fonte;
   *  - `info`: avviso (scadenza) che non decide l'idoneità.
   */
  state: "ok" | "missing" | "warn" | "fail" | "info";
  /**
   * Requisito essenziale del bando: senza almeno un `gate` verificato
   * positivamente non si può dire IDONEO.
   */
  gate?: boolean;
  /** Frase della fonte da cui viene il criterio (solo percorso strutturato). */
  quote?: string;
  /** Campo che manca nel profilo (solo per `state: "missing"`). */
  missingField?: MatchField;
}

export interface MatchResult {
  status: MatchStatus;
  /** Percentuale di affinità 0–100 calcolata sui criteri valutabili. */
  score: number;
  checks: MatchCheck[];
  /** Criteri decisivi verificati sul totale: la prova dietro lo stato. */
  criteria?: { verified: number; total: number };
}

// ---------------------------------------------------------------
// Utilità comuni
// ---------------------------------------------------------------
/**
 * Frasi in cui il bando enuncia *chi* può accedere. Un requisito vero ha quasi
 * sempre un verbo o un sostantivo di eligibilità; senza questo filtro bastava
 * "Redditi dipendenti e pensionati" in una scheda di servizio per creare il
 * check "Lavoratore dipendente ok" (e quindi un IDONEO).
 */
const ELIGIBILITY_CUE =
  /\b(?:possono\s+(?:partecipare|presentare|accedere|richiedere|essere\s+ammess)|può\s+(?:partecipare|presentare|accedere|richiedere)|requisit|riservat|destinatari|beneficiari|aventi\s+diritto|spetta\s+a|in\s+possesso|necessario\s+(?:essere|possedere|avere)|devono\s+(?:possedere|avere|risiedere|risultare|essere\s+(?:residenti|in\s+possesso|titolari|iscritti|disoccupati|dipendenti|autonomi|minorenni))|ammess[oi])/i;

/** Il titolo enuncia il pubblico solo quando nomina il beneficio o i destinatari. */
const TITLE_CUE =
  /\b(?:bonus|contribut|incentiv|agevolaz|voucher|finanziament|indennit|sussidi|fondo|patrocin)\w*|\bper\s+(?:i|le|gli)\b|rivolt|destinatari/i;

/** Divide i requisiti (una riga può contenere più frasi) in frasi autonome. */
function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.;:!?])\s+|\n+|•/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Titolo + requisiti dichiarati: niente sommario, che è testo redazionale. */
function requirementText(bonus: Bonus): string {
  return [bonus.title, ...bonus.requirements].join(" ");
}

/**
 * Frasi di requisito con un cue di eligibilità, più il titolo quando enuncia
 * il pubblico. È il testo su cui si cercano lavoro, residenza, disabilità.
 */
function gateSentences(bonus: Bonus): string[] {
  const out: string[] = [];
  if (TITLE_CUE.test(bonus.title)) out.push(bonus.title);
  for (const req of bonus.requirements) {
    for (const sentence of sentencesOf(req)) {
      if (ELIGIBILITY_CUE.test(sentence)) out.push(sentence);
    }
  }
  return out;
}

function gateText(bonus: Bonus): string {
  return gateSentences(bonus).join(" ").toLowerCase();
}

const MS_DAY = 24 * 60 * 60 * 1000;

/** Data da "AAAA-MM-GG" o da stringhe ISO. */
function parseDate(raw?: string | null): Date | null {
  if (!raw) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (iso) return new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Età in mesi compiuti alla data di riferimento. */
function ageInMonths(birth: Date, ref: Date = new Date()): number {
  const months =
    (ref.getUTCFullYear() - birth.getUTCFullYear()) * 12 + (ref.getUTCMonth() - birth.getUTCMonth());
  return months - (ref.getUTCDate() < birth.getUTCDate() ? 1 : 0);
}

function ageInYears(birth: Date, ref: Date = new Date()): number {
  return Math.floor(ageInMonths(birth, ref) / 12);
}

/** "1 anno", "3 anni", "2 anni e 4 mesi". */
function ageLabel(birth: Date, ref: Date = new Date()): string {
  const months = Math.max(0, ageInMonths(birth, ref));
  const years = Math.floor(months / 12);
  const rest = months % 12;
  if (years === 0) return `${months} ${months === 1 ? "mese" : "mesi"}`;
  const y = `${years} ${years === 1 ? "anno" : "anni"}`;
  return rest === 0 ? y : `${y} e ${rest} mesi`;
}

const num = (v: number) => v.toLocaleString("it-IT");

// ---------------------------------------------------------------
// Destinatari (persona / impresa / artigiano / professionista)
// ---------------------------------------------------------------
/** Valori canonici; il catalogo più vecchio può contenere i plurali. */
const TARGET_ALIASES: Record<string, BonusTarget> = {
  persona: "persona",
  persone: "persona",
  privato: "persona",
  privati: "persona",
  impresa: "impresa",
  imprese: "impresa",
  azienda: "impresa",
  aziende: "impresa",
  artigiano: "artigiano",
  artigiani: "artigiano",
  professionista: "professionista",
  professionisti: "professionista",
};

/** Target canonico di un valore del catalogo o del profilo, se riconosciuto. */
export function normalizeTarget(value?: string | null): BonusTarget | null {
  if (!value) return null;
  return TARGET_ALIASES[value.trim().toLowerCase()] ?? null;
}

const TARGET_LABEL: Record<BonusTarget, string> = {
  persona: "privati",
  impresa: "imprese",
  artigiano: "artigiani",
  professionista: "professionisti",
};

/**
 * Pubblici compatibili con quello del profilo: artigiani e professionisti hanno
 * partita IVA e possono accedere anche ai bandi per imprese; un privato no.
 */
const TARGET_COMPATIBILI: Record<BonusTarget, BonusTarget[]> = {
  persona: ["persona"],
  impresa: ["impresa", "artigiano", "professionista"],
  artigiano: ["artigiano", "impresa"],
  professionista: ["professionista", "impresa"],
};

/**
 * Primo controllo: il bando è rivolto al pubblico con cui si partecipa?
 * Evita che un privato veda come "da verificare" un bando per imprese.
 */
function checkTarget(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  const targets = (bonus.target ?? [])
    .map((t) => normalizeTarget(t))
    .filter((t): t is BonusTarget => t !== null);
  if (targets.length === 0) return null;

  // Profilo senza `type`: vale privato, il caso più comune.
  const mine = normalizeTarget(profile?.type) ?? "persona";
  if (TARGET_COMPATIBILI[mine].some((t) => targets.includes(t))) return null;

  const who = targets.map((t) => TARGET_LABEL[t]).join(" e ");
  return {
    label:
      mine === "persona"
        ? `Bando non destinato a privati: è riservato a ${who}`
        : `Bando riservato a ${who}`,
    state: "fail",
    gate: true,
  };
}

// ---------------------------------------------------------------
// Requisito ISEE
// ---------------------------------------------------------------
// La prima cifra può essere una sola: "ISEE inferiore a 8.000 euro" (prima
// questo caso non veniva riconosciuto e la soglia spariva dal matching).
const ISEE_RE =
  /isee\s*(?:inferiore|superiore)?[^.\n]{0,30}?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?|\d{4,6})\s*(?:euro|€)?/i;

/** Parse tollerante di importi: "12.000", "12,000.50", "12000 euro", "8.500,00". */
function parseAmount(raw: string): number | null {
  const m = raw.match(/(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/);
  if (!m) return null;
  let s = m[1];
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  const sep = Math.max(lastComma, lastDot);
  if (sep >= 0) {
    const decimals = s.length - sep - 1;
    const sepChar = s[sep];
    if (decimals === 2 || (decimals <= 2 && sepChar === ",")) {
      // separatore decimale: rimuovi gli altri (migliaia)
      s = s.replace(new RegExp(`\\${sepChar === "," ? "\\." : ","}`, "g"), "").replace(",", ".");
    } else {
      // separatore delle migliaia
      s = s.replace(/[.,]/g, "");
    }
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Un requisito è "significativo" se esclude almeno una condizione di vita reale. */
function isMeaningfulThreshold(v: number): boolean {
  return v >= 1_000;
}

/**
 * Trova la soglia ISEE nelle frasi di requisito (niente sommario, dove "in
 * base all'ISEE" non è una soglia). Un anno come "ISEE 2025" non è un importo.
 */
function findIseeLimit(bonus: Bonus): number | null {
  const m = requirementText(bonus).match(ISEE_RE);
  if (!m) return null;
  const value = parseAmount(m[1]);
  if (value === null || !isMeaningfulThreshold(value)) return null;
  if (value >= 1900 && value <= 2100 && !/euro|€/i.test(m[0])) return null;
  return value;
}

function checkIsee(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  const limit = findIseeLimit(bonus);
  if (limit === null) return null;
  if (profile?.isee_value == null) {
    return {
      label: `ISEE richiesto ≤ ${num(limit)} € — da inserire nel profilo`,
      state: "missing",
      gate: true,
      missingField: "isee_value",
    };
  }
  if (profile.isee_value <= limit) {
    return { label: `ISEE ok (${num(profile.isee_value)} € ≤ ${num(limit)} €)`, state: "ok", gate: true };
  }
  return {
    label: `ISEE sopra il limite richiesto (${num(profile.isee_value)} € > ${num(limit)} €)`,
    state: "fail",
    gate: true,
  };
}

// ---------------------------------------------------------------
// Requisito territoriale (comune o regione, tutta l'Italia)
// ---------------------------------------------------------------
const REGIONI_IT = [
  "abruzzo",
  "basilicata",
  "calabria",
  "campania",
  "emilia romagna",
  "emilia-romagna",
  "friuli venezia giulia",
  "friuli-venezia giulia",
  "lazio",
  "liguria",
  "lombardia",
  "marche",
  "molise",
  "piemonte",
  "puglia",
  "sardegna",
  "sicilia",
  "toscana",
  "trentino alto adige",
  "trentino-alto adige",
  "umbria",
  "valle d'aosta",
  "veneto",
];

/** Parole che indicano che il bando parla davvero di residenza (non di dove si trova l'ente). */
const RESIDENZA_RE = /residen(?:za|ti|ziale)|residenti|domicili|dimor[ae]/i;

/**
 * Riga di requisito che enuncia il territorio anche senza verbo: "Residenza nel
 * Comune di Milano" è già un requisito, non una menzione incidentale.
 */
const TERRITORIO_CUE =
  /^\s*(?:la\s+)?(?:residenza|domicilio|sede\s+(?:legale|operativa)|essere\s+residente|residenti)\b/i;

/**
 * Parole di servizio che chiudono il nome del comune: "Comune di Milano Carta
 * Dedicata a Te" deve restare "milano", non diventare la frase intera.
 */
const COMUNE_STOP = new Set([
  "il", "lo", "la", "i", "gli", "le", "un", "uno", "una", "di", "del", "dello", "della",
  "dei", "degli", "delle", "e", "ed", "con", "senza", "per", "che", "chi", "cui", "non",
  "sono", "può", "puo", "possono", "deve", "devono", "concede", "concedono", "realizza",
  "realizzano", "indice", "indicono", "pubblica", "pubblicano", "avvia", "approva", "promuove",
  "aderisce", "rende", "comunica", "informa", "organizza", "attiva", "mette", "invita",
  "residenza", "domicilio", "nascita", "sede", "legale", "operativa", "pratica", "protocollo",
  "avviso", "bando", "domanda", "istanza", "procedura", "concessione", "autorizzazione", "area",
  "id", "entro", "dalle", "dal", "dai", "al", "alla", "ai", "alle", "su", "nel", "nella",
  "nei", "negli", "nelle", "in", "a", "da", "o", "oppure", "carta", "dedicata", "titoli",
  "sociali", "beneficiari", "individuazione", "convenzioni",
]);

/** Primo nome utile dopo "Comune di": "la spezia" resta intero, "milano il comune…" si ferma. */
function comuneName(raw: string): string {
  const words = raw.split(/[^\p{L}]+/u).filter(Boolean);
  const out: string[] = [];
  for (const w of words) {
    if (out.length === 0) {
      // "La Spezia" e "L'Aquila" sono nomi, non articoli di servizio.
      if (COMUNE_STOP.has(w) && w !== "la" && w !== "l") continue;
      out.push(w);
      continue;
    }
    if (out.length >= 3 || COMUNE_STOP.has(w)) break;
    out.push(w);
  }
  return out.join(" ");
}

/**
 * Estrae il comune o la regione richiesti, solo dalle frasi di requisito che
 * parlano di residenza. Per i bandi comunali vince il nome dell'ente
 * (`authority`, unico dato strutturato), così il nome non nasce da una
 * cattura casuale nel testo.
 */
function findResidenza(bonus: Bonus): { kind: "comune" | "regione"; name: string } | null {
  // Oltre alle frasi con un verbo di eligibilità valgono le righe che iniziano
  // con "Residenza…"/"Sede operativa…": sono requisiti dichiarati, e senza di
  // esse i bandi comunali ("Residenza nel Comune di Milano") non venivano mai
  // confrontati con il comune del profilo.
  // Si guardano le singole righe di requisito: `requirementText` le unisce al
  // titolo, e lì "Residenza…" non sarebbe più a inizio frase.
  const territorio = (bonus.requirements ?? [])
    .flatMap((req) => sentencesOf(req))
    .filter((s) => RESIDENZA_RE.test(s) && (ELIGIBILITY_CUE.test(s) || TERRITORIO_CUE.test(s)))
    .join(" ");
  const text = `${gateText(bonus)} ${territorio}`.toLowerCase();
  if (!RESIDENZA_RE.test(text)) return null;

  const dallEnte = /comune\s+di\s+([^\n,;()]{2,50})/i.exec(bonus.authority ?? "");
  const dallTesto = /comune\s+di\s+([a-zà-ù'’\s-]{3,60})/.exec(text);
  for (const raw of [dallEnte?.[1], dallTesto?.[1]]) {
    if (!raw) continue;
    const name = comuneName(raw.split(/[,.;:)/]/)[0]);
    // "Comune di residenza" / "Comune di domicilio": nessuna restrizione.
    if (name && !/^(?:residenza|domicilio|nascita)$/.test(name)) return { kind: "comune", name };
  }

  for (const r of REGIONI_IT) {
    const pattern = new RegExp(`\\b${r.replace("-", "[- ]")}\\b`);
    if (pattern.test(text)) return { kind: "regione", name: r };
  }
  return null;
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

interface ResidenzaRichiesta {
  kind: "comune" | "provincia" | "regione";
  name: string;
}

/** Confronto territorio ↔ profilo, condiviso da percorso testuale e strutturato. */
function verificaTerritorio(
  profile: Profile | null,
  richiesta: ResidenzaRichiesta,
): MatchCheck | null {
  const isComune = richiesta.kind === "comune";
  // Il comune scelto dall'autocomplete porta il codice ISTAT: è quello il dato
  // affidabile. Provincia e regione si ricavano dal codice se nel profilo
  // mancano.
  const proprio = findComuneByCode(profile?.city_code);
  const city = normalize(proprio?.name ?? profile?.city ?? "");
  const region = normalize(profile?.region || proprio?.region || "");
  const province = normalize(profile?.province || proprio?.province || "");
  const target = normalize(richiesta.name);
  const label =
    richiesta.kind === "comune"
      ? `Riservato a residenti nel Comune di ${titleCase(richiesta.name)}`
      : richiesta.kind === "provincia"
        ? `Riservato a residenti in provincia di ${titleCase(richiesta.name)}`
        : `Riservato a residenti in ${titleCase(richiesta.name)}`;
  const hasAddress = Boolean(proprio || city || region || province);

  if (!hasAddress) {
    return {
      label: `${label} — comune, provincia e regione da inserire nel profilo`,
      state: "missing",
      gate: true,
      missingField: "residence",
    };
  }

  let ok: boolean;
  if (isComune) {
    // Confronto per codice quando il bando nomina un comune dell'elenco e il
    // profilo ne ha scelto uno: confrontare le identità evita che il nome di
    // un comune stia dentro quello di un altro (profilo "Roma" con un bando
    // del "Comune di Romanengo" non deve risultare idoneo). Gli omonimi veri
    // (Calliano, Castro, Livo…) restano ambigui: il bando non dice la
    // provincia, quindi il comune del profilo vale come corrispondenza.
    const richiesti = findComuniByName(richiesta.name);
    if (proprio && richiesti.length > 0) {
      ok = richiesti.some((comune) => comune.code === proprio.code);
    } else {
      ok = Boolean(city) && (city.includes(target) || target.includes(city));
    }
  } else if (richiesta.kind === "provincia") {
    // La provincia del profilo è la sigla ("GE"); il bando usa il nome
    // ("Genova", "Bolzano"). I comuni omonimi danno la sigla del capoluogo.
    const sigle = new Set(findComuniByName(richiesta.name).map((c) => normalize(c.province)));
    const sigla = findProvinceSigla(richiesta.name);
    ok =
      Boolean(province) &&
      (province === target ||
        sigle.has(province) ||
        (sigla !== null && province === normalize(sigla)));
  } else {
    ok = Boolean(region) && (region.includes(target) || target.includes(region));
  }

  if (ok) {
    return { label: `Residenza ${titleCase(richiesta.name)} ok`, state: "ok", gate: true };
  }
  return { label, state: "fail", gate: true };
}

function checkTerritorio(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  const richiesta = findResidenza(bonus);
  return richiesta ? verificaTerritorio(profile, richiesta) : null;
}

function titleCase(s: string): string {
  return s.replace(/\b[a-zà-ù]/g, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------
// Età del richiedente (under 35, over 65, tra 18 e 35 anni…)
// ---------------------------------------------------------------
export interface AgeRange {
  min?: number;
  max?: number;
}

/** Cerca un intervallo di età nel testo. */
export function findAgeRange(text: string): AgeRange | null {
  const low = text.toLowerCase();
  // "tra 18 e 35 anni", "dai 18 ai 35 anni", "18-35 anni"
  const between = low.match(/(?:tra|fra|dai)\s+(\d{2})\s+(?:e|ai|a)\s+(\d{2})\s*anni/);
  if (between) {
    const a = Number(between[1]);
    const b = Number(between[2]);
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const dash = low.match(/\b(\d{2})\s*[-–]\s*(\d{2})\s*anni/);
  if (dash) {
    const a = Number(dash[1]);
    const b = Number(dash[2]);
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  // Non è un'età se il numero è un importo: "ISEE inferiore a 20.000 euro" non
  // deve diventare "fino a 20 anni".
  const NOT_MONEY = "(?![\\s\\d.,]*(?:euro|€)|[.,]\\d{3})";
  // "under 35", "sotto i 35 anni", "inferiore a 35 anni", "fino a 35 anni"
  const max =
    low.match(/\bunder\s*(\d{2})\b/) ??
    low.match(
      new RegExp(
        `(?:sotto|inferiore\\s+a|non\\s+superiore\\s+a|fino\\s+a|massimo|non\\s+oltre)\\s+(?:i\\s+)?(\\d{2})(?:\\s*anni)?${NOT_MONEY}`,
      ),
    );
  if (max) return { max: Number(max[1]) };
  // "over 65", "oltre i 65 anni", "maggiore di 18 anni", "almeno 18 anni"
  const min =
    low.match(/\bover\s*(\d{2})\b/) ??
    low.match(
      new RegExp(
        `(?:superiore\\s+a|maggiore\\s+di|almeno|minimo|più\\s+di|oltre)\\s+(?:i\\s+)?(\\d{2})(?:\\s*anni)?${NOT_MONEY}`,
      ),
    );
  if (min) return { min: Number(min[1]) };
  return null;
}

function describeRange(range: AgeRange): string {
  if (range.min != null && range.max != null) return `tra ${range.min} e ${range.max} anni`;
  if (range.max != null) return `fino a ${range.max} anni`;
  return `almeno ${range.min} anni`;
}

/**
 * Soggetti a cui si riferisce un limite d'età: "figli a carico fino a 21 anni"
 * è un requisito sui figli, non sul richiedente (prima faceva risultare NON
 * IDONEO un genitore di 41 anni per l'Assegno Unico).
 */
const CHILD_SUBJECT_RE =
  /figli|figlio|\bminori\b|\bminore\b|bambin|neonat|nido|infanzia|under\s*18|sotto\s+i\s*18|familiari\s+a\s+carico|componenti\s+del\s+nucleo/i;

/** "fino a 30 anni" è spesso la durata del finanziamento, non un limite d'età. */
const AGE_DURATION_RE =
  /\b(?:durata|mutuo|finanziament\w*|ammortament\w*|rimbors\w*|canone|locazione|rate)\b/i;

interface AgeRestriction {
  range: AgeRange;
  subject: "richiedente" | "figlio";
}

/** Limiti d'età delle frasi di requisito, con il soggetto a cui si applicano. */
function findAgeRestrictions(bonus: Bonus): AgeRestriction[] {
  const out: AgeRestriction[] = [];
  for (const sentence of sentencesOf(requirementText(bonus))) {
    const range = findAgeRange(sentence);
    if (!range || AGE_DURATION_RE.test(sentence)) continue;
    out.push({ range, subject: CHILD_SUBJECT_RE.test(sentence) ? "figlio" : "richiedente" });
  }
  return out;
}

function checkEtaRichiedente(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  const restriction = findAgeRestrictions(bonus).find((r) => r.subject === "richiedente");
  if (!restriction) return null;
  const { range } = restriction;
  const birth = parseDate(profile?.birth_date);
  const label = `Età richiesta: ${describeRange(range)}`;
  if (!birth) {
    return {
      label: `${label} — data di nascita da inserire nel profilo`,
      state: "missing",
      gate: true,
      missingField: "birth_date",
    };
  }

  const age = ageInYears(birth);
  if (range.max != null && age > range.max) {
    return { label: `Età fuori requisito (${age} anni > ${range.max})`, state: "fail", gate: true };
  }
  if (range.min != null && age < range.min) {
    return { label: `Età fuori requisito (${age} anni < ${range.min})`, state: "fail", gate: true };
  }
  return { label: `Età ok (${age} anni, ${describeRange(range)})`, state: "ok", gate: true };
}

// ---------------------------------------------------------------
// Requisito famiglia / figli (numero ed età)
// ---------------------------------------------------------------
/** Numero di figli richiesto, solo quando è dichiarato con una cifra. */
const FIGLI_NUMERO_RE = /(\d+)\s*figl/i;
/** Richiesta esplicita di almeno un figlio, senza numero. */
const FIGLI_RICHIESTI_RE =
  /\bcon\s+(?:\d+\s+)?figli|figli\s+a\s+carico|nucleo\s+(?:familiare\s+)?con\s+figli|famiglie\s+con\s+figli|genitori\s+con\s+figli/i;
const NUCLEO_RE = /(?:nucleo\s*familiare|famiglia)\s*(?:con|di|superiore\s*a|oltre)?\s*(\d+)/i;
/** Misure per la prima infanzia: il figlio deve avere meno di 3 anni (36 mesi). */
const NIDO_RE =
  /asilo\s*nido|nido\s*d['’]?infanzia|baby\s*parking|prima\s*infanzia|centri?\s*per\s*l['’]?infanzia|0\s*[-–]\s*3\s*anni|fino\s+a\s*3\s*anni|36\s*mesi/i;
/** Requisiti che riguardano figli minorenni (solo se la frase parla di figli). */
const MINORI_RE =
  /figli\s*minor|figli\s+minorenni|figli\s+sotto\s+i\s*18|figli\s+di\s+età\s+inferiore\s+a\s+18/i;

/** Etichetta "minore di 3 anni" usata nei controlli. */
const TODDLER_MONTHS = 36;
const MINOR_MONTHS = 216;

function figliRichiesti(bonus: Bonus): number | null {
  const m = FIGLI_NUMERO_RE.exec(requirementText(bonus));
  return m ? Number(m[1]) || null : null;
}

interface Kid {
  member: FamilyMember;
  birth: Date;
  months: number;
}

function kidsWithAge(profile: Profile | null): { kids: FamilyMember[]; aged: Kid[] } {
  const kids = (profile?.family_members ?? []).filter((m) => m.relation === "figlio");
  const aged: Kid[] = [];
  for (const member of kids) {
    const birth = parseDate(member.birth_date);
    if (birth) aged.push({ member, birth, months: ageInMonths(birth) });
  }
  return { kids, aged };
}

function checkFigli(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  // Solo requisiti e titolo: il sommario parlava di "figli" anche in schede
  // che non li richiedevano (es. la Dichiarazione precompilata).
  const text = requirementText(bonus).toLowerCase();
  const needsToddler = NIDO_RE.test(text);
  const needsMinor = MINORI_RE.test(text);
  const figli = figliRichiesti(bonus);
  const needsChild = !needsToddler && !needsMinor && !figli && FIGLI_RICHIESTI_RE.test(text);
  if (!needsToddler && !needsMinor && !figli && !needsChild) return null;

  const { kids, aged } = kidsWithAge(profile);
  const youngest = aged.length > 0 ? aged.reduce((a, b) => (a.months <= b.months ? a : b)) : null;

  if (!profile) {
    return {
      label: "Nucleo familiare — da compilare nel profilo",
      state: "missing",
      gate: true,
      missingField: "family",
    };
  }

  // 1) Prima infanzia: serve un figlio sotto i 36 mesi.
  if (needsToddler) {
    if (kids.length === 0) {
      return { label: "Riservato a famiglie con un figlio sotto i 3 anni (nessun figlio nel nucleo)", state: "fail", gate: true };
    }
    if (!youngest) {
      return {
        label: "Figli senza data di nascita: indica l'età per verificare il limite dei 3 anni",
        state: "missing",
        gate: true,
        missingField: "family",
      };
    }
    if (youngest.months < TODDLER_MONTHS) {
      return { label: `Figlio sotto i 3 anni ok (${ageLabel(youngest.birth)})`, state: "ok", gate: true };
    }
    return {
      label: `Nessun figlio sotto i 3 anni: il più piccolo ha ${ageLabel(youngest.birth)}`,
      state: "fail",
      gate: true,
    };
  }

  // 2) Figli minorenni richiesti.
  if (needsMinor) {
    if (kids.length === 0) {
      return { label: "Riservato a famiglie con figli minorenni (nessun figlio nel nucleo)", state: "fail", gate: true };
    }
    if (!youngest) {
      return {
        label: "Figli senza data di nascita: indica l'età per verificare la minore età",
        state: "missing",
        gate: true,
        missingField: "family",
      };
    }
    const minors = aged.filter((k) => k.months < MINOR_MONTHS).length;
    if (minors > 0) return { label: `Figli minorenni ok (${minors})`, state: "ok", gate: true };
    return { label: `Nessun figlio minorenne (il più piccolo ha ${ageLabel(youngest.birth)})`, state: "fail", gate: true };
  }

  // 3) Numero di figli richiesto.
  if (figli) {
    if (kids.length === 0) {
      return {
        label: `Richiesti ${figli > 1 ? `${figli} figli` : "figli"} — nucleo non ancora compilato`,
        state: "missing",
        gate: true,
        missingField: "family",
      };
    }
    if (kids.length >= figli) {
      return { label: `Famiglia ok (${kids.length} ${kids.length === 1 ? "figlio" : "figli"})`, state: "ok", gate: true };
    }
    return { label: `Richiesti ${figli > 1 ? `${figli} figli` : "figli"} a carico`, state: "fail", gate: true };
  }

  // 4) Almeno un figlio richiesto, senza numero ("famiglie con figli").
  if (needsChild) {
    if (kids.length === 0) {
      return { label: "Riservato a famiglie con figli (nessun figlio nel nucleo)", state: "fail", gate: true };
    }
    return { label: `Famiglia ok (${kids.length} ${kids.length === 1 ? "figlio" : "figli"})`, state: "ok", gate: true };
  }

  const nucleoMin = text.match(NUCLEO_RE);
  if (!nucleoMin) return null;
  const userNucleo = (profile.family_members ?? []).length + 1;
  if (userNucleo >= Number(nucleoMin[1])) {
    return { label: `Nucleo ok (${userNucleo} componenti)`, state: "ok", gate: true };
  }
  return { label: `Nucleo familiare di almeno ${nucleoMin[1]} componenti`, state: "fail", gate: true };
}

// ---------------------------------------------------------------
// Requisito lavorativo
// ---------------------------------------------------------------
// Parole intere, non sottostringhe: "indipendentemente dal reddito" non è un
// requisito da lavoratore dipendente (prima lo diventava, per via di "dipendent").
const WORK_MAP: { pattern: RegExp; statuses: string[]; label: string }[] = [
  {
    pattern: /\bdisoccupat[oi]\b|in cerca di occupazione|cassa integrazione/i,
    statuses: ["disoccupato"],
    label: "In cerca di occupazione",
  },
  {
    pattern: /\bdipendenti?\b|lavorator[ei] subordinat[oi]/i,
    statuses: ["dipendente"],
    label: "Lavoratore dipendente",
  },
  {
    pattern: /\bautonom[oi]\b|partita iva|\bartigian[oi]?\b|\bcommerciant[ei]\b/i,
    statuses: ["autonomo"],
    label: "Lavoratore autonomo",
  },
  {
    pattern: /\bstudent[ei]\b|studente universitario|iscritti all'universit/i,
    statuses: ["studente"],
    label: "Studente",
  },
  { pattern: /\bpensionat[oi]\b/i, statuses: ["pensionato"], label: "Pensionato" },
  { pattern: /\bcasalingh[ei]\b|\bcasalinga\b/i, statuses: ["casalingo"], label: "Casalingo/a" },
];

function checkLavoro(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  // Solo frasi che enunciano il pubblico: "Redditi dipendenti e pensionati"
  // in una scheda di servizio non è un requisito occupazionale.
  const text = gateText(bonus);
  const match = WORK_MAP.find((w) => w.pattern.test(text));
  if (!match) return null;
  if (!profile?.employment_status) {
    return {
      label: `${match.label} — condizione lavorativa da indicare`,
      state: "missing",
      gate: true,
      missingField: "employment_status",
    };
  }
  if (match.statuses.includes(profile.employment_status)) {
    return { label: `${match.label} ok`, state: "ok", gate: true };
  }
  return { label: `Riservato a: ${match.label.toLowerCase()}`, state: "fail", gate: true };
}

// ---------------------------------------------------------------
// Disabilità
// ---------------------------------------------------------------
const DISABIL_RE = /disabil|invalid|non\s*autosufficien|handicap/i;
const DISABILE_FAMILIARE_RE =
  /figli?o?\s+(?:con\s+)?disabil|componente\s+con\s+disabil|familiare\s+con\s+disabil|persona\s+con\s+disabil/i;

function checkDisabilita(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  const text = gateText(bonus);
  if (!DISABIL_RE.test(text)) return null;

  if (DISABILE_FAMILIARE_RE.test(text)) {
    if (!profile) {
      return {
        label: "Richiesto un familiare con disabilità — profilo da compilare",
        state: "missing",
        gate: true,
        missingField: "family",
      };
    }
    const disabled = (profile.family_members ?? []).some((m) => m.disabled);
    if (disabled) return { label: "Familiare con disabilità indicato nel profilo", state: "ok", gate: true };
    return { label: "Richiesto un familiare con disabilità (nessuno indicato nel nucleo)", state: "fail", gate: true };
  }

  if (profile?.requester_disabled == null) {
    return {
      label: "Indica nel profilo se hai una disabilità o invalidità riconosciuta",
      state: "missing",
      gate: true,
      missingField: "disability",
    };
  }
  if (profile.requester_disabled) {
    return { label: "Disabilità del richiedente indicata nel profilo", state: "ok", gate: true };
  }
  return { label: "Bando riservato a persone con disabilità o invalidità", state: "fail", gate: true };
}

// ---------------------------------------------------------------
// Destinatari (imprese vs persone)
// ---------------------------------------------------------------
const IMPRESE_RE = /\b(imprese|pmi|start\s?up|aziende|società|ditte individuali|professionisti|consorzi)\b/i;
const PERSONALI_RE =
  /\b(cittadini|famiglie|persone|nuclei familiari|lavoratori|disoccupati|studenti|pensionati|giovani|residenti|nucleo familiare)\b/i;

function checkDestinatari(profile: Profile | null, bonus: Bonus): MatchCheck | null {
  const text = requirementText(bonus).toLowerCase();
  if (!IMPRESE_RE.test(text) || PERSONALI_RE.test(text)) return null;
  // Avviso solo per chi partecipa come privato: un'impresa non deve vedere
  // questo dubbio, e per il privato non basta l'assenza di `target` per
  // dichiararlo idoneo.
  const mine = normalizeTarget(profile?.type) ?? "persona";
  if (mine !== "persona") return null;
  return { label: "Bando rivolto a imprese/aziende: verifica se fa per te", state: "warn", gate: true };
}

// ---------------------------------------------------------------
// Scadenza del bando
// ---------------------------------------------------------------
const MESI = [
  "gennaio",
  "febbraio",
  "marzo",
  "aprile",
  "maggio",
  "giugno",
  "luglio",
  "agosto",
  "settembre",
  "ottobre",
  "novembre",
  "dicembre",
];

/** Data del termine, se `bonus.deadline` contiene una data interpretabile. */
export function findDeadline(bonus: Pick<Bonus, "deadline">): Date | null {
  const raw = (bonus.deadline ?? "").trim();
  if (!raw) return null;
  // Formato ISO, usato da parte del catalogo: 2030-12-31.
  const iso = raw.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) return new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
  const numeric = raw.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/);
  if (numeric) {
    const year = Number(numeric[3]) < 100 ? 2000 + Number(numeric[3]) : Number(numeric[3]);
    return new Date(Date.UTC(year, Number(numeric[2]) - 1, Number(numeric[1])));
  }
  const textual = raw.toLowerCase().match(/\b(\d{1,2})\s+(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\s+(\d{4})\b/);
  if (textual) {
    return new Date(Date.UTC(Number(textual[3]), MESI.indexOf(textual[2]), Number(textual[1])));
  }
  return null;
}

function checkScadenza(bonus: Bonus): MatchCheck | null {
  const date = findDeadline(bonus);
  if (!date) return null;
  const today = new Date();
  const days = Math.floor((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / MS_DAY);
  // La data è costruita a mezzanotte UTC: formattarla nel fuso locale
  // mostrerebbe il giorno precedente, quindi si formatta in UTC.
  const label = date.toLocaleDateString("it-IT", { timeZone: "UTC" });
  if (days < 0) {
    return { label: `Termine indicato ${label}: verifica se è ancora aperto`, state: "warn" };
  }
  if (days <= 30) {
    return { label: `Scadenza vicina: ${label} (${days} ${days === 1 ? "giorno" : "giorni"})`, state: "info" };
  }
  return null;
}

// ---------------------------------------------------------------
// Percorso strutturato: criteri + citazione (Ipotesi 2)
// ---------------------------------------------------------------
/** Un criterio strutturato è decisivo quando da solo può escludere. */
interface CriterioCheck extends MatchCheck {
  decisive: boolean;
}

const WORK_CRITERI_LABEL: Record<string, string> = {
  disoccupato: "In cerca di occupazione",
  dipendente: "Lavoratore dipendente",
  autonomo: "Lavoratore autonomo",
  studente: "Studente",
  pensionato: "Pensionato",
  casalingo: "Casalingo/a",
};

function quoteOf(criterio: { quote?: string } | null | undefined): string | undefined {
  const quote = (criterio?.quote ?? "").trim();
  return quote.length >= 8 ? quote : undefined;
}

function profileHasData(profile: Profile | null): boolean {
  return Boolean(
    profile &&
      (profile.isee_value != null ||
        profile.birth_date ||
        profile.city ||
        profile.region ||
        profile.family_members.length > 0 ||
        profile.employment_status ||
        profile.education ||
        profile.citizenship ||
        profile.housing ||
        profile.business_registered != null),
  );
}

/** Il bando è per il pubblico del profilo? Usa i destinatari citati, non il testo libero. */
function checkDestinatariCriterio(profile: Profile | null, criteri: Criteri): CriterioCheck | null {
  const valori = (criteri.destinatari?.valori ?? []).filter(
    (t): t is BonusTarget => normalizeTarget(t) !== null,
  );
  if (valori.length === 0) return null;
  const mine = normalizeTarget(profile?.type) ?? "persona";
  const quote = quoteOf(criteri.destinatari);
  if (TARGET_COMPATIBILI[mine].some((t) => valori.includes(t))) {
    return { label: "Destinatari compatibili con il profilo", state: "ok", gate: true, decisive: true, quote };
  }
  const who = valori.map((t) => TARGET_LABEL[t]).join(" e ");
  return {
    label:
      mine === "persona"
        ? `Bando non destinato a privati: è riservato a ${who}`
        : `Bando riservato a ${who}`,
    state: "fail",
    gate: true,
    decisive: true,
    quote,
  };
}

function checkIseeCriterio(profile: Profile | null, criteri: Criteri): CriterioCheck | null {
  const isee = criteri.isee;
  if (!isee || !(isee.max > 0)) return null;
  // Soglia applicabile: la più alta tra quelle compatibili con i figli a
  // carico del nucleo (es. ARERA: 9.796 € di base, 20.000 € con ≥4 figli).
  const kids = kidsWithAge(profile).kids.length;
  let limit = isee.max;
  let quote = quoteOf(isee);
  for (const soglia of isee.soglie ?? []) {
    if (!(soglia.max > limit)) continue;
    if (soglia.figli_min != null && kids < soglia.figli_min) continue;
    if (soglia.figli_max != null && kids > soglia.figli_max) continue;
    limit = soglia.max;
    quote = quoteOf(soglia);
  }
  if (profile?.isee_value == null) {
    return {
      label: `ISEE richiesto ≤ ${num(limit)} € — da inserire nel profilo`,
      state: "missing",
      gate: true,
      decisive: true,
      quote,
      missingField: "isee_value",
    };
  }
  if (profile.isee_value <= limit) {
    return {
      label: `ISEE ok (${num(profile.isee_value)} € ≤ ${num(limit)} €)`,
      state: "ok",
      gate: true,
      decisive: true,
      quote,
    };
  }
  return {
    label: `ISEE sopra il limite richiesto (${num(profile.isee_value)} € > ${num(limit)} €)`,
    state: "fail",
    gate: true,
    decisive: true,
    quote,
  };
}

function checkEtaCriterio(profile: Profile | null, eta: NonNullable<Criteri["eta"]>[number]): CriterioCheck {
  const birth = parseDate(profile?.birth_date);
  const range: AgeRange = { min: eta.min ?? undefined, max: eta.max ?? undefined };
  const who = eta.soggetto === "figlio" ? "del figlio" : "del richiedente";
  const label = `Età ${who} richiesta: ${describeRange(range)}`;
  const quote = quoteOf(eta);

  if (eta.soggetto === "figlio") {
    const { kids, aged } = kidsWithAge(profile);
    if (kids.length === 0) {
      return { label: "Riservato a famiglie con figli: nessun figlio nel nucleo", state: "fail", gate: true, decisive: true, quote };
    }
    if (aged.length === 0) {
      return {
        label: `${label} — indica la data di nascita dei figli`,
        state: "missing",
        gate: true,
        decisive: true,
        quote,
        missingField: "family",
      };
    }
    const ok = aged.some(
      (kid) =>
        (range.min == null || Math.floor(kid.months / 12) >= range.min) &&
        (range.max == null || Math.floor(kid.months / 12) <= range.max),
    );
    return { label, state: ok ? "ok" : "fail", gate: true, decisive: true, quote };
  }

  if (!birth) {
    return {
      label: `${label} — data di nascita da inserire nel profilo`,
      state: "missing",
      gate: true,
      decisive: true,
      quote,
      missingField: "birth_date",
    };
  }
  const age = ageInYears(birth);
  if (range.max != null && age > range.max) {
    return { label: `Età fuori requisito (${age} anni > ${range.max})`, state: "fail", gate: true, decisive: true, quote };
  }
  if (range.min != null && age < range.min) {
    return { label: `Età fuori requisito (${age} anni < ${range.min})`, state: "fail", gate: true, decisive: true, quote };
  }
  return { label: `Età ok (${age} anni, ${describeRange(range)})`, state: "ok", gate: true, decisive: true, quote };
}

function checkNucleoCriterio(profile: Profile | null, nucleo: NonNullable<Criteri["nucleo"]>): CriterioCheck {
  const quote = quoteOf(nucleo);
  const { kids, aged } = kidsWithAge(profile);
  const gate = { gate: true, decisive: true, quote } as const;

  if (nucleo.prima_infanzia) {
    if (kids.length === 0) {
      return { label: "Riservato a famiglie con un figlio sotto i 3 anni (nessun figlio nel nucleo)", state: "fail", ...gate };
    }
    const youngest = aged.length ? aged.reduce((a, b) => (a.months <= b.months ? a : b)) : null;
    if (!youngest) {
      return {
        label: "Figli senza data di nascita: indica l'età per verificare il limite dei 3 anni",
        state: "missing",
        missingField: "family",
        ...gate,
      };
    }
    if (youngest.months < TODDLER_MONTHS) {
      return { label: `Figlio sotto i 3 anni ok (${ageLabel(youngest.birth)})`, state: "ok", ...gate };
    }
    return {
      label: `Nessun figlio sotto i 3 anni: il più piccolo ha ${ageLabel(youngest.birth)}`,
      state: "fail",
      ...gate,
    };
  }

  if (nucleo.minori) {
    if (kids.length === 0) {
      return { label: "Riservato a famiglie con figli minorenni (nessun figlio nel nucleo)", state: "fail", ...gate };
    }
    if (aged.length === 0) {
      return {
        label: "Figli senza data di nascita: indica l'età per verificare la minore età",
        state: "missing",
        missingField: "family",
        ...gate,
      };
    }
    const minors = aged.filter((k) => k.months < MINOR_MONTHS).length;
    return minors > 0
      ? { label: `Figli minorenni ok (${minors})`, state: "ok", ...gate }
      : { label: "Nessun figlio minorenne", state: "fail", ...gate };
  }

  const needed = nucleo.figli_min ?? 0;
  if (needed > 0) {
    if (kids.length === 0) {
      return {
        label: `Richiesti ${needed > 1 ? `${needed} figli` : "figli"} — nucleo non ancora compilato`,
        state: "missing",
        missingField: "family",
        ...gate,
      };
    }
    return kids.length >= needed
      ? { label: `Famiglia ok (${kids.length} ${kids.length === 1 ? "figlio" : "figli"})`, state: "ok", ...gate }
      : { label: `Richiesti ${needed > 1 ? `${needed} figli` : "figli"} a carico`, state: "fail", ...gate };
  }

  return { label: "Nucleo familiare compatibile", state: "ok", ...gate };
}

function checkLavoroCriterio(profile: Profile | null, criteri: Criteri): CriterioCheck | null {
  const stati = (criteri.lavoro?.stati ?? []).filter((s) => s in WORK_CRITERI_LABEL);
  if (stati.length === 0) return null;
  const quote = quoteOf(criteri.lavoro);
  const label = stati.map((s) => WORK_CRITERI_LABEL[s]).join(" o ");
  if (!profile?.employment_status) {
    return {
      label: `${label} — condizione lavorativa da indicare`,
      state: "missing",
      gate: true,
      decisive: true,
      quote,
      missingField: "employment_status",
    };
  }
  if (stati.includes(profile.employment_status)) {
    return { label: `${label} ok`, state: "ok", gate: true, decisive: true, quote };
  }
  return { label: `Riservato a: ${label.toLowerCase()}`, state: "fail", gate: true, decisive: true, quote };
}

function checkDisabilitaCriterio(profile: Profile | null, criteri: Criteri): CriterioCheck | null {
  const disabilita = criteri.disabilita;
  if (!disabilita) return null;
  const quote = quoteOf(disabilita);
  if (disabilita.soggetto === "familiare") {
    if (!profile) {
      return {
        label: "Richiesto un familiare con disabilità — profilo da compilare",
        state: "missing",
        gate: true,
        decisive: true,
        quote,
        missingField: "family",
      };
    }
    const disabled = (profile.family_members ?? []).some((m) => m.disabled);
    return disabled
      ? { label: "Familiare con disabilità indicato nel profilo", state: "ok", gate: true, decisive: true, quote }
      : { label: "Richiesto un familiare con disabilità (nessuno indicato nel nucleo)", state: "fail", gate: true, decisive: true, quote };
  }
  if (profile?.requester_disabled == null) {
    return {
      label: "Indica nel profilo se hai una disabilità o invalidità riconosciuta",
      state: "missing",
      gate: true,
      decisive: true,
      quote,
      missingField: "disability",
    };
  }
  if (profile.requester_disabled) {
    return { label: "Disabilità del richiedente indicata nel profilo", state: "ok", gate: true, decisive: true, quote };
  }
  return { label: "Bando riservato a persone con disabilità o invalidità", state: "fail", gate: true, decisive: true, quote };
}

/**
 * Frase della fonte (requisito) che corrisponde a un criterio di `altri`:
 * è la citazione da mostrare, non la sintesi di `altri` (che può parafrasare).
 */
function sourceQuote(bonus: Bonus, pattern: RegExp, criteri?: Criteri): string | undefined {
  // Requisiti della scheda, poi la citazione dei destinatari (verbatim) e il
  // titolo: alcune schede non ripetono nei requisiti una frase presente solo
  // in quei testi. Il titolo si usa intero: spezzarlo sull'"art." lo tronca.
  for (const text of bonus.requirements ?? []) {
    for (const sentence of sentencesOf(text)) {
      if (pattern.test(sentence)) return sentence;
    }
  }
  const dest = criteri?.destinatari?.quote?.trim();
  if (dest && pattern.test(dest)) return dest;
  if (pattern.test(bonus.title)) return bonus.title;
  return undefined;
}

/** Frase verbatim della fonte che contiene la voce di `altri` (se esiste). */
function sourceQuoteForVoce(bonus: Bonus, voce: string): string | undefined {
  const v = voce.trim().toLowerCase();
  if (v.length < 8) return undefined;
  for (const text of [...(bonus.requirements ?? []), bonus.title]) {
    for (const sentence of sentencesOf(text)) {
      if (sentence.toLowerCase().includes(v)) return sentence;
    }
  }
  return undefined;
}

/** Voci di `altri` che sono solo categorie di destinatari, non requisiti da decidere. */
const ALTRI_DESTINATARIO_RE =
  /^(?:cittadin[oi]|comuni|comune|ent[ei]\s+pubblic[oi]|università(?:\s*\/\s*ente\s+di\s+ricerca)?|associazioni|cooperative|operatori\s+economici|imprese?|professionisti?|artigiani?|persone|famiglie)$/i;

/**
 * Requisiti presenti in `criteri.altri` che il profilo può già decidere:
 * titolo di studio, cittadinanza, Registro delle Imprese/ATECO, proprietà
 * dell'immobile. Le categorie di destinatari si ignorano; ogni altro requisito
 * non mappato resta «da verificare sulla fonte» e non permette un IDONEO.
 */
function checkAltriCriteri(profile: Profile | null, bonus: Bonus, criteri: Criteri): CriterioCheck[] {
  const out: CriterioCheck[] = [];
  const mine = normalizeTarget(profile?.type) ?? "persona";
  for (const altro of criteri.altri ?? []) {
    const voce = altro.trim();
    const gate = { gate: true, decisive: true } as const;

    // Titolo di studio: laurea, ITS Academy o diploma.
    const laurea = /\blaurea|\blaureat[oi]?\b/i.test(voce);
    const its = /\bits\s*academy\b|\bits\b/i.test(voce);
    const diplom = /\bdiplom(?:a|at[aeio])\b/i.test(voce);
    // «diplomati degli ITS Academy» è un titolo ITS, non un diploma qualsiasi.
    const diplomSoloIts = its && /\bdiplom\w*\s+(?:degli?\s+|delle?\s+|in\s+|presso\s+)?its\b/i.test(voce);
    const diploma = diplom && !diplomSoloIts;
    if (laurea || its || diploma) {
      const quote = sourceQuote(bonus, /\blaurea|\blaureat[oi]?\b|\bits\s*academy\b|\bdiplom(?:a|at[aeio])\b/i, criteri);
      const gateQ = { ...gate, quote };
      const okLevels = new Set<EducationLevel>();
      if (laurea) {
        okLevels.add("laurea");
        okLevels.add("post_laurea");
      }
      if (its) okLevels.add("its");
      if (diploma) {
        okLevels.add("diploma");
        okLevels.add("its");
        okLevels.add("laurea");
        okLevels.add("post_laurea");
      }
      const richiesto = [laurea ? "laurea" : "", its ? "diploma ITS Academy" : "", diploma ? "diploma" : ""]
        .filter(Boolean)
        .join(" o ");
      const education = profile?.education || null;
      if (!education || !(education in EDUCATION_LABEL)) {
        out.push({
          label: `Titolo di studio richiesto (${richiesto}) — da indicare nel profilo`,
          state: "missing",
          missingField: "education",
          ...gateQ,
        });
      } else if (okLevels.has(education)) {
        out.push({ label: `Titolo di studio ok (${EDUCATION_LABEL[education]})`, state: "ok", ...gateQ });
      } else {
        out.push({ label: `Titolo di studio non compatibile: richiesto ${richiesto}`, state: "fail", ...gateQ });
      }
      continue;
    }

    // Cittadinanza non UE: serve un regolare permesso di soggiorno per lavoro.
    if (/permesso\s+di\s+soggiorno|cittadinanza\s+non\s+comunitaria/i.test(voce)) {
      const quote = sourceQuote(bonus, /permesso\s+di\s+soggiorno|cittadinanza\s+non\s+comunitaria/i, criteri);
      const gateQ = { ...gate, quote };
      const citizenship = profile?.citizenship || null;
      if (!citizenship || !(citizenship in CITIZENSHIP_LABEL)) {
        out.push({
          label: "Permesso di soggiorno richiesto solo per cittadini non UE — indica la cittadinanza nel profilo",
          state: "missing",
          missingField: "citizenship",
          ...gateQ,
        });
      } else if (citizenship === "extra_ue_senza_permesso") {
        out.push({
          label: "Richiesto permesso di soggiorno che consenta lo svolgimento di un'attività lavorativa",
          state: "fail",
          ...gateQ,
        });
      } else {
        out.push({
          label:
            citizenship === "extra_ue_permesso"
              ? "Permesso di soggiorno per lavoro indicato nel profilo"
              : "Cittadinanza italiana o UE: nessun permesso di soggiorno richiesto",
          state: "ok",
          ...gateQ,
        });
      }
      continue;
    }

    // Registro delle Imprese e codice ATECO (solo pubblico impresa).
    if (/registro\s+(?:delle\s+)?imprese/i.test(voce) || /\bateco\b/i.test(voce)) {
      const gateQ = { ...gate, quote: sourceQuote(bonus, /registro\s+(?:delle\s+)?imprese|\bateco\b/i, criteri) };
      if (mine === "persona") {
        out.push({
          label: "Richiesta iscrizione al Registro delle Imprese: bando riservato alle imprese",
          state: "fail",
          ...gateQ,
        });
        continue;
      }
      if (profile?.business_registered == null) {
        out.push({
          label: "Iscrizione al Registro delle Imprese — da indicare nel profilo",
          state: "missing",
          missingField: "business",
          ...gateQ,
        });
        continue;
      }
      if (!profile.business_registered) {
        out.push({ label: "Richiesta iscrizione al Registro delle Imprese", state: "fail", ...gateQ });
        continue;
      }
      if (/\bateco\b/i.test(voce)) {
        const codice = (profile.business_ateco ?? "").replace(/[^0-9]/g, "");
        if (!codice) {
          out.push({
            label: "Codice ATECO dell'attività — da indicare nel profilo",
            state: "missing",
            missingField: "business",
            ...gateQ,
          });
          continue;
        }
        if (/agenzia\s+di\s+viaggio|tour\s+operator/i.test(voce) && !codice.startsWith("79")) {
          out.push({
            label: "Codice ATECO non compatibile: richiesto agenzia di viaggio o tour operator (codice 79…)",
            state: "fail",
            ...gateQ,
          });
          continue;
        }
        out.push({
          label: `Attività iscritta al Registro delle Imprese (ATECO ${profile.business_ateco?.trim()})`,
          state: "ok",
          ...gateQ,
        });
        continue;
      }
      out.push({ label: "Attività iscritta al Registro delle Imprese", state: "ok", ...gateQ });
      continue;
    }

    // Proprietà di immobili (campo «Abitazione» del profilo).
    if (/proprietari[oae]?\s+di\s+(?:immobili|case|abitazioni)|proprietari[oae]?\s+dell['’]?abitazione/i.test(voce)) {
      const gateQ = { ...gate, quote: sourceQuote(bonus, /proprietar/i, criteri) };
      if (!profile?.housing) {
        out.push({
          label: "Proprietà dell'immobile — indica l'abitazione nel profilo",
          state: "missing",
          missingField: "housing",
          ...gateQ,
        });
      } else if (profile.housing === "proprietario") {
        out.push({ label: "Proprietà di immobili indicata nel profilo", state: "ok", ...gateQ });
      } else {
        out.push({ label: "Riservato a proprietari di immobili", state: "fail", ...gateQ });
      }
      continue;
    }

    // Altre categorie di destinatari (Comuni, associazioni, enti pubblici) non
    // sono requisiti del profilo. Ogni altro requisito non mappato (es. «donne
    // inserite in percorsi di uscita dalla violenza») resta da verificare sulla
    // fonte e non deve permettere un IDONEO automatico.
    if (ALTRI_DESTINATARIO_RE.test(voce)) continue;
    out.push({
      label: `Requisito aggiuntivo: ${voce}`,
      state: "warn",
      ...gate,
      quote: sourceQuoteForVoce(bonus, voce),
    });
  }
  return out;
}

/**
 * Percorso strutturato. IDONEO richiede prova: ≥2 criteri decisivi verificati,
 * nessun criterio decisivo fallito o ignoto. Il punteggio è la quota di criteri
 * verificati, non una media di avvisi.
 */
function calculateCriteriMatch(profile: Profile | null, bonus: Bonus, criteri: Criteri): MatchResult {
  const checks: CriterioCheck[] = [];
  const push = (c: CriterioCheck | null) => {
    if (c) checks.push(c);
  };

  if (criteri.destinatari) push(checkDestinatariCriterio(profile, criteri));
  else {
    // Senza destinatari citati resta il target del catalogo, ma come criterio
    // unico: da solo non basta per dire IDONEO.
    const target = checkTarget(profile, bonus);
    if (target) checks.push({ ...target, decisive: true });
  }
  if (criteri.territorio) {
    const territorio = criteri.territorio;
    const richiesta: ResidenzaRichiesta | null = territorio.comune
      ? { kind: "comune", name: territorio.comune }
      : territorio.provincia
        ? { kind: "provincia", name: territorio.provincia }
        : territorio.regione
          ? { kind: "regione", name: territorio.regione }
          : null;
    const check = richiesta ? verificaTerritorio(profile, richiesta) : null;
    if (check) checks.push({ ...check, decisive: true, quote: quoteOf(territorio) });
  }
  push(checkIseeCriterio(profile, criteri));
  for (const eta of criteri.eta ?? []) push(checkEtaCriterio(profile, eta));
  if (criteri.nucleo) push(checkNucleoCriterio(profile, criteri.nucleo));
  push(checkLavoroCriterio(profile, criteri));
  push(checkDisabilitaCriterio(profile, criteri));
  for (const altro of checkAltriCriteri(profile, bonus, criteri)) checks.push(altro);

  const scadenza = checkScadenza(bonus);
  if (scadenza) checks.push({ ...scadenza, decisive: false });

  const decisive = checks.filter((c) => c.decisive);
  const verified = decisive.filter((c) => c.state === "ok").length;
  const failed = decisive.filter((c) => c.state === "fail").length;
  // Dato mancante nel profilo o requisito da verificare: entrambi bloccano
  // l'IDONEO, ma la UI li distingue e il primo ha una CTA al profilo.
  const pending = decisive.filter((c) => c.state === "warn" || c.state === "missing").length;
  const total = decisive.length;
  const score = total > 0 ? Math.round((verified / total) * 100) : 0;
  const out: MatchCheck[] = checks.map((check) => {
    const copy: MatchCheck & { decisive?: boolean } = { ...check };
    delete copy.decisive;
    return copy;
  });

  let status: MatchStatus;
  if (!profileHasData(profile)) status = "unknown";
  else if (failed > 0) status = "not_eligible";
  else if (total >= 2 && verified >= 2 && pending === 0) status = "eligible";
  else if (total >= 1 && verified >= 1 && pending === 0) status = "probable";
  else status = "maybe";

  if (status === "maybe" && total < 2) {
    out.push({
      label:
        total === 0
          ? "Nessun criterio decisivo nella scheda: controlla la fonte prima di procedere"
          : "Criteri decisivi insufficienti: controlla la fonte prima di procedere",
      state: "warn",
    });
  }

  return { status, score, checks: out, criteria: { verified, total } };
}

// ---------------------------------------------------------------
// Aggregazione
// ---------------------------------------------------------------
/** Pesi dei soli requisiti essenziali: gli avvisi `info` non contano. */
const SCORE_WEIGHT = { ok: 100, missing: 40, warn: 40, fail: 0, info: 0 } as const;

/**
 * Calcola il matching tra il profilo utente e un bonus del catalogo.
 * `profile` null/incompleto → stato "unknown" con invito a completare il profilo.
 */
export function calculateBonusMatch(profile: Profile | null, bonus: Bonus): MatchResult {
  // Percorso strutturato quando la scheda ha almeno un criterio citato;
  // altrimenti il percorso testuale storico, così i cataloghi vecchi e la
  // ri-misura restano confrontabili.
  const criteri = bonus.criteri;
  if (criteri && (criteri.copertura?.decisivi ?? 0) >= 1) {
    return calculateCriteriMatch(profile, bonus, criteri);
  }

  const checks = [
    checkTarget(profile, bonus),
    checkIsee(profile, bonus),
    checkTerritorio(profile, bonus),
    checkEtaRichiedente(profile, bonus),
    checkFigli(profile, bonus),
    checkLavoro(profile, bonus),
    checkDisabilita(profile, bonus),
    checkDestinatari(profile, bonus),
    checkScadenza(bonus),
  ].filter((c): c is MatchCheck => c !== null);

  // Se la scheda non pubblica requisiti, l'unico indizio è il titolo: non si
  // può dire "IDONEO al 100%" solo perché una parola chiave combacia.
  const requirementsDeclared = (bonus.requirements ?? []).length > 0;
  if (checks.length > 0 && !requirementsDeclared) {
    checks.push({
      label: "Requisiti non pubblicati nella scheda: verifica sulla fonte prima di procedere",
      state: "warn",
    });
  }

  const profileUsable = Boolean(
    profile &&
      (profile.isee_value != null ||
        profile.birth_date ||
        profile.city ||
        profile.region ||
        profile.family_members.length > 0 ||
        profile.employment_status ||
        profile.education ||
        profile.citizenship ||
        profile.housing ||
        profile.business_registered != null),
  );

  if (checks.length === 0) {
    // Nessun criterio riconosciuto nel testo del bando: non è "profilo
    // incompleto" (quello è `unknown`), è una scheda da verificare a mano.
    return {
      status: profileUsable ? "maybe" : "unknown",
      score: 0,
      checks: profileUsable
        ? [
            {
              label: "Nessun requisito verificabile dalla scheda: controlla la fonte prima di procedere",
              state: "warn",
            },
          ]
        : [{ label: "Completa il tuo profilo per verificare se hai diritto a questo bonus", state: "warn" }],
    };
  }

  // Solo i requisiti essenziali decidono: la scadenza e gli avvisi sul pubblico
  // non possono da soli rendere un bando "IDONEO".
  const gates = checks.filter((c) => c.gate);
  const gatesOk = gates.filter((c) => c.state === "ok");
  const hasFail = gates.some((c) => c.state === "fail");
  const hasPending = gates.some((c) => c.state === "warn" || c.state === "missing");
  const score = gates.length
    ? Math.round(gates.reduce((acc, c) => acc + SCORE_WEIGHT[c.state], 0) / gates.length)
    : 0;

  let status: MatchStatus;
  if (!profileUsable) status = "unknown";
  else if (hasFail) status = "not_eligible";
  else if (gates.length === 0 || gatesOk.length === 0) {
    // Nessun requisito positivo verificato: al massimo "da verificare".
    status = "maybe";
    checks.push({
      label:
        gates.length === 0
          ? "Nessun requisito verificabile dalla scheda: controlla la fonte prima di procedere"
          : "Nessun requisito essenziale verificato: controlla la fonte prima di procedere",
      state: "warn",
    });
  } else if (hasPending) status = "maybe";
  else status = "eligible";

  return { status, score, checks };
}

/** Verifica rapida: l'utente può candidarsi (idoneo o da verificare)? */
export function isPotentiallyEligible(result: MatchResult): boolean {
  return (
    result.status === "eligible" ||
    result.status === "probable" ||
    result.status === "maybe" ||
    result.status === "unknown"
  );
}

/** Etichette e classi badge per lo stato di matching. */
export const MATCH_LABEL: Record<MatchStatus, string> = {
  eligible: "IDONEO",
  probable: "PROBABILE",
  maybe: "VERIFICA DETTAGLI",
  not_eligible: "NON IDONEO",
  unknown: "PROFILO INCOMPLETO",
};

/** Spiegazione breve di ogni stato, per legenda e scheda del bando. */
export const MATCH_DESCRIPTION: Record<MatchStatus, string> = {
  eligible: "I requisiti decisivi risultano soddisfatti. Controlla sempre la fonte prima di presentare domanda.",
  probable: "Un requisito decisivo è verificato e nessuno è fallito. Gli altri vanno controllati sulla fonte.",
  maybe: "Manca un dato nel profilo o un requisito va verificato sulla fonte: apri le verifiche per capire cosa fare.",
  not_eligible: "Almeno un requisito decisivo non è soddisfatto con i dati attuali del profilo.",
  unknown: "Completa il profilo per far partire il confronto con questo bando.",
};

/** Etichette leggibili per i singoli check (anche per screen reader). */
export const CHECK_STATE_LABEL: Record<MatchCheck["state"], string> = {
  ok: "Soddisfatto",
  missing: "Dato mancante nel profilo",
  warn: "Da verificare sulla fonte",
  fail: "Non soddisfatto",
  info: "Informazione",
};

export const MATCH_CLASS: Record<MatchStatus, string> = {
  eligible: "border-positive/30 bg-positive/10 text-positive",
  probable: "border-accent/30 bg-accent/10 text-accent",
  maybe: "border-signal/30 bg-signal/10 text-signal",
  not_eligible: "border-negative/30 bg-negative/10 text-negative",
  unknown: "border-line bg-white/5 text-dim",
};
