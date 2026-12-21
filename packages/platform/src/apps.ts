import { ADULT_AGE, MIN_MEMBER_AGE } from "../../core/src/policy.ts";
import {
  APP_IDS, APP_TO_DOMAIN, BRAND_DEFAULT_DOMAINS, DOMAIN_IDS, DOMAIN_LABELS, DOMAIN_TO_APP,
  isAppId, publicAppId, toAppId, isCareerDomain, isLoveDomain, isDomainId, isFriendshipDomain, toDomainId,
  type AppId, type DomainId,
} from "../../core/src/types.ts";
import { lookingForApps, type LookingForMention, type LookingForReading } from "@thenetwork/core/rules/lineRouting";
import {
  defaultDomainsForJoin, domainAllowedForAge, selectedDomainsForJoin,
  type Brand as MemberDomainBrand, type Domain as MemberDomain,
} from "@thenetwork/core/rules/memberDomains";
export {
  APP_IDS, APP_TO_DOMAIN, BRAND_DEFAULT_DOMAINS, DOMAIN_IDS, DOMAIN_LABELS, DOMAIN_TO_APP,
  isAppId, publicAppId, toAppId, isCareerDomain, isLoveDomain, isDomainId, isFriendshipDomain, toDomainId,
  type AppId, type DomainId,
};

// ---- Generic domains (love, friendship, career) ----

export function domainAppsFor(domain: DomainId): readonly AppId[] {
  return domain === "friendship" ? [DOMAIN_TO_APP[domain], "ntwrk"] : [DOMAIN_TO_APP[domain]];
}

const APP_TO_BRAND: Record<AppId, MemberDomainBrand> = {
  ntwrk: "NtwrkBrand",
  love: "LoveBrand",
  career: "CareerBrand",
  friendship: "FriendshipBrand",
};

const MEMBER_DOMAIN_TO_ID: Record<MemberDomain, DomainId> = {
  Love: "love",
  Friendship: "friendship",
  Career: "career",
};

const ID_TO_MEMBER_DOMAIN: Record<DomainId, MemberDomain> = {
  love: "Love",
  friendship: "Friendship",
  career: "Career",
};

export function toMemberDomain(domain: DomainId): MemberDomain {
  return ID_TO_MEMBER_DOMAIN[domain];
}

export function fromMemberDomain(domain: MemberDomain): DomainId {
  return MEMBER_DOMAIN_TO_ID[domain];
}

export function toMemberDomainBrand(app: AppId): MemberDomainBrand {
  return APP_TO_BRAND[app];
}

export function defaultDomainsForBrand(app: AppId, ageYears?: number | null): DomainId[] {
  if (ageYears === null || ageYears === undefined) return [...BRAND_DEFAULT_DOMAINS[app]];
  if (!Number.isFinite(ageYears)) return [];
  return defaultDomainsForJoin(APP_TO_BRAND[app], Math.floor(ageYears)).map(fromMemberDomain);
}

export function resolveJoinDomains(app: AppId, chosen: readonly DomainId[] | undefined, ageYears?: number | null): DomainId[] {
  if (ageYears === null || ageYears === undefined || !Number.isFinite(ageYears)) return [];
  const hasChoice = chosen !== undefined;
  const deduped = hasChoice ? [...new Set(chosen)].map(toMemberDomain) : [];
  const selected = new Set(selectedDomainsForJoin(APP_TO_BRAND[app], deduped, hasChoice, Math.floor(ageYears)).map(fromMemberDomain));
  return DOMAIN_IDS.filter(d => selected.has(d));
}

export function availableDomainsForAge(ageYears?: number | null): DomainId[] {
  if (ageYears === null || ageYears === undefined || !Number.isFinite(ageYears)) return [];
  const age = Math.floor(ageYears);
  return DOMAIN_IDS.filter(d => domainAllowedForAge(ID_TO_MEMBER_DOMAIN[d], age));
}

export interface DomainCommand {
  action: "enable" | "disable" | "list";
  domains: DomainId[];
}

const DOMAIN_LIST_PATTERNS = [
  /^(?:(?:show|list|view|check|get)\s+)?(?:my\s+)?(?:active\s+|enabled\s+)?domains$/,
  /^(?:what|which)\s+domains\b/,
];

