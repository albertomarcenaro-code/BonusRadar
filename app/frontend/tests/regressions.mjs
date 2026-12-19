/**
 * Test di regressione del motore match (R5).
 *
 *   npm run test:regressions
 *
 * 1. Golden set (`match-golden.json`): 30–50 casi profilo × bando con esito
 *    atteso. I bandi sono copie ridotte del catalogo pubblico, così il test
 *    resta stabile quando il catalogo si aggiorna.
 * 2. Casi sintetici sul percorso testuale e su quello strutturato (criteri):
 *    coprono i casi limite che il catalogo reale non offre.
 *
 * Il codice TypeScript viene compilato al volo con esbuild (già usato da Vite)
 * in un file temporaneo, così non serve un runner di test aggiuntivo.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const frontend = path.resolve(here, "..");
const src = path.join(frontend, "src");
const goldenPath = path.join(here, "match-golden.json");

/** Compila i moduli TypeScript che servono ai test e li importa. */
async function loadModules() {
  const dir = await mkdtemp(path.join(tmpdir(), "br-tests-"));
  const entry = path.join(dir, "entry.ts");
  const outfile = path.join(dir, "entry.mjs");
  const modules = {
    matching: "lib/matching",
    comuni: "lib/comuni",
    ranking: "lib/ranking",
    feedback: "lib/matchFeedback",
    newBonuses: "lib/newBonuses",
    exportResults: "lib/exportResults",
  };
  const lines = Object.entries(modules).map(
    ([name, mod]) => `export * as ${name} from ${JSON.stringify(path.join(src, mod))};`,
  );
  await writeFile(entry, lines.join("\n") + "\n");
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    alias: { "@": src },
    logLevel: "warning",
  });
  const imported = await import(pathToFileURL(outfile).href);
  await rm(dir, { recursive: true, force: true });
  return imported;
}

const { matching, comuni, ranking, feedback, newBonuses, exportResults } = await loadModules();
await comuni.loadComuni();

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    failures.push({ name, message: err.message });
    console.log(`  ✗ ${name}\n      ${String(err.message).split("\n").join("\n      ")}`);
  }
}

// ---------------------------------------------------------------
// 1. Golden set
// ---------------------------------------------------------------
const golden = JSON.parse(await readFile(goldenPath, "utf8"));

console.log(`\n1. Golden set (${golden.cases.length} casi profilo × bando)`);
for (const c of golden.cases) {
  test(c.name, () => {
    const base = c.profile && golden.profiles[c.profile];
    assert.ok(c.profile === null || base, `profilo sconosciuto: ${c.profile}`);
    const profile = base ? { ...base, ...(c.patch ?? {}) } : null;
    const bonus = golden.bonuses[c.bonusId];
    assert.ok(bonus, `bando sconosciuto: ${c.bonusId}`);
    const res = matching.calculateBonusMatch(profile, bonus);
    const expect = c.expect ?? {};

    if (expect.status) assert.equal(res.status, expect.status, `stato ${res.status} ≠ ${expect.status}`);
    if (expect.score != null) assert.equal(res.score, expect.score, `punteggio ${res.score} ≠ ${expect.score}`);
    if (expect.criteria) {
      assert.deepEqual(res.criteria, expect.criteria, `criteri ${JSON.stringify(res.criteria)}`);
    }
    for (const ec of expect.checks ?? []) {
      const hit = res.checks.find(
        (k) => k.label.includes(ec.contains) && (ec.state == null || k.state === ec.state),
      );
      assert.ok(
        hit,
        `check «${ec.contains}» (${ec.state ?? "qualsiasi"}) assente; presenti: ${res.checks
          .map((k) => `${k.state}:${k.label}`)
          .join(" | ")}`,
      );
      if (ec.missingField) {
        assert.equal(hit.missingField, ec.missingField, `missingField ${hit.missingField} ≠ ${ec.missingField}`);
      }
      if (ec.quoteContains) {
        assert.ok(
          (hit.quote ?? "").includes(ec.quoteContains),
          `citazione «${hit.quote ?? "—"}» non contiene «${ec.quoteContains}»`,
        );
      }
    }
    for (const forbid of expect.forbidLabels ?? []) {
      assert.ok(
        !res.checks.some((k) => k.label.includes(forbid)),
        `check vietato presente: ${res.checks.map((k) => k.label).join(" | ")}`,
      );
    }
  });
}

