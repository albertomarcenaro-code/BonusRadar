/**
 * BonusRadar — Worker del sito + API admin del registro fonti.
 *
 * Il sito è una SPA statica (`dist/`): tutte le richieste che non riguardano
 * `/api/admin/*` finiscono su `env.ASSETS`. Le rotte `/api/admin/*` girano qui,
 * sul server, così la password e la service role key non arrivano mai nel
 * bundle del browser.
 *
 * Variabili d'ambiente del Worker (Sites → Settings → Secrets):
 *   ADMIN_SOURCES_PASSWORD       password della pagina /admin/sources
 *   ADMIN_SESSION_SECRET         (opzionale) chiave HMAC dei cookie di sessione;
 *                                se manca si usa la password stessa
 *   SUPABASE_URL                 https://<ref>.supabase.co (sola origine)
 *   SUPABASE_SERVICE_ROLE_KEY    scrittura su catalog_sources (mai nel client)
 *
 * API (tutte sotto /api/admin, cookie HttpOnly + SameSite=Strict):
 *   POST   /api/admin/login           { password } → set-cookie
 *   POST   /api/admin/logout          elimina la sessione
 *   GET    /api/admin/session         { authenticated: boolean }
 *   GET    /api/admin/stats           bandi totali/attivi + fonti scansionabili
 *   GET    /api/admin/sources         elenco fonti
 *   POST   /api/admin/sources         crea una fonte
 *   PATCH  /api/admin/sources/:slug   modifica una fonte
 *   DELETE /api/admin/sources/:slug   elimina una fonte
 *   POST   /api/admin/check-sources   verifica le fonti selezionate (HEAD/GET) e
 *                                     aggiorna status, last_checked, last_http,
 *                                     last_latency_ms e status_detail e attiva
 *                                     in automatico le fonti ok (slow e down
 *                                     restano disattivate)
 *
 * La sessione è un token firmato (scadenza + HMAC): nessun database di
 * sessioni, nessun segreto in chiaro nel cookie, revoca cambiando la password.
 */

import { domainOf, normalizeName, parseSourcesCsv, urlKey } from "./sources-csv.js";
import {
  CATEGORY_LABEL,
  renderBonusPage,
  renderCategoryPage,
  renderIndexPage,
  renderSitemap,
} from "./bonus-pages.js";

const TABLE = "catalog_sources";
const TABLE_REMOVED = "catalog_sources_removed";
const TABLE_BONUSES = "bonuses";
const COOKIE = "br_admin";
const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 ore
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MAX_BODY_BYTES = 8 * 1024;
// Statistiche anonime: eventi piccoli, nessun cookie, nessun dato personale.
const TABLE_ANALYTICS = "analytics_events";
const TABLE_ANALYTICS_DAILY = "analytics_daily";
const ANALYTICS_MAX_BYTES = 2 * 1024;
const ANALYTICS_EVENTS = new Set([
  "page_view",
  "search",
  "filter",
  "bonus_open",
  "auth_start",
  "profile_saved",
]);
const ANALYTICS_PATHS = new Set(["/", "/auth", "/dashboard", "/profile", "/bonus", "/bandi"]);
const ANALYTICS_AUDIENCES = new Set(["persona", "impresa"]);
const ANALYTICS_DURATIONS = new Set(["0-30s", "30s-2m", "2m-5m", "5m+"]);
const ANALYTICS_RATE_WINDOW_MS = 60 * 1000;
const ANALYTICS_RATE_MAX = 60;
const ANALYTICS_BODY_MAX_CHARS = 2048;
const analyticsHits = new Map();
const MAX_IMPORT_BYTES = 6 * 1024 * 1024;
const MAX_IMPORTED_SOURCES = 200;
const MAX_BULK_SOURCES = 200;
// Verifica delle fonti: ogni fonte costa fino a 3 fetch (HEAD bot, HEAD
// browser, GET di fallback) più una PATCH. A blocchi di 6 restano ~25
// subrequest per richiesta, sotto il limite per invocazione del Worker.
const MAX_CHECK_SOURCES = 6;
const CHECK_TIMEOUT_MS = 8000;
const CHECK_SLOW_MS = 3000;
const BOT_UA =
  "Mozilla/5.0 (compatible; BonusRadarBot/1.0; +https://github.com/albertomarcenaro-code/BonusRadar)";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
// Codici con cui un server dice "HEAD non ti serve": si riprova con GET.
const CHECK_HEAD_FALLBACK = new Set([400, 403, 405, 406, 501]);
const BINARY_TYPE = /^(application\/(pdf|zip|gzip|octet-stream|msword|vnd)|image\/|audio\/|video\/)/;
const MAX_IMPORTED_BONUSES = 2000;
const TARGETS = ["persona", "impresa", "artigiani", "professionisti"];
// Pagine pubbliche dei bandi: generate a richiesta dai dati Supabase, così un
// bando nuovo compare senza aspettare un deploy. La cache evita una query a
// ogni visita. Nessun file statico copre queste rotte: il runtime degli asset
// li servirebbe prima del Worker e l'indice resterebbe fermo all'ultimo deploy.
const BONUSES_TABLE = "bonuses";
const BANDI_CACHE_SECONDS = 300;
const BANDI_ID = /^[a-z0-9-]{6,64}$/i;

const FIELDS = [
  "slug",
  "name",
  "url",
  "list_url",
  "status",
  "last_checked",
  "last_http",
  "last_latency_ms",
  "status_detail",
  "min_evidence",
  "trusted",
  "note",
  "enabled",
  "priority",
  "created_at",
  "updated_at",
].join(",");

const STATUSES = ["ok", "slow", "down", "unknown"];