const DOMAIN_DISABLE_CUE = /\b(?:disable|turn\s+off|switch\s+off|stop|pause|remove|opt\s+out(?:\s+of)?|leave|drop|deactivate|no\s+more)\b/;
const DOMAIN_ENABLE_CUE = /\b(?:enable|turn\s+on|switch\s+on|add|join|opt\s+in(?:\s+to)?|activate|start|resume|also\s+match(?:\s+me)?(?:\s+for)?|match\s+me(?:\s+for)?|sign\s+me\s+up(?:\s+for)?|include|open\s+up(?:\s+to)?)\b/;

export const DOMAIN_ALIAS_PATTERNS: ReadonlyArray<{ domain: DomainId; re: RegExp }> = [
  { domain: "love", re: /\b(?:love|dating|dates?|romance|romantic|slop(?:\.date|\s+date)?)\b/ },
  { domain: "friendship", re: /\b(?:friendships?|friends?(?:\.help|\s+help)?|social|hang\s*out)\b/ },
  { domain: "career", re: /\b(?:business|work|jobs?|gigs?|freelance|side[\s-]?hustle|hiring|hire|co[-\s]?founders?|career|recruiting|peon(?:\.biz|\s+biz)?)\b/ },
];

const PERSONAL_PAUSE_PREFIX_RE = /^(?:(?:please|can\s+you|could\s+you)\s+)?(?:pause|stop|resume)\s+me\b/;

export function parseDomainCommand(text: string): DomainCommand | null {
  const norm = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}\s.'-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[?.!]+$/, "");
  if (!norm) return null;
  if (DOMAIN_LIST_PATTERNS.some(re => re.test(norm))) {
    return { action: "list", domains: [] };
  }
  if (PERSONAL_PAUSE_PREFIX_RE.test(norm)) return null;
  const hasDisable = DOMAIN_DISABLE_CUE.test(norm);
  const hasEnable = DOMAIN_ENABLE_CUE.test(norm);
  if (!hasDisable && !hasEnable) return null;
  const action: "enable" | "disable" = hasDisable ? "disable" : "enable";
  const matched: Array<{ domain: DomainId; index: number }> = [];
  if (/\b(?:all\s+domains|all\s+three|everything)\b/.test(norm)) {
    return { action, domains: [...DOMAIN_IDS] };
  }
  const domainScan = norm.replace(/\b(?:at|from|after|before)\s+work\b/g, " ");
  for (const { domain, re } of DOMAIN_ALIAS_PATTERNS) {
    const m = re.exec(domainScan);
    if (m) matched.push({ domain, index: m.index });
  }
  if (!matched.length) return null;
  matched.sort((a, b) => a.index - b.index);
  return { action, domains: matched.map(m => m.domain) };
}

// ---- Brand frontends (slop.date, peon.biz, friends.help, ntwrk.party) ----

export type JoinMode = "invite" | "open" | "waitlist";

/** The member-facing words of one app. Every text here needs the CONTRIBUTING.md 3.5 videos when it changes. */
export interface AppBrand {
  /** How the agent names itself. */
  agentName: string;
  stop: string;
  start: string;
  help: string;
  /** The polite answer when a person tries to join an invite-only app on its site. */
  inviteOnly: string;
  /** The one reply to a person who sent STOP and then texts again (at most once in 30 days): how to resume. */
  stoppedHint: string;
  /** The kind decline for a person under the join age. Says nothing more than needed. */
  underAge: string;
  underAgeEs?: string;
}

/** The SMS opt-in wording a site shows next to the consent box. A join stores the text and its version, never what the client sent. */
export interface ConsentText { version: string; text: string }

export interface AppInfo {
  id: AppId;
  name: string;
  domain: string;
  joinMode: JoinMode;
  minJoinAge: number;
  minMatchAge: number;
  brand: AppBrand;
  consent: ConsentText;
}

/** The line in every app's onboarding (founder decision 2). */
export const POWERED_BY = "All of these apps are powered by The Network.";
/** The one support address for every app: only ntwrk.party receives mail (MX), and every site and SKILL.md names it. */
export const SUPPORT_EMAIL = "help@ntwrk.party";
const CONSENT_VERSION = "2026-10-08";
const consentText = (sender: string, what: string) =>
  `I agree to receive recurring text messages from ${sender} at this number: ${what}. Message frequency varies. Message and data rates may apply. Reply STOP to stop and HELP for help. Consent is not a condition of any purchase.`;

