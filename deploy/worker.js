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
 *
 * La sessione è un token firmato (scadenza + HMAC): nessun database di
 * sessioni, nessun segreto in chiaro nel cookie, revoca cambiando la password.
 */

const TABLE = "catalog_sources";
const TABLE_REMOVED = "catalog_sources_removed";
const TABLE_BONUSES = "bonuses";
const COOKIE = "br_admin";
const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 ore
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_IMPORT_BYTES = 6 * 1024 * 1024;
const MAX_IMPORTED_SOURCES = 200;
const MAX_IMPORTED_BONUSES = 2000;
const TARGETS = ["persona", "impresa", "artigiani", "professionisti"];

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

async function importSources(env, items) {
  const existing = await supabase(env, "?select=slug,name", {}, TABLE);
  const byName = new Map((existing || []).map((row) => [row.name, row.slug]));
  const slugs = new Set((existing || []).map((row) => row.slug));
  let aggiunte = 0;
  let aggiornate = 0;
  let nonValide = 0;

  for (const item of items.slice(0, MAX_IMPORTED_SOURCES)) {
    const name = textOf(item?.name, 120);
    const isNew = !byName.has(name);
    let payload;
    try {
      payload = sourcePayload({ ...item, name }, { creating: isNew });
    } catch {
      nonValide += 1;
      continue;
    }
    try {
      if (isNew) {
        const baseSlug = slugify(name);
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(baseSlug)) {
          nonValide += 1;
          continue;
        }
        let candidate = baseSlug;
        let suffix = 2;
        while (slugs.has(candidate)) candidate = `${baseSlug}-${suffix++}`;
        await supabase(env, "", {
          method: "POST",
          body: JSON.stringify({
            ...payload,
            slug: candidate,
            priority: 900,
            description: "",
            target: payload.target || ["persona", "impresa"],
            mode: "list",
            status: payload.status || "ok",
            enabled: payload.enabled ?? true,
            min_evidence: payload.min_evidence ?? 2,
            trusted: payload.trusted ?? false,
          }),
        });
        slugs.add(candidate);
        aggiunte += 1;
      } else {
        delete payload.name;
        const updated = await supabase(env, `?slug=eq.${encodeURIComponent(byName.get(name))}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        if (Array.isArray(updated) && updated.length) aggiornate += 1;
        else nonValide += 1;
      }
      await forgetRemoval(env, name);
    } catch {
      nonValide += 1;
    }
  }
  return { aggiunte, aggiornate, non_valide: nonValide };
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
    return jsonResponse({ error: "Errore interno del Worker." }, 500);
  }
}

export default {
  async fetch(request, env) {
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
    return env.ASSETS.fetch(request);
  },
};
