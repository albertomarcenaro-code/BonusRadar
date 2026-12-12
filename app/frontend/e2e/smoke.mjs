/**
 * Smoke E2E (Playwright) — esegue contro la preview già avviata su
 * http://localhost:3000 (freebuff-preview).
 *
 *   npm run test:e2e          # da app/frontend, con la preview attiva
 *   BASE_URL=... npm run test:e2e
 *
 * Le chiamate a Supabase (auth/rest/storage) vengono intercettate a livello
 * di rete: il test non tocca dati reali e non richiede credenziali.
 * Copertura: landing pubblica → login → dashboard, pagine lazy (catalogo,
 * profilo), redirect delle rotte legacy, logout e zero errori runtime.
 */
import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";

const USER = {
  id: "00000000-0000-4000-8000-00000000e2e2",
  aud: "authenticated",
  role: "authenticated",
  email: "e2e@bonusradar.test",
  email_confirmed_at: new Date().toISOString(),
  app_metadata: { provider: "email", providers: ["email"] },
  user_metadata: {},
  identities: [],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

const SESSION = {
  access_token: "e2e-access-token",
  token_type: "bearer",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  refresh_token: "e2e-refresh-token",
  user: USER,
};

const GOOGLE_USER = { name: "E2E Utente", email: "e2e@bonusradar.test", picture: "" };

/** Profilo che il finto Drive restituisce (forma di types.Profile). */
const DRIVE_PROFILE = {
  full_name: "E2E Utente",
  fiscal_code: "",
  birth_date: "",
  birth_place: "",
  gender: "",
  address: "",
  city: "Genova",
  province: "GE",
  region: "Liguria",
  postal_code: "",
  phone: "",
  email: "e2e@bonusradar.test",
  iban: "",
  employment_status: "",
  type: "persona",
  annual_income: null,
  isee_value: null,
  housing: "",
  family_members: [],
  interests: [],
  notes: "",
  updated_at: new Date().toISOString(),
};

const pageErrors = [];
const consoleErrors = [];
let passed = 0;
let failed = 0;

function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const CORS = (req) => ({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS",
  "access-control-allow-headers": req.headers()["access-control-request-headers"] || "*",
  "access-control-expose-headers": "*",
  "access-control-max-age": "86400",
});

/** Interceptor unico per tutti gli endpoint Supabase. */
async function supabaseMock(route) {
  const req = route.request();
  const url = req.url();

  if (req.method() === "OPTIONS") {
    return route.fulfill({ status: 204, headers: CORS(req) });
  }

  const headers = { ...CORS(req), "content-type": "application/json" };
  const json = (body, status = 200) => route.fulfill({ status, headers, body: JSON.stringify(body) });

  if (url.includes("/auth/v1/token")) return json(SESSION);
  if (url.includes("/auth/v1/user")) return json(USER);
  if (url.includes("/auth/v1/logout")) return json({});
  if (url.includes("/auth/v1/")) return json({}, 200);

  if (url.includes("/rest/v1/")) {
    const accept = req.headers()["accept"] ?? "";
    // maybeSingle() (profili): nessuna riga → 406, da supabase-js tradotto in null
    if (accept.includes("vnd.pgrst.object")) return route.fulfill({ status: 406, headers, body: "" });
    if (req.method() === "GET") return json([]);
    return json([]);
  }

  if (url.includes("/storage/v1/")) return json([]);

  return route.fulfill({ status: 404, headers, body: "{}" });
}

/**
 * Finto Google: userinfo, elenco file in appDataFolder, contenuto del profilo
 * e upload. L'accesso vero (popup OAuth) richiede un account reale, quindi il
 * test inietta la sessione e simula le API Drive, come già fa per Supabase.
 */
async function googleMock(route) {
  const url = route.request().url();
  const headers = { ...CORS(route.request()), "content-type": "application/json" };
  const json = (body, status = 200) => route.fulfill({ status, headers, body: JSON.stringify(body) });

  if (url.includes("/oauth2/v3/userinfo")) return json(GOOGLE_USER);
  // Revoca del token al logout: il token del test è finto, quindi la vera
  // Google risponde 400. La chiamata non ha effetti sul flusso, ma il mock
  // evita una richiesta reale e un console.error fuorviante.
  if (url.includes("/revoke")) return json({});
  if (url.includes("/upload/drive/v3/files")) return json({ id: "e2e-profile" });
  if (url.includes("alt=media")) return json(DRIVE_PROFILE);
  if (url.includes("/drive/v3/files")) return json({ files: [{ id: "e2e-profile", name: "bonusradar-profile.json" }] });
  return route.fulfill({ status: 404, headers, body: "{}" });
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.route("**/auth/v1/**", supabaseMock);
await context.route("**/rest/v1/**", supabaseMock);
await context.route("**/storage/v1/**", supabaseMock);
await context.route("**/www.googleapis.com/**", googleMock);
await context.route("**/oauth2.googleapis.com/**", googleMock);

const page = await context.newPage();
page.on("pageerror", (err) => pageErrors.push(String(err)));
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});

