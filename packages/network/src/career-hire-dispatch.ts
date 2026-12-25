import { createHash } from "node:crypto";
import { isCareerDomain, type Facet, type Intent, type MemberId } from "@thenetwork/core";
import { hireEvidenceCurrent } from "@thenetwork/core/rules/careerHireDispatch";
import { standingIntentLive } from "../../core/src/standing-intent.ts";
import {
  hasCareerTagPrefix, isCareerGigDetails, isCareerGigSearchDetails, isCareerJobDetails, isCareerSearchDetails, isCareerTagExact, SAFETY, stripCareerTag, T,
  type CareerTagKey,
} from "../../engine/src/packs/career/schema.ts";
import { isSeatId, postingIdOf } from "./jobs.ts";
import { gigPostingIdOf, isGigSeatId } from "../../engine/src/packs/career/seats.ts";

export interface HireSeat {
  id: MemberId;
  manager: MemberId;
  /** Legacy reviews without this exact source cannot authorize new contact. */
  evidence?: Pick<HireEvidence, "search" | "posting">;
}

interface HireEvidence {
  search?: string;
  posting?: string;
  verified: boolean;
  companyAllowed: boolean;
}

type Records = { intents: readonly Intent[]; facets: readonly Facet[] };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ordered = (items: readonly string[]) => [...new Set(items)].sort();
const current = (fact: Facet, now: number) => (fact.validFrom === undefined || fact.validFrom <= now)
  && (fact.validTo === undefined || now <= fact.validTo);
const matchable = (fact: Facet) => fact.scope === "matchable" || fact.scope === "shareable";
const searchFieldKeys: readonly CareerTagKey[] = ["entity", "family", "jobType", "timezone", "seniority", "skill", "demonstrated", "floor", "mode", "area", "auth", "needsSponsor", "cred", "start"];
const postingFieldKeys: readonly CareerTagKey[] = ["family", "jobType", "timezone", "seniority", "pay", "mode", "market", "area", "must", "nice", "sponsors", "credRequired", "fillBy"];
const gigSearchFieldKeys: readonly CareerTagKey[] = ["entity", "gigCategory", "skill", "gigFloor", "gigWindow", "gigTurnaround", "mode", "area", "cred", "gigCompleted", "gigOnTimePct"];
const gigPostingFieldKeys: readonly CareerTagKey[] = ["gigCategory", "gigRate", "gigWindow", "gigTurnaround", "gigComplexity", "gigPrivateHome", "mode", "market", "area", "must", "nice", "skill", "credRequired"];
const canonicalCareerTag = (tag: string, keys: readonly CareerTagKey[]): string | undefined => {
  for (const key of keys) {
    const val = stripCareerTag(tag, key);
    if (val !== undefined) return `${T[key]}${val}`;
  }
  return undefined;
};

function readGigEvidence(records: Records, seat: HireSeat, candidate: MemberId, now: number, projected: boolean): HireEvidence {
  const postingId = gigPostingIdOf(seat.id), postingOwner = projected ? seat.id : seat.manager;
  const exactApp = (row: Intent | Facet) => row.app === undefined || isCareerDomain(row.app);
  const posting = records.intents.find(intent => intent.id === postingId && intent.memberId === postingOwner && exactApp(intent)
    && intent.category === "professional" && isCareerGigDetails(intent.details) && standingIntentLive(intent, now));
  const searches = records.intents.filter(intent => intent.memberId === candidate && exactApp(intent)
    && intent.category === "professional" && isCareerGigSearchDetails(intent.details) && standingIntentLive(intent, now));
  const facts = records.facets.filter(fact => exactApp(fact) && current(fact, now));
  const candidateFacts = facts.filter(fact => fact.memberId === candidate);
  const candidateTags = candidateFacts.filter(matchable).flatMap(fact => fact.tags);
  const goal = searches.length === 1 && candidateTags.some(tag => stripCareerTag(tag, "entity") === "gig_worker") ? searches[0] : undefined;
  const posterFacts = facts.filter(fact => fact.memberId === postingOwner);
  const hasPostingTag = (fact: Facet) => fact.tags.some(tag => stripCareerTag(tag, "posting") === postingId);
  const approvedTerms = posterFacts.filter(fact => matchable(fact) && hasPostingTag(fact))
    .flatMap(fact => fact.tags)
    .map(tag => canonicalCareerTag(tag, gigPostingFieldKeys))
    .filter((v): v is string => v !== undefined);
  const openings = posterFacts.filter(fact => matchable(fact) && (projected ? fact.id === `${seat.id}:openings` : hasPostingTag(fact)))
    .flatMap(fact => fact.tags)
    .map(tag => stripCareerTag(tag, "openings"))
    .filter((v): v is string => v !== undefined)
    .map(v => `${T.openings}${v}`);
  const canonicalCandidateTags = candidateTags
    .map(tag => canonicalCareerTag(tag, gigSearchFieldKeys))
    .filter((v): v is string => v !== undefined);
  const readable = (fact: Facet) => matchable(fact) || fact.scope === "agent_private";
  const phoneUnverified = (rows: readonly Facet[]) => rows.some(fact => readable(fact)
    && fact.tags.some(tag => tag === "career:gig_phone_unverified"));
  const scamFree = (rows: readonly Facet[]) => !rows.some(fact => readable(fact) && fact.tags.includes(SAFETY.scam));
  const privateHome = approvedTerms.includes(T.gigPrivateHome);
  const establishedTrust = posterFacts.some(fact => readable(fact) && fact.tags.some(tag => isCareerTagExact(tag, "gigEstablishedTrust")));
  const workerClear = scamFree(candidateFacts) && !candidateFacts.some(fact => readable(fact) && fact.tags.includes(SAFETY.fakeCandidate));
  return {
    ...(goal ? { search: digest([goal.id, goal.createdAt, ordered(canonicalCandidateTags)]) } : {}),
    ...(posting && approvedTerms.some(tag => hasCareerTagPrefix(tag, "gigRate")) ? {
      posting: digest([posting.id, posting.objective, posting.createdAt, ordered(approvedTerms), ordered(openings)]),
    } : {}),
    verified: scamFree(posterFacts) && !phoneUnverified(posterFacts) && workerClear && !phoneUnverified(candidateFacts)
      && (!privateHome || establishedTrust),
    companyAllowed: true,
  };
}

