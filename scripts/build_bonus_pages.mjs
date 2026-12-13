/**
 * Pagine pubbliche e statiche per i bandi, per categoria e indice.
 *
 * Il catalogo non è nel sorgente: lo legge il client da Supabase (tabella
 * `bonuses`) e solo in demo dal file `public/data/bonuses.json`. Google non
 * vede le schede, quindi questo script genera, durante il build di deploy, una
 * pagina HTML per ogni bando con titolo, descrizione e dati strutturati, più
 * una pagina per categoria, un indice e la sitemap.
 *
 * La fonte è la stessa del sito: Supabase quando è configurato (stesse
 * variabili VITE_*), il JSON solo quando il sito sarebbe in demo. Il build
 * fallisce se il catalogo è vuoto o molto più piccolo del solito.
 *
 *   node scripts/build_bonus_pages.mjs [cartella-dist]
 *
 * L'output va in `app/frontend/dist/bandi/` (e `sitemap.xml`, `robots.txt`),
 * quindi fuori dal repository.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const CATALOG = join(ROOT, "app/frontend/public/data/bonuses.json");
/** Soglia assoluta: sotto questo numero il catalogo è rotto. */
const MIN_BONUSES = 50;
/** Soglia relativa: meno della metà del JSON di riferimento è un crollo. */
const MIN_SHARE = 0.5;
const OUT = resolve(ROOT, process.argv[2] ?? "app/frontend/dist");
const ORIGIN = "https://bonusradar.freebuff.page";

/** Etichette delle categorie: le stesse di `src/lib/format.ts`. */
const CATEGORY_LABEL = {
  casa: "Casa & Edilizia",
  famiglia: "Famiglia & Figli",
  impresa: "Imprese & Startup",
  lavoro: "Lavoro & Occupazione",
  mobilita: "Mobilità",
  studio: "Studio & Cultura",
  salute: "Salute",
  energia: "Energia",
  altro: "Altro",
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Testo per meta description: una riga, massimo ~155 caratteri. */
function description(value, fallback) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const base = text || fallback;
  return base.length > 155 ? `${base.slice(0, 152).trimEnd()}…` : base;
}

/**
 * Slug dell'URL: solo l'id del bando, che non dipende dal titolo.
 * Un titolo aggiornato dallo scraper non cambia l'indirizzo della pagina.
 */
function slugFor(bonus) {
  return String(bonus.id ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "");
}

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

/** Data ISO (`2027-03-31`) dalla scadenza testuale, per `endDate`. */
function isoDate(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const iso = raw.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) return `${iso[1]}-${String(iso[2]).padStart(2, "0")}-${String(iso[3]).padStart(2, "0")}`;
  const numeric = raw.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/);
  if (numeric) {
    const year = Number(numeric[3]) < 100 ? 2000 + Number(numeric[3]) : Number(numeric[3]);
    return `${year}-${String(numeric[2]).padStart(2, "0")}-${String(numeric[1]).padStart(2, "0")}`;
  }
  const textual = raw.toLowerCase().match(/\b(\d{1,2})\s+([a-zà-ù]+)\s+(\d{4})\b/);
  if (textual) {
    const month = MESI.findIndex((name) => name.startsWith(textual[2].slice(0, 4)));
    if (month >= 0) {
      return `${textual[3]}-${String(month + 1).padStart(2, "0")}-${String(textual[1]).padStart(2, "0")}`;
    }
  }
  return null;
}

function categorySlug(bonus) {
  return CATEGORY_LABEL[bonus.category] ? bonus.category : "altro";
}