// ---------------------------------------------------------------
// 2. Casi sintetici (percorso testuale e strutturato)
// ---------------------------------------------------------------
const baseProfile = {
  full_name: "Test",
  fiscal_code: "",
  birth_date: "1990-05-15",
  birth_place: "",
  gender: "",
  address: "",
  city: "Genova",
  city_code: "010025",
  province: "GE",
  region: "Liguria",
  postal_code: "",
  phone: "",
  email: "",
  iban: "",
  employment_status: "dipendente",
  requester_disabled: false,
  education: "laurea",
  citizenship: "italiana",
  type: "persona",
  annual_income: null,
  isee_value: 20000,
  housing: "proprietario",
  family_members: [],
  interests: [],
  notes: "",
  updated_at: "2026-01-01T00:00:00Z",
};

function persona(patch = {}) {
  return { ...baseProfile, ...patch };
}

function figlio(birth = "2015-03-01", disabled = false) {
  return {
    name: "Figlio",
    relation: "figlio",
    birth_date: birth,
    fiscal_code: "",
    disabled,
    student: true,
    dependent: true,
  };
}

function bando(patch = {}) {
  return {
    id: "test-bonus",
    title: "Bonus di prova",
    authority: "Ente di prova",
    category: "altro",
    amount: "",
    deadline: "",
    summary: "",
    requirements: [],
    required_documents: [],
    source_url: "https://example.test/bando",
    source_name: "Fonte di prova",
    target: ["persona"],
    status: "open",
    eligibility: "unknown",
    eligibility_reason: "",
    discovered_at: "2026-01-01T00:00:00Z",
    is_new: false,
    ...patch,
  };
}

function criteri(patch = {}) {
  return {
    copertura: { decisivi: 1, morbidi: 0, citazioni: 1 },
    ...patch,
  };
}

console.log("\n2. Percorso testuale (regex)");

test("ISEE inferiore a 7.500 euro: sotto soglia è idoneo", () => {
  const b = bando({
    title: "Bonus famiglie",
    requirements: ["Possono partecipare le famiglie con ISEE inferiore a 7.500 euro"],
  });
  const res = matching.calculateBonusMatch(persona({ isee_value: 7000 }), b);
  assert.equal(res.status, "eligible");
  assert.match(res.checks[0].label, /^ISEE ok \(7[.,]?000 € ≤ 7[.,]?500 €\)$/);
});

test("ISEE inferiore a 7.500 euro: sopra soglia non è idoneo", () => {
  const b = bando({
    title: "Bonus famiglie",
    requirements: ["Possono partecipare le famiglie con ISEE inferiore a 7.500 euro"],
  });
  const res = matching.calculateBonusMatch(persona({ isee_value: 8000 }), b);
  assert.equal(res.status, "not_eligible");
  assert.ok(res.checks.some((c) => c.state === "fail" && c.label.includes("ISEE sopra il limite")));
});

test("ISEE mancante: dato mancante con CTA al campo isee_value", () => {
  const b = bando({
    title: "Bonus famiglie",
    requirements: ["Possono partecipare le famiglie con ISEE inferiore a 7.500 euro"],
  });
  const res = matching.calculateBonusMatch(persona({ isee_value: null }), b);
  assert.equal(res.status, "maybe");
  const check = res.checks.find((c) => c.state === "missing");
  assert.equal(check?.missingField, "isee_value");
});

test("«ISEE 2025» non è una soglia in euro", () => {
  const b = bando({
    title: "Bonus famiglie",
    requirements: ["Possono partecipare i nuclei familiari con ISEE 2025 valido"],
  });
  const res = matching.calculateBonusMatch(persona(), b);
  assert.ok(!res.checks.some((c) => c.label.toLowerCase().includes("isee")));
  assert.equal(res.status, "maybe");
  assert.ok(res.checks.some((c) => c.state === "warn" && c.label.includes("Nessun requisito")));
});

