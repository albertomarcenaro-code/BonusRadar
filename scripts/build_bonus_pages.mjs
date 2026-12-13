/**
 * Pagine pubbliche e statiche per i bandi, per categoria e indice.
 *
 * Il catalogo (`public/data/bonuses.json`) è letto dal client: Google non vede
 * le schede. Questo script genera, durante il build di deploy, una pagina HTML
 * per ogni bando con titolo, descrizione e dati strutturati, più una pagina
 * per categoria, un indice e la sitemap.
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

async function main() {
  const catalog = JSON.parse(await readFile(CATALOG, "utf8"));
  const bonuses = (catalog.bonuses ?? []).filter((bonus) => bonus && bonus.id && bonus.title);
  const generatedAt = catalog.generated_at || new Date().toISOString();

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
    `Pagine bandi: ${bonuses.length} · categorie: ${byCategory.size} · URL in sitemap: ${urls.length}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