function brand(name: string, domain: string, agentName: string, what: string, minJoinAge: number): AppBrand {
  const displayName = name === "The Network" ? name : domain;
  return {
    agentName,
    stop: `You're unsubscribed and won't get more messages from any app on this number. Reply START to resume ${name}.`,
    start: `You're back on ${name}. Reply STOP anytime to stop all messages, HELP for help.`,
    help: `${name}: ${what} Message frequency varies. Reply STOP to stop all messages on this number, or "leave ${domain}" to leave ${name} only. Help: ${SUPPORT_EMAIL}`,
    inviteOnly: `${name} is invite-only right now. If a member invites you, you can join then.`,
    stoppedHint: `You're unsubscribed from ${name}, so I can't reply. Reply START to resume.`,
    underAge: `Thanks for your interest in ${displayName}. You need to be at least ${minJoinAge} to join, so we can't sign you up.`,
    underAgeEs: `Gracias por tu interés en ${displayName}. Necesitas tener al menos ${minJoinAge} años para unirte, así que no podemos registrarte. (You need to be at least ${minJoinAge} to join ${displayName}.)`,
  };
}

export const APPS: Record<AppId, AppInfo> = {
  ntwrk: {
    id: "ntwrk", name: "The Network", domain: "ntwrk.party", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("The Network", "ntwrk.party", "the Network's agent", "messages about people, plans, and events you asked for.", MIN_MEMBER_AGE),
    consent: { version: CONSENT_VERSION, text: consentText("The Network", "replies, introductions and plans I ask for, reminders, and occasional suggestions") },
  },
  love: {
    id: "love", name: "slop", domain: "slop.date", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("slop", "slop.date", "slop's matchmaker", "dating introductions you asked for, only with mutual opt-in.", MIN_MEMBER_AGE),
    consent: { version: CONSENT_VERSION, text: consentText("slop.date", "questions from the matchmaker, introductions I agree to, date plans and reminders") },
  },
  career: {
    id: "career", name: "peon", domain: "peon.biz", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("peon", "peon.biz", "peon's recruiter", "job and hiring introductions you asked for.", MIN_MEMBER_AGE),
    consent: { version: CONSENT_VERSION, text: consentText("peon.biz", "questions about work or hiring, waitlist updates, introductions I agree to, and scheduling reminders") },
  },
  friendship: {
    id: "friendship", name: "friends", domain: "friends.help", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("friends", "friends.help", "friends.help's planner", "friends and plans in your city that you asked for.", MIN_MEMBER_AGE),
    consent: { version: CONSENT_VERSION, text: consentText("friends.help", "questions about what I like to do, invitations to plans, plan details and reminders") },
  },
};

export const DEFAULT_SLA_HOURS: Record<AppId, number> = { ntwrk: 12, love: 6, career: 24, friendship: 12 };

/** The whole first message that names an app on the shared line ("love", "slop.date", "join love"). Data, so a line table can extend it. */
export const APP_KEYWORDS: Record<AppId, readonly string[]> = Object.fromEntries(
  APP_IDS.map(a => [a, [...new Set([publicAppId(a), a, APPS[a].domain, `www.${APPS[a].domain}`])]]),
) as unknown as Record<AppId, readonly string[]>;

const JOIN_REF_TAG_RE = /(?:\s|^)(?:\[ref:[A-Za-z0-9._:/=;&,-]{1,120}\]|\(ref:\s*[A-Za-z0-9._:/=;&,-]{1,120}\))(?=\s|$)/gi;

/** The app a whole message names (keyword routing on the shared line), or undefined. A word inside a sentence never counts. */
export function keywordApp(text: string, apps: Record<AppId, Pick<AppInfo, "id" | "domain">> = APPS): AppId | undefined {
  const withoutRef = text.replace(JOIN_REF_TAG_RE, " ");
  const t = withoutRef.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}. ]+/gu, " ").replace(/\s+/g, " ").trim().replace(/\.$/, "");
  const bare = t.replace(/^join /, "");
  for (const a of Object.values(apps)) if (toAppId(bare) === a.id || bare === a.domain || bare === `www.${a.domain}`) return a.id;
  // The Network by name ("the network", "network") joins ntwrk like its keyword.
  if ((bare === "the network" || bare === "network") && "ntwrk" in apps) return "ntwrk";
  return undefined;
}