test("under 35: età del richiedente dentro e fuori limite", () => {
  const b = bando({
    title: "Bonus giovani",
    requirements: ["Possono partecipare i giovani under 35"],
  });
  const ok = matching.calculateBonusMatch(persona({ birth_date: "1995-06-01" }), b);
  assert.equal(ok.status, "eligible");
  assert.ok(ok.checks.some((c) => c.label.startsWith("Età ok")));
  const ko = matching.calculateBonusMatch(persona({ birth_date: "1985-06-01" }), b);
  assert.equal(ko.status, "not_eligible");
  assert.ok(ko.checks.some((c) => c.state === "fail" && c.label.includes("Età fuori requisito")));
});

test("età dei figli non si applica al richiedente", () => {
  const b = bando({
    title: "Assegno figli",
    requirements: ["Spetta ai nuclei familiari con figli a carico fino a 21 anni"],
  });
  const res = matching.calculateBonusMatch(persona({ birth_date: "1970-01-01", family_members: [figlio()] }), b);
  assert.ok(!res.checks.some((c) => c.label.includes("Età")));
  assert.ok(res.checks.some((c) => c.state === "ok" && c.label.includes("Famiglia ok")));
  const senzaFigli = matching.calculateBonusMatch(persona({ birth_date: "1970-01-01" }), b);
  assert.equal(senzaFigli.status, "not_eligible");
});

test("asilo nido: un figlio sotto i 3 anni sblocca il bando, uno più grande no", () => {
  const b = bando({
    title: "Voucher asilo nido",
    requirements: ["Possono partecipare le famiglie con un figlio frequentante asilo nido"],
  });
  const ok = matching.calculateBonusMatch(persona({ family_members: [figlio("2025-06-01")] }), b);
  assert.equal(ok.status, "eligible");
  assert.ok(ok.checks.some((c) => c.label.includes("Figlio sotto i 3 anni ok")));
  const ko = matching.calculateBonusMatch(persona({ family_members: [figlio("2020-01-01")] }), b);
  assert.equal(ko.status, "not_eligible");
  assert.ok(ko.checks.some((c) => c.label.includes("Nessun figlio sotto i 3 anni")));
});

test("comune omonimo: Roma non risulta residente a Romanengo (confronto per codice ISTAT)", () => {
  const b = bando({
    title: "Contributo agli abitanti",
    authority: "Comune di Romanengo",
    requirements: ["Residenza nel Comune di Romanengo"],
  });
  const res = matching.calculateBonusMatch(
    persona({ city: "Roma", city_code: "058091", province: "RM", region: "Lazio" }),
    b,
  );
  assert.equal(res.status, "not_eligible");
  assert.ok(res.checks.some((c) => c.state === "fail" && c.label.includes("Comune di Romanengo")));
});

test("«Redditi dipendenti e pensionati» in una scheda di servizio non è un requisito di lavoro", () => {
  const b = bando({
    title: "Guida fiscale",
    requirements: ["730 Compilazione ordinaria - Redditi dipendenti e pensionati"],
  });
  const res = matching.calculateBonusMatch(persona(), b);
  assert.ok(!res.checks.some((c) => c.label.includes("Lavoratore dipendente") || c.label.includes("Pensionato")));
  assert.equal(res.status, "maybe");
});

test("pubblico: privato escluso da bando per imprese; artigiano compatibile", () => {
  const b = bando({
    title: "Incentivo imprese",
    requirements: ["Possono partecipare le imprese con sede in Italia"],
    target: ["imprese"],
  });
  const privato = matching.calculateBonusMatch(persona(), b);
  assert.equal(privato.status, "not_eligible");
  assert.ok(privato.checks.some((c) => c.label === "Bando non destinato a privati: è riservato a imprese"));
  const artigiano = matching.calculateBonusMatch(persona({ type: "artigiano" }), b);
  assert.equal(artigiano.status, "maybe");
  assert.ok(!artigiano.checks.some((c) => c.state === "fail"));
});

