import { createHash, randomBytes } from "node:crypto";
import { canBeMatched, isBusinessDomain } from "@thenetwork/core";
import { peonSearchAreas, peonSearchModes, peonSearchOwner } from "../../core/src/generated/peonCandidateSearch.ts";
import { gigDraftTtlMs, gigRateAllowed, type GigRateUnit } from "../../core/src/generated/peonGig.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  GIG_CATEGORIES,
  GIG_SEARCH_INTENT,
  T,
  type GigCategory,
  type GigRateUnitSlug,
} from "../../engine/src/packs/business/schema.ts";
import type { Accounts } from "../../platform/src/accounts.ts";
import { detectGigScam, parseNaturalGigIntent } from "../src/gigs.ts";
import { memberCommandOwner, type MemberCommandOwner } from "./member-command.ts";
import { currentStaffHold } from "./staff-safety-holds.ts";

export interface GigSearchTerms {
  categories: GigCategory[];
  rateUnit?: GigRateUnitSlug;
  floorCents?: number;
  modes: string[];
  areas: string[];
  skills: string[];
}

export type GigSearchCommand =
  | { kind: "draft"; terms?: GigSearchTerms }
  | { kind: "confirm" | "cancel"; reference: string };

type GigSearchAccounts = Pick<Accounts, "activeMembership" | "lowestAge">;
type GigDraftRow = { reference: string; terms: GigSearchTerms; staged_at: Date };

const gigSearchTag = "peon:gig_worker_search";
const newGigReference = () => `gig_${Array.from(randomBytes(8).toString("hex"), digit => "abcdefghijklmnop"[Number.parseInt(digit, 16)]).join("")}`;
const idOf = (value: string) => value.trim().toLowerCase().replaceAll(/\s+/g, "_");
const label = (id: string) => id.replaceAll("_", " ");
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

const RATE_UNIT_TO_SPEC: Readonly<Record<GigRateUnitSlug, GigRateUnit>> = {
  fixed: "GigFixed",
  hourly: "GigHourly",
  daily: "GigDaily",
};

const isGigCategory = (v: string): v is GigCategory => (GIG_CATEGORIES as readonly string[]).includes(v);

function parseGigFloor(value: string): { unit: GigRateUnitSlug; cents: number } | undefined {
  const m = /^\$(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:\/\s*(hr|hour|day)|(hourly|daily|fixed))?$/i.exec(value.trim());
  if (!m) return undefined;
  const cents = Math.round(Number(m[1]!.replaceAll(",", "")) * 100);
  if (!Number.isSafeInteger(cents)) return undefined;
  const rawUnit = (m[2] ?? m[3] ?? "hourly").toLowerCase();
  const unit: GigRateUnitSlug = rawUnit === "hr" || rawUnit === "hour" || rawUnit === "hourly"
    ? "hourly"
    : rawUnit === "day" || rawUnit === "daily"
      ? "daily"
      : "fixed";
  if (!gigRateAllowed(RATE_UNIT_TO_SPEC[unit], cents)) return undefined;
  return { unit, cents };
}

function gigFieldsOf(text: string): GigSearchTerms | undefined {
  if (detectGigScam(text)) return undefined;
  const [catRaw, ...inputs] = text.split(";").map(part => part.trim());
  if (!catRaw || inputs.length > 5) return undefined;
  const categories = [...new Set(catRaw.split(",").map(idOf))];
  if (!categories.length || categories.length > 4 || !categories.every(isGigCategory)) return undefined;

  const fields = new Map<string, string>();
  for (const field of inputs) {
    const match = /^(rate|mode|areas|skills) (.+)$/.exec(field);
    if (!match || fields.has(match[1]!)) return undefined;
    fields.set(match[1]!, match[2]!);
  }

  let rateUnit: GigRateUnitSlug | undefined;
  let floorCents: number | undefined;
  const rateRaw = fields.get("rate");
  if (rateRaw !== undefined) {
    const parsed = parseGigFloor(rateRaw);
    if (!parsed) return undefined;
    rateUnit = parsed.unit;
    floorCents = parsed.cents;
  }

  const list = (key: string) => fields.get(key)?.split(",").map(idOf).filter(Boolean) ?? [];
  const modesRaw = [...new Set(list("mode").map(m => (m === "in_person" ? "onsite" : m)))];
  const modes = modesRaw.length ? modesRaw : ["onsite", "remote"];
  const areas = [...new Set(list("areas"))];
  const skills = [...new Set(list("skills"))];

  if (!modes.every(m => peonSearchModes.includes(m))) return undefined;
  if (!areas.every(a => peonSearchAreas.includes(a))) return undefined;
  if (modes.some(m => m !== "remote") && areas.length === 0) return undefined;
  if (skills.length > 8 || skills.some(s => !/^[a-z0-9_]{1,40}$/.test(s))) return undefined;

  return {
    categories,
    ...(rateUnit !== undefined && floorCents !== undefined ? { rateUnit, floorCents } : {}),
    modes,
    areas,
    skills,
  };
}