/** Contatori di login falliti per IP (per isolate: sufficiente contro il brute force). */
const failures = new Map();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const encoder = new TextEncoder();

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function base64url(bytes) {
  let text = "";
  for (const byte of new Uint8Array(bytes)) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Confronto a tempo costante: niente `===` sui segreti. */
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sign(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return base64url(signature);
}

function sessionSecret(env) {
  return env.ADMIN_SESSION_SECRET || env.ADMIN_SOURCES_PASSWORD || "";
}

function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

async function isAuthenticated(request, env) {
  const secret = sessionSecret(env);
  if (!secret) return false;
  const raw = readCookie(request, COOKIE);
  if (!raw) return false;
  const [expires, signature] = raw.split(".");
  if (!expires || !signature) return false;
  const expiresAt = Number(expires);
  if (!Number.isFinite(expiresAt) || expiresAt < Math.floor(Date.now() / 1000)) return false;
  const expected = await sign(secret, expires);
  return safeEqual(signature, expected);
}

function sessionCookie(value, maxAge, requestUrl) {
  // `Secure` solo su https: in sviluppo locale (wrangler dev) il browser
  // scarterebbe il cookie e il login non funzionerebbe.
  const secure = requestUrl && requestUrl.protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${encodeURIComponent(value)}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "local";
}

function isLockedOut(ip) {
  const entry = failures.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    failures.delete(ip);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILURES;
}

function recordFailure(ip) {
  const now = Date.now();
  const entry = failures.get(ip);
  if (!entry || now > entry.resetAt) {
    failures.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailures(ip) {
  failures.delete(ip);
}

/** Origine del progetto Supabase, tollerando un URL incollato con `/rest/v1`. */
function supabaseOrigin(env) {
  const value = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  return value.endsWith("/rest/v1") ? value.slice(0, -"/rest/v1".length) : value;
}

async function supabase(env, path, init = {}, table = TABLE) {
  const origin = supabaseOrigin(env);
  const key = env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!origin || !key) {
    throw new HttpError(
      503,
      "SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY non configurate sul Worker (Sites → Settings → Secrets).",
    );
  }
  // La service_role storica è un JWT (`eyJ…`): va anche in Authorization.
  // Le nuove secret key (`sb_secret_…`) non sono JWT e Supabase le accetta
  // SOLO nell'header `apikey`: mandarle come Bearer fa rispondere 401.
  const headers = {
    apikey: key,
    "Content-Type": "application/json",
    Prefer: "return=representation",
    ...(init.headers || {}),
  };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;

  const response = await fetch(`${origin}/rest/v1/${table}${path}`, {
    ...init,
    headers,
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    const message =
      (data && typeof data === "object" && (data.message || data.error_description)) ||
      (typeof data === "string" ? data : "") ||
      `HTTP ${response.status}`;
    if (response.status === 409) {
      throw new HttpError(409, "Esiste già una fonte con questo slug o questo nome.");
    }
    throw new HttpError(502, `Supabase: ${String(message).slice(0, 300)}`);
  }
  return data;
}

function slugify(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function asUrl(value, field) {
  if (value === undefined || value === null || value === "") return "";
  let parsed;
  try {
    parsed = new URL(String(value).trim());
  } catch {
    throw new HttpError(400, `${field} non è un URL valido.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new HttpError(400, `${field} deve essere http o https.`);
  }
  return parsed.toString();
}

function asBoolean(value, field) {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new HttpError(400, `${field} deve essere true o false.`);
}

function asEvidence(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 10) {
    throw new HttpError(400, "min_evidence deve essere un intero tra 1 e 10.");
  }
  return number;
}

function asStatus(value) {
  if (!STATUSES.includes(value)) {
    throw new HttpError(400, `status deve essere uno tra: ${STATUSES.join(", ")}.`);
  }
  return value;
}

// Postgres rifiuta NUL, controlli C0 e surrogati isolati: una sola stringa
// così fa rispondere 22P05 a PostgREST per l'INTERO corpo, quindi anche un
// import JSON deve ripulire ogni testo prima di scriverlo su `bonuses`.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// Solo i surrogati spaiati: una coppia valida è un carattere (emoji comprese).
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function cleanText(value) {
  return String(value)
    .replace(CONTROL_CHARS, "")
    .replace(LONE_SURROGATE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function asText(value, field, limit = 200) {
  if (value === undefined || value === null) return "";
  const text = cleanText(value);
  if (text.length > limit) throw new HttpError(400, `${field} supera ${limit} caratteri.`);
  return text;
}

/** Campi scrivibili dalla pagina admin (slug e contatori diagnostici esclusi). */
function sourcePayload(body, { creating }) {
  const payload = {};
  if (creating || body.name !== undefined) {
    const name = asText(body.name, "name", 120);
    if (!name) throw new HttpError(400, "name è obbligatorio.");
    payload.name = name;
  }
  const url = body.url !== undefined ? asUrl(body.url, "url") : undefined;
  if (creating && !url) throw new HttpError(400, "url è obbligatoria.");
  if (url !== undefined) payload.url = url;

  if (body.list_url !== undefined) {
    const listUrl = asUrl(body.list_url, "list_url");
    // La pagina che lo scraper scarica davvero: se manca vale `url`.
    payload.list_url = listUrl || payload.url || url || "";
  } else if (creating) {
    payload.list_url = url;
  }
  if (payload.list_url !== undefined && !payload.list_url) {
    throw new HttpError(400, "list_url è obbligatoria.");
  }

  if (body.status !== undefined) payload.status = asStatus(body.status);
  if (body.min_evidence !== undefined) payload.min_evidence = asEvidence(body.min_evidence);
  if (body.trusted !== undefined) payload.trusted = asBoolean(body.trusted, "trusted");
  if (body.enabled !== undefined) payload.enabled = asBoolean(body.enabled, "enabled");
  if (body.note !== undefined) payload.note = asText(body.note, "note", 500);
  if (body.description !== undefined) payload.description = asText(body.description, "description", 500);
  if (body.target !== undefined) {
    const target = listOf(body.target, 4, 20).filter((value) => TARGETS.includes(value));
    if (target.length) payload.target = target;
  }
  if (creating) {
    if (!payload.authority) payload.authority = payload.name;
    payload.base_url = payload.base_url || payload.list_url;
  }
  payload.updated_at = new Date().toISOString();
  return payload;
}

async function adminLogin(request, env, url) {
  const ip = clientIp(request);
  if (isLockedOut(ip)) {
    throw new HttpError(429, "Troppi tentativi: riprova tra qualche minuto.");
  }
  const secret = env.ADMIN_SOURCES_PASSWORD || "";
  if (!secret) {
    throw new HttpError(
      503,
      "ADMIN_SOURCES_PASSWORD non configurata sul Worker (Sites → Settings → Secrets).",
    );
  }
  let body;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(400, "Corpo della richiesta non valido.");
  }
  const password = typeof body?.password === "string" ? body.password : "";
  if (!password || !safeEqual(password, secret)) {
    recordFailure(ip);
    throw new HttpError(401, "Password non corretta.");
  }
  clearFailures(ip);
  const expires = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const token = `${expires}.${await sign(sessionSecret(env), String(expires))}`;
  return jsonResponse(
    { authenticated: true, expires_at: new Date(expires * 1000).toISOString() },
    200,
    { "set-cookie": sessionCookie(token, SESSION_TTL_SECONDS, url) },
  );
}

/** Registra l'eliminazione di una fonte (lo scraper non la reinserisce). */
async function rememberRemoval(env, row) {
  await supabase(
    env,
    "?on_conflict=name",
    {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify([
        { name: row.name, slug: row.slug || "", removed_at: new Date().toISOString() },
      ]),
    },
    TABLE_REMOVED,
  );
}

/**
 * Toglie in blocco i tombstone delle fonti appena inserite: una sola
 * subrequest (a blocchi di 50 nomi) invece di una DELETE per fonte, che con
 * un CSV grande faceva scattare il limite di subrequest del Worker.
 */
async function forgetRemovals(env, names) {
  const unique = [...new Set(names.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 50) {
    const filter = unique
      .slice(i, i + 50)
      .map((name) => `"${String(name).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
      .join(",");
    try {
      await supabase(env, `?name=in.(${filter})`, { method: "DELETE" }, TABLE_REMOVED);
    } catch {
      // Tabella tombstone non creata: le fonti esistono comunque, lo scraper
      // le riconosce per nome.
    }
  }
}

/** Toglie il tombstone quando la fonte viene riaggiunta a mano. */
async function forgetRemoval(env, name) {
  if (!name) return;
  try {
    await supabase(
      env,
      `?name=eq.${encodeURIComponent(name)}`,
      { method: "DELETE" },
      TABLE_REMOVED,
    );
  } catch {
    // Tabella tombstone non ancora creata: la fonte esiste comunque, quindi lo
    // scraper la salta per nome senza problemi.
  }
}

function textOf(value, limit) {
  if (value === undefined || value === null) return "";
  return cleanText(value).slice(0, limit);
}

function listOf(value, limit = 20, itemLimit = 240) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => textOf(item, itemLimit))
    .filter(Boolean)
    .slice(0, limit);
}

/** Riga `bonuses` da una scheda di un file JSON (es. incentivi_import.json). */
function maybeUrl(value) {
  try {
    return asUrl(value, "source_url") || "";
  } catch {
    return "";
  }
}

function bonusRow(item) {
  const title = textOf(item?.title, 300);
  if (!title) return null;
  const row = {
    title,
    authority: textOf(item.authority, 200),
    category: textOf(item.category, 40) || "altro",
    amount: textOf(item.amount, 80),
    deadline: textOf(item.deadline, 40),
    summary: textOf(item.summary, 600),
    requirements: listOf(item.requirements),
    required_documents: listOf(item.required_documents, 20, 160),
    source_url: maybeUrl(item.source_url),
    source_name: textOf(item.source_name, 200),
    eligibility: "unknown",
    is_new: true,
  };
  const target = listOf(item.target, 4, 20).filter((value) => TARGETS.includes(value));
  if (target.length) row.target = target;
  return row;
}

async function importBonuses(env, items) {
  const rows = [];
  let invalid = 0;
  for (const item of items.slice(0, MAX_IMPORTED_BONUSES)) {
    let row = null;
    try {
      row = bonusRow(item);
    } catch {
      row = null;
    }
    if (!row) {
      invalid += 1;
      continue;
    }
    rows.push(row);
  }
  if (rows.length === 0) return { inseriti: 0, duplicati: 0, non_validi: invalid };
  // `ignore-duplicates` = ON CONFLICT DO NOTHING: i bandi già in tabella
  // (stesso titolo normalizzato) vengono saltati, non duplicati.
  const created = await supabase(
    env,
    "",
    {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(rows),
    },
    TABLE_BONUSES,
  );
  const inserted = Array.isArray(created) ? created.length : 0;
  return { inseriti: inserted, duplicati: rows.length - inserted, non_validi: invalid };
}

/** Registro delle fonti già presenti: nome, URL e dominio per la deduplica. */
async function loadSourceRegistry(env) {
  const existing = await supabase(env, "?select=slug,name,url,list_url", {}, TABLE);
  const registry = { byName: new Map(), urls: new Set(), domains: new Set(), slugs: new Set() };
  for (const row of existing || []) {
    registry.byName.set(normalizeName(row.name), row.slug);
    registry.slugs.add(row.slug);
    for (const value of [row.url, row.list_url]) {
      const key = urlKey(value);
      if (key) registry.urls.add(key);
      const domain = domainOf(value);
      if (domain) registry.domains.add(domain);
    }
  }
  return registry;
}

/**
 * Classifica le voci di un upload senza scrivere: la usano sia l'anteprima sia
 * l'import, così le due viste non possono divergere. Stati:
 *   nuova      = verrà inserita
 *   presente   = esiste già una fonte con lo stesso nome (non si tocca nel CSV)
 *   duplicato  = stesso URL/dominio con un altro nome, oppure ripetuta nel file
 *   scartata   = dati non validi (nome, URL, slug)
 */
function planSources(registry, items) {
  const names = new Set(registry.byName.keys());
  const urls = new Set(registry.urls);
  const domains = new Set(registry.domains);
  const entries = [];

  for (const item of items.slice(0, MAX_IMPORTED_SOURCES)) {
    const name = textOf(item?.name, 120);
    if (!name) {
      entries.push({ status: "scartata", name: "(senza nome)", motivo: "nome mancante" });
      continue;
    }
    const key = normalizeName(name);
    if (registry.byName.has(key)) {
      entries.push({ status: "presente", name, key, item });
      continue;
    }
    const itemUrl = urlKey(item?.url);
    const itemDomain = domainOf(item?.url);
    if ((itemUrl && urls.has(itemUrl)) || (itemDomain && domains.has(itemDomain))) {
      entries.push({
        status: "duplicato",
        name,
        key,
        item,
        motivo: "stesso URL o dominio di una fonte già in catalogo",
      });
      continue;
    }
    if (names.has(key)) {
      entries.push({ status: "duplicato", name, key, item, motivo: "ripetuta nel file" });
      continue;
    }
    try {
      sourcePayload({ ...item, name }, { creating: true });
    } catch {
      entries.push({ status: "scartata", name, motivo: "campi non validi" });
      continue;
    }
    const slug = slugify(name);
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
      entries.push({ status: "scartata", name, motivo: "slug non valido" });
      continue;
    }
    names.add(key);
    if (itemUrl) urls.add(itemUrl);
    if (itemDomain) domains.add(itemDomain);
    entries.push({ status: "nuova", name, key, slug, item });
  }

  return entries;
}

/** Anteprima dell'upload: nessuna scrittura su Supabase. */
async function previewSources(env, items) {
  const entries = planSources(await loadSourceRegistry(env), items);
  const preview = { totali: entries.length, nuove: [], presenti: [], duplicati: [], scartate: [] };
  for (const entry of entries) {
    if (entry.status === "nuova") {
      preview.nuove.push({ name: entry.name, url: entry.item?.url || "" });
    } else if (entry.status === "presente") {
      preview.presenti.push(entry.name);
    } else if (entry.status === "duplicato") {
      preview.duplicati.push(entry.name);
    } else {
      preview.scartate.push({ name: entry.name, motivo: entry.motivo || "dati non validi" });
    }
  }
  return preview;
}

/**
 * Import massivo di fonti: deduplica per nome normalizzato, URL esatto
 * (host+path) e dominio (senza www). Un CSV carica solo fonti nuove e lascia
 * intatte quelle già censite (`updateExisting: false`); con `pending` le nuove
 * entrano come "da verificare" (status unknown) e disattivate, così non
 * vengono scansionate prima di un controllo. L'import JSON continua ad
 * aggiornare le fonti con lo stesso nome, come da sempre.
 */
async function importSources(env, items, { updateExisting = true, pending = false } = {}) {
  const registry = await loadSourceRegistry(env);
  const entries = planSources(registry, items);
  const presenti = [];
  const duplicati = [];
  const scartate = [];
  const newRows = [];
  const newNames = [];
  let aggiornate = 0;

  for (const entry of entries) {
    if (entry.status === "scartata") {
      scartate.push({ name: entry.name, motivo: entry.motivo || "dati non validi" });
      continue;
    }
    if (entry.status === "duplicato") {
      duplicati.push(entry.name);
      continue;
    }
    if (entry.status === "presente") {
      if (!updateExisting) {
        presenti.push(entry.name);
        continue;
      }
      try {
        const payload = sourcePayload({ ...entry.item, name: entry.name }, { creating: false });
        delete payload.name;
        const updated = await supabase(
          env,
          `?slug=eq.${encodeURIComponent(registry.byName.get(entry.key))}`,
          { method: "PATCH", body: JSON.stringify(payload) },
        );
        if (Array.isArray(updated) && updated.length) aggiornate += 1;
        else scartate.push({ name: entry.name, motivo: "fonte non trovata" });
        await forgetRemoval(env, entry.name);
      } catch (error) {
        scartate.push({
          name: entry.name,
          motivo: error instanceof Error ? error.message.slice(0, 160) : "errore di scrittura",
        });
      }
      continue;
    }

    try {
      const payload = sourcePayload({ ...entry.item, name: entry.name }, { creating: true });
      let candidate = entry.slug;
      let suffix = 2;
      while (registry.slugs.has(candidate)) candidate = `${entry.slug}-${suffix++}`;
      registry.slugs.add(candidate);
      newRows.push({
        ...payload,
        slug: candidate,
        priority: 900,
        description: payload.description ?? "",
        target: payload.target || ["persona", "impresa"],
        mode: "list",
        status: pending ? "unknown" : payload.status || "ok",
        enabled: pending ? false : payload.enabled ?? true,
        min_evidence: payload.min_evidence ?? 2,
        trusted: pending ? false : payload.trusted ?? false,
        note:
          payload.note ??
          (pending ? "Importata in blocco: da verificare prima dell'attivazione." : ""),
      });
      newNames.push(entry.name);
    } catch (error) {
      scartate.push({
        name: entry.name,
        motivo: error instanceof Error ? error.message.slice(0, 160) : "dati non validi",
      });
    }
  }

  // Le fonti nuove viaggiano in un'unica POST: con una chiamata per fonte un
  // CSV da 50 righe superava il limite di subrequest del Worker.
  let aggiunte = 0;
  if (newRows.length) {
    try {
      await supabase(env, "", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(newRows),
      });
      aggiunte = newRows.length;
    } catch {
      // Una riga rifiutata fa fallire l'intero batch: si riprova a blocchi
      // piccoli, così il resto dell'import non si perde.
      for (let i = 0; i < newRows.length; i += 10) {
        const chunk = newRows.slice(i, i + 10);
        try {
          await supabase(env, "", {
            method: "POST",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify(chunk),
          });
          aggiunte += chunk.length;
        } catch (error) {
          for (const row of chunk) {
            scartate.push({
              name: row.name,
              motivo: error instanceof Error ? error.message.slice(0, 160) : "errore di scrittura",
            });
          }
        }
      }
    }
    await forgetRemovals(env, newNames);
  }

  return {
    aggiunte,
    aggiornate,
    presenti: presenti.length,
    duplicati: duplicati.length,
    non_valide: scartate.length,
    presenti_nomi: presenti.slice(0, 20),
    duplicati_nomi: duplicati.slice(0, 20),
    scartate: scartate.slice(0, 20),
  };
}

/**
 * Import di un file JSON: riconosce `{bonuses: [...]}` (es. il file degli
 * incentivi MIMIT) e `{sources: [...]}` o un elenco di fonti (`name`, `url`).
 */
async function adminImport(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(400, "Corpo della richiesta non valido.");
  }
  // Upload massivo CSV: il file è letto dal Worker, mai interpretato come JSON.
  if (typeof body?.csv === "string" && body.csv.trim()) {
    const sources = parseSourcesCsv(body.csv);
    if (!sources.length) {
      throw new HttpError(
        400,
        "CSV non riconosciuto: serve almeno una riga con un URL valido.",
      );
    }
    if (body.preview === true) return jsonResponse({ preview: await previewSources(env, sources) });
    return jsonResponse({
      sources: await importSources(env, sources, { updateExisting: false, pending: true }),
    });
  }

  let data = body?.json;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      throw new HttpError(400, "Il file non è JSON valido.");
    }
  }
  if (!data || typeof data !== "object") {
    throw new HttpError(400, "Il file non è JSON valido.");
  }

  let sources = null;
  let bonuses = null;
  if (Array.isArray(data)) {
    if (data.some((item) => item && typeof item === "object" && item.title)) bonuses = data;
    else if (data.some((item) => item && typeof item === "object" && item.name)) sources = data;
  } else {
    if (Array.isArray(data.sources)) sources = data.sources;
    if (Array.isArray(data.bonuses)) bonuses = data.bonuses;
  }
  if (!sources && !bonuses) {
    throw new HttpError(
      400,
      "JSON non riconosciuto: serve un elenco di fonti (name, url) o di bandi (title, …).",
    );
  }

  const result = {};
  if (sources) result.sources = await importSources(env, sources);
  if (bonuses) result.bonuses = await importBonuses(env, bonuses);
  return jsonResponse(result);
}

