/**
 * Dati del profilo che il matching usa davvero, completamento del profilo e
 * impatto stimato sui match. Serve a mostrare in chiaro all'utente cosa manca
 * e quanti bandi aspettano quel dato.
 */
import type { MatchField, MatchResult } from "@/lib/matching";
import type { BonusTarget, ProfileIn } from "@/lib/types";

export interface MatchProfileField {
  field: MatchField;
  label: string;
  /** Link al profilo con sezione e campo da mettere a fuoco. */
  to: string;
  section: number;
  focus?: string;
  done: boolean;
}

interface FieldSpec {
  field: MatchField;
  label: string;
  section: number;
  focus?: string;
  /** Il campo ha senso solo per alcuni pubblici. */
  applies: (profile: ProfileIn) => boolean;
  isDone: (profile: ProfileIn) => boolean;
}

const isPrivate = (p: ProfileIn) => {
  const t = (p.type ?? "persona") as BonusTarget;
  return t === "persona";
};

const SPECS: FieldSpec[] = [
  {
    field: "residence",
    label: "Comune di residenza",
    section: 0,
    focus: "city",
    applies: () => true,
    isDone: (p) => Boolean(p.city || p.city_code),
  },
  {
    field: "birth_date",
    label: "Data di nascita",
    section: 0,
    focus: "birth_date",
    applies: () => true,
    isDone: (p) => Boolean(p.birth_date),
  },
  {
    field: "education",
    label: "Titolo di studio",
    section: 0,
    focus: "education",
    applies: () => true,
    isDone: (p) => Boolean(p.education),
  },
  {
    field: "citizenship",
    label: "Cittadinanza",
    section: 0,
    focus: "citizenship",
    applies: () => true,
    isDone: (p) => Boolean(p.citizenship),
  },
  {
    field: "disability",
    label: "Disabilità del richiedente",
    section: 0,
    focus: "requester_disabled",
    applies: isPrivate,
    isDone: (p) => p.requester_disabled != null,
  },
  {
    field: "family",
    label: "Nucleo familiare",
    section: 1,
    applies: isPrivate,
    isDone: (p) => p.family_members.length > 0,
  },
  {
    field: "isee_value",
    label: "Valore ISEE",
    section: 2,
    focus: "isee_value",
    applies: () => true,
    isDone: (p) => p.isee_value != null,
  },
  {
    field: "employment_status",
    label: "Condizione lavorativa",
    section: 2,
    focus: "employment_status",
    applies: () => true,
    isDone: (p) => Boolean(p.employment_status),
  },
  {
    field: "housing",
    label: "Abitazione",
    section: 2,
    focus: "housing",
    applies: () => true,
    isDone: (p) => Boolean(p.housing),
  },
  {
    field: "business",
    label: "Dati impresa (Registro imprese e ATECO)",
    section: 2,
    focus: "business",
    applies: (p) => !isPrivate(p),
    isDone: (p) =>
      p.business_registered != null && (!p.business_registered || Boolean((p.business_ateco ?? "").trim())),
  },
];

const profileLink = (section: number, focus?: string) =>
  `/profile?section=${section}${focus ? `&focus=${focus}` : ""}`;

/** Campi del matching con stato compilato/mancante, per il profilo corrente. */
export function profileMatchFields(profile: ProfileIn | null): MatchProfileField[] {
  const base: ProfileIn =
    profile ?? ({ family_members: [], type: "persona" } as unknown as ProfileIn);
  return SPECS.filter((s) => s.applies(base)).map((s) => ({
    field: s.field,
    label: s.label,
    to: profileLink(s.section, s.focus),
    section: s.section,
    focus: s.focus,
    done: Boolean(profile) && s.isDone(base),
  }));
}

/** Percentuale di completamento del profilo sui campi usati dal matching. */
export function profileCompleteness(profile: ProfileIn | null): {
  percent: number;
  done: number;
  total: number;
  fields: MatchProfileField[];
} {
  const fields = profileMatchFields(profile);
  const done = fields.filter((f) => f.done).length;
  const total = fields.length;
  return { percent: total > 0 ? Math.round((done / total) * 100) : 0, done, total, fields };
}

export interface MissingFieldImpact {
  field: MatchField;
  label: string;
  to: string;
  section: number;
  focus?: string;
  /** Quanti bandi hanno almeno un check in attesa di questo dato. */
  bandi: number;
}

/**
 * Conta, per ogni dato mancante, quanti bandi distinti lo stanno aspettando.
 * `results` è la mappa id bando → esito già calcolato dalle pagine.
 */
export function missingFieldImpact(
  results: Map<string, MatchResult>,
  profile: ProfileIn | null,
): MissingFieldImpact[] {
  const counts = new Map<MatchField, Set<string>>();
  for (const [id, result] of results) {
    for (const check of result.checks) {
      if (check.state !== "missing" || !check.missingField) continue;
      const set = counts.get(check.missingField) ?? new Set<string>();
      set.add(id);
      counts.set(check.missingField, set);
    }
  }
  return profileMatchFields(profile)
    .filter((f) => !f.done)
    .map((f) => ({
      field: f.field,
      label: f.label,
      to: f.to,
      section: f.section,
      focus: f.focus,
      bandi: counts.get(f.field)?.size ?? 0,
    }))
    .filter((f) => f.bandi > 0)
    .sort((a, b) => b.bandi - a.bandi);
}