function naturalGigSearchTerms(rawText: string, normalized: string): GigSearchTerms | undefined {
  const intent = parseNaturalGigIntent(rawText);
  if (!intent) return undefined;
  const category: GigCategory = intent.category && isGigCategory(intent.category) ? intent.category : "general_task";
  const areas = peonSearchAreas.filter(area => {
    const spaced = area.replaceAll("_", " ");
    return normalized.includes(spaced) || normalized.includes(area);
  }).slice(0, 3);
  const modes: string[] = [];
  if (intent.mode && peonSearchModes.includes(intent.mode)) {
    if (intent.mode === "remote" || areas.length > 0) modes.push(intent.mode);
  }
  if (modes.length === 0) {
    modes.push(...(areas.length > 0 ? ["onsite", "remote"] : ["remote"]));
  }
  let rateUnit = intent.rateUnit;
  let floorCents = intent.rateMinCents;
  if (rateUnit && floorCents !== undefined && !gigRateAllowed(RATE_UNIT_TO_SPEC[rateUnit], floorCents)) {
    rateUnit = undefined;
    floorCents = undefined;
  }
  const skills = intent.skills
    .map(idOf)
    .filter(s => /^[a-z0-9_]{1,40}$/.test(s))
    .slice(0, 8);
  return {
    categories: [category],
    ...(rateUnit && floorCents !== undefined ? { rateUnit, floorCents } : {}),
    modes,
    areas,
    skills,
  };
}

const THANKS_HEAD = /^(?:(?:thanks|thank you)(?: (?:so much|very much|a lot))?|thx|ty|please|pls)[, ]+/;

export function peonGigSearchCommand(text: string): GigSearchCommand | undefined {
  const normalized = text.normalize("NFKC").trim().toLowerCase().replaceAll(/\s+/g, " ")
    .replace(THANKS_HEAD, "")
    .replace(/^((?:confirm |cancel )?)peon gig search(?=\s|$)/, "$1gig search");
  const action = /^(confirm|cancel) gig search (gig_[a-p]{16})\.?$/.exec(normalized);
  if (action) return { kind: action[1] === "confirm" ? "confirm" : "cancel", reference: action[2]! };
  const draftText = normalized.replace(/[.!]$/, "").replace(/^peon gig search(?=\s|$)/, "gig search");
  if (draftText === "gig search") return { kind: "draft" };
  if (draftText.startsWith("gig search ")) return { kind: "draft", terms: gigFieldsOf(draftText.slice("gig search ".length)) };
  const natural = naturalGigSearchTerms(text, draftText);
  if (natural) return { kind: "draft", terms: natural };
  return undefined;
}

export const namesPeonGigSearch = (text: string) =>
  /^(?:(?:confirm|cancel) )?peon gig search(?:\s|$|[.!]$)/i.test(
    text.trim().toLowerCase().replace(/\s+/g, " ").replace(THANKS_HEAD, ""),
  ) && !!peonGigSearchCommand(text);

export async function peonGigSearchCurrentOwner(tx: SQL, accounts: GigSearchAccounts, owner: MemberCommandOwner): Promise<boolean> {
  if (!isBusinessDomain(owner.app.id)) return false;
  const [locked] = await tx<{ id: string }[]>`select person.id::text as id from platform.people person
    join platform.phone_identities phone on phone.person_id=person.id and phone.e164=${owner.e164} and phone.hold is null
    where person.deleted_at is null for update of person for share of phone`;
  if (!locked) return false;
  const binding = await memberCommandOwner(tx, accounts, owner);
  if (!binding?.member || binding.person.id !== locked.id) return false;
  const hold = await currentStaffHold(tx, owner.app.id, binding.person.id);
  return peonSearchOwner(
    owner.app.id,
    true,
    !hold.local && !hold.global,
    canBeMatched(await accounts.lowestAge(owner.e164, binding.person)),
    binding.member.prefs.categoriesOptIn?.includes("professional") === true,
  );
}

const gigHelp = "To draft a Peon gig search, send something like PEON GIG SEARCH photography; rate $75/hr; mode onsite; areas manhattan, brooklyn; skills portraits. Supported categories: creative, dev_design, labor_moving, event_staff, tutoring, photography, audio_video, writing_ops, general_task.";
const gigStale = "That gig search draft is no longer available. Send PEON GIG SEARCH to start again.";

function readBackGig(terms: GigSearchTerms, reference: string): string {
  const lines = [
    `Gig search: ${terms.categories.map(label).join(", ")}.`,
    terms.floorCents !== undefined && terms.rateUnit
      ? `Minimum rate: ${dollars.format(terms.floorCents / 100)} (${terms.rateUnit}).`
      : "Any transparent paid rate.",
    `Work modes: ${terms.modes.join(", ")}.`,
  ];
  if (terms.areas.length) lines.push(`Areas: ${terms.areas.map(label).join(", ")}.`);
  if (terms.skills.length) lines.push(`Skills: ${terms.skills.map(label).join(", ")}.`);
  lines.push(`To save these details for gig matching, reply CONFIRM PEON GIG SEARCH ${reference}.`);
  return lines.join("\n");
}