/** Project review evidence from either the job seat snapshot or the manager's persisted rows. */
export function readHireEvidence(records: Records, seat: HireSeat, candidate: MemberId, now: number, projected: boolean): HireEvidence {
  const absent = { verified: false, companyAllowed: false };
  if (!Number.isFinite(now)) return absent;
  if (typeof seat.id !== "string" || !seat.id.trim()
    || typeof seat.manager !== "string" || !seat.manager.trim()
    || typeof candidate !== "string" || !candidate.trim()) return absent;
  if (seat.manager === candidate || seat.id === candidate) return absent;
  if (isGigSeatId(seat.id)) return readGigEvidence(records, seat, candidate, now, projected);
  if (!isSeatId(seat.id)) return absent;
  const postingId = postingIdOf(seat.id), postingOwner = projected ? seat.id : seat.manager;
  const exactApp = (row: Intent | Facet) => row.app === undefined || isCareerDomain(row.app);
  const posting = records.intents.find(intent => intent.id === postingId && intent.memberId === postingOwner && exactApp(intent)
    && intent.category === "professional" && isCareerJobDetails(intent.details) && standingIntentLive(intent, now));
  const searches = records.intents.filter(intent => intent.memberId === candidate && exactApp(intent)
    && intent.category === "professional" && isCareerSearchDetails(intent.details) && standingIntentLive(intent, now));
  const facts = records.facets.filter(fact => exactApp(fact) && current(fact, now));
  const candidateFacts = facts.filter(fact => fact.memberId === candidate);
  const candidateTags = candidateFacts.filter(matchable).flatMap(fact => fact.tags);
  const goal = searches.length === 1 && candidateTags.some(tag => stripCareerTag(tag, "entity") === "candidate") ? searches[0] : undefined;
  const employerFacts = facts.filter(fact => fact.memberId === postingOwner);
  const employerTags = employerFacts.filter(matchable).flatMap(fact => fact.tags);
  const companies = ordered(employerTags.map(tag => stripCareerTag(tag, "company")).filter((v): v is string => v !== undefined));
  const company = companies.length === 1 ? companies[0] : undefined;
  const hasPostingTag = (fact: Facet) => fact.tags.some(tag => stripCareerTag(tag, "posting") === postingId);
  const approvedTerms = employerFacts.filter(fact => matchable(fact) && hasPostingTag(fact))
    .flatMap(fact => fact.tags)
    .map(tag => canonicalCareerTag(tag, postingFieldKeys))
    .filter((v): v is string => v !== undefined);
  const openings = employerFacts.filter(fact => matchable(fact) && (projected ? fact.id === `${seat.id}:openings` : hasPostingTag(fact)))
    .flatMap(fact => fact.tags)
    .map(tag => stripCareerTag(tag, "openings"))
    .filter((v): v is string => v !== undefined)
    .map(v => `${T.openings}${v}`);
  // A private boundary can block contact but is never itself part of the posting or reveal.
  const excluded = !!company && candidateFacts.some(fact => (matchable(fact) || (fact.kind === "boundary" && fact.scope === "agent_private"))
    && fact.tags.some(tag => stripCareerTag(tag, "exclude") === company));
  const readable = (fact: Facet) => matchable(fact) || fact.scope === "agent_private";
  const candidateClear = !candidateFacts.some(fact => readable(fact)
    && (fact.tags.includes(SAFETY.scam) || fact.tags.includes(SAFETY.fakeCandidate)));
  const canonicalCandidateTags = candidateTags
    .map(tag => canonicalCareerTag(tag, searchFieldKeys))
    .filter((v): v is string => v !== undefined);
  return {
    ...(goal ? { search: digest([goal.id, goal.createdAt, ordered(canonicalCandidateTags)]) } : {}),
    ...(posting && approvedTerms.some(tag => hasCareerTagPrefix(tag, "pay")) ? {
      posting: digest([posting.id, posting.objective, posting.createdAt, company, ordered(approvedTerms), ordered(openings)]),
    } : {}),
    verified: !!company && employerTags.some(tag => isCareerTagExact(tag, "verified"))
      && !employerFacts.some(fact => readable(fact) && fact.tags.includes(SAFETY.scam))
      && candidateClear,
    companyAllowed: !excluded,
  };
}

function nonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function hireSeatCurrent(seat: HireSeat, current: HireEvidence): boolean {
  const hasCurrentSearch = nonBlankString(current.search);
  const searchMatches = hasCurrentSearch && nonBlankString(seat.evidence?.search) && seat.evidence.search === current.search;
  const postingMatches = nonBlankString(current.posting) && nonBlankString(seat.evidence?.posting) && seat.evidence.posting === current.posting;
  return hireEvidenceCurrent(hasCurrentSearch, searchMatches, postingMatches, current.verified === true, current.companyAllowed === true);
}