/**
 * Numeri del database per il riepilogo della pagina admin: `catalog_stats()`
 * è la stessa RPC pubblica della landing (service role qui, cookie di sessione
 * lì), quindi il pannello mostra gli stessi valori del sito.
 */
async function adminStats(env) {
  const data = await supabase(env, "", { method: "POST", body: "{}" }, "rpc/catalog_stats");
  const read = (value) => (Number.isInteger(Number(value)) ? Number(value) : null);
  const stats = {
    bonuses: read(data?.bonuses),
    active: read(data?.active),
    sources: read(data?.sources),
  };
  if (stats.bonuses === null || stats.active === null) {
    throw new HttpError(502, "catalog_stats() non ha restituito i contatori (esegui supabase_catalog_stats.sql).");
  }
  return jsonResponse(stats);
}

/**
 * Una richiesta HEAD o GET (pochi byte) verso la fonte: non solleva mai.
 * Stessa strategia di `scripts/check_sources.py`, così il pulsante «Verifica
 * ora» e il workflow giornaliero classificano una fonte allo stesso modo.
 */
async function probeSource(target, method, agent) {
  const started = Date.now();
  try {
    const response = await fetch(target, {
      method,
      redirect: "follow",
      headers: {
        "User-Agent": agent,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "it-IT,it;q=0.9",
        ...(method === "GET" ? { Range: "bytes=0-2047" } : {}),
      },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (method === "GET") {
      // Il corpo non serve (e il Range lo limita): si consuma per liberare la
      // connessione, ignorando eventuali errori di lettura.
      try {
        await response.arrayBuffer();
      } catch {
        // corpo non leggibile: lo status è comunque valido
      }
    }
    return { code: response.status, latency: Date.now() - started, contentType };
  } catch (error) {
    const message = String((error && error.message) || error);
    const detail = /abort|timeout|timed out/i.test(message)
      ? `timeout dopo ${CHECK_TIMEOUT_MS / 1000}s`
      : `errore di rete: ${message}`.slice(0, 120);
    return { error: detail };
  }
}

function checkVerdict(code, latency, detail) {
  const status = code >= 400 ? "down" : latency !== null && latency >= CHECK_SLOW_MS ? "slow" : "ok";
  return { status, http: code || null, latency_ms: latency, detail: cleanText(detail).slice(0, 200) };
}

/** Esito di una fonte: {status, http, latency_ms, detail}. Non solleva mai. */
async function checkTarget(target) {
  const attempts = [];
  for (const [label, agent] of [
    ["HEAD UA bot", BOT_UA],
    ["HEAD UA browser", BROWSER_UA],
  ]) {
    const result = await probeSource(target, "HEAD", agent);
    if (result.error) {
      attempts.push(`${label}: ${result.error}`);
      continue;
    }
    if (result.code < 400) {
      if (BINARY_TYPE.test(result.contentType)) {
        return {
          status: "down",
          http: result.code,
          latency_ms: result.latency,
          detail: `${label}: HTTP ${result.code}, risposta non testuale (${result.contentType})`,
        };
      }
      return checkVerdict(result.code, result.latency, `${label} ${result.code} in ${result.latency} ms`);
    }
    attempts.push(`${label} HTTP ${result.code}`);
    if (!CHECK_HEAD_FALLBACK.has(result.code)) {
      // Errore "vero" (404, 500…): il browser non cambierebbe la risposta.
      return checkVerdict(result.code, result.latency, `${label} HTTP ${result.code}`);
    }
  }

  const result = await probeSource(target, "GET", BROWSER_UA);
  const note = attempts.length ? ` (${attempts.join("; ")})` : "";
  if (result.error) {
    return {
      status: "down",
      http: null,
      latency_ms: null,
      detail: `GET UA browser: ${result.error}${note}`.slice(0, 200),
    };
  }
  if (result.code < 400 && BINARY_TYPE.test(result.contentType)) {
    return {
      status: "down",
      http: result.code,
      latency_ms: result.latency,
      detail: `GET UA browser${note}: HTTP ${result.code}, risposta non testuale (${result.contentType})`,
    };
  }
  return checkVerdict(
    result.code,
    result.latency,
    `GET UA browser ${result.code} in ${result.latency} ms${note}`,
  );
}

/**
 * Verifica di un blocco di fonti selezionate: controlla le URL e scrive
 * l'esito sulle righe di `catalog_sources` (le stesse colonne del workflow
 * giornaliero). Le note manuali non vengono toccate.
 */
async function checkSources(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(400, "Corpo della richiesta non valido.");
  }
  const requested = Array.isArray(body?.slugs) ? body.slugs : [];
  if (!requested.length) throw new HttpError(400, "Nessuna fonte selezionata.");
  if (requested.length > MAX_CHECK_SOURCES) {
    throw new HttpError(
      400,
      `Massimo ${MAX_CHECK_SOURCES} fonti per verifica: la pagina le invia a blocchi.`,
    );
  }
  const slugs = requested
    .map((value) => String(value))
    .filter((value) => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(value));
  if (!slugs.length) throw new HttpError(400, "Nessuno slug valido.");

  const filter = slugs.map((value) => `"${value}"`).join(",");
  const rows = await supabase(env, `?select=slug,name,url,list_url&slug=in.(${filter})`);
  const bySlug = new Map((rows || []).map((row) => [row.slug, row]));
  const checkedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const results = [];
  const failed = [];

  for (const slug of slugs) {
    const row = bySlug.get(slug);
    if (!row) {
      failed.push({ slug, error: "fonte non trovata" });
      continue;
    }
    const target = String(row.list_url || row.url || "").trim();
    const result = target
      ? await checkTarget(target)
      : {
          status: "down",
          http: null,
          latency_ms: null,
          detail: "URL mancante: la fonte non ha né list_url né url",
        };
    try {
      await supabase(env, `?slug=eq.${encodeURIComponent(slug)}`, {
        method: "PATCH",
        body: JSON.stringify({
          status: result.status,
          last_checked: checkedAt,
          last_http: result.http,
          last_latency_ms: result.latency_ms,
          status_detail: result.detail,
          updated_at: checkedAt,
          // Le fonti sane si attivano subito; slow e down restano disattivate.
          enabled: result.status === "ok",
        }),
      });
      results.push({ slug, name: row.name, enabled: result.status === "ok", ...result });
    } catch (error) {
      failed.push({
        slug,
        error: error instanceof Error ? error.message.slice(0, 160) : "errore di scrittura",
      });
    }
  }

  return jsonResponse({ checked_at: checkedAt, results, failed });
}

async function handleSources(request, env, url) {
  const parts = url.pathname.split("/").filter(Boolean); // api, admin, sources, :slug
  const slug = parts[3] ? decodeURIComponent(parts[3]) : "";
  const method = request.method;

  if (slug && !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(slug)) {
    throw new HttpError(400, "Slug non valido.");
  }

  if (method === "GET" && !slug) {
    const rows = await supabase(env, `?select=${encodeURIComponent(FIELDS)}&order=priority.asc,name.asc`);
    return jsonResponse({ sources: rows ?? [] });
  }

  if (method === "POST" && !slug) {
    let body;
    try {
      body = await request.json();
    } catch {
      throw new HttpError(400, "Corpo della richiesta non valido.");
    }
    const payload = sourcePayload(body, { creating: true });
    payload.slug = body.slug ? asText(body.slug, "slug", 64) : slugify(payload.name);
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(payload.slug)) {
      throw new HttpError(400, "Impossibile ricavare uno slug valido dal nome.");
    }
    if (payload.status === undefined) payload.status = "ok";
    if (payload.enabled === undefined) payload.enabled = true;
    if (payload.min_evidence === undefined) payload.min_evidence = 2;
    if (payload.trusted === undefined) payload.trusted = false;
    payload.priority = 900;
    payload.description = "";
    payload.target = ["persona", "impresa"];
    payload.mode = "list";
    const created = await supabase(env, "", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    // Riaggiunta esplicita: il tombstone non deve più bloccare lo scraper.
    await forgetRemoval(env, payload.name);
    return jsonResponse({ source: Array.isArray(created) ? created[0] : null }, 201);
  }

  // Attivazione/disattivazione in blocco: una sola PATCH per tutti gli slug,
  // così selezionare decine di fonti non consuma una subrequest per riga.
  if (method === "PATCH" && !slug) {
    let body;
    try {
      body = await request.json();
    } catch {
      throw new HttpError(400, "Corpo della richiesta non valido.");
    }
    if (typeof body?.enabled !== "boolean") {
      throw new HttpError(400, "enabled deve essere true o false.");
    }
    const requested = Array.isArray(body?.slugs) ? body.slugs : [];
    if (!requested.length) throw new HttpError(400, "Nessuna fonte selezionata.");
    if (requested.length > MAX_BULK_SOURCES) {
      throw new HttpError(400, `Massimo ${MAX_BULK_SOURCES} fonti per volta.`);
    }
    const slugs = requested
      .map((value) => String(value))
      .filter((value) => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(value));
    if (!slugs.length) throw new HttpError(400, "Nessuno slug valido.");
    const filter = slugs.map((value) => `"${value}"`).join(",");
    const updated = await supabase(env, `?slug=in.(${filter})`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: body.enabled, updated_at: new Date().toISOString() }),
    });
    return jsonResponse({
      updated: Array.isArray(updated) ? updated.length : slugs.length,
      enabled: body.enabled,
    });
  }

  if (method === "PATCH" && slug) {
    let body;
    try {
      body = await request.json();
    } catch {
      throw new HttpError(400, "Corpo della richiesta non valido.");
    }
    const payload = sourcePayload(body, { creating: false });
    if (Object.keys(payload).length <= 1) {
      throw new HttpError(400, "Nessun campo da aggiornare.");
    }
    const updated = await supabase(env, `?slug=eq.${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    if (!Array.isArray(updated) || updated.length === 0) {
      throw new HttpError(404, "Fonte non trovata.");
    }
    return jsonResponse({ source: updated[0] });
  }

  if (method === "DELETE" && slug) {
    // Prima il tombstone, poi la riga: se il tombstone non si scrive la fonte
    // resta (e non verrebbe comunque reinserita alla prossima run).
    const found = await supabase(env, `?slug=eq.${encodeURIComponent(slug)}&select=slug,name`);
    const row = Array.isArray(found) ? found[0] : null;
    if (!row) {
      throw new HttpError(404, "Fonte non trovata.");
    }
    try {
      await rememberRemoval(env, row);
    } catch (error) {
      throw new HttpError(
        503,
        `Eliminazione non registrata: esegui supabase_migration_sources_registry.sql. ${
          error instanceof Error ? error.message : ""
        }`.trim(),
      );
    }
    const deleted = await supabase(env, `?slug=eq.${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
    if (!Array.isArray(deleted) || deleted.length === 0) {
      throw new HttpError(404, "Fonte non trovata.");
    }
    return jsonResponse({ deleted: slug, removed: row.name });
  }

  throw new HttpError(405, "Metodo non supportato.");
}

/** Sale per l'hash di sessione: non deve finire nel bundle del browser. */
function statsSalt(env) {
  return env.STATS_SALT || env.ADMIN_SESSION_SECRET || env.ADMIN_SOURCES_PASSWORD || "bonusradar";
}

/** Hash giornaliero: unisce gli eventi della sessione, non segue la persona. */
async function sessionHash(env, sessionId, day) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(statsSalt(env)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${day}|${sessionId}`));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function utcDay(offsetDays = 0) {
  const date = new Date(Date.now() - offsetDays * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

/** Limite di frequenza per IP in memoria: l'IP non viene salvato. */
function analyticsRateOk(request) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const now = Date.now();
  const entry = analyticsHits.get(ip);
  if (!entry || entry.reset < now) {
    if (analyticsHits.size > 5000) analyticsHits.clear();
    analyticsHits.set(ip, { count: 1, reset: now + ANALYTICS_RATE_WINDOW_MS });
    return true;
  }
  entry.count += 1;
  return entry.count <= ANALYTICS_RATE_MAX;
}

/** POST /api/stats/collect — evento anonimo dal browser. */
async function collectAnalytics(request, env, url) {
  if (request.method !== "POST") throw new HttpError(405, "Metodo non supportato.");
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) throw new HttpError(403, "Origine non autorizzata.");
  if (!analyticsRateOk(request)) throw new HttpError(429, "Troppi eventi: riprova tra poco.");

  // Si legge il testo con un tetto: il solo content-length si può omettere.
  const text = await request.text();
  if (text.length > ANALYTICS_BODY_MAX_CHARS) throw new HttpError(413, "Corpo troppo grande.");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Corpo della richiesta non valido.");
  }

  const sessionId = typeof body?.session === "string" ? body.session : "";
  if (!/^[a-z0-9-]{8,64}$/i.test(sessionId)) throw new HttpError(400, "Sessione non valida.");
  const event = typeof body?.event === "string" ? body.event : "";
  if (!ANALYTICS_EVENTS.has(event)) throw new HttpError(400, "Evento non valido.");

  const path = ANALYTICS_PATHS.has(body?.path) ? body.path : null;
  const category =
    typeof body?.category === "string" && /^[a-z0-9_-]{1,40}$/i.test(body.category)
      ? body.category.toLowerCase()
      : null;
  const audience = ANALYTICS_AUDIENCES.has(body?.audience) ? body.audience : null;
  const duration = ANALYTICS_DURATIONS.has(body?.duration) ? body.duration : null;
  const country = /^[A-Z]{2}$/.test(request.cf?.country || "") ? request.cf.country : null;
  const day = utcDay();

  const row = {
    day,
    session_hash: await sessionHash(env, sessionId, day),
    event,
    path,
    category,
    audience,
    country,
    duration_bucket: duration,
  };

  await supabase(
    env,
    "",
    {
      method: "POST",
      body: JSON.stringify(row),
      headers: { Prefer: "return=minimal" },
    },
    TABLE_ANALYTICS,
  );
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * POST /api/stats/rollup — chiamata dal workflow giornaliero.
 * Token segreto nel header Authorization: nessun cookie, nessuna password.
 */
async function cronAnalyticsRollup(request, env) {
  if (request.method !== "POST") throw new HttpError(405, "Metodo non supportato.");
  const expected = env.STATS_CRON_TOKEN || "";
  if (!expected) throw new HttpError(503, "STATS_CRON_TOKEN non configurato sul Worker.");
  const header = request.headers.get("authorization") || "";
  const token = header.replace(/^Bearer\s+/i, "");
  if (!safeEqual(token, expected)) throw new HttpError(401, "Token non valido.");
  await runAnalyticsRollup(env);
  return jsonResponse({ ok: true, days: [utcDay(0), utcDay(1)] });
}

/** Esegue il rollup per oggi e per ieri (idempotente). */
async function runAnalyticsRollup(env) {
  for (const offset of [0, 1]) {
    await supabase(
      env,
      "",
      {
        method: "POST",
        body: JSON.stringify({ p_day: utcDay(offset) }),
        headers: { Prefer: "return=minimal" },
      },
      "rpc/analytics_rollup",
    );
  }
}

/** GET /api/admin/analytics?days=30 — solo aggregati, mai eventi grezzi. */
async function adminAnalytics(env, url) {
  const requested = Number(url.searchParams.get("days") || 30);
  const days = Number.isFinite(requested) ? Math.min(400, Math.max(1, Math.round(requested))) : 30;
  try {
    await runAnalyticsRollup(env);
  } catch (error) {
    throw new HttpError(
      503,
      `Rollup non disponibile: esegui supabase_analytics.sql su Supabase. ${
        error instanceof Error ? error.message : ""
      }`.trim(),
    );
  }
  const from = utcDay(days - 1);
  const rows = await supabase(
    env,
    `?select=*&day=gte.${from}&order=day.asc`,
    {},
    TABLE_ANALYTICS_DAILY,
  );
  return jsonResponse({ days, from, rows: Array.isArray(rows) ? rows : [] });
}

async function handleAdmin(request, env, url) {
  const method = request.method;
  const path = url.pathname.replace(/\/+$/, "");
  const mutation = method !== "GET" && method !== "HEAD";

  // CSRF: le scritture devono arrivare dalla stessa origine del sito.
  const origin = request.headers.get("origin");
  if (mutation && origin && origin !== url.origin) {
    return jsonResponse({ error: "Origine non autorizzata." }, 403);
  }

  try {
    if (path === "/api/admin/login" && method === "POST") {
      return await adminLogin(request, env, url);
    }
    if (path === "/api/admin/logout" && method === "POST") {
      return jsonResponse({ authenticated: false }, 200, {
        "set-cookie": sessionCookie("", 0, url),
      });
    }
    if (path === "/api/admin/session" && method === "GET") {
      return jsonResponse({ authenticated: await isAuthenticated(request, env) });
    }
    if (path === "/api/admin/import" && method === "POST") {
      if (!(await isAuthenticated(request, env))) {
        return jsonResponse({ error: "Sessione scaduta: accedi di nuovo." }, 401);
      }
      return await adminImport(request, env);
    }
    if (path === "/api/admin/stats" && method === "GET") {
      if (!(await isAuthenticated(request, env))) {
        return jsonResponse({ error: "Sessione scaduta: accedi di nuovo." }, 401);
      }
      return await adminStats(env);
    }
    if (path === "/api/admin/analytics" && method === "GET") {
      if (!(await isAuthenticated(request, env))) {
        return jsonResponse({ error: "Sessione scaduta: accedi di nuovo." }, 401);
      }
      return await adminAnalytics(env, url);
    }
    if (path === "/api/admin/analytics/rollup" && method === "POST") {
      if (!(await isAuthenticated(request, env))) {
        return jsonResponse({ error: "Sessione scaduta: accedi di nuovo." }, 401);
      }
      await runAnalyticsRollup(env);
      return jsonResponse({ ok: true });
    }
    if (path === "/api/admin/check-sources" && method === "POST") {
      if (!(await isAuthenticated(request, env))) {
        return jsonResponse({ error: "Sessione scaduta: accedi di nuovo." }, 401);
      }
      return await checkSources(request, env);
    }
    if (path === "/api/admin/sources" || path.startsWith("/api/admin/sources/")) {
      if (!(await isAuthenticated(request, env))) {
        return jsonResponse({ error: "Sessione scaduta: accedi di nuovo." }, 401);
      }
      return await handleSources(request, env, url);
    }
    return jsonResponse({ error: "Rotta non trovata." }, 404);
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonResponse({ error: error.message }, error.status);
    }
    if (error instanceof Error && /too many subrequests/i.test(error.message)) {
      return jsonResponse(
        {
          error:
            "Troppe chiamate a Supabase in una sola richiesta (limite del Worker): riduci il file o importalo in più parti.",
        },
        503,
      );
    }
    return jsonResponse({ error: "Errore interno del Worker." }, 500);
  }
}

/**
 * Righe attive del catalogo: la stessa regola e la stessa paginazione del sito
 * (`listBonuses`). PostgREST tronca ogni risposta a 1000 righe: senza il ciclo
 * i bandi oltre il migliaio resterebbero fuori da indice e sitemap.
 */
async function activeBonuses(env) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const page = await supabase(
      env,
      `?select=*&order=created_at.asc,id.asc&limit=${PAGE}&offset=${from}`,
      {},
      BONUSES_TABLE,
    );
    if (!Array.isArray(page)) break;
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows.filter((row) => row && row.is_active !== false && row.id && row.title);
}

/** Pagina minima per un indirizzo non valido o un bando sparito. */
function emptyMessage(title, message, status) {
  const html = `<!doctype html><html lang="it"><head><meta charset="utf-8"><title>${title} | BonusRadar</title><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="background:#04070f;color:#e9f0fa;font:16px/1.6 system-ui,sans-serif;padding:48px 20px;max-width:640px;margin:0 auto"><h1>${title}</h1><p>${message}</p><p><a style="color:#4c86e8" href="/bandi/">Tutti i bandi</a></p></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
    },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": `public, max-age=${BANDI_CACHE_SECONDS}`,
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Cache in memoria, per isolate: una query per URL ogni 5 minuti, non una per
 * visita. `caches.default` non è disponibile su Sites ("This Worker is not
 * permitted to access the default cache"), quindi niente Cache API.
 */
const BANDI_CACHE = new Map();
const BANDI_CACHE_MAX = 200;

async function cached(request, ctx, build) {
  const now = Date.now();
  const hit = BANDI_CACHE.get(request.url);
  if (hit && hit.expires > now) return hit.response.clone();

  const response = await build();
  if (response.ok) {
    BANDI_CACHE.set(request.url, {
      expires: now + BANDI_CACHE_SECONDS * 1000,
      response: response.clone(),
    });
    for (const [key, entry] of BANDI_CACHE) {
      if (BANDI_CACHE.size <= BANDI_CACHE_MAX) break;
      if (entry.expires <= now || BANDI_CACHE.size > BANDI_CACHE_MAX) BANDI_CACHE.delete(key);
    }
  }
  return response;
}

/** `Date` più recente fra le righe, per `lastmod` della sitemap. */
function newestDate(bonuses) {
  return (
    bonuses
      .map((bonus) => String(bonus.created_at ?? bonus.discovered_at ?? ""))
      .filter(Boolean)
      .sort()
      .pop() ?? new Date().toISOString()
  );
}

/** `/bandi/…`: bando singolo, categoria o indice, con i dati appena letti. */
async function serveBandi(request, env, url, ctx) {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const categoryMatch = path.match(/^\/bandi\/categoria\/([a-z0-9-]+)$/i);
  const bonusMatch = path.match(/^\/bandi\/([a-z0-9-]{6,64})$/i);

  return cached(request, ctx, async () => {
      if (path === "/bandi") {
        const bonuses = await activeBonuses(env);
        if (bonuses.length === 0) throw new Error("catalogo vuoto");
        return htmlResponse(renderIndexPage(bonuses, newestDate(bonuses)).html);
      }
      if (categoryMatch) {
        const category = categoryMatch[1].toLowerCase();
        if (!CATEGORY_LABEL[category]) {
          return emptyMessage("Categoria non trovata", "Questa categoria non esiste.", 404);
        }
        const bonuses = await activeBonuses(env);
        const items = bonuses.filter((bonus) => (CATEGORY_LABEL[bonus.category] ? bonus.category : "altro") === category);
        return htmlResponse(renderCategoryPage(category, items).html);
      }
      if (bonusMatch) {
        const id = bonusMatch[1];
        if (!BANDI_ID.test(id)) {
          return emptyMessage("Bando non trovato", "Questo indirizzo non è valido.", 404);
        }
        const rows = await supabase(
          env,
          `?select=*&id=eq.${encodeURIComponent(id)}&limit=1`,
          {},
          BONUSES_TABLE,
        );
        const bonus = Array.isArray(rows) ? rows.find((row) => row && row.title) : null;
        if (!bonus || bonus.is_active === false) {
          return emptyMessage("Bando non trovato", "Questo bando non è più nel catalogo.", 404);
        }
        return htmlResponse(renderBonusPage(bonus).html);
      }
      return emptyMessage("Pagina non trovata", "Questo indirizzo non esiste.", 404);
  }).catch(() => {
    // Supabase non configurato o non raggiungibile: meglio un errore chiaro
    // che la pagina dell'app al posto del bando (o un 404 falso).
    return emptyMessage(
      "Catalogo non disponibile",
      "I bandi non sono raggiungibili in questo momento. Riprova tra poco.",
      503,
    );
  });
}

/** `/sitemap.xml` aggiornata: i bandi nuovi entrano subito, senza deploy. */
async function serveSitemap(request, env, ctx) {
  return cached(request, ctx, async () => {
    const bonuses = await activeBonuses(env);
    if (bonuses.length === 0) throw new Error("catalogo vuoto");
    return new Response(renderSitemap(bonuses, newestDate(bonuses)), {
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "cache-control": `public, max-age=${BANDI_CACHE_SECONDS}`,
      },
    });
  }).catch(() =>
    emptyMessage("Catalogo non disponibile", "La sitemap non è raggiungibile in questo momento.", 503),
  );
}

export default {
  async fetch(request, env, ctx) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Richiesta non valida", { status: 400 });
    }
    // Il corpo delle scritture admin è piccolo: si rifiuta tutto ciò che esagera.
    const length = Number(request.headers.get("content-length") || 0);
    const limit = url.pathname === "/api/admin/import" ? MAX_IMPORT_BYTES : MAX_BODY_BYTES;
    if (url.pathname.startsWith("/api/admin/") && length > limit) {
      return jsonResponse({ error: "Corpo della richiesta troppo grande." }, 413);
    }
    if (url.pathname === "/api/admin" || url.pathname.startsWith("/api/admin/")) {
      return handleAdmin(request, env, url);
    }
    if (url.pathname === "/api/stats/rollup") {
      try {
        return await cronAnalyticsRollup(request, env);
      } catch (error) {
        if (error instanceof HttpError) {
          return jsonResponse({ error: error.message }, error.status);
        }
        return jsonResponse(
          {
            error: `Rollup non riuscito: esegui supabase_analytics.sql su Supabase. ${
              error instanceof Error ? error.message : ""
            }`.trim(),
          },
          503,
        );
      }
    }
    if (url.pathname === "/api/stats/collect") {
      if (length > ANALYTICS_MAX_BYTES) {
        return jsonResponse({ error: "Corpo della richiesta troppo grande." }, 413);
      }
      try {
        return await collectAnalytics(request, env, url);
      } catch (error) {
        if (error instanceof HttpError) {
          return jsonResponse({ error: error.message }, error.status);
        }
        // La raccolta non deve mai rompere la pagina: errore silenzioso.
        return jsonResponse({ error: "Raccolta non disponibile." }, 503);
      }
    }
    if (request.method === "GET" || request.method === "HEAD") {
      if (url.pathname === "/sitemap.xml") return serveSitemap(request, env, ctx);
      if (url.pathname === "/bandi" || url.pathname.startsWith("/bandi/")) {
        return serveBandi(request, env, url, ctx);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
