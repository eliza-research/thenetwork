import { ADULT_AGE, MIN_MEMBER_AGE } from "../../core/src/policy.ts";
import {
  APP_IDS, APP_TO_DOMAIN, BRAND_DEFAULT_DOMAINS, DOMAIN_IDS, DOMAIN_LABELS, DOMAIN_TO_APP,
  isAppId, publicAppId, toAppId, isCareerDomain, isLoveDomain, isDomainId, isFriendshipDomain, toDomainId,
  type AppId, type DomainId,
} from "../../core/src/types.ts";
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
  /^(?:(?:show|list|view|check|get)\s+)?(?:my\s+)?(?:active\s+|enabled\s+)?(?:domains|lanes)$/,
  /^(?:what|which)\s+(?:domains|lanes)\b/,
];

const DOMAIN_DISABLE_CUE = /\b(?:disable|turn\s+off|switch\s+off|stop|pause|remove|opt\s+out(?:\s+of)?|leave|drop|deactivate|no\s+more)\b/;
const DOMAIN_ENABLE_CUE = /\b(?:enable|re-?enable|turn\s+on|switch\s+on|add|join|re-?join|opt\s+in(?:\s+to)?|activate|start|resume|also\s+match(?:\s+me)?(?:\s+for)?|match\s+me(?:\s+for)?|sign\s+me\s+up(?:\s+for)?|include|open\s+up(?:\s+to)?)\b/;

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
  /** The one reply to a person who left ONLY this app (not global STOP) and texts it non-rejoin text. */
  leftHint: string;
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

function brand(id: AppId, name: string, domain: string, agentName: string, what: string, minJoinAge: number): AppBrand {
  const displayName = name === "The Network" ? name : domain;
  const normieLane = id === "ntwrk" ? "network" : id === "friendship" ? "friends" : id === "love" ? "dating" : "work";
  return {
    agentName,
    stop: `You're unsubscribed and won't get more messages from any app on this number. Reply start to resume ${name}.`,
    start: `You're back on ${name}. Reply STOP anytime to stop all messages, or help for help.`,
    help: `${name}: ${what} Message frequency varies. Reply STOP to stop all messages on this number, or "leave ${normieLane}" to leave ${name} only. Help: ${SUPPORT_EMAIL}`,
    inviteOnly: `${name} is invite-only right now. If a member invites you, you can join then.`,
    stoppedHint: `You're unsubscribed from ${name}, so I can't reply. Reply start to resume.`,
    leftHint: `You left ${name}, so I can't reply here. Text "join ${normieLane}" anytime to turn it back on.`,
    underAge: `Thanks for your interest in ${displayName}. You need to be at least ${minJoinAge} to join, so we can't sign you up.`,
    underAgeEs: `Gracias por tu interés en ${displayName}. Necesitas tener al menos ${minJoinAge} años para unirte, así que no podemos registrarte. (You need to be at least ${minJoinAge} to join ${displayName}.)`,
  };
}

