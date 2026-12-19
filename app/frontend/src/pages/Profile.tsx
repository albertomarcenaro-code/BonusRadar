import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  ArrowLeft,
  ArrowRight,
  Bell,
  Check,
  Download,
  FileSignature,
  FileText,
  FolderOpen,
  Home,
  Landmark,
  Loader2,
  Lock,
  Paperclip,
  Plus,
  Trash2,
  Upload,
  UserRound,
} from "lucide-react";
import { ComuneAutocomplete } from "@/components/ComuneAutocomplete";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  useAttachments,
  useBonuses,
  useDeleteAttachment,
  useDeleteDoc,
  useDocuments,
  useDownloadDoc,
  useOpenAttachment,
  useUpdateDocStatus,
  useUploadAttachment,
} from "@/lib/queries";
import { useAuth } from "@/lib/authStore";
import { CITIZENSHIP_LABEL, EDUCATION_LABEL, calculateBonusMatch } from "@/lib/matching";
import { missingFieldImpact, profileCompleteness } from "@/lib/profileCompleteness";
import { REMINDER_DAYS, remindersEnabled, setRemindersEnabled } from "@/lib/deadlineReminders";
import { CATEGORY_LABEL, DOC_STATUS_LABEL, EMPLOYMENT_LABEL, fmtDate, fmtDateTime } from "@/lib/format";
import type { BonusTarget, Citizenship, EducationLevel, FamilyMember, ProfileIn, UserProfile } from "@/lib/types";
import { clearPendingKind, getPendingKind, kindFromTarget, setPendingKind, type UserKind } from "@/lib/userType";
import { cn } from "@/lib/utils";
import { trackProfileSaved } from "@/lib/analytics";

const EMPTY: ProfileIn = {
  full_name: "",
  fiscal_code: "",
  birth_date: "",
  birth_place: "",
  gender: "",
  address: "",
  city: "",
  city_code: "",
  province: "",
  region: "",
  postal_code: "",
  phone: "",
  email: "",
  iban: "",
  employment_status: "",
  education: "",
  citizenship: "",
  business_ateco: "",
  type: "persona",
  annual_income: null,
  isee_value: null,
  housing: "",
  family_members: [],
  interests: [],
  notes: "",
};

const NEW_MEMBER: FamilyMember = {
  name: "",
  relation: "figlio",
  birth_date: "",
  fiscal_code: "",
  disabled: false,
  student: false,
  dependent: true,
};

/** Età in mesi compiuti: il matching la usa per i limiti di età (es. nido 0–3 anni). */
function ageMonths(birth: string): number | null {
  if (!birth) return null;
  const b = new Date(`${birth}T00:00:00Z`);
  if (Number.isNaN(b.getTime())) return null;
  const now = new Date();
  let months = (now.getUTCFullYear() - b.getUTCFullYear()) * 12 + (now.getUTCMonth() - b.getUTCMonth());
  if (now.getUTCDate() < b.getUTCDate()) months -= 1;
  return months >= 0 ? months : null;
}

function ageText(months: number | null): string {
  if (months === null) return "—";
  const years = Math.floor(months / 12);
  const rest = months % 12;
  if (years === 0) return `${months} ${months === 1 ? "mese" : "mesi"}`;
  const y = `${years} ${years === 1 ? "anno" : "anni"}`;
  return rest === 0 ? y : `${y} e ${rest} mesi`;
}

const RELATIONS: Record<string, string> = { coniuge: "Coniuge / partner", figlio: "Figlio/a", genitore: "Genitore", altro: "Altro" };
const HOUSING: Record<string, string> = { proprietario: "Proprietario", affitto: "In affitto", comodato: "Comodato / ospite", altro: "Altro" };
const INTERESTS = ["casa", "famiglia", "lavoro", "mobilita", "studio", "salute", "energia"];
const TARGET_OPTIONS: { value: BonusTarget; label: string }[] = [
  { value: "persona", label: "Privato / famiglia" },
  { value: "impresa", label: "Impresa" },
  { value: "artigiano", label: "Artigiano" },
  { value: "professionista", label: "Libero professionista" },
];

const SECTIONS = [
  { id: 0, label: "Anagrafica & Residenza", icon: UserRound },
  { id: 1, label: "Nucleo familiare", icon: Home },
  { id: 2, label: "ISEE & Lavoro", icon: Landmark },
  { id: 3, label: "Interessi", icon: FolderOpen },
  { id: 4, label: "Documenti", icon: FileSignature },
] as const;

export default function Profile() {
  // Il profilo vive nel Drive dell'utente: qui si legge solo dallo stato di accesso.
  const { profile, isLoading } = useAuth();
  if (isLoading) return <div className="h-96 animate-pulse rounded-2xl bg-white/[0.05]" />;
  return <ProfileForm key={profile?.updated_at ?? "new"} initial={profile} />;
}

