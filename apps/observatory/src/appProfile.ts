// Per-app Member 360 panels (admin-console 3.3.1). The app packs keep app data in facet tags
// (packages/engine/src/packs/slop/profile.ts and packs/peon/schema.ts), so the console reads the
// same tags from the member's facets. Rules:
//  - slop dating preferences are hidden by default: they show only while a safety or admin reveal
//    for that member is active (POST /api/reveal, audited). Until then the panel says how many there are.
//  - Scores and ratings of a person (attractiveness, desirability, any rating) are agent_private and
//    never leave the server, in any app, revealed or not.
//  - slop photos: never for a member under 18 or of unknown age; for a verified adult only, to admin
//    or safety with a typed reason (POST /api/member/:id/photos, audited before the read).
//  - peon: the roles a job seat hires for and the member's introductions (applications). Proxy tags
//    (zip, graduation year, gaps: peon:proxy:*) are never shown.
import { canBeMatched, type Facet } from "@thenetwork/core";
import type { AppProfile360, BusinessProfile360, DatingPrefs, DatingProfile360, MemberDetail } from "./types.ts";

/** A score or rating of a person by its name (older rows and other raters). */
const SCORE = /(^|[:_.])(desirability|attractiveness|attractive|attraction|hotness|looks|beauty|rating|ratings|elo|score|scores)([:_.=]|$)/i;
/** The engine's photo rating tags (appearanceFacet in packages/engine/src/packs/slop/appearance.ts: appearance:face=..., appearance:overall=...). */
const APPEARANCE = /^appearance:/i;
/**
 * A machine rating of the person: an agent_private facet written by a rater (the service stores the
 * photo rating with source photo_rater and the id <member>:appearance), or any facet that carries the
 * rating's tags, whatever its scope.
 */
const isRating = (f: Facet) =>
  f.tags.some(t => APPEARANCE.test(t)) ||
  (f.scope === "agent_private" && ((f.source as string | undefined) === "photo_rater" || f.id.endsWith(":appearance")));
/** A score or rating of a person: never shown, revealed or not (PRD 40.5: never photo attractiveness scores). */
export const isScoreFacet = (f: Facet) => isRating(f) || f.tags.some(t => SCORE.test(t)) || SCORE.test(f.kind) || /\b(attractiveness|desirability|hotness)\b/i.test(f.value);

/** Dating facts: the dating tag families (romance:, slop:, verify:, safety:). */
const DATING = /^(romance|slop|verify|safety):/;
const isDating = (f: Facet) => f.tags.some(t => DATING.test(t));

/** Dating-pack preference tags that stay hidden on unified ntwrk until revealed. */
const DATING_PACK = /^slop:/;

/** The facets a member detail may carry for this app: never a score; dating facts only while revealed. */
export function memberFacets(app: string, facets: Facet[], revealed: boolean): Facet[] {
  return facets.filter(f => {
    if (isScoreFacet(f)) return false;
    if (revealed) return true;
    if (app === "slop") return !isDating(f);
    if (app === "ntwrk") return !f.tags.some(t => DATING_PACK.test(t));
    return true;
  });
}

const tagsOf = (facets: Facet[]) => facets.filter(f => !isScoreFacet(f)).flatMap(f => f.tags);
const after = (tags: string[], prefix: string) => tags.filter(t => t.startsWith(prefix)).map(t => t.slice(prefix.length));

/** Adult for the photo rule: a valid age of 18 or more and not treated as under 18 by the Network (unknown age fails closed). */
function adultOf(d: MemberDetail): boolean {
  const m = d.member;
  return !m.minor && !m.ageUnknown && !m.declined && canBeMatched(m.age);
}
const ageVerifiedOf = (d: MemberDetail) => tagsOf(d.facets).includes("verify:age:pass");

/**
 * The last age check staff recorded failed: the newest facet with a verify:age tag has verify:age:fail
 * (as the Network service's verifiedAdult reads it, service.ts).
 */
function ageCheckFailed(d: MemberDetail): boolean {
  const checks = d.facets.filter(f => !isScoreFacet(f) && f.tags.some(t => t.startsWith("verify:age:")));
  const last = checks.sort((a, b) => (b.validFrom ?? -Infinity) - (a.validFrom ?? -Infinity) || (a.id < b.id ? 1 : -1))[0];
  return !!last?.tags.includes("verify:age:fail");
}

/**
 * May staff see this member's photos? "ok", or why not. Founder decision 9: no ID check, a stated
 * age of 18+ is enough; only a failed age check refuses an adult.
 */
export function photosAllowed(d: MemberDetail): "ok" | "never_minor" | "needs_verification" {
  if (!adultOf(d)) return "never_minor";
  return ageCheckFailed(d) ? "needs_verification" : "ok";
}

export function datingPrefs(facets: Facet[]): DatingPrefs {
  const t = tagsOf(facets);
  const one = (p: string) => after(t, p)[0];
  const ageParts = one("romance:age:")?.split("-");
  const age = ageParts?.length === 2 && ageParts.every(part => part.trim() !== "" && Number.isFinite(Number(part))) ? ageParts.map(Number) : undefined;
  const values: Record<string, string> = {};
  for (const k of ["smoking", "drinking", "has_kids", "wants_kids", "religion", "religion_importance", "politics"]) { const v = one(`slop:${k}:`); if (v !== undefined) values[k] = v; }
  const miles = one("slop:max_miles:");
  return {
    ...(one("romance:is:") ? { is: one("romance:is:") } : {}), seeks: after(t, "romance:seeks:"),
    ...(age && age[0]! > 0 && age[1]! >= age[0]! ? { ageRange: [age[0]!, age[1]!] as [number, number] } : {}),
    ...(one("slop:scope:") ? { scope: one("slop:scope:") } : {}), ...(miles !== undefined && miles.trim() !== "" && Number.isFinite(Number(miles)) && Number(miles) > 0 ? { maxMiles: Number(miles) } : {}),
    ...(one("slop:goal:") ? { goal: one("slop:goal:") } : {}),
    values, dealbreakers: after(t, "slop:dealbreaker:"), activities: after(t, "slop:activity:"), free: after(t, "slop:free:"),
    verification: t.filter(x => x.startsWith("verify:")), safety: t.filter(x => x.startsWith("safety:")),
  };
}
export const slopPrefs = datingPrefs;