export const APPS: Record<AppId, AppInfo> = {
  ntwrk: {
    id: "ntwrk", name: "The Network", domain: "ntwrk.party", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("ntwrk", "The Network", "ntwrk.party", "the Network's agent", "messages about people, plans, and events you asked for.", MIN_MEMBER_AGE),
    consent: { version: CONSENT_VERSION, text: consentText("The Network", "replies, introductions and plans I ask for, reminders, and occasional suggestions") },
  },
  love: {
    id: "love", name: "slop", domain: "slop.date", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("love", "slop", "slop.date", "slop's matchmaker", "dating introductions you asked for, only with mutual opt-in.", MIN_MEMBER_AGE),
    consent: { version: CONSENT_VERSION, text: consentText("slop.date", "questions from the matchmaker, introductions I agree to, date plans and reminders") },
  },
  career: {
    id: "career", name: "peon", domain: "peon.biz", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("career", "peon", "peon.biz", "peon's recruiter", "job and hiring introductions you asked for.", MIN_MEMBER_AGE),
    consent: { version: CONSENT_VERSION, text: consentText("peon.biz", "questions about work or hiring, waitlist updates, introductions I agree to, and scheduling reminders") },
  },
  friendship: {
    id: "friendship", name: "friends", domain: "friends.help", joinMode: "open", minJoinAge: MIN_MEMBER_AGE, minMatchAge: ADULT_AGE,
    brand: brand("friendship", "friends", "friends.help", "friends.help's planner", "friends and plans in your city that you asked for.", MIN_MEMBER_AGE),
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
  // spec/product/stories.md F30: a question ("rejoin dating?") is not an explicit selection.
  if (text.normalize("NFKC").includes("?")) return undefined;
  const withoutRef = text.replace(JOIN_REF_TAG_RE, " ");
  const t = withoutRef.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}. ]+/gu, " ").replace(/\s+/g, " ").trim().replace(/\.$/, "");
  const hasJoinPrefix = /^(?:join|rejoin|re join) /.test(t);
  const bare = t.replace(/^(?:join|rejoin|re join) /, "");
  for (const a of Object.values(apps)) if (toAppId(bare) === a.id || bare === a.domain || bare === `www.${a.domain}`) return a.id;
  if (hasJoinPrefix) {
    if (bare === "dating" && "love" in apps) return "love";
    if ((bare === "work" || bare === "business") && "career" in apps) return "career";
  }
  // The Network by name ("the network", "network") joins ntwrk like its keyword.
  if ((bare === "the network" || bare === "network") && "ntwrk" in apps) return "ntwrk";
  return undefined;
}

/**
 * Matches a message explicitly prefixed with an app's full domain (e.g. "peon.biz hello" or
 * "slop.date: hi"). Never matches ordinary words like "love" or "friends" inside a sentence.
 */
export function prefixedAppDomain(
  text: string,
  apps: Record<AppId, Pick<AppInfo, "id" | "domain">> = APPS,
): { app: AppId; rest: string } | undefined {
  const withoutRef = text.replace(JOIN_REF_TAG_RE, " ").normalize("NFKC").trim();
  const match = /^(?:www\.)?([a-z0-9-]+\.[a-z]{2,})(?:\s*[:,\-—–]\s*|\s+)(.+)$/is.exec(withoutRef);
  if (!match) return undefined;
  const domain = match[1]!.toLowerCase();
  const rest = match[2]!.trim();
  if (!rest) return undefined;
  for (const a of Object.values(apps)) {
    if (a.domain.toLowerCase() === domain) return { app: a.id, rest };
  }
  return undefined;
}

const JOIN_DRAFT_PREFIX_RE = /^\s*(?:re-?)?join\s+(the\s+network|network|ntwrk\.party|www\.ntwrk\.party|ntwrk|friends\.help|www\.friends\.help|friends|friendship|slop\.date|www\.slop\.date|slop|love|dating|peon\.biz|www\.peon\.biz|peon|career|work)(?:\s*(?:\r?\n|:|—|–|-)\s*|\s+)(.+)$/is;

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
  // F30: uncertainty or a retraction where the profile draft should be is not
  // a join, whether it opens the draft or retracts it at the end ("Alex in
  // NYC, into bouldering. Actually never mind"). A profile that merely
  // mentions uncertainty mid-draft and does not retract still parses.
  const draftNorm = draft.replace(/[‘’]/g, "'");
  if (/^(?:i'?m\s+(?:still\s+)?not\s+(?:really\s+)?sure|not\s+(?:really\s+)?sure|idk\b|i\s+guess\b|not\s+certain|uncertain\b|actually,?\s+no|never[-\s]?mind|maybe\b|perhaps\b|unsure\b|don'?t\s+know|do\s+not\s+know|no\s+thank(?:s|\s+you))/i.test(draftNorm)) return undefined;
  if (/(?:^|[.!?\n]\s*|\s+)(?:actually,?\s+)?(?:never[-\s]?mind|actually,?\s+no|i'?m\s+(?:still\s+)?not\s+(?:really\s+)?sure|idk|i\s+guess|no\s+thank(?:s|\s+you))\s*[.!?]*\s*$/i.test(draftNorm)) return undefined;
  return { app, draft: draft.slice(0, 1200) };
}

export { enrollmentApps, enrollmentReading, lookingFor, lookingForDomains, lookingForReading } from "./looking-for.ts";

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
