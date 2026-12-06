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
 * Il dataset è importato dinamicamente: `src/data/comuni.json` finisce in un
 * chunk separato (~93 KB gzip) che si scarica solo quando serve davvero
 * (autocomplete del profilo, matching con un bando territoriale), non al primo
 * caricamento dell'app. Gli helper qui sotto restano sincroni: chi li usa
 * chiama prima `loadComuni()` — in React `useComuniReady()` — e ricalcola
 * quando l'elenco è pronto.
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

interface ComuniIndex {
  byCode: Map<string, Comune>;
  /** Nomi normalizzati: servono sia al lookup esatto sia alla ricerca. */
  normalized: string[];
  byName: Map<string, Comune[]>;
}

let comuni: Comune[] = [];
let index: ComuniIndex | null = null;
let provinceByName: Map<string, string> = new Map();
let loaded = false;
let loading: Promise<void> | null = null;

/** L'elenco è in memoria e gli helper sincroni rispondono per davvero. */
export function isComuniLoaded(): boolean {
  return loaded;
}

/**
 * Scarica (una volta sola) il chunk del dataset e ne costruisce gli indici:
 * 7.900 voci scorrendo la lista una volta. Le chiamate successive
 * riusano la stessa promise.
 */
export function loadComuni(): Promise<void> {
  if (loaded) return Promise.resolve();
  loading ??= import("@/data/comuni.json")
    .then((mod) => {
      const data = mod.default as unknown as RawComuni;
      const regions = data.regions.map(([, name]) => name);
      const provinces = data.provinces.map(([sigla, region]) => ({ sigla, region: regions[region] }));
      comuni = data.comuni.map(([code, name, province, population]) => ({
        code,
        name,
        province: provinces[province].sigla,
        region: provinces[province].region,
        population,
      }));
      const byCode = new Map<string, Comune>();
      const normalized: string[] = [];
      const byName = new Map<string, Comune[]>();
      // Capoluogo (comune più popoloso) per provincia: serve a tradurre il
      // nome della provincia ("Genova", "Bolzano") nella sigla ("GE", "BZ").
      const byProvince = new Map<string, Comune>();
      for (const c of comuni) {
        const cur = byProvince.get(c.province);
        if (!cur || c.population > cur.population) byProvince.set(c.province, c);
      }
      provinceByName = new Map();
      for (const [sigla, c] of byProvince) {
        provinceByName.set(normalizeComuneName(c.name), sigla);
        provinceByName.set(normalizeComuneName(sigla), sigla);
      }
      for (const comune of comuni) {
        byCode.set(comune.code, comune);
        const key = normalizeComuneName(comune.name);
        normalized.push(key);
        const list = byName.get(key);
        if (list) list.push(comune);
        else byName.set(key, [comune]);
      }
      index = { byCode, normalized, byName };
      loaded = true;
    })
    .catch((e) => {
      // Un errore di rete non deve bloccare i tentativi successivi.
      loading = null;
      throw e;
    });
  return loading;
}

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

/** Comune dal codice ISTAT, se il codice esiste (null finché l'elenco non è pronto). */
export function findComuneByCode(code?: string | null): Comune | null {
  const key = (code ?? "").trim();
  return key ? (index?.byCode.get(key) ?? null) : null;
}

/** Sigla della provincia il cui nome (o capoluogo) corrisponde, o null. */
export function findProvinceSigla(name: string): string | null {
  const key = normalizeComuneName(name);
  if (!key) return null;
  if (provinceByName.has(key)) return provinceByName.get(key) ?? null;
  for (const [provName, sigla] of provinceByName) {
    if (key.includes(provName) || provName.includes(key)) return sigla;
  }
  return null;
}

/**
 * Comuni che hanno esattamente questo nome. Sono più di uno solo per gli
 * omonimi (Calliano, Castro, Livo, Peglio, Samone, San Teodoro), che si
 * distinguono per provincia.
 */
export function findComuniByName(name: string): Comune[] {
  const key = normalizeComuneName(name);
  return key ? (index?.byName.get(key) ?? []) : [];
}

/**
 * Comuni che iniziano o contengono il testo cercato, i più pertinenti prima:
 * corrispondenza esatta, poi inizio del nome, poi inizio di una parola
 * ("san teo" → "San Teodoro"), infine il resto. A parità di tipo di
 * corrispondenza vince il comune più abitato: "gen" → Genova, non Genga.
 */
export function searchComuni(query: string, limit = 8): Comune[] {
  const q = normalizeComuneName(query);
  if (!index || q.length < 2) return [];
  const { normalized } = index;
  const hits: { comune: Comune; rank: number; length: number }[] = [];
  for (let i = 0; i < normalized.length; i++) {
    const name = normalized[i];
    let rank = -1;
    if (name === q) rank = 0;
    else if (name.startsWith(q)) rank = 1;
    else if (name.split(" ").some((word) => word.startsWith(q))) rank = 2;
    else if (name.includes(q)) rank = 3;
    if (rank >= 0) hits.push({ comune: comuni[i], rank, length: name.length });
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