const JOIN_DRAFT_PREFIX_RE = /^\s*join\s+(the\s+network|network|ntwrk\.party|www\.ntwrk\.party|ntwrk|friends\.help|www\.friends\.help|friends|friendship|slop\.date|www\.slop\.date|slop|love|peon\.biz|www\.peon\.biz|peon|career)(?:\s*(?:\r?\n|:|—|–|-)\s*|\s+)(.+)$/is;

/**
 * Matches a 1-tap iMessage handoff starting with `join <door>` followed by a pasted profile draft
 * (e.g. `join friends\nAlex in NYC, into bouldering...` or `join slop: ...`).
 * Returns undefined for bare keywords (handled by `keywordApp`) or short non-draft sentences.
 */
export function parseJoinWithDraft(
  text: string,
  apps: Record<AppId, Pick<AppInfo, "id" | "domain">> = APPS,
): { app: AppId; draft: string } | undefined {
  const withoutRef = text.replace(JOIN_REF_TAG_RE, " ").trim();
  const match = JOIN_DRAFT_PREFIX_RE.exec(withoutRef);
  if (!match) return undefined;
  const app = keywordApp(`join ${match[1]!}`, apps);
  if (!app) return undefined;
  const draft = match[2]!.trim();
  if (draft.length < 10) return undefined;
  return { app, draft: draft.slice(0, 1200) };
}

const optionNames: ReadonlyMap<string, keyof Pick<LookingForReading, "friendship" | "love" | "work">> = new Map([
  ["friends", "friendship"], ["new friends", "friendship"], ["friendship", "friendship"], ["friendships", "friendship"],
  ["make friends", "friendship"], ["meet friends", "friendship"], ["meet new friends", "friendship"], ["new people", "friendship"],
  ["people to hang out with", "friendship"], ["hanging out", "friendship"], ["social life", "friendship"],
  ["dating", "love"], ["a date", "love"], ["dates", "love"], ["romance", "love"], ["romantic", "love"],
  ["a relationship", "love"], ["relationship", "love"], ["a boyfriend", "love"], ["a girlfriend", "love"],
  ["love", "love"], ["work", "work"], ["business", "work"], ["a job", "work"], ["jobs", "work"],
  ["hiring", "work"], ["hiring for my startup", "work"], ["career", "work"], ["career stuff", "work"],
  ["gigs", "work"], ["work stuff", "work"], ["job", "work"], ["cofounders", "work"], ["co-founders", "work"],
]);

const emptyReading = (): LookingForReading => ({
  friendship: "MentionAbsent", love: "MentionAbsent", work: "MentionAbsent", everything: false,
});

