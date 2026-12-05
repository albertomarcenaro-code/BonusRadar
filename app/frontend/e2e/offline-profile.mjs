/**
 * Test E2E offline del profilo (Playwright) — protegge la regressione per cui
 * l'autocomplete dei comuni smetteva di funzionare senza rete perché il chunk
 * `comuni-*.js` non era né precacheato né disponibile in una cache runtime.
 *
 * Serve un build di produzione con service worker attivo (la dev server non lo
 * genera):
 *
 *   npm run build && npm run preview      # da app/frontend, preview su :3000
 *   npm run test:e2e:offline
 *   BASE_URL=https://bonusradar.freebuff.page npm run test:e2e:offline
 *
 * Il test svuota solo la cache `comuni-dataset`, ricarica online per farla
 * ripopolare dal chunk reale, poi passa offline a livello di rete (CDP) e
 * verifica che /profile si ricarichi dal service worker e che l'autocomplete
 * proponga i comuni. Non tocca dati utente né credenziali.
 */
import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";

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

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout in attesa di: ${label}`);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send("Network.enable");

const setOffline = (offline) =>
  cdp.send("Network.emulateNetworkConditions", {
    offline,
    latency: 0,
    downloadThroughput: offline ? 0 : -1,
    uploadThroughput: offline ? 0 : -1,
  });

const pageErrors = [];
page.on("pageerror", (err) => pageErrors.push(String(err)));

try {
  console.log(`\n1. /profile online (${BASE_URL})`);
  const res = await page.goto(`${BASE_URL}/profile`, { waitUntil: "domcontentloaded", timeout: 60000 });
  check("/profile raggiungibile", res?.status() === 200, `status=${res?.status()}`);
  await page.getByTestId("profile-title").waitFor({ state: "visible", timeout: 30000 }).catch(() => {});
  check("profilo renderizzato", (await page.getByTestId("profile-title").count()) > 0);

  const sw = await page.evaluate(async () => {
    if (!("serviceWorker" in navigator)) return null;
    // ready risolve anche mentre il worker è ancora "activating": si attende
    // l'attivazione vera prima di dichiarare il service worker disponibile.
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((resolve) => setTimeout(() => resolve(null), 20000)),
    ]);
    if (!reg) return null;
    const deadline = Date.now() + 20000;
    let state = reg.active?.state ?? null;
    while (state !== "activated" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      state = reg.active?.state ?? null;
    }
    return { state, controller: !!navigator.serviceWorker.controller };
  });
  check("service worker attivo", sw?.state === "activated", JSON.stringify(sw));
  if (!sw) throw new Error("nessun service worker: serve un build di produzione (npm run build && npm run preview)");

  // Parte dal caso "prima visita": la cache runtime non deve già esserci.
  const hadCache = await page.evaluate(async () => {
    if (!(await caches.keys()).includes("comuni-dataset")) return false;
    await caches.delete("comuni-dataset");
    return true;
  });
  console.log(`  · cache comuni-dataset preesistente: ${hadCache}`);

  console.log("\n2. Chunk dei comuni messo in cache dal service worker");
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByTestId("profile-title").waitFor({ state: "visible", timeout: 30000 });
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
    await page.getByTestId("profile-title").waitFor({ state: "visible", timeout: 30000 });
  }
  check("pagina controllata dal service worker", await page.evaluate(() => !!navigator.serviceWorker.controller));

  const cacheInfo = await (async () => {
    let info = null;
    await waitFor(
      async () => {
        info = await page.evaluate(async () => {
          if (!(await caches.keys()).includes("comuni-dataset")) return null;
          const cache = await caches.open("comuni-dataset");
          const hit = (await cache.keys()).find((req) => /\/assets\/comuni-[^/]+\.js$/.test(new URL(req.url).pathname));
          if (!hit) return null;
          const text = await (await cache.match(hit)).text();
          return { entry: new URL(hit.url).pathname, bytes: text.length, hasGenova: text.includes("Genova") };
        });
        return info;
      },
      30000,
      "chunk comuni in cache comuni-dataset",
    );
    return info;
  })();
  check("chunk comuni-*.js nella cache comuni-dataset", !!cacheInfo, JSON.stringify(cacheInfo));
  check("dataset completo nella cache (> 100 kB, contiene Genova)", cacheInfo.bytes > 100000 && cacheInfo.hasGenova, JSON.stringify(cacheInfo));

  console.log("\n3. Offline: ricarica del profilo dal service worker");
  const responses = [];
  const failedRequests = [];
  page.on("response", (r) => {
    try {
      const u = new URL(r.url());
      if (u.origin === new URL(BASE_URL).origin) {
        responses.push({ path: u.pathname, status: r.status(), fromSW: r.fromServiceWorker() });
      }
    } catch {
      /* risposta non HTTP: ignorata */
    }
  });
  page.on("requestfailed", (r) => failedRequests.push(`${r.url()} :: ${r.failure()?.errorText}`));

  await setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
  await page.getByTestId("profile-title").waitFor({ state: "visible", timeout: 30000 });
  check("profilo ricaricato senza rete", true);

  const doc = responses.find((r) => r.path === "/profile");
  check("documento /profile servito dal service worker", doc?.fromSW === true, JSON.stringify(doc));
  const chunk = responses.find((r) => /\/assets\/comuni-[^/]+\.js$/.test(r.path));
  check("chunk comuni servito dal service worker", chunk?.fromSW === true, JSON.stringify(chunk));
  // Prova che la rete sia davvero scollegata: qualche asset non in cache deve fallire.
  check(
    "rete effettivamente offline (richieste fallite con ERR_INTERNET_DISCONNECTED)",
    failedRequests.some((f) => f.includes("ERR_INTERNET_DISCONNECTED")),
    failedRequests.slice(0, 3).join(" | "),
  );

  console.log("\n4. Autocomplete del Comune offline");
  const input = page.getByTestId("input-city");
  await input.click();
  await input.fill("");
  await input.type("Gen", { delay: 60 });
  await page.locator('[role="listbox"]').waitFor({ state: "visible", timeout: 20000 });
  const options = await page.locator('[role="listbox"] [role="option"]').allInnerTexts();
  check("tendina con suggerimenti", options.length > 0);
  check("Genova tra i suggerimenti", options.some((o) => o.includes("Genova")), JSON.stringify(options.slice(0, 3)));

  await page.locator('[role="listbox"] [role="option"]', { hasText: "Genova" }).first().click();
  const istat = (await page.locator("text=/ISTAT \\d+/").first().innerText()).replace(/\s+/g, " ").trim();
  check("selezione con codice ISTAT, provincia e regione", istat.includes("010025") && istat.includes("GE"), istat);
} catch (err) {
  failed += 1;
  console.log(`  ✗ eccezione: ${err.message}`);
} finally {
  await setOffline(false).catch(() => {});
  await browser.close();
}

console.log("\n5. Errori runtime");
check("zero pageerror", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 500));

console.log(`\nRisultato: ${passed} ok, ${failed} falliti`);
process.exit(failed === 0 ? 0 : 1);