test("target al plurale «professionisti» vale per il profilo professionista", () => {
  const b = bando({ title: "Bonus professionisti", requirements: ["Possono partecipare i professionisti"], target: ["professionisti"] });
  const res = matching.calculateBonusMatch(persona({ type: "professionista" }), b);
  assert.ok(!res.checks.some((c) => c.label.includes("Bando riservato")));
});

test("scheda senza requisiti: avviso e nessun IDONEO", () => {
  const b = bando({ title: "Scheda vuota", requirements: [], target: ["persona"] });
  const res = matching.calculateBonusMatch(persona(), b);
  assert.equal(res.status, "maybe");
  assert.ok(res.checks.some((c) => c.state === "warn"));
});

test("imposta per imprese senza requisiti: privato non idoneo, con avviso sui requisiti mancanti", () => {
  const b = bando({ title: "Scheda vuota", requirements: [], target: ["impresa"] });
  const res = matching.calculateBonusMatch(persona(), b);
  assert.equal(res.status, "not_eligible");
  assert.ok(res.checks.some((c) => c.state === "warn" && c.label.includes("Requisiti non pubblicati")));
});

test("profilo assente: stato sconosciuto (profilo incompleto)", () => {
  const b = bando({
    title: "Bonus famiglie",
    requirements: ["Possono partecipare le famiglie con ISEE inferiore a 7.500 euro"],
  });
  assert.equal(matching.calculateBonusMatch(null, b).status, "unknown");
});

console.log("\n3. Percorso strutturato (criteri con citazione)");

const QUOTE_DEST = "Possono partecipare tutti i cittadini residenti";
const QUOTE_ISEE = "ISEE non superiore a 20.000 euro";

function bandoStrutturato(criteriPatch = {}, other = {}) {
  return bando({
    title: "Bando strutturato",
    requirements: [QUOTE_DEST, QUOTE_ISEE],
    criteri: criteri({
      destinatari: { valori: ["persona"], quote: QUOTE_DEST },
      isee: { max: 20000, quote: QUOTE_ISEE },
      copertura: { decisivi: 2, morbidi: 0, citazioni: 2 },
      ...criteriPatch,
    }),
    ...other,
  });
}

test("due criteri decisivi verificati: IDONEO con citazioni dai criteri", () => {
  const res = matching.calculateBonusMatch(persona(), bandoStrutturato());
  assert.equal(res.status, "eligible");
  assert.equal(res.score, 100);
  assert.deepEqual(res.criteria, { verified: 2, total: 2 });
  assert.equal(res.checks.find((c) => c.label.includes("Destinatari"))?.quote, QUOTE_DEST);
  assert.equal(res.checks.find((c) => c.label.includes("ISEE ok"))?.quote, QUOTE_ISEE);
});

test("un solo criterio decisivo verificato: PROBABILE, non IDONEO", () => {
  const res = matching.calculateBonusMatch(persona(), bandoStrutturato({ isee: null, copertura: { decisivi: 1, morbidi: 0, citazioni: 1 } }));
  assert.equal(res.status, "probable");
  assert.equal(res.score, 100);
});

test("un criterio fallito: NON IDONEO anche con altri verificati", () => {
  const res = matching.calculateBonusMatch(persona({ isee_value: 25000 }), bandoStrutturato());
  assert.equal(res.status, "not_eligible");
  assert.ok(res.checks.some((c) => c.state === "fail" && c.label.includes("ISEE sopra il limite")));
});

test("criterio non mappato in altri: avviso che blocca l'IDONEO, con la frase della fonte", () => {
  const voce = "aver completato un corso di formazione obbligatorio";
  const b = bandoStrutturato({ altri: [voce] });
  b.requirements = [...b.requirements, `Possono partecipare i cittadini che hanno ${voce}`];
  const res = matching.calculateBonusMatch(persona(), b);
  assert.equal(res.status, "maybe");
  assert.equal(res.score, 67);
  const warn = res.checks.find((c) => c.state === "warn");
  assert.equal(warn?.label, `Requisito aggiuntivo: ${voce}`);
  assert.ok(warn?.quote?.includes(voce));
});