/** Pagina HTML completa: nessun JavaScript, così è indicizzabile e leggera. */
function page({ title, description: desc, canonical, body, extraHead = "" }) {
  return `<!doctype html>
<html lang="it">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="theme-color" content="#04060d" />
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(desc)}" />
<link rel="canonical" href="${escapeHtml(canonical)}" />
<meta property="og:type" content="article" />
<meta property="og:title" content="${escapeHtml(title)}" />
<meta property="og:description" content="${escapeHtml(desc)}" />
<meta property="og:url" content="${escapeHtml(canonical)}" />
<meta property="og:image" content="${ORIGIN}/icon-512.png" />
<meta name="twitter:card" content="summary" />
<link rel="icon" href="/favicon-32x32.png" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
${extraHead}
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#04060d;color:#e8eefc;font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:#22d3ee}
header,main,footer{max-width:820px;margin:0 auto;padding:0 20px}
header{padding-top:28px;padding-bottom:8px}
nav a{margin-right:16px;text-decoration:none;font-size:14px}
h1{font-size:clamp(1.6rem,4vw,2.4rem);line-height:1.15;margin:20px 0 8px}
h2{font-size:1.15rem;margin:28px 0 8px}
p{margin:8px 0}
.meta{color:#9fb0c9;font-size:14px}
.badge{display:inline-block;border:1px solid #22d3ee55;background:#22d3ee14;color:#22d3ee;border-radius:999px;padding:2px 10px;font-size:13px;margin:4px 8px 4px 0}
ul{padding-left:20px}
li{margin:6px 0}
.card{background:#ffffff08;border:1px solid #ffffff1a;border-radius:14px;padding:16px 18px;margin:12px 0}
.cta{display:inline-block;background:#22d3ee;color:#04060d;font-weight:700;text-decoration:none;border-radius:10px;padding:10px 16px;margin:16px 0}
footer{border-top:1px solid #ffffff14;margin-top:40px;padding:16px 20px 32px;color:#9fb0c9;font-size:13px}
</style>
</head>
<body>
<header><nav><a href="/">BonusRadar</a><a href="/bandi/">Tutti i bandi</a><a href="/bonus">Catalogo</a></nav></header>
<main>
${body}
</main>
<footer>BonusRadar raccoglie bandi e bonus da fonti istituzionali. Verifica sempre i requisiti e le scadenze sul sito dell'ente.</footer>
</body>
</html>
`;
}

