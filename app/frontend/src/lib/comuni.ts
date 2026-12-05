/**
 * Elenco dei comuni italiani (fonte ISTAT, snapshot del dataset pubblico
 * `matteocontrini/comuni-json`): 7.904 comuni con codice ISTAT, sigla della
 * provincia e regione.
 *
 * Serve a due cose:
 *  - l'autocomplete del profilo fa scegliere un comune esistente e ne salva il
 *    codice, così un refuso dell'utente non entra nel profilo;
 *  - il matching confronta il codice ISTAT del profilo con il comune chiesto
 *    dal bando, invece di confrontare due stringhe scritte a mano.
 *
 * Il file `src/data/comuni.json` è compatto: `comuni` è una lista `[codice
 * ISTAT, nome, indice provincia, popolazione]`, le province sono `[sigla,
 * indice regione]` e le regioni `[codice, nome]`. Rigenerazione dalla root:
 *
 *   curl -fsSL -o /tmp/comuni.json \
 *     https://raw.githubusercontent.com/matteocontrini/comuni-json/master/comuni.json
 *   python3 - <<'PY'
 *   import json
 *   src = json.load(open("/tmp/comuni.json"))
 *   regions, ridx, provinces, pidx, comuni = [], {}, [], {}, []
 *   for c in sorted(src, key=lambda x: x["codice"]):
 *       rn = c["regione"]["nome"]
 *       if rn not in ridx:
 *           ridx[rn] = len(regions); regions.append([c["regione"]["codice"], rn])
 *       sig = c["sigla"]
 *       if sig not in pidx:
 *           pidx[sig] = len(provinces); provinces.append([sig, ridx[rn]])
 *       comuni.append([c["codice"], c["nome"], pidx[sig], c.get("popolazione") or 0])
 *   json.dump({"regions": regions, "provinces": provinces, "comuni": comuni},
 *             open("app/frontend/src/data/comuni.json", "w", encoding="utf-8"),
 *             ensure_ascii=False, separators=(",", ":"))
 *   PY
 */
import raw from "@/data/comuni.json";

export interface Comune {
  /** Codice ISTAT a 6 cifre, es. "010025" per Genova. */
  code: string;
  name: string;
  /** Sigla della provincia, es. "GE". */
  province: string;
  /** Nome della regione, es. "Liguria". */
  region: string;
  /** Abitanti: ordina i suggerimenti ("gen" → Genova prima di Genga). */
  population: number;
}

interface RawComuni {
  regions: [string, string][];
  provinces: [string, number][];
  comuni: [string, string, number, number][];
}

const data = raw as unknown as RawComuni;

const REGIONS = data.regions.map(([, name]) => name);
const PROVINCES = data.provinces.map(([sigla, region]) => ({ sigla, region: REGIONS[region] }));

export const COMUNI: Comune[] = data.comuni.map(([code, name, province, population]) => ({
  code,
  name,
  province: PROVINCES[province].sigla,
  region: PROVINCES[province].region,
  population,
}));

/**
 * Forma confrontabile di un nome di comune: minuscolo, senza accenti,
 * apostrofi e punteggiatura ("L'Aquila" → "l aquila").
 */
export function normalizeComuneName(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

interface ComuniIndex {
  byCode: Map<string, Comune>;
  /** Nomi normalizzati: servono sia al lookup esatto sia alla ricerca. */
  normalized: string[];
  byName: Map<string, Comune[]>;
}

let index: ComuniIndex | null = null;

/** Indici costruiti al primo uso: 7.900 voci, una volta per pagina. */
function comuniIndex(): ComuniIndex {
  if (index) return index;
  const byCode = new Map<string, Comune>();
  const normalized: string[] = [];
  const byName = new Map<string, Comune[]>();
  for (const comune of COMUNI) {
    byCode.set(comune.code, comune);
    const key = normalizeComuneName(comune.name);
    normalized.push(key);
    const list = byName.get(key);
    if (list) list.push(comune);
    else byName.set(key, [comune]);
  }
  index = { byCode, normalized, byName };
  return index;
}

/** Comune dal codice ISTAT, se il codice esiste. */
export function findComuneByCode(code?: string | null): Comune | null {
  const key = (code ?? "").trim();
  return key ? (comuniIndex().byCode.get(key) ?? null) : null;
}

/**
 * Comuni che hanno esattamente questo nome. Sono più di uno solo per gli
 * omonimi (Calliano, Castro, Livo, Peglio, Samone, San Teodoro), che si
 * distinguono per provincia.
 */
export function findComuniByName(name: string): Comune[] {
  const key = normalizeComuneName(name);
  return key ? (comuniIndex().byName.get(key) ?? []) : [];
}

/**
 * Comuni che iniziano o contengono il testo cercato, i più pertinenti prima:
 * corrispondenza esatta, poi inizio del nome, poi inizio di una parola
 * ("san teo" → "San Teodoro"), infine il resto. A parità di tipo di
 * corrispondenza vince il comune più abitato: "gen" → Genova, non Genga.
 */
export function searchComuni(query: string, limit = 8): Comune[] {
  const q = normalizeComuneName(query);
  if (q.length < 2) return [];
  const { normalized } = comuniIndex();
  const hits: { comune: Comune; rank: number; length: number }[] = [];
  for (let i = 0; i < normalized.length; i++) {
    const name = normalized[i];
    let rank = -1;
    if (name === q) rank = 0;
    else if (name.startsWith(q)) rank = 1;
    else if (name.split(" ").some((word) => word.startsWith(q))) rank = 2;
    else if (name.includes(q)) rank = 3;
    if (rank >= 0) hits.push({ comune: COMUNI[i], rank, length: name.length });
  }
  hits.sort(
    (a, b) =>
      a.rank - b.rank ||
      b.comune.population - a.comune.population ||
      a.length - b.length ||
      a.comune.name.localeCompare(b.comune.name, "it"),
  );
  return hits.slice(0, limit).map((hit) => hit.comune);
}