test("altri: le categorie di destinatari (Comuni, associazioni, università) si ignorano", () => {
  const b = bandoStrutturato({ altri: ["Comuni", "associazioni", "operatori economici", "Ente Pubblico", "Università/Ente di Ricerca"] });
  const res = matching.calculateBonusMatch(persona(), b);
  assert.equal(res.status, "eligible");
  assert.ok(!res.checks.some((c) => c.state === "warn"));
});

test("altri: «diploma o ITS Academy» accetta diploma e ITS, rifiuta la licenza media", () => {
  const b = bandoStrutturato({ altri: ["diploma o ITS Academy"] });
  b.requirements = [...b.requirements, "Possono partecipare i cittadini con diploma o ITS Academy"];
  assert.equal(matching.calculateBonusMatch(persona({ education: "diploma" }), b).status, "eligible");
  assert.equal(matching.calculateBonusMatch(persona({ education: "its" }), b).status, "eligible");
  assert.equal(matching.calculateBonusMatch(persona({ education: "media" }), b).status, "not_eligible");
});

test("altri: «diplomati degli ITS Academy» rifiuta un diploma normale", () => {
  const b = bandoStrutturato({ altri: ["essere diplomati degli ITS Academy"] });
  b.requirements = [...b.requirements, "Possono partecipare i diplomati degli ITS Academy"];
  assert.equal(matching.calculateBonusMatch(persona({ education: "diploma" }), b).status, "not_eligible");
  assert.equal(matching.calculateBonusMatch(persona({ education: "its" }), b).status, "eligible");
});

test("altri: proprietà dell'immobile riconosce singolare, plurale e femminile", () => {
  for (const voce of ["proprietari di immobili", "proprietario dell'abitazione", "proprietaria dell'abitazione"]) {
    const b = bandoStrutturato({ isee: null, altri: [voce], copertura: { decisivi: 2, morbidi: 0, citazioni: 2 } });
    b.requirements = [...b.requirements, `Possono partecipare i ${voce}`];
    assert.equal(
      matching.calculateBonusMatch(persona({ housing: "proprietario" }), b).status,
      "eligible",
      `${voce}: proprietario`,
    );
    assert.equal(
      matching.calculateBonusMatch(persona({ housing: "affitto" }), b).status,
      "not_eligible",
      `${voce}: affitto`,
    );
  }
});

test("altri: la citazione viene dai requisiti, non dalla sintesi", () => {
  const frase = "Possono partecipare i cittadini con un regolare permesso di soggiorno";
  const b = bandoStrutturato({
    altri: ["cittadinanza non comunitaria: possesso di regolare permesso di soggiorno"],
  });
  b.requirements = [...b.requirements, frase];
  const res = matching.calculateBonusMatch(persona(), b);
  const check = res.checks.find((c) => c.label.includes("Cittadinanza italiana o UE"));
  assert.equal(check?.state, "ok");
  assert.equal(check?.quote, frase);
});

test("scadenza passata: avviso non decisivo, l'IDONEO resta", () => {
  const res = matching.calculateBonusMatch(persona(), bandoStrutturato({}, { deadline: "2020-01-01" }));
  assert.equal(res.status, "eligible");
  assert.ok(res.checks.some((c) => c.state === "warn" && c.label.includes("Termine indicato")));
});

test("criteri con copertura 0: si ricade sul percorso testuale", () => {
  const b = bando({
    title: "Bonus famiglie",
    requirements: ["Possono partecipare le famiglie con ISEE inferiore a 7.500 euro"],
    criteri: criteri({ destinatari: null, isee: null, copertura: { decisivi: 0, morbidi: 0, citazioni: 0 } }),
  });
  const res = matching.calculateBonusMatch(persona({ isee_value: 7000 }), b);
  assert.equal(res.status, "eligible");
  assert.ok(res.checks.some((c) => c.label.startsWith("ISEE ok")));
  assert.equal(res.criteria, undefined);
});