function bonusBody(bonus, canonical) {
  const category = categorySlug(bonus);
  const requirements = (bonus.requirements ?? []).slice(0, 12);
  const documents = (bonus.required_documents ?? []).slice(0, 12);
  return `<p class="meta"><a href="/bandi/categoria/${category}/">${escapeHtml(CATEGORY_LABEL[category])}</a> · ${escapeHtml(bonus.authority ?? "")}</p>
<h1>${escapeHtml(bonus.title)}</h1>
<p><span class="badge">Scadenza: ${escapeHtml(bonus.deadline || "da verificare")}</span>${
    bonus.amount ? `<span class="badge">Importo: ${escapeHtml(bonus.amount)}</span>` : ""
  }</p>
<p>${escapeHtml(bonus.summary ?? "")}</p>
<a class="cta" href="/bonus?bonus=${encodeURIComponent(bonus.id)}">Controlla se fa per te</a>
${requirements.length ? `<h2>Requisiti principali</h2><ul>${requirements.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>` : ""}
${documents.length ? `<h2>Documenti richiesti</h2><ul>${documents.map((d) => `<li>${escapeHtml(d)}</li>`).join("")}</ul>` : ""}
<div class="card">
<p class="meta">Fonte: ${escapeHtml(bonus.source_name || bonus.authority || "ente")}</p>
${bonus.source_url ? `<p><a href="${escapeHtml(bonus.source_url)}" rel="nofollow noopener">Pagina ufficiale del bando</a></p>` : ""}
<p class="meta">Pagina pubblica: ${escapeHtml(canonical)}</p>
</div>`;
}

function bonusJsonLd(bonus, canonical) {
  const data = {
    "@context": "https://schema.org",
    "@type": "MonetaryGrant",
    name: bonus.title,
    description: bonus.summary || bonus.title,
    url: canonical,
    ...(isoDate(bonus.deadline) ? { endDate: isoDate(bonus.deadline) } : {}),
    funder: { "@type": "Organization", name: bonus.authority || "Ente pubblico" },
    ...(bonus.source_url ? { sameAs: bonus.source_url } : {}),
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`;
}

function categoryPage(category, bonuses) {
  const canonical = `${ORIGIN}/bandi/categoria/${category}/`;
  const label = CATEGORY_LABEL[category];
  const list = bonuses
    .map(
      (bonus) =>
        `<li class="card"><a href="/bandi/${encodeURIComponent(slugFor(bonus))}/">${escapeHtml(bonus.title)}</a><div class="meta">${escapeHtml(
          bonus.authority,
        )} · scadenza ${escapeHtml(bonus.deadline || "da verificare")}</div></li>`,
    )
    .join("");
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: `${label} — bandi e bonus`,
    numberOfItems: bonuses.length,
    itemListElement: bonuses.map((bonus) => ({
      "@type": "ListItem",
      name: bonus.title,
      url: `${ORIGIN}/bandi/${slugFor(bonus)}/`,
    })),
  };
  return page({
    title: `Bandi e bonus: ${label} (${bonuses.length}) | BonusRadar`,
    description: `Bandi e bonus per ${label.toLowerCase()}: scadenze, importi e requisiti aggiornati da fonti istituzionali.`,
    canonical,
    extraHead: `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>`,
    body: `<p class="meta"><a href="/bandi/">Tutte le categorie</a></p>
<h1>${escapeHtml(label)}</h1>
<p>${bonuses.length} bandi con data, importo e requisiti dichiarati dalla fonte.</p>
<ul>${list}</ul>`,
  });
}

/** Origine del progetto Supabase, tollerando un URL incollato con `/rest/v1`. */
function supabaseOrigin() {
  const raw = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").trim();
  return raw.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
}

function supabaseKey() {
  return (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || "").trim();
}

/** Il sito usa Supabase quando URL e chiave sono nel bundle: stessa regola qui. */
function usesSupabase() {
  return Boolean(supabaseOrigin() && supabaseKey());
}

async function readJsonBonuses() {
  try {
    const catalog = JSON.parse(await readFile(CATALOG, "utf8"));
    return {
      bonuses: (catalog.bonuses ?? []).filter((bonus) => bonus && bonus.id && bonus.title),
      generatedAt: catalog.generated_at,
    };
  } catch {
    return { bonuses: [], generatedAt: null };
  }
}

/** Righe della tabella `bonuses`, come le legge il sito (stessa paginazione). */
async function fetchSupabaseBonuses() {
  const origin = supabaseOrigin();
  const key = supabaseKey();
  const headers = { apikey: key, Accept: "application/json" };
  // La service_role storica è un JWT: va anche in Authorization.
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;

  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const res = await fetch(
      `${origin}/rest/v1/bonuses?select=*&order=created_at.asc,id.asc&limit=${PAGE}&offset=${from}`,
      { headers },
    );
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Supabase bonuses: HTTP ${res.status} — ${text.slice(0, 200)}`);
    }
    const page = JSON.parse(text);
    if (!Array.isArray(page)) throw new Error("Supabase bonuses: risposta non valida");
    rows.push(...page);
    if (page.length < PAGE) break;
  }

  // Stessa regola del sito: lo storico (`is_active = false`) resta fuori.
  const active = rows.filter((row) => row && row.is_active !== false && row.id && row.title);
  const newest = active
    .map((row) => String(row.created_at ?? ""))
    .filter(Boolean)
    .sort()
    .pop();
  return { bonuses: active.map((row) => ({ ...row, discovered_at: row.created_at ?? row.discovered_at })), generatedAt: newest };
}

/** Ferma il build se il catalogo è vuoto o è crollato rispetto al solito. */
function assertCatalog(bonuses, referenceCount, source) {
  if (bonuses.length === 0) {
    throw new Error(`Catalogo vuoto da ${source}: build fermato, niente pagine senza bandi.`);
  }
  if (bonuses.length < MIN_BONUSES) {
    throw new Error(
      `Catalogo troppo piccolo da ${source}: ${bonuses.length} bandi (minimo ${MIN_BONUSES}). Build fermato.`,
    );
  }
  if (referenceCount > 0 && bonuses.length < referenceCount * MIN_SHARE) {
    throw new Error(
      `Catalogo molto più piccolo da ${source}: ${bonuses.length} bandi contro ${referenceCount} attesi. Build fermato.`,
    );
  }
}