try {
  console.log("\n1. Landing pubblica");
  const res = await page.goto(`${BASE_URL}/`, { waitUntil: "domcontentloaded" });
  check("landing raggiungibile (200)", res?.status() === 200, `status=${res?.status()}`);
  await page.getByTestId("landing-brand").waitFor({ state: "visible", timeout: 15000 });
  await page.getByTestId("landing-hero").waitFor({ state: "visible", timeout: 15000 });
  check("header + hero della landing renderizzati", true);
  check("CTA verso /auth presente", (await page.getByTestId("landing-login").count()) > 0);

  // Footer: la data è quella dell'ultimo build. È "oggi" solo nel giorno del
  // deploy, quindi il test (che deve passare ogni giorno) controlla che sia
  // valida, coerente con l'istante del build e non nel futuro.
  // Il click deve ricaricare la pagina con una chiave ?v= nuova, per saltare
  // l'app-shell in cache e scaricare l'ultima versione pubblicata.
  const reloadBtn = page.getByTestId("landing-reload");
  await reloadBtn.waitFor({ state: "visible", timeout: 15000 });
  const footerDate = (await reloadBtn.innerText()).trim();
  const buildIso = (await reloadBtn.getAttribute("data-build-time")) ?? "";
  const buildMs = new Date(buildIso).getTime();
  const buildStamp = Number.isFinite(buildMs)
    ? new Intl.DateTimeFormat("it-IT", { day: "2-digit", month: "2-digit", year: "numeric" }).format(
        new Date(buildMs),
      )
    : "";
  check(
    "footer con la data del build (valida, non futura)",
    Boolean(buildIso) && footerDate === buildStamp && buildMs <= Date.now() + 86_400_000,
    `letto ${footerDate}, build ${buildIso}`,
  );
  const urlBefore = page.url();
  await Promise.all([
    page.waitForURL((u) => u.searchParams.has("v") && u.toString() !== urlBefore, { timeout: 15000 }),
    reloadBtn.click(),
  ]);
  const vKey = new URL(page.url()).searchParams.get("v");
  check("click sulla data → ricarica con ?v=", Boolean(vKey), page.url());
  await page.getByTestId("landing-brand").waitFor({ state: "visible", timeout: 15000 });
  check("landing visibile dopo il refresh", true);

  // Sezione finale: le card di installazione PWA devono restare visibili,
  // altrimenti una regressione le fa sparire senza che nessuno se ne accorga.
  const androidCard = page.getByTestId("landing-pwa-android");
  const appleCard = page.getByTestId("landing-pwa-apple");
  await androidCard.waitFor({ state: "visible", timeout: 15000 });
  await appleCard.waitFor({ state: "visible", timeout: 15000 });
  const androidText = await androidCard.innerText();
  const appleText = await appleCard.innerText();
  check("card PWA Android visibile", androidText.includes("Android"), androidText);
  check("card PWA iPhone/iPad visibile", appleText.includes("iPhone e iPad"), appleText);
  // `innerText` riflette il testo reso: il chip è uppercase via CSS, quindi
  // "GRATIS"; il confronto resta case-insensitive.
  const androidLc = androidText.toLowerCase();
  const appleLc = appleText.toLowerCase();
  check(
    "card PWA con icona app, download gratuito e notifiche",
    (await androidCard.locator('img[src="/icon-192.png"]').count()) > 0 &&
      androidLc.includes("gratis") &&
      appleLc.includes("gratis") &&
      androidLc.includes("notifiche"),
  );

  console.log("\n2. Accesso");
  await page.getByTestId("landing-login").click();
  // Predicate invece di glob: /auth arriva con ?returnTo=…
  await page.waitForURL((u) => u.pathname === "/auth", { timeout: 15000 });
  await page.getByTestId("auth-title").waitFor({ state: "visible" });
  check("pagina di accesso con pulsante Google", (await page.getByTestId("auth-google").count()) > 0);

  // Il popup Google non è automatizzabile senza un account reale: si inietta
  // la sessione (token + utente) e si lascia che il profilo arrivi dal finto Drive.
  await page.evaluate((u) => {
    sessionStorage.setItem("br_session", JSON.stringify({ token: "e2e-google-token", user: u }));
  }, GOOGLE_USER);
  await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("dashboard-title").waitFor({ state: "visible", timeout: 20000 });
  check("sessione Drive → /dashboard con dashboard renderizzata", page.url().endsWith("/dashboard"));
  // Prova positiva: la CTA del radar compare solo quando il profilo (letto dal
  // Drive) è nello stato. Attendere quella evita il falso negativo del banner
  // visto durante il caricamento.
  await page.getByTestId("cta-radar-match").waitFor({ state: "visible", timeout: 20000 });
  check(
    "profilo letto dal Drive (CTA radar, niente banner 'completa il profilo')",
    (await page.getByTestId("dashboard-no-profile-banner").count()) === 0,
  );

  console.log("\n3. Pagine lazy (chunk separati)");
  await page.getByTestId("nav-bonus").click();
  await page.waitForURL((u) => u.pathname === "/bonus", { timeout: 15000 });
  await page
    .locator('[data-testid="bonus-list"], [data-testid="bonus-empty"]')
    .first()
    .waitFor({ state: "visible", timeout: 15000 });
  check("catalogo bonus caricato dal chunk lazy", true);
  // La tabella Supabase è mockata vuota: i bandi devono arrivare dal catalogo
  // JSON pubblico (verifica del fallback listBonuses → /data/bonuses.json).
  const cards = await page.getByTestId("bonus-card").count();
  check("bandi renderizzati nel catalogo", cards > 0, `cards=${cards}`);

  await page.getByTestId("nav-profile").click();
  await page.waitForURL((u) => u.pathname === "/profile", { timeout: 15000 });
  await page.locator('[data-testid^="profile-section-"]').first().waitFor({ state: "visible", timeout: 15000 });
  check("profilo caricato dal chunk lazy", true);

  console.log("\n4. Rotte legacy");
  await page.goto(`${BASE_URL}/sources`, { waitUntil: "domcontentloaded" });
  await page.waitForURL((u) => u.pathname === "/dashboard", { timeout: 10000 });
  check("/sources → /dashboard", page.url().endsWith("/dashboard"), page.url());

  await page.goto(`${BASE_URL}/questionnaire`, { waitUntil: "domcontentloaded" });
  await page.waitForURL((u) => u.pathname === "/profile", { timeout: 10000 });
  check("/questionnaire → /profile", page.url().endsWith("/profile"), page.url());

  console.log("\n5. Logout");
  await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("dashboard-title").waitFor({ state: "visible", timeout: 15000 });
  await page.getByTestId("user-menu-button").first().click();
  await page.getByTestId("user-menu-signout").waitFor({ state: "visible" });
  await page.getByTestId("user-menu-signout").click();
  await page.waitForURL((u) => u.pathname === "/", { timeout: 15000 });
  check("logout → landing", page.url().replace(/\/$/, "") === BASE_URL, page.url());
  check("token Google rimosso dalla sessione", (await page.evaluate(() => sessionStorage.getItem("br_session"))) === null);
} catch (err) {
  failed += 1;
  console.log(`  ✗ eccezione: ${err.message}`);
}

console.log("\n6. Errori runtime");
check("zero pageerror", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 500));
check(
  "zero console.error",
  consoleErrors.length === 0,
  `${consoleErrors.length}: ${consoleErrors.slice(0, 5).join(" | ").slice(0, 400)}`,
);

await browser.close();

console.log(`\nRisultato: ${passed} ok, ${failed} falliti`);
process.exit(failed === 0 ? 0 : 1);
