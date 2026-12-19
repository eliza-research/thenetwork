import { publicAppId, DAY, HOUR, hash32, type Facet, type Intent } from "@thenetwork/core";
import { GIG_CATEGORIES, GIG_INTENT, GIG_SEARCH_INTENT, JOB_INTENT, SEARCH_INTENT, T } from "@thenetwork/engine/src/packs/career/schema.ts";
import { AREAS, FAMILIES, payMid } from "./apps/career/skills.ts";
import type { PlantedMember, PlantedSkill } from "./planted.ts";

const human = (id: string) => id.replaceAll("_", " ");

/** Project planted offers and requests through Career's normal job-intake and candidate tags. */
export function plantedCareerHire(member: PlantedMember, intent: Intent, area: string): { facets: Facet[]; intent: Intent } {
  const lane = member.lanes.Hire;
  if (!member.adult || !lane || lane.side === "Peer") return { facets: [], intent };

  const cohort = member.circle < 0 ? member.id : member.circle;
  const family = FAMILIES[hash32(`planted-${publicAppId("career")}-family`, member.market, cohort) % FAMILIES.length]!;
  const marketAreas = AREAS[member.market];
  const site = marketAreas[hash32(`planted-${publicAppId("career")}-site`, area) % marketAreas.length]!;
  const seniority = 1 + Math.floor(lane.observed / 20.2);
  const median = payMid(family.id, seniority, member.market);
  const provenance = lane.reviewed > 0 ? "connected_source" : "said";
  const skillsOf = (items: readonly PlantedSkill[]) => {
    const skills = new Map<string, number>();
    for (const item of items) {
      const skill = family.skills[hash32(`planted-${publicAppId("career")}-skill`, item.skill) % family.skills.length]!;
      skills.set(skill, Math.max(skills.get(skill) ?? 0, item.level));
    }
    return skills;
  };
  const facets: Facet[] = [];
  const add = (kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"], provenance: Facet["provenance"] = "said") => {
    facets.push({ id: `${member.id}-hire-${facets.length}`, memberId: member.id, kind, value, tags, scope, provenance, confidence: 0.9, app: "career" });
  };
  const role = [`${T.family}${family.id}`, `${T.seniority}${seniority}`];

  if (lane.side === "Offering") {
    const payMin = Math.round(median * 0.9);
    const payMax = Math.round(median * 1.2);
    add("fact", "Hiring seat", [`${T.entity}job`], "matchable");
    add("fact", `Company: Example ${family.title} Team`, [`${T.company}planted-${member.id}`], "shareable");
    add("fact", "Employer verified", [T.verified], "matchable", "connected_source");
    add("fact", family.title, role, "shareable");
    add("fact", `$${payMin}k to $${payMax}k`, [`${T.pay}${payMin}-${payMax}`], "shareable");
    add("fact", `Hybrid in ${human(site.id)}`, [`${T.mode}hybrid`, `${T.market}${member.market}`, `${T.area}${site.id}`], "shareable");
    for (const [skill, level] of skillsOf(member.seeks)) {
      const required = Math.max(1, level - 1);
      add("skill", `${human(skill)} at level ${required}`, [`${T.must}${skill}:${required}`, skill], "shareable");
    }
    if (family.cred) add("fact", `Requires ${family.cred.id}`, [`${T.credRequired}${family.cred.id}`], "shareable");
    const openings = 1 + hash32(`planted-${publicAppId("career")}-openings`, member.id) % 3;
    add("fact", "Open positions", [`${T.openings}${openings}`], "matchable");
    return { facets, intent: { ...intent, objective: `Hire: ${family.title}`, details: JOB_INTENT } };
  }

  const floor = Math.round(median * 0.85);
  const commute = [site.id, ...site.neighbours];
  add("fact", "Candidate profile", [`${T.entity}candidate`], "matchable");
  add("goal", `Find a ${family.title} role`, role, "matchable", provenance);
  for (const [skill, level] of skillsOf(member.offers)) {
    add("skill", `${human(skill)} at level ${level}`, [`${T.skill}${skill}:${level}`, skill], "shareable", provenance);
  }
  add("preference", `Pay floor $${floor}k`, [`${T.floor}${floor}`], "matchable");
  add("preference", "Hybrid within my commute", [`${T.mode}hybrid`, ...commute.map(id => `${T.area}${id}`)], "matchable");
  add("fact", "Authorized to work", [`${T.auth}yes`, `${T.needsSponsor}no`], "matchable");
  if (family.cred) add("fact", `Holds ${family.cred.id}`, [`${T.cred}${family.cred.id}`], "matchable");
  return { facets, intent: { ...intent, objective: `Find a ${family.title} role`, details: SEARCH_INTENT } };
}

/** Project planted Gig offers and requests through Career's structured Gig seat & worker tags. */
export function plantedCareerGig(
  member: PlantedMember,
  intent: Intent,
  area: string,
  now: number,
): { facets: Facet[]; intent: Intent } {
  const lane = member.lanes.Gig;
  if (!member.adult || !lane || lane.side === "Peer") return { facets: [], intent };

  const cohort = member.circle < 0 ? member.id : member.circle;
  const cat = GIG_CATEGORIES[hash32("planted-gig-cat", member.market, cohort) % GIG_CATEGORIES.length]!;
  const marketAreas = AREAS[member.market];
  const site = marketAreas[hash32("planted-gig-site", area) % marketAreas.length]!;
  const facets: Facet[] = [];
  const add = (kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"], provenance: Facet["provenance"] = "said") => {
    facets.push({ id: `${member.id}-gig-${facets.length}`, memberId: member.id, kind, value, tags, scope, provenance, confidence: 0.9, app: "career" });
  };
  const uniqueSkills = (items: readonly PlantedSkill[]) => {
    const skills = new Map<string, number>();
    for (const item of items) skills.set(item.skill, Math.max(skills.get(item.skill) ?? 0, item.level));
    return skills;
  };
  const windowStart = now + 6 * HOUR;
  const windowEnd = now + 7 * DAY;

  if (lane.side === "Offering") {
    add("fact", "Gig seat", [`${T.entity}gig`, `${T.gigCategory}${cat}`, `${T.gigRate}hourly:5000-8000`, `${T.mode}onsite`, `${T.market}${member.market}`, `${T.area}${site.id}`, `${T.openings}2`, `${T.gigWindow}${windowStart}-${windowEnd}`, `${T.gigTurnaround}this_week`], "shareable");
    for (const skill of uniqueSkills(member.seeks).keys()) {
      add("skill", human(skill), [`${T.must}${skill}:2`, skill], "shareable");
    }
    return { facets, intent: { ...intent, objective: `Gig: ${human(cat)} support`, details: GIG_INTENT } };
  }

  add("fact", "Gig worker", [`${T.entity}gig_worker`], "matchable");
  add("preference", "Gig preferences", [`${T.gigCategory}${cat}`, `${T.mode}onsite`, `${T.mode}remote`, `${T.area}${site.id}`, `${T.gigFloor}hourly:4000`, `${T.gigWindow}${now}-${now + 14 * DAY}`, `${T.gigTurnaround}this_week`, `${T.gigCompleted}${Math.min(5, lane.reviewed)}`], "matchable");
  for (const [skill, level] of uniqueSkills(member.offers)) {
    add("skill", human(skill), [`${T.skill}${skill}:${Math.max(1, level)}`, skill], "shareable");
  }
  return { facets, intent: { ...intent, objective: `Find ${human(cat)} gig work`, details: GIG_SEARCH_INTENT } };
}
