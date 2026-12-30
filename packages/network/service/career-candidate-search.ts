import { createHash, randomBytes } from "node:crypto";
import { canBeMatched, isCareerDomain } from "@thenetwork/core";
import {
  careerSearchAreas, careerSearchConfirmable, careerSearchDraftMs, careerSearchHorizonDays, careerSearchJobTypeAllowed, careerSearchModes, careerSearchOwner,
  careerSearchRoles, careerSearchSkillAllowed, careerSearchSkills, careerSearchStartAllowed, careerSearchTermsAllowed,
  careerSearchTurnCurrent,
} from "@thenetwork/core/rules/careerCandidateSearch";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { careerCompanyKey, SEARCH_INTENT, T } from "../../engine/src/packs/career/schema.ts";
import type { Accounts } from "@thenetwork/platform/accounts";
import { memberCommandOwner, type MemberCommandOwner } from "./member-command.ts";
import { currentStaffHold } from "./staff-safety-holds.ts";

type Skill = { id: string; level: number };
interface CandidateTerms {
  role: string;
  level: number;
  floorCents: number;
  modes: string[];
  areas: string[];
  skills: Skill[];
  exclude: string[];
  jobType?: string;
  sponsor?: boolean;
  startWeeks?: number;
}
type SearchCommand = { kind: "draft"; terms?: CandidateTerms } | { kind: "confirm" | "cancel"; reference: string };
type SearchAccounts = Pick<Accounts, "activeMembership" | "lowestAge">;
type DraftRow = { reference: string; terms: CandidateTerms; staged_at: Date };

const candidateSearchTag = "career:candidate_search";
const newReference = () => `search_${Array.from(randomBytes(8).toString("hex"), digit => "abcdefghijklmnop"[Number.parseInt(digit, 16)]).join("")}`;
const idOf = (value: string) => value.trim().toLowerCase().replaceAll(/\s+/g, "_");
const label = (id: string) => id.replaceAll("_", " ");
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function annualPayFloorCents(value: string): number | undefined {
  if (value === "none") return 0;
  const amount = /^\$(\d{1,6}|\d{1,3}(?:,\d{3}){1,2})(?:\.(\d{1,3}))?(k)?$/.exec(value);
  if (!amount || (!amount[3] && (amount[2]?.length ?? 0) > 2)) return;
  const number = Number([amount[1]!.replaceAll(",", ""), amount[2]].filter(Boolean).join("."));
  return Math.round(number * (amount[3] ? 100_000 : 100));
}