function ProfileForm({ initial }: { initial: UserProfile | null }) {
  // Profilo nuovo: parte dal pubblico scelto nella landing ("Sono un'impresa").
  const [form, setForm] = useState<ProfileIn>(() => {
    if (initial) return { ...EMPTY, ...initial };
    return { ...EMPTY, type: getPendingKind() ?? EMPTY.type };
  });
  // La sezione e il campo da mettere a fuoco possono arrivare dalla CTA di un
  // check del matching (`/profile?section=2&focus=isee_value`).
  const [params, setParams] = useSearchParams();
  const focus = params.get("focus");
  const [section, setSection] = useState(() => {
    const s = Number(params.get("section"));
    return Number.isInteger(s) && s >= 0 && s < SECTIONS.length ? s : 0;
  });
  const { updateProfile } = useAuth();
  const [saving, setSaving] = useState(false);
  const { data: bonuses } = useBonuses(false);

  // Completamento live del profilo in modifica; impatto sui match calcolato
  // sul profilo salvato, così i bandi in attesa restano stabili mentre si compila.
  const completeness = useMemo(() => profileCompleteness(form), [form]);
  const impact = useMemo(() => {
    const map = new Map<string, ReturnType<typeof calculateBonusMatch>>();
    for (const b of bonuses ?? []) map.set(b.id, calculateBonusMatch(initial, b));
    return missingFieldImpact(map, initial);
  }, [bonuses, initial]);
  const impactByField = useMemo(() => new Map(impact.map((i) => [i.field, i.bandi])), [impact]);

  const focusField = (key: string | null) => {
    if (!key) return;
    window.setTimeout(() => {
      const el = (document.querySelector(`[data-testid="input-${key}"]`) ??
        document.getElementById(key)) as HTMLElement | null;
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      el?.focus?.();
    }, 120);
  };

  useEffect(() => {
    if (focus) focusField(focus);
  }, [focus, section]);

  const goToField = (target: { section: number; focus?: string }) => {
    setSection(target.section);
    const next = new URLSearchParams(params);
    next.set("section", String(target.section));
    if (target.focus) next.set("focus", target.focus);
    else next.delete("focus");
    setParams(next, { replace: true });
    focusField(target.focus ?? null);
  };

  // Salvataggio nel Google Drive dell'utente: nessun dato personale sul server.
  const saveNow = async () => {
    if (!form.full_name.trim()) return;
    setSaving(true);
    try {
      // La casella disabilità è un sì/no: al salvataggio diventa un valore
      // esplicito, così il matching non la tratta più come dato mancante.
      await updateProfile({
        ...form,
        requester_disabled: Boolean(form.requester_disabled),
        updated_at: new Date().toISOString(),
      });
      // La scelta di ingresso ha fatto il suo lavoro una volta salvato il profilo.
      clearPendingKind();
      trackProfileSaved();
      toast.success("Profilo salvato nel tuo Google Drive.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Salvataggio non riuscito.");
    } finally {
      setSaving(false);
    }
  };

  const kind: UserKind = kindFromTarget(form.type) ?? "persona";
  const isBusiness = kind === "impresa";

  const set = <K extends keyof ProfileIn>(k: K, v: ProfileIn[K]) => setForm((f) => ({ ...f, [k]: v }));
  const setMember = (i: number, patch: Partial<FamilyMember>) =>
    set("family_members", form.family_members.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const num = (v: string) => (v === "" ? null : Number(v));
  const allInterests = INTERESTS.every((k) => form.interests.includes(k));

  const field = (k: keyof ProfileIn, label: string, props: React.ComponentProps<typeof Input> = {}) => (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={k} className="text-xs font-semibold uppercase tracking-wider text-muted">
        {label}
      </Label>
      <Input
        id={k}
        value={(form[k] as string | number | null) ?? ""}
        onChange={(e) => set(k, e.target.value as never)}
        className="h-11 "
        data-testid={`input-${k.replace(/_/g, "-")}`}
        {...props}
      />
    </div>
  );

  return (
    <div>
      <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between animate-rise">
        <div className="max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-accent">Il tuo spazio personale</p>
          <h1 className="mt-2 text-3xl font-bold text-ink sm:text-4xl" data-testid="profile-title">
            Profilo, ISEE &amp; Documenti
          </h1>
          <p className="mt-2 text-muted">
            Questi dati servono a valutare la compatibilità con i bonus e a precompilare le domande. Restano nel tuo
            profilo protetto.
          </p>
          <div className="mt-4 inline-flex rounded-lg bg-white/[0.05] p-1" data-testid="profile-kind-switch">
            {(["persona", "impresa"] as UserKind[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  set("type", k);
                  setPendingKind(k);
                }}
                className={cn(
                  "min-h-9 rounded-md px-3 text-sm transition-colors duration-150",
                  kind === k ? "bg-white/[0.1] font-semibold text-ink shadow-xs" : "text-muted hover:text-ink",
                )}
                data-testid={`profile-kind-${k}`}
              >
                {k === "persona" ? "Sono un cittadino" : "Sono un'impresa"}
              </button>
            ))}
          </div>
        </div>
        <Button
          onClick={() => void saveNow()}
          disabled={saving || !form.full_name.trim()}
          className="h-11 px-6"
          data-testid="btn-save-profile"
        >
          {saving ? (
            <>
              <Loader2 className="size-4 animate-spin" /> Salvataggio…
            </>
          ) : (
            "Salva profilo"
          )}
        </Button>
      </div>

      {/* Il profilo per il match: cosa è compilato, cosa manca, quanti bandi aspettano */}
      <section
        className="mb-6 rounded-2xl border border-line bg-white/[0.03] p-4 sm:p-5"
        data-testid="profile-match-card"
      >
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-[0.16em] text-accent">Il profilo per il match</p>
            <h2 className="mt-1 font-display text-lg font-bold text-ink">
              Profilo completo al {completeness.percent}%
            </h2>
            <p className="mt-1 text-sm text-muted">
              Questi dati decidono i badge del catalogo. Tocca un campo per aprirlo: quelli mancanti mostrano
              quanti bandi lo aspettano.
            </p>
          </div>
          <div className="w-full sm:w-56">
            <div
              className="h-2 rounded-full bg-white/[0.08]"
              role="progressbar"
              aria-valuenow={completeness.percent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Completamento del profilo per il match"
            >
              <div className="h-2 rounded-full bg-accent" style={{ width: `${completeness.percent}%` }} />
            </div>
            <p className="mt-1.5 text-right font-mono text-xs text-dim" data-testid="profile-match-progress">
              {completeness.done}/{completeness.total} dati
            </p>
          </div>
        </div>
        <ul className="mt-4 flex flex-wrap gap-2" data-testid="profile-match-fields">
          {completeness.fields.map((f) => {
            const bandi = impactByField.get(f.field) ?? 0;
            return (
              <li key={f.field}>
                <button
                  type="button"
                  onClick={() => goToField({ section: f.section, focus: f.focus })}
                  className={cn(
                    "flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-colors duration-150",
                    f.done
                      ? "border-positive/30 bg-positive/10 text-positive hover:border-positive/50"
                      : "border-signal/40 bg-signal/10 text-signal hover:border-accent/50 hover:text-accent",
                  )}
                  data-testid={`profile-match-field-${f.field}`}
                  data-done={f.done}
                >
                  {f.done ? <Check className="size-3.5" aria-hidden="true" /> : <Plus className="size-3.5" aria-hidden="true" />}
                  {f.label}
                  {f.done && <span className="sr-only"> compilato</span>}
                  {!f.done && bandi > 0 && (
                    <span className="font-mono text-[11px] font-normal">· {bandi} {bandi === 1 ? "bando" : "bandi"}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </section>

      <NotificationsCard />

      {/* Navigazione sezioni */}
      <nav className="mb-6 grid grid-cols-2 gap-2 sm:grid-cols-5" data-testid="profile-sections-nav">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setSection(s.id)}
            className={cn(
              "flex min-h-12 items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors duration-150",
              section === s.id
                ? "border-accent/50 bg-accent/12 font-semibold text-ink shadow-[0_0_20px_-10px_rgba(28,96,215,0.7)]"
                : "border-line bg-white/[0.03] text-muted hover:border-line-strong hover:text-ink",
            )}
            data-testid={`profile-section-${s.id}`}
          >
            <s.icon className="size-4 shrink-0" />
            {s.label}
          </button>
        ))}
      </nav>

      {/* Sezione 1: Anagrafica e residenza */}
      {section === 0 && (
        <section className="panel rounded-2xl p-5 sm:p-8" data-testid="profile-section-anagrafica">
          <h2 className="mb-6 text-xl font-bold">{isBusiness ? "1 · Anagrafica e Sede" : "1 · Anagrafica e Residenza"}</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {field("full_name", "Nome e cognome *", { required: true, placeholder: "Mario Rossi" })}
            {field("fiscal_code", "Codice fiscale", { placeholder: "RSSMRA80A01H501U", className: " h-11 font-mono uppercase" })}
            {field("birth_date", "Data di nascita", { type: "date" })}
            {field("birth_place", "Luogo di nascita")}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="education" className="text-xs font-semibold uppercase tracking-wider text-muted">
                Titolo di studio
              </Label>
              <Select
                value={form.education || ""}
                onValueChange={(v: string) => set("education", v as EducationLevel)}
              >
                <SelectTrigger id="education" className="h-11 w-full" data-testid="input-education">
                  <SelectValue placeholder="Seleziona…" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(EDUCATION_LABEL).map(([k, l]) => (
                    <SelectItem key={k} value={k} data-testid={`education-option-${k}`}>{l}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted">Serve ai bandi che chiedono laurea, diploma o ITS Academy.</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="citizenship" className="text-xs font-semibold uppercase tracking-wider text-muted">
                Cittadinanza
              </Label>
              <Select
                value={form.citizenship || ""}
                onValueChange={(v: string) => set("citizenship", v as Citizenship)}
              >
                <SelectTrigger id="citizenship" className="h-11 w-full" data-testid="input-citizenship">
                  <SelectValue placeholder="Seleziona…" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(CITIZENSHIP_LABEL).map(([k, l]) => (
                    <SelectItem key={k} value={k} data-testid={`citizenship-option-${k}`}>{l}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted">
                Serve ai bandi che chiedono il permesso di soggiorno ai cittadini non UE.
              </p>
            </div>
            {field("address", isBusiness ? "Sede legale (indirizzo)" : "Indirizzo di residenza", { placeholder: "Via Roma 1" })}
            <ComuneAutocomplete
              label={isBusiness ? "Comune sede" : "Comune"}
              city={form.city}
              code={form.city_code}
              placeholder="Genova"
              testId="input-city"
              onText={(text) => setForm((f) => ({ ...f, city: text, city_code: "" }))}
              onSelect={(comune) =>
                setForm((f) => ({
                  ...f,
                  city: comune.name,
                  city_code: comune.code,
                  province: comune.province,
                  region: comune.region,
                }))
              }
            />
            {field("province", "Provincia", { placeholder: "GE" })}
            {field("region", "Regione", { placeholder: "Liguria" })}
            {field("postal_code", "CAP")}
            {field("phone", "Telefono", { type: "tel" })}
            {field("email", "Email", { type: "email" })}
          </div>
          <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-line bg-white/[0.03] p-3">
            <Checkbox
              id="requester_disabled"
              checked={Boolean(form.requester_disabled)}
              onCheckedChange={(v) => set("requester_disabled", Boolean(v))}
              data-testid="checkbox-requester-disabled"
            />
            <div>
              <Label htmlFor="requester_disabled" className="cursor-pointer text-sm font-medium text-ink">
                Persona con disabilità o invalidità riconosciuta
              </Label>
              <p className="text-xs text-muted">
                Serve ai bandi riservati a persone con disabilità o invalidità. Se non è il tuo caso, lascia la
                casella vuota.
              </p>
            </div>
          </div>
          <p className="mt-4 rounded-lg border border-line bg-white/[0.03] p-3 text-sm text-muted">
            📍 Scegli il comune dall'elenco: provincia e regione si compilano da sole e il matching confronta il codice
            ISTAT, così un refuso non ti esclude dai bandi locali.
          </p>
        </section>
      )}

      {/* Sezione 2: Nucleo familiare */}
      {section === 1 && (
        <section className="panel flex flex-col gap-4 rounded-2xl p-5 sm:p-8" data-testid="profile-section-famiglia">
          <div>
            <h2 className="text-xl font-bold">2 · Nucleo Familiare e Figli</h2>
            <p className="mt-1 text-sm text-muted">
              Aggiungi i componenti del nucleo oltre a te (coniuge, figli, altri conviventi).
            </p>
          </div>
          {form.family_members.map((m, i) => (
            <div key={i} className="rounded-xl border border-line bg-white/[0.03] p-4" data-testid={`family-member-${i}`}>
              <div className="grid gap-3 sm:grid-cols-4">
                <Input
                  placeholder="Nome"
                  value={m.name}
                  onChange={(e) => setMember(i, { name: e.target.value })}
                  className="h-11 "
                  data-testid={`input-member-name-${i}`}
                />
                <Select value={m.relation} onValueChange={(v: string) => setMember(i, { relation: v })}>
                  <SelectTrigger className="h-11 w-full" data-testid={`select-member-relation-${i}`}>
                    <SelectValue placeholder="Parentela" />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(RELATIONS).map(([k, l]) => (
                      <SelectItem key={k} value={k}>{l}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  type="date"
                  value={m.birth_date}
                  onChange={(e) => setMember(i, { birth_date: e.target.value })}
                  className="h-11 "
                  data-testid={`input-member-birth-${i}`}
                />
                <Input
                  placeholder="Codice fiscale"
                  value={m.fiscal_code}
                  onChange={(e) => setMember(i, { fiscal_code: e.target.value })}
                  className=" h-11 font-mono uppercase"
                  data-testid={`input-member-cf-${i}`}
                />
              </div>
              {m.birth_date && (
                <p className="mt-2 text-xs text-muted" data-testid={`member-age-${i}`}>
                  Età: <span className="font-semibold text-ink">{ageText(ageMonths(m.birth_date))}</span>
                  {m.relation === "figlio" && (ageMonths(m.birth_date) ?? 99) < 36 && (
                    <span className="ml-2 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-accent">
                      fascia asilo nido
                    </span>
                  )}
                  {m.relation === "figlio" && (ageMonths(m.birth_date) ?? 0) >= 216 && (
                    <span className="ml-2 rounded-full border border-line bg-white/5 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim">
                      maggiorenne
                    </span>
                  )}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-5 text-sm">
                {(["dependent", "disabled", "student"] as const).map((k) => (
                  <label key={k} className="flex items-center gap-2">
                    <Checkbox
                      checked={m[k]}
                      onCheckedChange={(v) => setMember(i, { [k]: Boolean(v) })}
                      data-testid={`checkbox-member-${k}-${i}`}
                    />
                    {{ dependent: "A carico", disabled: "Con disabilità", student: "Studente" }[k]}
                  </label>
                ))}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto text-negative"
                  onClick={() => set("family_members", form.family_members.filter((_, j) => j !== i))}
                  aria-label="Rimuovi componente"
                  data-testid={`btn-remove-member-${i}`}
                >
                  <Trash2 className="size-4" /> Rimuovi
                </Button>
              </div>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            className="h-11 self-start"
            onClick={() => set("family_members", [...form.family_members, { ...NEW_MEMBER }])}
            data-testid="btn-add-family-member"
          >
            <Plus className="size-4" /> Aggiungi componente
          </Button>
          <p className="font-mono text-xs text-muted" data-testid="family-count">
            Nucleo: {form.family_members.length + 1} componenti · {form.family_members.filter((m) => m.relation === "figlio").length} figli
          </p>
          <p
            className="rounded-lg border border-line bg-white/[0.03] p-3 text-sm text-muted"
            data-testid="family-age-hint"
          >
            🎂 La data di nascita conta: il matching esclude i bandi con limiti di età non rispettati. Per l’asilo nido
            serve un figlio sotto i 3 anni; molti bonus chiedono figli minorenni o un’età minima del richiedente.
          </p>
        </section>
      )}

      {/* Sezione 3: ISEE e lavoro */}
      {section === 2 && (
        <section className="panel rounded-2xl p-5 sm:p-8" data-testid="profile-section-economia">
          <h2 className="mb-6 text-xl font-bold">
            {isBusiness ? "3 · Dati economici dell'attività" : "3 · Parametri Economici (ISEE e Lavoro)"}
          </h2>
          <div className="mb-4 flex flex-col gap-1.5">
            <Label className="text-xs font-semibold uppercase tracking-wider text-muted">Soggetto richiedente</Label>
            <Select value={form.type ?? "persona"} onValueChange={(v: string) => set("type", v as BonusTarget)}>
              <SelectTrigger className="h-11 w-full sm:w-72" data-testid="select-profile-type">
                <SelectValue placeholder="Seleziona…" />
              </SelectTrigger>
              <SelectContent>
                {TARGET_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value} data-testid={`profile-type-option-${o.value}`}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted">
              Il matching scarta i bandi riservati a un altro pubblico. Imprese, artigiani e professionisti vedono anche
              gli avvisi per le attività economiche.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {field("isee_value", isBusiness ? "Valore ISEE (se richiesto)" : "Valore ISEE (€)", {
              type: "number",
              min: 0,
              step: "0.01",
              value: form.isee_value ?? "",
              onChange: (e) => set("isee_value", num(e.target.value)),
              placeholder: "es. 18500",
            })}
            {field("annual_income", isBusiness ? "Fatturato annuo (€)" : "Reddito annuo lordo (€)", {
              type: "number",
              min: 0,
              value: form.annual_income ?? "",
              onChange: (e) => set("annual_income", num(e.target.value)),
            })}
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs font-semibold uppercase tracking-wider text-muted">Condizione lavorativa</Label>
              <Select value={form.employment_status} onValueChange={(v: string) => set("employment_status", v)}>
                <SelectTrigger className="h-11 w-full" data-testid="select-employment-status">
                  <SelectValue placeholder="Seleziona…" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(EMPLOYMENT_LABEL).map(([k, l]) => (
                    <SelectItem key={k} value={k} data-testid={`employment-option-${k}`}>{l}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs font-semibold uppercase tracking-wider text-muted">Abitazione</Label>
              <Select value={form.housing} onValueChange={(v: string) => set("housing", v)}>
                <SelectTrigger id="housing" className="h-11 w-full" data-testid="select-housing">
                  <SelectValue placeholder="Seleziona…" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(HOUSING).map(([k, l]) => (
                    <SelectItem key={k} value={k}>{l}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="sm:col-span-2">
              {field("iban", "IBAN per l'accredito", { placeholder: "IT60X0542811101000000123456", className: " h-11 font-mono uppercase" })}
            </div>
            {isBusiness && (
              <div className="sm:col-span-2 rounded-xl border border-line bg-white/[0.03] p-4" data-testid="business-fields">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted">Dati impresa</p>
                <div className="mt-3 flex flex-col gap-4">
                  <div className="flex items-start gap-2.5">
                    <Checkbox
                      id="business_registered"
                      checked={form.business_registered === true}
                      onCheckedChange={(v) => set("business_registered", Boolean(v))}
                      data-testid="checkbox-business-registered"
                    />
                    <div>
                      <Label htmlFor="business_registered" className="cursor-pointer text-sm font-medium text-ink">
                        Iscritta al Registro delle Imprese
                      </Label>
                      <p className="text-xs text-muted">
                        Serve ai bandi riservati alle imprese iscritte al Registro delle Imprese.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="business" className="text-xs font-semibold uppercase tracking-wider text-muted">
                      Codice ATECO dell'attività
                    </Label>
                    <Input
                      id="business"
                      value={form.business_ateco ?? ""}
                      onChange={(e) => set("business_ateco", e.target.value)}
                      placeholder="es. 79.11.00"
                      className="h-11 font-mono"
                      data-testid="input-business"
                    />
                    <p className="text-xs text-muted">
                      È il codice a 4-6 cifre della tua attività (es. 79.11.00 agenzia di viaggio). Serve ai bandi che
                      chiedono un settore specifico.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Sezione 4: Interessi */}
      {section === 3 && (
        <section className="panel flex flex-col gap-5 rounded-2xl p-5 sm:p-8" data-testid="profile-section-interessi">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-xl font-bold">4 · Categorie e Aree d'Interesse</h2>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => set("interests", allInterests ? [] : [...INTERESTS])}
              data-testid="btn-select-all-interests"
            >
              {allInterests ? "Deseleziona tutto" : "Seleziona tutto"}
            </Button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {INTERESTS.map((k) => {
              const on = form.interests.includes(k);
              return (
                <label
                  key={k}
                  className={cn(
                    "flex min-h-12 cursor-pointer items-center gap-3 rounded-lg border px-4 transition-colors duration-150",
                    on ? "border-accent/50 bg-accent/12" : "border-line bg-white/[0.03] hover:border-line-strong",
                  )}
                >
                  <Checkbox
                    checked={on}
                    onCheckedChange={(v) =>
                      set("interests", v ? [...form.interests, k] : form.interests.filter((x) => x !== k))
                    }
                    data-testid={`checkbox-interest-${k}`}
                  />
                  <span className="text-sm font-medium">{CATEGORY_LABEL[k]}</span>
                </label>
              );
            })}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="notes" className="text-xs font-semibold uppercase tracking-wider text-muted">
              Note aggiuntive (situazioni particolari)
            </Label>
            <Textarea
              id="notes"
              value={form.notes}
              onChange={(e) => set("notes", e.target.value)}
              placeholder="es. figlio in arrivo, acquisto prima casa, invalidità civile…"
              data-testid="input-notes"
            />
          </div>
        </section>
      )}

      {/* Sezione 5: Documenti (due tab) */}
      {section === 4 && <DocumentsSection />}

      {/* Navigazione inferiore */}
      <div className="mt-8 flex items-center justify-between border-t border-line pt-5">
        <Button
          type="button"
          variant="ghost"
          disabled={section === 0}
          onClick={() => setSection((s) => Math.max(0, s - 1))}
          data-testid="btn-prev-section"
        >
          <ArrowLeft className="size-4" /> Precedente
        </Button>
        <p className="hidden text-xs text-dim sm:block">
          Sezione {section + 1} di {SECTIONS.length}
        </p>
        {section < SECTIONS.length - 1 ? (
          <Button
            onClick={() => {
              // "Avanti" salva la sezione corrente prima di passare alla successiva.
              if (form.full_name.trim()) void saveNow();
              setSection((s) => Math.min(SECTIONS.length - 1, s + 1));
            }}
            className="h-11 px-6"
            data-testid="btn-next-section"
          >
            {!form.full_name.trim() ? "Avanti" : saving ? "Salvataggio…" : "Salva e avanti"}{" "}
            <ArrowRight className="size-4" />
          </Button>
        ) : (
          <Link to="/dashboard" className={buttonVariants({ variant: "outline" })} data-testid="btn-goto-dashboard">
            Vai alla panoramica
          </Link>
        )}
      </div>
    </div>
  );
}

/* ============================================================
   Avvisi — il permesso notifiche si chiede solo su gesto esplicito
   ============================================================ */
function NotificationsCard() {
  const supported = "Notification" in window;
  const [permission, setPermission] = useState<NotificationPermission | null>(
    supported ? Notification.permission : null,
  );
  const [reminders, setReminders] = useState(remindersEnabled);

  // Nessun supporto del browser: non c'è nulla da configurare.
  if (permission === null) return null;

  const ask = async () => {
    // Chrome Android mostra il prompt solo dentro un gesto utente: è questo click.
    const result = await Notification.requestPermission();
    setPermission(result);
    if (result === "granted") toast.success("Notifiche attivate: ti avviso quando ci sono nuovi bandi.");
  };

  // Il promemoria è una notifica locale: compare quando l'app viene aperta.
  const toggleReminders = async () => {
    if (reminders) {
      setRemindersEnabled(false);
      setReminders(false);
      toast.success("Promemoria delle scadenze disattivati.");
      return;
    }
    let current = permission;
    if (current !== "granted") {
      current = await Notification.requestPermission();
      setPermission(current);
      if (current !== "granted") return;
    }
    setRemindersEnabled(true);
    setReminders(true);
    toast.success(`Promemoria attivati: un avviso ${REMINDER_DAYS} giorni prima della scadenza.`);
  };

  return (
    <div
      className="mb-6 flex flex-col gap-4 rounded-xl border border-line bg-white/[0.03] p-4"
      data-testid="notifications-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <Bell className="size-5 shrink-0 text-accent" />
        <p className="flex-1 text-sm text-muted">
          {permission === "denied"
            ? "Le notifiche sono bloccate dal browser: sbloccale dalle impostazioni del sito per riceverle."
            : "Vuoi un avviso quando il catalogo ha nuovi bandi compatibili con il tuo profilo?"}
        </p>
        {permission === "default" && (
          <Button
            type="button"
            variant="outline"
            className="h-10 shrink-0"
            onClick={() => void ask()}
            data-testid="btn-enable-notifications"
          >
            <Bell className="size-4" /> Attiva notifiche
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-center">
        <Bell className="size-5 shrink-0 text-signal" />
        <div className="flex-1">
          <p className="text-sm text-ink">Promemoria delle scadenze</p>
          <p className="text-xs text-muted">
            {permission === "denied"
              ? "Notifiche bloccate dal browser: sbloccale dalle impostazioni del sito per attivare i promemoria."
              : `Un avviso ${REMINDER_DAYS} giorni prima del termine. Compare quando apri l'app: nessun server invia notifiche ad app chiusa.`}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={reminders}
          aria-label="Promemoria delle scadenze"
          disabled={permission === "denied"}
          onClick={() => void toggleReminders()}
          data-testid="toggle-deadline-reminders"
          data-state={reminders ? "on" : "off"}
          className={cn(
            "flex h-7 w-12 shrink-0 items-center rounded-full border px-0.5 transition-colors duration-150 disabled:opacity-40",
            reminders ? "border-accent/50 bg-accent/30" : "border-line bg-white/[0.06]",
          )}
        >
          <span
            className={cn(
              "size-5 rounded-full bg-ink transition-transform duration-150",
              reminders ? "translate-x-5" : "translate-x-0",
            )}
          />
        </button>
      </div>
    </div>
  );
}

/* ============================================================
   Sezione 5 — Documenti: due tab
   ============================================================ */
function DocumentsSection() {
  const [tab, setTab] = useState<"allegati" | "moduli">("allegati");

  return (
    <section className="panel rounded-2xl p-5 sm:p-8" data-testid="profile-section-documenti">
      <h2 className="text-xl font-bold">5 · Documenti</h2>

      <div className="mt-5 flex gap-2" data-testid="documents-tabs">
        <button
          type="button"
          onClick={() => setTab("allegati")}
          className={cn(
            "flex h-10 items-center gap-2 rounded-lg border px-4 text-sm font-semibold transition-colors duration-150",
            tab === "allegati" ? "border-accent/50 bg-accent/12 text-accent" : "border-line bg-white/[0.03] text-muted hover:border-line-strong hover:text-ink",
          )}
          data-testid="tab-attachments"
        >
          <Paperclip className="size-4" /> I tuoi allegati
        </button>
        <button
          type="button"
          onClick={() => setTab("moduli")}
          className={cn(
            "flex h-10 items-center gap-2 rounded-lg border px-4 text-sm font-semibold transition-colors duration-150",
            tab === "moduli" ? "border-accent/50 bg-accent/12 text-accent" : "border-line bg-white/[0.03] text-muted hover:border-line-strong hover:text-ink",
          )}
          data-testid="tab-moduli"
        >
          <FileSignature className="size-4" /> I tuoi moduli pronti
        </button>
      </div>

      <div className="mt-5">{tab === "allegati" ? <AttachmentsTab /> : <ModuliTab />}</div>
    </section>
  );
}

/* ---------- Tab 1: allegati (upload PDF ISEE, carta d'identità…) ---------- */
function AttachmentsTab() {
  const { data: attachments } = useAttachments();
  const upload = useUploadAttachment();
  const del = useDeleteAttachment();
  const open = useOpenAttachment();
  const inputRef = useRef<HTMLInputElement>(null);
  const [label, setLabel] = useState("");

  const onPick = (files: FileList | null) => {
    if (!files?.length) return;
    for (const f of Array.from(files)) upload.mutate({ file: f, label });
    setLabel("");
    if (inputRef.current) inputRef.current.value = "";
  };

  return (
    <div className="flex flex-col gap-4" data-testid="attachments-tab">
      <div className="rounded-xl border border-dashed border-line bg-white/[0.03] p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1">
            <Label htmlFor="att-label" className="text-xs font-semibold uppercase tracking-wider text-muted">
              Tipo di documento
            </Label>
            <Input
              id="att-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="es. Attestazione ISEE 2026, Carta d'identità…"
              className="mt-1.5 h-11"
              data-testid="input-attachment-label"
            />
          </div>
          <input
            ref={inputRef}
            type="file"
            accept="application/pdf,.pdf"
            multiple
            className="hidden"
            onChange={(e) => onPick(e.target.files)}
            data-testid="input-attachment-file"
          />
          <Button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={upload.isPending}
            className="h-11"
            data-testid="btn-upload-attachment"
          >
            <Upload className="size-4" /> {upload.isPending ? "Caricamento…" : "Carica PDF"}
          </Button>
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-xs text-muted">
          <Lock className="size-3.5" /> Solo PDF, max 10 MB. I file sono nel tuo archivio privato, visibili solo a te.
        </p>
      </div>

      {(attachments ?? []).length === 0 ? (
        <p className="rounded-xl border border-line p-6 text-center text-sm text-muted" data-testid="attachments-empty">
          Nessun allegato caricato. Carica l'attestazione ISEE e la carta d'identità per averli sempre pronti quando
          presenti una domanda.
        </p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="attachments-list">
          {(attachments ?? []).map((a) => (
            <li key={a.id} className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.03] p-3" data-testid="attachment-row">
              <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-accent/12">
                <FileText className="size-5 text-accent" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-ink">{a.label || a.name}</p>
                <p className="truncate font-mono text-xs text-muted">
                  {a.name} · {fmtDateTime(a.created_at)}
                  {a.size > 0 ? ` · ${(a.size / 1024).toFixed(0)} KB` : ""}
                </p>
              </div>
              <Button variant="ghost" size="sm" onClick={() => open.mutate(a)} disabled={open.isPending} data-testid="btn-open-attachment">
                <Download className="size-4" /> Apri
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="text-negative"
                onClick={() => del.mutate(a)}
                disabled={del.isPending}
                aria-label={`Elimina ${a.label || a.name}`}
                data-testid="btn-delete-attachment"
              >
                <Trash2 className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ---------- Tab 2: moduli pronti (pratiche precompilate) ---------- */
function ModuliTab() {
  const { data: docs, isError } = useDocuments();

  return (
    <div className="flex flex-col gap-4" data-testid="moduli-tab">
      {isError && <p className="text-sm text-muted">Documenti non disponibili al momento.</p>}
      {docs && docs.length === 0 && (
        <div className="rounded-xl border border-dashed border-line bg-white/[0.03] p-8 text-center" data-testid="moduli-empty">
          <FolderOpen className="mx-auto size-10 text-dim" />
          <p className="mt-3 font-medium">Nessuna pratica ancora</p>
          <p className="mt-1 text-sm text-muted">Dal catalogo, premi "Prepara documenti" su un bonus idoneo.</p>
          <Link to="/bonus" className={cn(buttonVariants(), "mt-5")} data-testid="moduli-go-bonus">
            Vai al catalogo
          </Link>
        </div>
      )}
      <div className="flex flex-col gap-4" data-testid="moduli-list">
        {(docs ?? []).map((d) => (
          <FolderCard key={d.id} doc={d} />
        ))}
      </div>
    </div>
  );
}

function FolderCard({ doc: d }: { doc: import("@/lib/types").DocumentFolder }) {
  const upd = useUpdateDocStatus();
  const del = useDeleteDoc();
  const dl = useDownloadDoc();
  return (
    <article className="rounded-xl border border-line bg-white/[0.03] p-5 animate-rise" data-testid="document-folder-card">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex gap-4">
          <div className="grid size-12 shrink-0 place-items-center rounded-lg bg-accent/12">
            <FolderOpen className="size-6 text-accent" />
          </div>
          <div>
            <h3 className="text-lg font-bold leading-snug" data-testid="document-folder-title">{d.bonus_title}</h3>
            <p className="text-sm text-muted">
              {d.authority} · preparata il <span className="font-mono">{fmtDate(d.created_at)}</span>
            </p>
          </div>
        </div>
        <Select value={d.status} onValueChange={(v: string) => upd.mutate({ id: d.id, status: v as import("@/lib/types").DocStatus })}>
          <SelectTrigger className="h-10 w-full sm:w-44" data-testid="select-document-status">
            <SelectValue placeholder="Stato" />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(DOC_STATUS_LABEL) as import("@/lib/types").DocStatus[]).map((k) => (
              <SelectItem key={k} value={k} data-testid={`document-status-option-${k}`}>{DOC_STATUS_LABEL[k]}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-[1fr_1fr]">
        <div className="flex flex-col gap-2">
          {d.files.map((f) => (
            <button
              key={f.name}
              onClick={() => dl.mutate({ doc: d, kind: f.kind })}
              disabled={dl.isPending}
              className="group flex items-center gap-3 rounded-lg border border-line px-3 py-2.5 text-left transition-colors duration-150 hover:border-accent/50 hover:bg-accent/10"
              data-testid={f.kind === "pdf" ? "btn-download-pdf" : "btn-download-docx"}
            >
              {f.kind === "pdf" ? <FileText className="size-5 text-negative" /> : <Download className="size-5 text-accent" />}
              <span className="min-w-0 flex-1 truncate font-mono text-sm">{f.name}</span>
              <Download className="size-4 text-dim group-hover:text-accent" />
            </button>
          ))}
          <div className="mt-1">
            <Button
              variant="ghost"
              className="text-negative"
              onClick={() => del.mutate(d.id)}
              disabled={del.isPending}
              aria-label="Elimina cartella"
              data-testid="btn-delete-folder"
            >
              <Trash2 className="size-4" /> Elimina
            </Button>
          </div>
        </div>
        <div className="rounded-lg border border-line bg-white/[0.03] p-4 text-sm">
          {d.attachments.length > 0 && (
            <>
              <p className="text-xs font-semibold uppercase tracking-wider text-muted">Allegati da preparare</p>
              <ul className="mt-2 space-y-1 text-muted" data-testid="document-attachments">
                {d.attachments.map((a) => (
                  <li key={a} className="flex gap-2"><span className="text-dim">☐</span>{a}</li>
                ))}
              </ul>
            </>
          )}
          {d.submission_notes && (
            <>
              <p className="mt-4 text-xs font-semibold uppercase tracking-wider text-muted">Come presentare</p>
              <p className="mt-1 text-muted" data-testid="document-submission-notes">{d.submission_notes}</p>
            </>
          )}
        </div>
      </div>
    </article>
  );
}
