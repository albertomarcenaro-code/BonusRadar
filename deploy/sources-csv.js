/**
 * BonusRadar — Lettura dei CSV di fonti per l'upload massivo da /admin/sources.
 *
 * Il file può arrivare in due forme:
 *   1. con intestazioni riconosciute (nome/ente, url/sito, area, descrizione,
 *      destinatari, note): le colonne si mappano per nome, l'ordine è libero;
 *   2. senza intestazioni (es. `1;Nazionale;ANCI;https://anci.it;…`): si usa la
 *      prima cella che sembra un URL, il nome è la cella che la precede e
 *      l'area quella prima del nome.
 *
 * Delimitatore `;`, `,` o tab rilevato dalla prima riga; virgolette doppie con
 * escape `""`. Le celle in eccesso rispetto alle colonne note non si perdono:
 * finiscono nella descrizione (capita con esportazioni che spezzano gli elenchi).
 *
 * Il modulo non tocca il database: produce solo le voci `{ name, url, … }`
 * che `importSources` del Worker valida e salva.
 */

const NAME_HEADERS = [
  "nome", "name", "ente", "ente portale", "ente/portale", "portale", "fonte",
  "soggetto", "denominazione", "istituzione", "authority",
];
const URL_HEADERS = ["url", "sito", "sito ufficiale", "url ufficiale", "link", "website", "indirizzo web"];
const AREA_HEADERS = ["area", "regione", "territorio", "zona", "ambito"];
const DESCRIPTION_HEADERS = ["descrizione", "cosa pubblica", "cosa", "attivita", "misura", "contenuto"];
const TARGET_HEADERS = ["destinatari", "target", "beneficiari", "a chi si rivolge"];
const NOTE_HEADERS = ["note", "nota", "annotazioni"];

const DELIMITERS = [";", ",", "\t"];

/** Minuscole, senza accenti e punteggiatura: confronto stabile delle intestazioni. */
function normalizeHeader(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9/ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Chiave di confronto per i nomi delle fonti (deduplica). */
export function normalizeName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function splitUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Host + path normalizzati: due URL della stessa pagina coincidono. */
export function urlKey(value) {
  const parsed = splitUrl(value);
  if (!parsed) return "";
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  return `${host}${path}`;
}

/** Solo il dominio (senza www): basta per riconoscere lo stesso portale. */
export function domainOf(value) {
  const parsed = splitUrl(value);
  return parsed ? parsed.hostname.toLowerCase().replace(/^www\./, "") : "";
}

/** "Privati, imprese e professionisti" → target canonici della tabella. */
export function targetsFrom(value) {
  const text = normalizeName(value);
  if (!text) return [];
  const found = [];
  if (/(person|privat|cittadin|famigl|student|pensionat|lavorator|genitor|disabil|candidat|tutti)/.test(text)) {
    found.push("persona");
  }
  if (/(impres|aziend|pmi|startup|societ|commerc|cooperativ)/.test(text)) {
    found.push("impresa");
  }
  if (/(professionist|liber)/.test(text)) found.push("professionisti");
  if (/artigian/.test(text)) found.push("artigiani");
  return found;
}

/** Parser CSV tollerante: virgolette, righe vuote e delimitatori misti. */
export function parseCsv(text) {
  const source = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const firstLine = source.split("\n").find((line) => line.trim()) || "";
  const delimiter = DELIMITERS.map((candidate) => ({
    candidate,
    count: firstLine.split(candidate).length - 1,
  })).sort((a, b) => b.count - a.count)[0].candidate;

  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      row.push(cell);
      cell = "";
    } else if (char === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }
  row.push(cell);
  rows.push(row);

  return rows
    .map((cells) => cells.map((value) => value.trim()))
    .filter((cells) => cells.some((value) => value));
}

function cleanDescription(value) {
  return String(value || "")
    // Le esportazioni a volte usano `|` al posto delle virgole negli elenchi.
    .replace(/\s*\|\s*/g, ", ")
    .replace(/\s*,\s*(?:,\s*)+/g, ", ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,;]+|[\s,;]+$/g, "")
    .trim();
}

function pick(cells, index) {
  return index >= 0 && index < cells.length ? String(cells[index] || "").trim() : "";
}

/**
 * Converte il testo CSV in voci fonte pronte per `importSources`.
 * Restituisce solo le righe con un URL valido: le altre vengono contate dal
 * Worker come scartate.
 */
export function parseSourcesCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];

  const header = rows[0].map(normalizeHeader);
  const find = (aliases) => header.findIndex((cell) => aliases.includes(cell));
  const indexes = {
    name: find(NAME_HEADERS),
    url: find(URL_HEADERS),
    area: find(AREA_HEADERS),
    description: find(DESCRIPTION_HEADERS),
    target: find(TARGET_HEADERS),
    note: find(NOTE_HEADERS),
  };
  const hasHeader = indexes.url >= 0 && indexes.name >= 0;
  const mapped = new Set(Object.values(indexes).filter((index) => index >= 0));
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const sources = [];

  for (const cells of dataRows) {
    let name = "";
    let url = "";
    let area = "";
    let description = "";
    let targets = [];
    let note = "";
    const extras = [];

    if (hasHeader) {
      name = cleanDescription(pick(cells, indexes.name));
      url = pick(cells, indexes.url);
      area = cleanDescription(pick(cells, indexes.area));
      description = cleanDescription(pick(cells, indexes.description));
      targets = targetsFrom(pick(cells, indexes.target));
      note = cleanDescription(pick(cells, indexes.note));
      cells.forEach((value, index) => {
        if (mapped.has(index)) return;
        const text = cleanDescription(value);
        // La colonna "N." e simili non sono contenuto.
        if (text && !/^\d+$/.test(text) && !/^n\.?$/i.test(text)) extras.push(text);
      });
    } else {
      const urlIndex = cells.findIndex((value) => /^https?:\/\//i.test(value));
      if (urlIndex < 0) continue;
      const before = cells.slice(0, urlIndex).map((value) => value.trim()).filter(Boolean);
      if (before.length && /^\d+$/.test(before[0])) before.shift();
      name = before.length ? before[before.length - 1] : "";
      area = before.length > 1 ? before[0] : "";
      url = cells[urlIndex];
      // Formato `N.; Area; Ente; URL; Cosa pubblica; Destinatari`.
      const after = cells.slice(urlIndex + 1).map((value) => value.trim()).filter(Boolean);
      description = after.length ? after[0] : "";
      targets = targetsFrom(after.slice(1).join(", "));
      extras.push(...after.slice(2));
    }

    if (!splitUrl(url)) continue;
    if (!name) name = domainOf(url);

    const fullDescription = cleanDescription(
      [description, area ? `Area: ${area}.` : "", extras.join(", ")].filter(Boolean).join(" "),
    );

    sources.push({
      name,
      url,
      description: fullDescription,
      ...(targets.length ? { target: targets } : {}),
      ...(note ? { note } : {}),
    });
  }

  return sources;
}