function fieldsOf(text: string): CandidateTerms | undefined {
  const [title, ...inputs] = text.split(";").map(part => part.trim());
  if (!title || inputs.length > 9) return;
  const role = idOf(title), fields = new Map<string, string>();
  for (const field of inputs) {
    const match = /^(level|minimum|mode|areas|skills|exclude|sponsorship|start|type) (.+)$/.exec(field);
    if (!match || fields.has(match[1]!)) return;
    fields.set(match[1]!, match[2]!);
  }
  const levelText = fields.get("level"), payText = fields.get("minimum");
  const level = levelText && /^\d$/.test(levelText) ? Number(levelText) : NaN;
  const floorCents = payText === undefined ? undefined : annualPayFloorCents(payText);
  const list = (key: string) => fields.get(key)?.split(",").map(idOf) ?? [];
  const modes = [...new Set(list("mode"))], areas = [...new Set(list("areas"))];
  const companies = fields.get("exclude")?.split("|").map(company => company.trim()) ?? [];
  const exclude = [...new Set(companies.map(careerCompanyKey))];
  if (!Number.isInteger(level) || floorCents === undefined || !modes.every(mode => careerSearchModes.includes(mode))
    || !areas.every(area => careerSearchAreas.includes(area)) || companies.length > 3
    || !companies.every(company => /^[\p{L}\p{N} .,&'/_-]{1,80}$/u.test(company)) || exclude.some(company => !company)) return;
  if (!careerSearchTermsAllowed(careerSearchRoles.includes(role), level, floorCents, modes.length > 0,
    modes.some(mode => mode !== "remote"), areas.length > 0)) return;
  const skills = new Map<string, Skill>();
  for (const field of list("skills")) {
    const match = /^([a-z_]+)=(\d)$/.exec(field);
    if (!match) return;
    const id = match[1]!, level = Number(match[2]);
    if (skills.has(id) || !careerSearchSkillAllowed(careerSearchSkills.includes(id), level)) return;
    skills.set(id, { id, level });
  }
  if (skills.size > 6) return;
  const sponsorText = fields.get("sponsorship");
  if (sponsorText !== undefined && sponsorText !== "yes" && sponsorText !== "no") return;
  const typeText = fields.get("type");
  const jobType = typeText !== undefined ? idOf(typeText) : undefined;
  if (jobType !== undefined && !careerSearchJobTypeAllowed(jobType)) return;
  const startText = fields.get("start");
  const start = startText !== undefined ? (/^\d{1,2}$/.test(startText) ? Number(startText) : NaN) : undefined;
  if (start !== undefined && (!Number.isInteger(start) || !careerSearchStartAllowed(start))) return;
  return { role, level, floorCents, modes, areas, skills: [...skills.values()], exclude,
    ...(jobType !== undefined ? { jobType } : {}),
    ...(sponsorText !== undefined ? { sponsor: sponsorText === "yes" } : {}), ...(start !== undefined ? { startWeeks: start } : {}) };
}

const NATURAL_CANDIDATE_SEEK_RE = /\b(?:(?:i(?:'m| am)|we(?:'re| are))?\s*(?:looking|searching|hunting)\s+for|need|want|find\s+me|seeking)\b[^.!?]{0,60}\b(?:job|role|position|work)\b/i;
const NATURAL_HIRING_GUARD_RE = /\b(?:hire|hiring|recruit(?:ing)?|post(?:ing)?\s+(?:a\s+)?job)\b/i;
const NATURAL_ROLE_HINTS: readonly [RegExp, string][] = [
  [/\b(?:software\s+engineer|frontend|backend|full[- ]?stack|react\s+dev|engineer|developer|swe)\b/i, "software_engineer"],
  [/\b(?:data\s+analyst|analytics|business\s+analyst|bi\s+analyst)\b/i, "data_analyst"],
  [/\b(?:accountant|accounting|cpa|bookkeeper|controller)\b/i, "accountant"],
  [/\b(?:registered\s+nurse|nurse|rn)\b/i, "registered_nurse"],
  [/\b(?:customer\s+support|support\s+(?:rep|specialist|engineer)|help\s*desk)\b/i, "customer_support"],
  [/\b(?:sales\s+rep|account\s+executive|sdr|bdr|sales)\b/i, "sales_rep"],
  [/\b(?:warehouse|logistics|supply\s+chain|fulfillment)\b/i, "warehouse_logistics"],
];

const MODE_NEGATION_PREFIX_RE = /(?:^|[\s,;(/—–-])(?:no|not|non|without|never|avoid(?:ing)?|no\s+more|don'?t\s+want|do\s+not\s+want)(?:[\s-]+(?:a|an|any|strictly|fully|purely|only))?[\s-]+$/i;

function matchModeMention(normalized: string, pattern: RegExp): { affirmative: boolean; negated: boolean } {
  const re = new RegExp(pattern.source, "gi");
  let affirmative = false;
  let negated = false;
  for (let match = re.exec(normalized); match; match = re.exec(normalized)) {
    const prefix = normalized.slice(0, match.index);
    if (MODE_NEGATION_PREFIX_RE.test(prefix)) negated = true;
    else affirmative = true;
  }
  return { affirmative, negated };
}

function naturalCandidateTerms(normalized: string): CandidateTerms | undefined {
  if (!NATURAL_CANDIDATE_SEEK_RE.test(normalized) || NATURAL_HIRING_GUARD_RE.test(normalized)) return undefined;
  const role = NATURAL_ROLE_HINTS.find(([rx]) => rx.test(normalized))?.[1];
  if (!role || !careerSearchRoles.includes(role)) return undefined;
  let level = 3;
  if (/\b(?:intern|entry|junior|jr)\b/i.test(normalized)) level = 1;
  else if (/\b(?:mid[- ]?level|associate)\b/i.test(normalized)) level = 2;
  else if (/\b(?:senior|sr)\b/i.test(normalized)) level = 4;
  else if (/\b(?:staff|principal|lead|director)\b/i.test(normalized)) level = 5;

  const payHit = /(\$\d{1,6}(?:,\d{3})*(?:\.\d{1,3})?k?)\b/i.exec(normalized);
  const floorCents = payHit ? (annualPayFloorCents(payHit[1]!) ?? 0) : 0;

  const remoteMention = matchModeMention(normalized, /\bremote\b/i);
  const hybridMention = matchModeMention(normalized, /\bhybrid\b/i);
  const onsiteMention = matchModeMention(normalized, /\b(?:on-?site|in[- ]?office|in[- ]?person)\b/i);
  const modes: string[] = [];
  if (remoteMention.affirmative) modes.push("remote");
  if (hybridMention.affirmative) modes.push("hybrid");
  if (onsiteMention.affirmative) modes.push("onsite");
  const areas = careerSearchAreas.filter(area => {
    const spaced = area.replaceAll("_", " ");
    return normalized.includes(spaced) || normalized.includes(area);
  }).slice(0, 3);
  if (modes.length === 0) {
    if (areas.length > 0) {
      if (!hybridMention.negated) modes.push("hybrid");
      else if (!onsiteMention.negated) modes.push("onsite");
    } else if (!remoteMention.negated) {
      modes.push("remote");
    }
  }
  const skills: Skill[] = careerSearchSkills
    .filter(skill => new RegExp(`\\b${skill.replaceAll("_", "[ _]")}\\b`, "i").test(normalized))
    .slice(0, 6)
    .map(id => ({ id, level: 3 }));
  if (/\breact\b|\btypescript\b/i.test(normalized) && !skills.some(s => s.id === "javascript") && skills.length < 6) {
    skills.push({ id: "javascript", level: 3 });
  }
  if (!careerSearchTermsAllowed(careerSearchRoles.includes(role), level, floorCents, modes.length > 0,
    modes.some(mode => mode !== "remote"), areas.length > 0)) return undefined;
  return { role, level, floorCents, modes, areas, skills, exclude: [] };
}

/** The profile supplied by a connected assistant is never a job-search approval. */
export function careerSearchCommand(text: string): SearchCommand | undefined {
  const normalized = text.normalize("NFKC").trim().toLowerCase().replaceAll(/\s+/g, " ")
    .replace(/^((?:confirm |cancel )?)(?:career|peon) job search(?=\s|$|[.!]$)/, "$1job search");
  const action = /^(confirm|cancel) job search (search_[a-p]{16})\.?$/.exec(normalized);
  if (action) return { kind: action[1] === "confirm" ? "confirm" : "cancel", reference: action[2]! };
  const draftText = normalized.replace(/[.!]$/, "");
  if (draftText === "job search") return { kind: "draft" };
  if (draftText.startsWith("job search ")) return { kind: "draft", terms: fieldsOf(draftText.slice("job search ".length)) };
  const natural = naturalCandidateTerms(draftText);
  if (natural) return { kind: "draft", terms: natural };
}

/** The shared line recognizes the app name only as part of an explicit Career command. */
export const namesCareerSearch = (text: string) => /^(?:(?:confirm|cancel) )?(?:career|peon) job search(?:\s|$|[.!]$)/i.test(text.trim()) && !!careerSearchCommand(text);

export async function careerSearchCurrentOwner(tx: SQL, accounts: SearchAccounts, owner: MemberCommandOwner): Promise<boolean> {
  if (!isCareerDomain(owner.app.id)) return false;
  // The signed runtime already holds the app state lock. Match the staff hold and phone-change owner order.
  const [locked] = await tx<{ id: string }[]>`select person.id::text as id from platform.people person
    join platform.phone_identities phone on phone.person_id=person.id and phone.e164=${owner.e164} and phone.hold is null
    where person.deleted_at is null for update of person for share of phone`;
  if (!locked) return false;
  const binding = await memberCommandOwner(tx, accounts, owner);
  if (!binding?.member || binding.person.id !== locked.id) return false;
  const hold = await currentStaffHold(tx, owner.app.id, binding.person.id);
  return careerSearchOwner(owner.app.id, true, !hold.local && !hold.global,
    canBeMatched(await accounts.lowestAge(owner.e164, binding.person)), binding.member.prefs.categoriesOptIn?.includes("professional") === true);
}

const help = "To draft a Career job search, send something like CAREER JOB SEARCH data analyst; level 2; minimum $85k; mode remote; skills sql=3. Add areas for onsite or hybrid work. You can also include start in weeks, sponsorship yes or no, and a private company to exclude.";
const stale = "That job search draft is no longer available. Send CAREER JOB SEARCH to start again.";

function readBack(terms: CandidateTerms, reference: string): string {
  const lines = [
    `Job search: ${label(terms.role)}, level ${terms.level}.`,
    terms.floorCents ? `Minimum annual pay: ${dollars.format(terms.floorCents / 100)} USD.` : "No minimum annual pay.",
    `Work modes: ${terms.modes.join(", ")}.`,
  ];
  if (terms.areas.length) lines.push(`Commute areas: ${terms.areas.map(label).join(", ")}.`);
  if (terms.skills.length) lines.push(`Stated skills: ${terms.skills.map(skill => `${label(skill.id)} level ${skill.level}`).join(", ")}.`);
  // The recipient is the verified owner. Never put these labels in a match explanation or another person's text.
  if (terms.exclude.length) lines.push(`Employers to skip (private): ${terms.exclude.map(label).join(", ")}.`);
  if (terms.jobType !== undefined) lines.push(`Employment type: ${label(terms.jobType)}.`);
  if (terms.sponsor !== undefined) lines.push(`Needs sponsorship: ${terms.sponsor ? "yes" : "no"}.`);
  if (terms.startWeeks !== undefined) lines.push(`Can start in ${terms.startWeeks} weeks.`);
  lines.push(`To save these details for matching, reply CONFIRM CAREER JOB SEARCH ${reference}.`);
  return lines.join("\n");
}

async function saveSearch(tx: SQL, memberId: string, draft: DraftRow, now: number): Promise<void> {
  const at = new Date(now);
  const terms = draft.terms;
  const digest = createHash("sha256").update(draft.reference).digest("hex");
  await tx`update network.intents set status='closed' where app_id='career' and member_id=${memberId}
    and details=${SEARCH_INTENT} and status<>'closed'`;
  await tx`insert into network.intents (app_id,id,member_id,objective,category,details,horizon_days,status,created_at)
    values ('career',${`${memberId}:career:search:${digest}`},${memberId},${`Find work as a ${label(terms.role)}`},'professional',${SEARCH_INTENT},${careerSearchHorizonDays},'active',${at})`;
  await tx`delete from network.facets where app_id='career' and member_id=${memberId} and ${candidateSearchTag}=any(tags)`;
  const fact = (key: string, kind: string, value: string, tags: string[], scope = "matchable") => tx`insert into network.facets
    (app_id,id,member_id,kind,value,tags,privacy_scope,provenance,source,confidence,status,valid_from)
    values ('career',${`${memberId}:career:candidate:${key}`},${memberId},${kind},${value},${tx.array([...tags, candidateSearchTag], "TEXT")},${scope},'said','chat',0.9,'confirmed',${at})`;
  await fact("role", "goal", `Work as a ${label(terms.role)}, level ${terms.level}`, [
    `${T.entity}candidate`, `${T.family}${terms.role}`, `${T.seniority}${terms.level}`,
    ...(terms.jobType ? [`${T.jobType}${terms.jobType}`] : []),
  ]);
  await fact("preference", "preference", "Confirmed work preferences", [
    `${T.floor}${terms.floorCents / 100_000}`,
    ...terms.modes.map(mode => `${T.mode}${mode}`), ...terms.areas.map(area => `${T.area}${area}`),
    ...(terms.sponsor === undefined ? [] : [`${T.needsSponsor}${terms.sponsor ? "yes" : "no"}`]),
    ...(terms.startWeeks === undefined ? [] : [`${T.start}${terms.startWeeks}`]),
  ]);
  for (const skill of terms.skills) await fact(skill.id, "skill", `${label(skill.id)} level ${skill.level}`, [`${T.skill}${skill.id}:${skill.level}`]);
  if (terms.exclude.length) await fact("companies", "boundary", "Private companies to exclude", terms.exclude.map(company => `${T.exclude}${company}`), "agent_private");
}

/** Runs in the signed reply transaction after acquiring the app's runtime lock. */
export async function applyCareerSearchCommand(tx: SQL, accounts: SearchAccounts, owner: MemberCommandOwner,
  command: SearchCommand, received: number, now: number): Promise<string | undefined> {
  if (!careerSearchTurnCurrent(received, now) || !await careerSearchCurrentOwner(tx, accounts, owner)) return;
  const id = owner.memberId;
  if (command.kind === "draft") {
    if (!command.terms) return help;
    const reference = newReference();
    await tx`insert into network.career_candidate_search_drafts (app_id,member_id,reference,terms,staged_at)
      values ('career',${id},${reference},${command.terms}::jsonb,${new Date(now)})
      on conflict (app_id,member_id) do update set reference=excluded.reference,terms=excluded.terms,staged_at=excluded.staged_at`;
    return readBack(command.terms, reference);
  }
  const [draft] = await tx<DraftRow[]>`select reference,terms,staged_at from network.career_candidate_search_drafts
    where app_id='career' and member_id=${id} for update`;
  if (!draft || !careerSearchConfirmable(draft.reference === command.reference, new Date(draft.staged_at).getTime(), received, now)) return stale;
  await tx`delete from network.career_candidate_search_drafts where app_id='career' and member_id=${id}`;
  if (command.kind === "cancel") return "I discarded that job search draft.";
  await saveSearch(tx, id, draft, now);
  return "I saved your Career job search. I'll ask you before any introduction.";
}

export async function careerSearchReplyCurrent(tx: SQL, accounts: SearchAccounts, owner: MemberCommandOwner,
  command: SearchCommand, reply: string, now: number): Promise<boolean> {
  if (!await careerSearchCurrentOwner(tx, accounts, owner)) return false;
  if (command.kind !== "draft" || !command.terms) return true;
  const [draft] = await tx<DraftRow[]>`select reference,terms,staged_at from network.career_candidate_search_drafts
    where app_id='career' and member_id=${owner.memberId}`;
  return !!draft && careerSearchConfirmable(true, new Date(draft.staged_at).getTime(), now, now)
    && reply === readBack(draft.terms, draft.reference);
}

export async function purgeCareerSearchDrafts(tx: SQL, now: number): Promise<void> {
  await tx`delete from network.career_candidate_search_drafts where app_id='career' and staged_at<=${new Date(now - careerSearchDraftMs)}`;
}