export function hasDatingData(d: MemberDetail): boolean {
  return d.member.domains?.includes("dating") === true
    || d.facets.some(f => !isScoreFacet(f) && isDating(f))
    || d.intents.some(i => i.category === "romance")
    || d.opportunities.some(o => o.domain === "dating" || o.category === "romance");
}

export function hasBusinessData(d: MemberDetail): boolean {
  return d.member.domains?.includes("business") === true
    || d.facets.some(f => !isScoreFacet(f) && f.tags.some(t => t.startsWith("peon:") && !t.startsWith("peon:proxy:")))
    || d.intents.some(i => i.category === "professional" || i.details === "peon:job" || /^hire:/i.test(i.objective))
    || d.opportunities.some(o => o.domain === "business" || o.category === "professional" || o.workIntroChannel !== undefined);
}

export function datingProfile(d: MemberDetail, revealed: boolean, app: "slop" | "ntwrk" = "slop"): DatingProfile360 {
  const dating = d.facets.filter(f => !isScoreFacet(f) && isDating(f));
  const why = photosAllowed(d);
  return {
    app, adult: adultOf(d), ageVerified: ageVerifiedOf(d),
    prefs: revealed ? { hidden: false, prefs: datingPrefs(dating) } : { hidden: true, count: dating.length },
    photos: why === "ok" ? "reason_required" : why,
  };
}

export function businessProfile(d: MemberDetail, app: "peon" | "ntwrk" = "peon"): BusinessProfile360 {
  // Proxies (zip, graduation year, gaps) never: whatever their scope.
  const t = tagsOf(d.facets).filter(x => !x.startsWith("peon:proxy:"));
  const one = (p: string) => after(t, p)[0];
  const entity = one("peon:entity:");
  const num = (p: string, min = -Infinity, max = Infinity, integer = false) => {
    const v = one(p);
    if (v === undefined || v.trim() === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n)) ? n : undefined;
  };
  const pay = (() => {
    const v = one("peon:pay:")?.trim();
    if (!v) return undefined;
    const parts = v.split("-").map(part => part.trim());
    const amounts = parts.map(Number);
    return (parts.length === 1 || parts.length === 2) && parts.every(part => part !== "") && amounts.every(n => Number.isFinite(n) && n > 0) && (amounts.length === 1 || amounts[1]! >= amounts[0]!) ? parts.join("-") : undefined;
  })();
  const job = d.intents.find(i => i.details === "peon:job" || /^hire:/i.test(i.objective));
  const roles: BusinessProfile360["roles"] = entity === "job"
    ? [{
      ...(job ? { title: job.objective.replace(/^hire:\s*/i, "") } : {}), ...(one("peon:family:") ? { family: one("peon:family:") } : {}),
      ...(num("peon:seniority:", 1, 5) !== undefined ? { seniority: num("peon:seniority:", 1, 5) } : {}), ...(pay ? { pay: `$${pay}k` } : {}),
      ...(one("peon:mode:") ? { mode: one("peon:mode:") } : {}), ...(one("peon:market:") ? { market: one("peon:market:") } : {}),
      ...(num("peon:openings:", 0, Infinity, true) !== undefined ? { openings: num("peon:openings:", 0, Infinity, true) } : {}), verified: t.includes("peon:verified"),
    }]
    : after(t, "peon:family:").map(family => ({ family, ...(num("peon:seniority:", 1, 5) !== undefined ? { seniority: num("peon:seniority:", 1, 5) } : {}), ...(after(t, "peon:mode:").length ? { mode: after(t, "peon:mode:").join("/") } : {}) }));
  const appsOpps = d.opportunities.filter(o =>
    o.source !== "shadow" && (app === "peon" || o.domain === "business" || o.category === "professional" || o.workIntroChannel !== undefined),
  );
  return {
    app, entity: entity === "job" || entity === "candidate" ? entity : "unknown", roles,
    applications: appsOpps.map(o => ({ opportunityId: o.id, state: o.state, ...(o.status[d.member.id] ? { status: o.status[d.member.id] } : {}), at: o.updatedAt })),
  };
}

/** The member's domain panel(s). `revealed`: an active reveal for this member (safety or admin). */
export function appProfile(app: string, d: MemberDetail, o: { revealed: boolean }): AppProfile360 {
  if (app === "slop") return datingProfile(d, o.revealed, "slop");
  if (app === "peon") return businessProfile(d, "peon");
  if (app === "ntwrk") {
    const dating = hasDatingData(d) ? datingProfile(d, o.revealed, "ntwrk") : undefined;
    const business = hasBusinessData(d) ? businessProfile(d, "ntwrk") : undefined;
    if (dating || business) return { app: "ntwrk", ...(dating ? { dating } : {}), ...(business ? { business } : {}) };
    return { app: "ntwrk", none: true };
  }
  return { app, none: true };
}