function gigTurnCurrent(received: number, now: number): boolean {
  return received >= 0 && received <= now && now - received < gigDraftTtlMs;
}

function gigDraftConfirmable(sameRef: boolean, staged: number, received: number, now: number): boolean {
  return sameRef && staged >= 0 && staged <= received && received <= now && now - staged < gigDraftTtlMs;
}

async function saveGigSearch(tx: SQL, memberId: string, draft: GigDraftRow, now: number): Promise<void> {
  const at = new Date(now);
  const terms = draft.terms;
  const digest = createHash("sha256").update(draft.reference).digest("hex");
  await tx`update network.intents set status='closed' where app_id='peon' and member_id=${memberId}
    and details=${GIG_SEARCH_INTENT} and status<>'closed'`;
  await tx`insert into network.intents (app_id,id,member_id,objective,category,details,horizon_days,status,created_at)
    values ('peon',${`${memberId}:peon:gig_search:${digest}`},${memberId},${`Find gigs in ${terms.categories.map(label).join(", ")}`},'professional',${GIG_SEARCH_INTENT},30,'active',${at})`;
  await tx`delete from network.facets where app_id='peon' and member_id=${memberId} and ${gigSearchTag}=any(tags)`;
  const fact = (key: string, kind: string, value: string, tags: string[], scope = "matchable") => tx`insert into network.facets
    (app_id,id,member_id,kind,value,tags,privacy_scope,provenance,source,confidence,status,valid_from)
    values ('peon',${`${memberId}:peon:gig_worker:${key}`},${memberId},${kind},${value},${tx.array([...tags, gigSearchTag], "TEXT")},${scope},'said','chat',0.9,'confirmed',${at})`;
  await fact("cats", "goal", `Gig work: ${terms.categories.map(label).join(", ")}`, [
    `${T.entity}gig_worker`,
    ...terms.categories.map(c => `${T.gigCategory}${c}`),
  ]);
  await fact("prefs", "preference", "Confirmed gig preferences", [
    ...(terms.rateUnit && terms.floorCents !== undefined ? [`${T.gigFloor}${terms.rateUnit}:${terms.floorCents}`] : []),
    ...terms.modes.map(m => `${T.mode}${m}`),
    ...terms.areas.map(a => `${T.area}${a}`),
  ]);
  for (const skill of terms.skills) {
    await fact(`skill_${skill}`, "skill", label(skill), [`${T.skill}${skill}:3`]);
  }
}

export async function applyPeonGigSearchCommand(
  tx: SQL,
  accounts: GigSearchAccounts,
  owner: MemberCommandOwner,
  command: GigSearchCommand,
  received: number,
  now: number,
): Promise<string | undefined> {
  if (!gigTurnCurrent(received, now) || !await peonGigSearchCurrentOwner(tx, accounts, owner)) return undefined;
  const id = owner.memberId;
  if (command.kind === "draft") {
    if (!command.terms) return gigHelp;
    const reference = newGigReference();
    await tx`insert into network.peon_gig_drafts (app_id,member_id,reference,terms,staged_at)
      values ('peon',${id},${reference},${command.terms}::jsonb,${new Date(now)})
      on conflict (app_id,member_id) do update set reference=excluded.reference,terms=excluded.terms,staged_at=excluded.staged_at`;
    return readBackGig(command.terms, reference);
  }
  const [draft] = await tx<GigDraftRow[]>`select reference,terms,staged_at from network.peon_gig_drafts
    where app_id='peon' and member_id=${id} for update`;
  if (!draft || !gigDraftConfirmable(draft.reference === command.reference, new Date(draft.staged_at).getTime(), received, now)) {
    return gigStale;
  }
  await tx`delete from network.peon_gig_drafts where app_id='peon' and member_id=${id}`;
  if (command.kind === "cancel") return "I discarded that gig search draft.";
  await saveGigSearch(tx, id, draft, now);
  return "I saved your Peon gig search. I'll ask you before any introduction.";
}

export async function peonGigSearchReplyCurrent(tx: SQL, accounts: GigSearchAccounts, owner: MemberCommandOwner,
  command: GigSearchCommand, reply: string, now: number): Promise<boolean> {
  if (!await peonGigSearchCurrentOwner(tx, accounts, owner)) return false;
  if (command.kind !== "draft" || !command.terms) return true;
  const [draft] = await tx<GigDraftRow[]>`select reference,terms,staged_at from network.peon_gig_drafts
    where app_id='peon' and member_id=${owner.memberId}`;
  return !!draft && gigDraftConfirmable(true, new Date(draft.staged_at).getTime(), now, now)
    && reply === readBackGig(draft.terms, draft.reference);
}

export async function purgePeonGigDrafts(tx: SQL, now: number): Promise<void> {
  await tx`delete from network.peon_gig_drafts where app_id='peon' and staged_at<=${new Date(now - gigDraftTtlMs)}`;
}