function enrollmentReading(text: string): LookingForReading {
  if (!text || text.length > 180) return emptyReading();
  let input = text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
  input = input.replace(/^(friends|friendship|dating|love|work|career)\?\s*no[.,]\s*(friends|friendship|dating|love|work|career) yes[.!]*$/, "no $1, just $2");
  if (!input || /[?？"“”\x60]/u.test(input)) return emptyReading();
  input = input.replace(/(?:,? (?:please|thanks|thank you|that's all|only))?[.!]*$/u, "")
    .replace(/^(?:i work at [a-z]+(?: [a-z]+)?|i'm dating someone), (?:so )?(?=just |looking for )/, "")
    .replace(/^(?:yes,? |please )?(?:i (?:want|choose|only want)|i'd (?:like|love) to|i'd like|sign me up for|give me|looking for|i'm looking for|i am looking for) /, "")
    .replace(/^(?:yes,? |please )/, "")
    .replace(/, (?:and|&) /g, ", ")
    .replace(/ (?:and|&) /g, " + ")
    .replace(/,? but (?=not |no |never |a job )/g, ", ")
    .replace(/^(?:anything|everything|all (?:apps|three|of these|of them)) (?:except|but) /, "everything, no ")
    .replace(/^everything, no (?:not |no )/, "everything, no ")
    .replace(/,? (?:or|nor) /g, " or ");
  const parts = input.split(/\s*,\s*|(?<=[.;])\s*/);
  if (parts.length > 6 || parts.some(part => !part)) return emptyReading();
  const result = emptyReading();
  let previousNegative = false;
  for (const [index, raw] of parts.entries()) {
    const part = raw.replace(/[.;]$/, "");
    if (index && /[.;]$/.test(parts[index-1]!) && !part.startsWith("or ")) previousNegative = false;
    const explicitChoice = /^(?:so )?(?:only|just) (?!no |not |never )/.test(part) || / would be great$/.test(part);
    let clause = part.replace(/^(?:so )?(?:only|just) /, "").replace(/ (?:would be great|too)$/, "");
    if (/^(?:all three|all (?:of (?:them|these|the apps)|apps)|everything(?: else)?)$/.test(clause)) {
      if (previousNegative && clause !== "everything else") return emptyReading();
      result.everything = true;
      previousNegative = false;
      continue;
    }
    const refusal = /^(?:no|not|nothing|never|neither|don't want|i don't want|i do not want|i don't need|i do not need|not looking for|not really into|not into|except|excluding) /;
    if (result.everything && explicitChoice) return emptyReading();
    const rejected: boolean = refusal.test(clause) || (previousNegative && !explicitChoice);
    if (rejected) clause = clause.replace(/^or /, "").replace(/^(?:not looking for|not really into|not into) /, "").replace(refusal, "")
      .replace(/^the dating scene$/, "dating").replace(/ right now$/, "");
    const terms = clause.split(" + ");
    if (!rejected && terms.length > 1 && terms.some(t => refusal.test(t))) return emptyReading();
    for (const word of terms.flatMap(t => rejected ? t.split(" or ") : [t])) {
      const term = rejected ? word.replace(refusal, "") : word;
      const key = optionNames.get(term);
      if (!key || (!rejected && !/^(?:friends|new friends|make friends|friendship|love|dating|career|work|business)$/.test(term))) return emptyReading();
      if (rejected) result[key] = "MentionRefused";
      else if (result[key] !== "MentionRefused") result[key] = "MentionWanted";
    }
    previousNegative = rejected;
  }
  return result;
}

export function enrollmentApps(text: string): AppId[] {
  const choice = enrollmentReading(text);
  return lookingForApps(choice).filter(isAppId);
}

export function lookingForReading(text: string): LookingForReading {
  // "I work at a bank" describes the person, not what they want.
  const t = ` ${text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/[,;.!?]+/g, " , ").replace(/[^\p{L}', ]+/gu, " ").replace(/\s+/g, " ")} `
    .replace(/ (i|i'm|im|i am) (work|working|worked|date|dating|dated) /g, " ")
    .replace(/ (?:(?:at|(?<! (?:apart|aside) )from|after|before|outside(?: of)?) work|work out(?! of)) /g, " ");
  const friendship = "friends?|friendship|friendships|new people|people to hang out with|hanging out|hang out|social life|crew";
  const all = "all apps|all of (?:them|it|these|the apps)|everything|all three|anything (?:but|except|apart from|aside from)";
  const namesAll = new RegExp(` (?:${all}) `).test(t);
  const negBut = `anything but|everything but|all but${namesAll ? "|but" : ""}`;
  // Accept a domain label on its own or in a list, without treating "I love my friends" as a request.
  const loveLabel = `(?<=(?:^|,| and| or| nor| not| no| (?:${negBut})| except| excluding| minus| without| apart from| aside from| break from| done with| tired of| sick of| just| only| want| seeking| need) )love(?= (?:$|, |and |or |only |please |too |thanks |right now |for now ))`;
  const love = loveLabel + "|dating|date|dates|for love|find love|in love|romance|romantic|relationship|(?<=(?:^|,| a| no| and| or| nor| not| but| except| excluding| apart from| aside from| minus| without| neither| life| long term| for| find| seeking| want| need| meet| an| committed| serious| ideal| loving| steady| romantic| real| right| good| great| loyal| caring| future| special) )partner|boyfriend|girlfriend";
  const work = "work|business|job|jobs|hiring|hire|cofounders?|co-founders?|career|employment|recruiting|clients|gigs?";
  const neg = "not|no|never|nothing|none|neither|nor|without|except|excluding|other than|apart from|aside from|minus|don'?t(?=(?: really)? (?:want|need|do|like|love|enjoy|care (?:for|about)|date|work|hire|recruit|hang out)\\b)";
  const quit = "(?:done with|tired of|sick of|fed up with|burn(?:ed|t) out on|a break from)(?: the)?";
  const stops = "but|just|only|though|however|instead|rather|yes|yeah|yep|maybe|so|also";
  const clause = `(?: (?!(?:,|${stops}) )\\S+)*`;
  const butClause = `(?: (?!(?:,|${stops}|mostly|mainly|especially|particularly|primarily|ideally|preferably) )\\S+)*`;
  const list = `(?: , (?:or|nor)${clause})*`;
  const after = "(?:is|are) (?:a )?(?:hard )?no(?: for me)?|(?:is|are) not for me|isn't for me|aren't for me|no|nope|nah|never|not really|no thanks|not for me";
  const myThing = "(?:is|are) (?:really )?not (?:really )?my thing|(?:isn't|aren't) (?:really )?my thing|not (?:really )?my thing";
  const lingers = "rn|right now|for now|forever|lol";
  const contrast = "but|though";
  const wants = "want|wanna|looking|look|need|would like|i'd like|hoping|hope|open to|into|seeking";
  const quits = (words: string) => {
    const others = [friendship, love, work].filter(w => w !== words).join("|");
    const ends = `(?=(?:(?:${lingers}) )*(?:$|(?:,|and|or|${stops}|${others}) ))`;
    const later = `(?!(?:\\S+ )*(?:,|${stops}|and (?:i |i'm |im )?(?:${wants})) (?:\\S+ )*(?:${words}) )`;
    const reversed = `(?!(?:, )?(?:${contrast}) (?!(?:\\S+ )*(?:${others}) ))`;
    return ` ${quit}${list}(?: (?:${others}) (?:and|or))* (?:${words}) ${ends}${later}${reversed}`;
  };
  const refused = (words: string) => new RegExp(` (?:(?:${neg})${clause}|(?:${negBut})${butClause})${list} (?:${words}) |${quits(words)}`).test(t);
  const mention = (words: string): LookingForMention =>
    refused(words) || new RegExp(` (?:${words}) (?:, )?(?:${after}) (?:,|$)`).test(t)
      || new RegExp(`(?:^| ,| (?:${stops})) (?:${words}) (?:, )?(?:${myThing}) (?:,|$)(?!.* (?:${words}) )`).test(t)
      ? "MentionRefused" : new RegExp(` (?:${words}) `).test(t) ? "MentionWanted" : "MentionAbsent";
  return {
    friendship: mention(friendship),
    love: mention(love),
    work: mention(work),
    everything: namesAll && !refused(all),
  };
}

export const lookingFor = (text: string): AppId[] => lookingForApps(lookingForReading(text)).filter(isAppId);

export function lookingForDomains(text: string): DomainId[] {
  const out: DomainId[] = [];
  for (const app of lookingFor(text)) {
    const domain = APP_TO_DOMAIN[app];
    if (domain && !out.includes(domain)) out.push(domain);
  }
  return out;
}

/** The network id for an app and a city: network.network_state.id and platform.networks.id. */
export const networkId = (app: AppId, city: string) => `${app}:${city}`;

/** A legacy network id ('nyc') belongs to ntwrk. */
export function parseNetworkId(id: string): { app: AppId; city: string } | undefined {
  if (!id || id.trim() !== id || /\s/.test(id)) return undefined;
  if (!id.includes(":")) return { app: "ntwrk", city: id };
  const parts = id.split(":");
  if (parts.length !== 2) return undefined;
  const [key, city] = parts;
  const app = toAppId(key);
  return isAppId(app) && city ? { app, city } : undefined;
}

/** Stored networks need both fields before we use the ID to scope a query or lock. */
export function splitNetworkId(id: string): { app: AppId; city: string } {
  const parsed = parseNetworkId(id);
  if (!parsed) throw new Error(`Invalid network id "${id}"`);
  return parsed;
}

/**
 * The Cloudflare Pages project of each site (founder decision 8). Its production name
 * <project>.pages.dev serves the site before (and besides) its own domain, so it is a host of that app.
 * Preview deployments (<hash>.<project>.pages.dev) are never hosts: they must not reach production.
 */
export const PAGES_PROJECT: Record<AppId, string> = { ntwrk: "ntwrk-party", love: "slop-date", career: "peon-biz", friendship: "friends-help" };

/** Explicit staging authorities. Never inferred from visitor headers or used in production builds. */
export function stagingSiteOrigins(env: Record<string, string | undefined> = process.env): Partial<Record<AppId, string>> {
  const raw = env.STAGING_SITE_ORIGINS?.trim();
  if (!raw) return {};
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("STAGING_SITE_ORIGINS must be a JSON object"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("STAGING_SITE_ORIGINS must be a JSON object");
  const entries = Object.entries(value);
  if (!entries.length) return {};
  if (env.PLATFORM_ENV !== "staging" || env.DEPLOY_TARGET === "production") throw new Error("STAGING_SITE_ORIGINS is for explicit staging only");
  const out: Partial<Record<AppId, string>> = {}, hosts = new Set<string>();
  const canonical = new Set(Object.keys(DEFAULT_HOST_MAP));
  for (const [key, rawOrigin] of entries) {
    const id = toAppId(key);
    if (!id || out[id] || typeof rawOrigin !== "string") throw new Error("STAGING_SITE_ORIGINS must map known apps to HTTPS origins");
    let u: URL;
    try { u = new URL(rawOrigin); } catch { throw new Error("STAGING_SITE_ORIGINS needs exact HTTPS origins"); }
    if (u.protocol !== "https:" || rawOrigin !== u.origin || u.username || u.password || u.hostname.includes("*") || u.hostname.endsWith(".") || canonical.has(u.hostname) || hosts.has(u.hostname)) throw new Error("STAGING_SITE_ORIGINS needs unique, non-production, exact HTTPS origins");
    hosts.add(u.hostname); out[id] = u.origin;
  }
  return out;
}

/** The host aliases for a site, including a connector with its own domain. */
export function siteHostAliases({ id, domain }: Pick<AppInfo, "id" | "domain">): string[] {
  return [domain, `www.${domain}`, `${PAGES_PROJECT[id]}.pages.dev`];
}

/** A staging origin replaces every production host of its app. */
export const siteHosts = (a: AppId, env?: Record<string, string | undefined>): string[] => {
  const stage = env ? stagingSiteOrigins(env)[a] : undefined;
  return stage ? [new URL(stage).hostname] : siteHostAliases(APPS[a]);
};

/** Host header -> app in production and staging: the four domains, their www names and their Pages names. Never a localhost name. */
export const DEFAULT_HOST_MAP: Record<string, AppId> = Object.fromEntries(
  APP_IDS.flatMap(a => siteHosts(a).map(h => [h, a])),
) as Record<string, AppId>;

/** Local site ports in registry order. Keep these separate from custom connector domains. */
export const localSiteHostMap = (): Record<string, AppId> =>
  Object.fromEntries(APP_IDS.flatMap((a, i) => [[`localhost:${5101 + i}`, a], [`127.0.0.1:${5101 + i}`, a]]));

export const DEV_HOST_MAP: Record<string, AppId> = { ...DEFAULT_HOST_MAP, ...localSiteHostMap() };

export function appForHost(host: string | null | undefined, map: Record<string, AppId> = DEFAULT_HOST_MAP): AppId | undefined {
  if (!host) return undefined;
  const key = host.trim().toLowerCase().replace(/\.$/, "");
  if (Object.hasOwn(map, key)) return map[key];
  // Host headers carry the port when non-default (and often :443 behind a proxy);
  // production map keys are bare hostnames. Exact keys above keep dev localhost:port distinct.
  const bare = key.replace(/:\d+$/, "").replace(/\.$/, "");
  return bare !== key && Object.hasOwn(map, bare) ? map[bare] : undefined;
}

/** Public facts about an app (GET /api/app): the join keyword, the ages and the opt-in wording the site must show. */
export const publicAppInfo = (a: AppInfo) => ({
  id: a.id, name: a.name, domain: a.domain, joinMode: a.joinMode, minJoinAge: a.minJoinAge, minMatchAge: a.minMatchAge,
  keywords: [...APP_KEYWORDS[a.id]], poweredBy: POWERED_BY, consent: { ...a.consent },
});