async function main() {
  const reference = await readJsonBonuses();
  const source = usesSupabase() ? "Supabase (tabella bonuses)" : "public/data/bonuses.json (demo)";
  const catalog = usesSupabase()
    ? await fetchSupabaseBonuses()
    : { bonuses: reference.bonuses, generatedAt: reference.generatedAt };
  const bonuses = catalog.bonuses;
  assertCatalog(bonuses, reference.bonuses.length, source);
  const generatedAt = catalog.generatedAt || new Date().toISOString();

  await rm(join(OUT, "bandi"), { recursive: true, force: true });
  const urls = [`${ORIGIN}/`, `${ORIGIN}/bonus`, `${ORIGIN}/bandi/`];

  for (const bonus of bonuses) {
    const slug = slugFor(bonus);
    const canonical = `${ORIGIN}/bandi/${slug}/`;
    const dir = join(OUT, "bandi", slug);
    await mkdir(dir, { recursive: true });
    const desc = description(bonus.summary, `${bonus.title} — ${bonus.authority}`);
    await writeFile(
      join(dir, "index.html"),
      page({
        title: `${bonus.title} — ${bonus.authority} | BonusRadar`,
        description: desc,
        canonical,
        extraHead: bonusJsonLd(bonus, canonical),
        body: bonusBody(bonus, canonical),
      }),
      "utf8",
    );
    urls.push(canonical);
  }

  const byCategory = new Map();
  for (const bonus of bonuses) {
    const category = categorySlug(bonus);
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(bonus);
  }
  const cards = [];
  for (const [category, items] of [...byCategory.entries()].sort((a, b) =>
    CATEGORY_LABEL[a[0]].localeCompare(CATEGORY_LABEL[b[0]], "it"),
  )) {
    const canonical = `${ORIGIN}/bandi/categoria/${category}/`;
    const dir = join(OUT, "bandi", "categoria", category);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.html"), categoryPage(category, items), "utf8");
    urls.push(canonical);
    cards.push(
      `<li class="card"><a href="/bandi/categoria/${category}/">${escapeHtml(CATEGORY_LABEL[category])}</a><div class="meta">${
        items.length
      } bandi</div></li>`,
    );
  }

  const indexCanonical = `${ORIGIN}/bandi/`;
  await mkdir(join(OUT, "bandi"), { recursive: true });
  const all = [...bonuses]
    .sort((a, b) => String(a.title).localeCompare(String(b.title), "it"))
    .map(
      (bonus) =>
        `<li><a href="/bandi/${encodeURIComponent(slugFor(bonus))}/">${escapeHtml(bonus.title)}</a> <span class="meta">· ${
          escapeHtml(bonus.authority)
        }</span></li>`,
    )
    .join("");
  await writeFile(
    join(OUT, "bandi", "index.html"),
    page({
      title: `Tutti i bandi e bonus in Italia (${bonuses.length}) | BonusRadar`,
      description: `Elenco dei ${bonuses.length} bandi e bonus raccolti da BonusRadar: scadenze, importi, requisiti e fonti ufficiali.`,
      canonical: indexCanonical,
      body: `<h1>Tutti i bandi e bonus</h1>
<p class="meta">${bonuses.length} schede aggiornate al ${escapeHtml(String(generatedAt).slice(0, 10))}.</p>
<h2>Categorie</h2><ul>${cards.join("")}</ul>
<h2>Elenco completo</h2><ul>${all}</ul>`,
    }),
    "utf8",
  );

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (url) =>
      `  <url><loc>${escapeHtml(url)}</loc><lastmod>${escapeHtml(
        String(generatedAt).slice(0, 10),
      )}</lastmod></url>`,
  )
  .join("\n")}
</urlset>
`;
  await writeFile(join(OUT, "sitemap.xml"), sitemap, "utf8");
  await writeFile(
    join(OUT, "robots.txt"),
    `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    "utf8",
  );

  console.log(
    `Fonte: ${source} · pagine bandi: ${bonuses.length} · categorie: ${byCategory.size} · URL in sitemap: ${urls.length}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