test("profilo con solo i nuovi campi (titolo di studio) ha dati per il match", () => {
  const profile = { ...baseProfile, isee_value: null, birth_date: "", city: "", city_code: "", region: "", province: "", employment_status: "", education: "laurea" };
  const res = matching.calculateBonusMatch(profile, bandoStrutturato());
  assert.notEqual(res.status, "unknown");
});

test("profilo senza dati: stato sconosciuto anche nel percorso strutturato", () => {
  assert.equal(matching.calculateBonusMatch(null, bandoStrutturato()).status, "unknown");
});

// ---------------------------------------------------------------
// 4. Feedback, ordinamento ed esportazione (R4)
// ---------------------------------------------------------------
console.log("\n4. Feedback, ordinamento ed esportazione (R4)");

const esito = (status, score) => ({ status, score });

function contestoRanking(entries, extra = {}) {
  return { results: new Map(entries), ...extra };
}

/** Ordina gli id come fa il catalogo (con `compareRecommended`). */
const sortIds = (ids, ctx) => [...ids].sort((a, b) => ranking.compareRecommended(a, b, ctx));

test("ordinamento: a pari stato vince l'affinità, a pari punteggio vince l'id", () => {
  const ctx = contestoRanking([
    ["a", esito("eligible", 80)],
    ["b", esito("eligible", 90)],
    ["c", esito("eligible", 90)],
  ]);
  assert.deepEqual(sortIds(["a", "c", "b"], ctx), ["b", "c", "a"]);
});

test("ordinamento: un preferito sale sopra un'affinità migliore", () => {
  const ctx = contestoRanking(
    [
      ["a", esito("eligible", 80)],
      ["b", esito("eligible", 90)],
    ],
    { favorites: new Set(["a"]) },
  );
  assert.deepEqual(sortIds(["b", "a"], ctx), ["a", "b"]);
});

test("ordinamento: scartato e «falso idoneo» scendono senza sparire", () => {
  const base = [
    ["a", esito("eligible", 80)],
    ["b", esito("eligible", 90)],
  ];
  assert.deepEqual(sortIds(["a", "b"], contestoRanking(base)), ["b", "a"]);
  const conScartato = contestoRanking(base, { discarded: new Set(["b"]) });
  assert.deepEqual(sortIds(["a", "b"], conScartato), ["a", "b"]);
  const conSegnalato = contestoRanking(base, { reportedFalseEligible: new Set(["b"]) });
  assert.deepEqual(sortIds(["a", "b"], conSegnalato), ["a", "b"]);
});

test("ordinamento: lo stato del match viene prima del feedback", () => {
  const ctx = contestoRanking(
    [
      ["a", esito("maybe", 100)],
      ["b", esito("eligible", 10)],
      ["c", esito("not_eligible", 100)],
    ],
    { favorites: new Set(["a", "c"]) },
  );
  assert.deepEqual(sortIds(["c", "a", "b"], ctx), ["b", "a", "c"]);
});

test("nuovi match: solo IDONEO/PROBABILE non presenti nello snapshot", () => {
  const personaConIsee = persona();
  const destinatari = { valori: ["persona"], quote: "Possono partecipare tutti i cittadini" };
  const b1 = bando({
    id: "b1",
    criteri: criteri({
      destinatari,
      isee: { max: 30000, quote: "ISEE non superiore a 30.000 euro" },
      copertura: { decisivi: 2, morbidi: 0, citazioni: 2 },
    }),
  });
  const b2 = bando({
    id: "b2",
    criteri: criteri({
      destinatari,
      isee: { max: 10000, quote: "ISEE non superiore a 10.000 euro" },
      copertura: { decisivi: 2, morbidi: 0, citazioni: 2 },
    }),
  });
  const current = newBonuses.currentMatchedIds([b1, b2], personaConIsee);
  assert.deepEqual(current, ["b1"]);
  assert.deepEqual(newBonuses.newMatchIds(current, ["b1"]), []);
  assert.deepEqual(newBonuses.newMatchIds(current, ["vecchio"]), ["b1"]);
  assert.deepEqual(newBonuses.currentMatchedIds([b1, b2], null), []);
});

test("segnalazioni: parsing tollerante, motivo predefinito e set dei «falso idoneo»", () => {
  assert.deepEqual(feedback.parseMatchReports(null), []);
  assert.deepEqual(feedback.parseMatchReports("non json"), []);
  const raw = JSON.stringify([
    { bonusId: "a", reason: "falso_idoneo", note: "x" },
    { bonusId: "b", reason: "falso_non_idoneo" },
    { bonusId: "c", reason: "motivo_sconosciuto" },
    { reason: "falso_idoneo" },
  ]);
  const parsed = feedback.parseMatchReports(raw);
  assert.equal(parsed.length, 2);
  assert.equal(feedback.defaultReportReason("not_eligible"), "falso_non_idoneo");
  assert.equal(feedback.defaultReportReason("eligible"), "falso_idoneo");
  assert.deepEqual([...feedback.falseEligibleIds(parsed)], ["a"]);
});

test("esportazione: righe ordinate per esito, note delle verifiche in sospeso", () => {
  const items = [
    {
      bonus: bando({ id: "x", title: "Bando non idoneo", authority: "Ente X" }),
      match: {
        status: "not_eligible",
        score: 10,
        checks: [{ label: "ISEE sopra il limite", state: "fail" }],
        criteria: { verified: 1, total: 2 },
      },
    },
    {
      bonus: bando({ id: "y", title: "Bando idoneo", authority: "Ente Y" }),
      match: { status: "eligible", score: 100, checks: [], criteria: { verified: 2, total: 2 } },
    },
  ];
  const rows = exportResults.buildResultRows(items);
  assert.deepEqual(rows.map((r) => r.status), ["eligible", "not_eligible"]);
  assert.equal(rows[0].criteria, "2/2");
  assert.equal(rows[0].notes, "Nessuna verifica in sospeso");
  assert.ok(rows[1].notes.includes("Non soddisfatto: ISEE sopra il limite"));
});

test("esportazione CSV: BOM, separatore «;», virgolette e a capo corretti", () => {
  const rows = exportResults.buildResultRows([
    {
      bonus: bando({ id: "x", title: 'Bando "speciale"; con punto e virgola', authority: "Ente" }),
      match: { status: "eligible", score: 100, checks: [], criteria: { verified: 1, total: 1 } },
    },
  ]);
  const csv = exportResults.buildResultsCsv(rows);
  assert.ok(csv.startsWith("\uFEFF\"Bando\";\"Ente\""));
  assert.ok(csv.includes('"Bando ""speciale""; con punto e virgola"'));
  assert.ok(csv.includes("\r\n"));
  assert.equal(csv.trimEnd().split("\r\n").length, 2);
});

test("esportazione PDF (HTML): escape dei dati e nome file datato", () => {
  const rows = exportResults.buildResultRows([
    {
      bonus: bando({ id: "x", title: "Bando <speciale>", authority: "Ente & Co" }),
      match: { status: "eligible", score: 100, checks: [], criteria: { verified: 2, total: 2 } },
    },
  ]);
  const html = exportResults.buildResultsHtml(rows, { full_name: "Mario <Rossi>" }, new Date(2026, 11, 19));
  assert.ok(html.includes("Mario &lt;Rossi&gt;"));
  assert.ok(html.includes("Bando &lt;speciale&gt;"));
  assert.ok(html.includes("Ente &amp; Co"));
  assert.ok(html.includes("IDONEO"));
  assert.ok(html.includes("19/12/2026"));
  assert.equal(exportResults.resultsFileName("csv", new Date(2026, 0, 5)), "bonusradar-esiti-2026-01-05.csv");
});

console.log(`\nRisultato: ${passed} ok, ${failed} falliti`);
if (failed > 0) {
  console.log("\nDettaglio fallimenti:");
  for (const f of failures) console.log(`- ${f.name}: ${f.message.split("\n")[0]}`);
}
process.exit(failed === 0 ? 0 : 1);
