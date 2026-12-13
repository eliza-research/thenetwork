// The engine pack of each app, wired into its ConsentNetwork (AGENTS.md founder decision 5; the pack
// results: docs/results/2026-10-08-slop-pack.md section 9, -peon-pack.md, -friends-pack.md).
//   ntwrk    networkPack (the engine default): nothing changes.
//   slop     makeSlopPack({ verification: { required: false } }) (founder decision 9) with SLOP_ENGINE_CONFIG on nyc, and the
//            slop hooks below: verified adults only, the engine's onboarding loop (extract, tags, read-back,
//            one question at a time, each asked at most twice), the anonymous date probe
//            with an age band and a distance band, a public place near the midpoint, the booked
//            date with the share-my-date tip, and the check-in that can file a report.
//   peon     peonPack with PEON_ENGINE_CONFIG on nyc. Each open job posting is a job seat (snapshot.ts,
//            engine peonSeats), and the hook below keeps the seat's capacity: openings minus the
//            candidates who took one or are in flight (engine peonSeatCapacity), so a seat is never
//            over-filled and a filled or closed posting gets no new match. The Network routes a seat to
//            its hiring manager (network.ts seatRoute): the candidate says yes first, then the manager
//            reviews a blind summary, and the intro goes out only after both yeses (peonHooks below,
//            src/jobs.ts). Managers post, update and close jobs by text (read back, saved on a yes).
//   friends  friendsPack with its plans config (FRIENDS_PLANS).
import {
  canBeMatched, CITY_TZ, cityTimezone, DAY, HOUR, isCity, isLaunchCity, localParts, seedVenuesForCity, timeZoneOf, toDomainId,
  type City, type CityId, type DomainId, type LaunchCity, type MemberId, type MemberVenuePrefs, type VenuePriceTier, type VenueRecord,
} from "@thenetwork/core";
import {
  businessPack, BUSINESS_ENGINE_CONFIG, businessSeatCapacity, DATING_ENGINE_CONFIG, datingProfiles, friendshipPack, FRIENDSHIP_PLANS, makeDatingPack, planFromInput,
  type AppPack, type EngineConfigInput, type EngineInput, type PlansConfigInput, type World,
} from "@thenetwork/engine";
import { classifyYesNo } from "@thenetwork/core";
import { participationCategoryAllowed } from "../../core/src/generated/participationControls.ts";
import {
  ageBand, applyCorrection, distancePhrase, emptyOnboarding, extractSlopProfile, markAsked,
  SLOP_ONBOARD_QUESTIONS, slopBookedText, slopCheckInText, slopOnboardTags, slopProbeText, type OnboardField, type SlopOnboarding,
} from "@thenetwork/engine/src/packs/dating/index.ts";
import { finalize } from "@thenetwork/engine/src/packs/dating/extract.ts";
import { DateStandings, type DateStandingValidity } from "@thenetwork/engine/src/packs/dating/standing.ts";
import { nextOnboardingPrompt, SLOP_READBACK } from "@thenetwork/engine/src/packs/dating/onboard.ts";
import { slopHardPairCurrent } from "@thenetwork/engine/src/packs/dating/rules.ts";
import { isNonDrinkerProfile } from "@thenetwork/engine/src/packs/dating/score.ts";
import { ZIPS } from "@thenetwork/engine/src/packs/dating/zips.ts";
import type { AppHooks, AppOnboarding, HookOpp, HookVenue } from "../src/apphooks.ts";
import { mustMarks, seatJob, SEAT_COPY } from "../src/jobs.ts";
import { GIG_COPY } from "../src/gigs.ts";
import { gigRateAmount } from "@thenetwork/engine/src/packs/business/copy.ts";
import { isGigSeatId } from "@thenetwork/engine/src/packs/business/seats.ts";
import { stripBusinessTag } from "@thenetwork/engine/src/packs/business/schema.ts";
import { findCityNeighborhood, km, NEIGHBORHOOD, VENUES } from "../src/geo.ts";
import { nextAt, tzForCity } from "../src/outreach.ts";
import type { AppId } from "../../platform/src/apps.ts";

/** What one app's network gets: its pack, the engine config the pack was tuned with, plans config and hooks. */
export interface AppWiring {
  pack?: AppPack;
  engine?: EngineConfigInput;
  plansConfig?: PlansConfigInput;
  hooks?: AppHooks;
  /** The Network's planner and plan lane (plans v1.1). Off for slop (romance never goes in plans) and peon. */
  plans?: boolean;
  dateStanding?(w: World): DateStandingValidity;
  /** The member prefs a new member of this app starts with (createMember). Romance only for adults. */
  prefs(age: number): { categoriesOptIn: string[]; romanceOptIn: boolean };
}

export interface AppWiringOptions {
  venues?: () => readonly VenueRecord[];
}

const NTWRK_CATEGORIES = ["social", "hobby", "professional", "events", "growth", "help"];
function initialPreferences(age: number, categories: readonly string[]) {
  const adult = canBeMatched(age);
  const categoriesOptIn = categories.filter(category => participationCategoryAllowed(category, true, true, adult));
  return { categoriesOptIn, romanceOptIn: categoriesOptIn.includes("romance") };
}
const asEngineCity = (city: CityId): City => (isCity(city) ? city : "nyc");

export type DomainWiringTarget = DomainId | "network" | "ntwrk";

/** The canonical wiring for one matching domain and city. A new instance each time (packs hold no state, but options are per network). */
export function domainWiring(domain: DomainWiringTarget, city: CityId = "nyc", opts?: AppWiringOptions): AppWiring {
  const market = asEngineCity(city);
  switch (domain) {
    case "dating": {
      const pack = makeDatingPack({ verification: { required: false } });
      return {
        pack, engine: { ...DATING_ENGINE_CONFIG, cities: [market] }, hooks: datingHooks(pack.options, market, opts?.venues), plans: false,
        dateStanding: w => new DateStandings(w, pack.options).validity,
        prefs: age => initialPreferences(age, ["romance"]),
      };
    }
    case "business":
      return {
        pack: businessPack, engine: { ...BUSINESS_ENGINE_CONFIG, cities: [market] }, plans: false, hooks: businessHooks(),
        prefs: age => initialPreferences(age, ["professional"]),
      };
    case "friendship":
      return { pack: friendshipPack, engine: { cities: [market] }, plansConfig: FRIENDSHIP_PLANS, prefs: age => initialPreferences(age, ["social", "hobby"]) };
    default:
      return { prefs: age => initialPreferences(age, NTWRK_CATEGORIES) };
  }
}

/** The wiring for one app and city, delegating to the canonical domain wiring. */
export function appWiring(app: AppId, city: CityId = "nyc", opts?: AppWiringOptions): AppWiring {
  return domainWiring(toDomainId(app) ?? "network", city, opts);
}

// ==================================================================================== slop
const zipsForCity = (city: City) => ZIPS.filter(z => z.market === city);

/** The nearest zip in the pack's table to a neighborhood the member named (a coarse cell, never an address). */
export function zipForArea(area: string | undefined, city: City = "nyc"): string | undefined {
  const n = city === "nyc" ? (area ? NEIGHBORHOOD.get(area) : undefined) : findCityNeighborhood(area, city)?.neighborhood;
  if (!n) return undefined;
  let best: { zip: string; d: number } | undefined;
  for (const z of zipsForCity(city)) { const d = km(n, { lat: z.lat, lng: z.lon }); if (!best || d < best.d) best = { zip: z.zip, d }; }
  return best?.zip;
}

// ---- onboarding: the engine's loop (AGENTS.md "Clef ratings (2026-10-09)"; engine packs/slop/onboard.ts)
// Every answer -> extractSlopProfile (applyCorrection after a read-back) -> slopOnboardTags, then the
// next message: the read-back once every hard field is set and not yet confirmed, else nextQuestion.
// Rules only, no model. Orientation follows PRD 40.5: "bi", "pan", "queer", "both" and "a mix" leave
// who they seek unset and the question is asked again (a founder decision may still change this).

/** The read-back's reason: the member's next message confirms or corrects it. */
export { SLOP_READBACK };
/** The field each question is about (onboarding questions and the pack's own asks), so bare answers ("30s", "5") are read. */
const ASKED: Record<string, OnboardField> = Object.fromEntries(Object.entries(SLOP_ONBOARD_QUESTIONS).map(([r, q]) => [r, q.field]));

/** The stored state (MemberState.onboarding, plain JSON), with the age the member gave at join so it is not asked again. */
function stateOf(s: unknown, age: number | undefined): SlopOnboarding {
  const p = s && typeof s === "object" ? (s as SlopOnboarding) : emptyOnboarding();
  if (p.age || age === undefined) return p;
  return finalize({ ...p, age: { value: age, confidence: 1, evidence: { turn: -1, start: 0, end: 0, text: "" }, source: "rules" } });
}
/** What is stored keeps values and spans, never the member's words. */
const withoutWords = (p: SlopOnboarding): SlopOnboarding => JSON.parse(JSON.stringify(p), (k, v) => (k === "evidence" && v ? { ...v, text: "" } : v));

/** The dating onboarding loop for one market (AppHooks.onboarding). */
export function datingOnboardingForCity(city: City = "nyc"): AppOnboarding {
  return {
    read(state, body, reasons, { now, age }) {
      let p = stateOf(state, age);
      if (reasons.includes(SLOP_READBACK)) p = applyCorrection(p, body, { market: city });
      else {
        const before = JSON.stringify(p.distance?.value);
        p = extractSlopProfile([{ text: body, asked: reasons.map(r => ASKED[r]).find(Boolean) }], p, { market: city });
        // "Would you consider people up to 25 miles away?" "Sure": the radius widens to 25.
        if (reasons.includes("slop_widen") && JSON.stringify(p.distance?.value) === before && classifyYesNo(body) === "yes") {
          p = finalize({ ...p, distance: { value: { mode: "radius", miles: 25 }, confidence: 0.9, evidence: { turn: p.turns - 1, start: 0, end: body.length, text: body }, source: "rules" } }, true);
        }
      }
      // A minor or a declined person keeps no dating tags at all.
      if (p.minor || p.declined) return { state: withoutWords(p), tags: [], replaces: ["romance:", "slop:"] };
      const r = slopOnboardTags(p);
      return { state: withoutWords(p), tags: r.tags.map(t => ({ tag: t.tag, kind: t.kind, scope: t.scope, at: now })), replaces: r.replaces };
    },
    next: (state, { age, skip }) => nextOnboardingPrompt(stateOf(state, age), skip),
    asked: (state, reasons, { age }) => reasons.reduce((p, r) => markAsked(p, r), stateOf(state, age)),
  };
}
export const slopOnboardingForCity = datingOnboardingForCity;

/** The dating onboarding loop (AppHooks.onboarding; exported for the sims). */
export const datingOnboarding: AppOnboarding = datingOnboardingForCity("nyc");
export const slopOnboarding: AppOnboarding = datingOnboarding;

const ACTIVITY_PHRASE: Record<string, string> = {
  coffee: "coffee", drinks: "drinks", walk: "a walk", museum: "a museum visit", dinner: "dinner", live_music: "live music",
  comedy: "a comedy show", climbing: "climbing", cooking_class: "a cooking class", hike: "a daytime hike",
};
/** Public places that suit each date activity (geo.ts venue tags). */
const ACTIVITY_TAGS: Record<string, string[]> = {
  coffee: ["social", "walk", "market"], drinks: ["social"], walk: ["walk", "outdoors"], museum: ["arts", "museums"], dinner: ["food", "market"],
  live_music: ["music"], comedy: ["social", "arts"], climbing: ["sports"], cooking_class: ["cooking", "food"], hike: ["hiking", "walk"],
};
/**
 * Busy, lit, indoor or plaza places for a date after dark (approximate coordinates; real public
 * places, open in the evening). A venue database replaces this list later. Parks, waterfronts and the
 * open-air greenmarkets (geo.ts) are for daytime dates only.
 */
const EVENING_VENUES: HookVenue[] = [
  { id: "chelsea-market", name: "Chelsea Market", neighborhood: "Chelsea", lat: 40.7424, lng: -74.006 },
  { id: "bryant-park", name: "Bryant Park", neighborhood: "Midtown", lat: 40.7536, lng: -73.9832 },
  { id: "urbanspace-vanderbilt", name: "Urbanspace Vanderbilt", neighborhood: "Midtown", lat: 40.7537, lng: -73.9767 },
  { id: "lincoln-center-plaza", name: "Lincoln Center Plaza", neighborhood: "Upper West Side", lat: 40.7725, lng: -73.9835 },
  { id: "essex-market", name: "Essex Market", neighborhood: "Lower East Side", lat: 40.7188, lng: -73.9883 },
  { id: "time-out-market", name: "Time Out Market", neighborhood: "DUMBO", lat: 40.7033, lng: -73.9903 },
  { id: "dekalb-market-hall", name: "DeKalb Market Hall", neighborhood: "Fort Greene", lat: 40.6905, lng: -73.9835 },
  { id: "industry-city", name: "Industry City food hall", neighborhood: "Sunset Park", lat: 40.6553, lng: -74.0076 },
  { id: "herald-square", name: "Herald Square", neighborhood: "Midtown", lat: 40.7495, lng: -73.988 },
  { id: "rockefeller-plaza", name: "Rockefeller Plaza", neighborhood: "Midtown", lat: 40.7588, lng: -73.9786 },
  { id: "south-street-seaport", name: "South Street Seaport", neighborhood: "Financial District", lat: 40.7058, lng: -74.0029 },
  { id: "hudson-yards", name: "Hudson Yards", neighborhood: "Chelsea", lat: 40.7559, lng: -74.0005 },
  { id: "westfield-wtc", name: "Westfield World Trade Center", neighborhood: "Financial District", lat: 40.7109, lng: -74.0116 },
  { id: "columbus-circle-shops", name: "The Shops at Columbus Circle", neighborhood: "Midtown", lat: 40.7684, lng: -73.9828 },
];
/** When each slot of the dating week starts, New York time. */
const SLOT_TIME: Record<string, { day: string; hour: number }> = {
  mon_eve: { day: "Mon", hour: 19 }, tue_eve: { day: "Tue", hour: 19 }, wed_eve: { day: "Wed", hour: 19 }, thu_eve: { day: "Thu", hour: 19 }, fri_eve: { day: "Fri", hour: 19 },
  sat_day: { day: "Sat", hour: 14 }, sat_eve: { day: "Sat", hour: 19 }, sun_day: { day: "Sun", hour: 14 }, sun_eve: { day: "Sun", hour: 18 },
};

/** The concrete time of a dating-week slot: its next start at least a day away. */
export function slotStart(slot: string, now: number, city: City = "nyc"): number | undefined {
  const s = SLOT_TIME[slot];
  return s ? nextAt(now + DAY, s.hour, wd => wd === s.day, tzForCity(city)) : undefined;
}

export interface DatingVenueOptions {
  excludeIds?: ReadonlySet<string>;
  nonDrinker?: boolean;
  maxBudgetTier?: VenuePriceTier;
  venues?: readonly VenueRecord[];
}
export type SlopVenueOptions = DatingVenueOptions;

/** A public place near the midpoint of two members' cells that suits the activity. Never a home. */
export function datingVenue(
  cells: { lat: number; lon: number }[],
  activity: string,
  at?: number,
  city: CityId = "nyc",
  opts?: DatingVenueOptions | readonly VenueRecord[],
): HookVenue | undefined {
  if (!cells.length) return undefined;
  const o: DatingVenueOptions | undefined = Array.isArray(opts) ? { venues: opts } : (opts as DatingVenueOptions | undefined);
  const timeZone = timeZoneOf(city);
  const want = new Set(ACTIVITY_TAGS[activity] ?? ["social"]);
  // After dark, a busy, lit public place, never a park or a waterfront.
  const hour = at === undefined ? 12 : Number(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", hour: "2-digit" }).format(at));
  const dark = hour >= 17 || hour < 9;
  const curatedPool = o?.venues?.length
    ? o.venues.filter(v => v.city === city)
    : city !== "nyc"
      ? seedVenuesForCity(city)
      : undefined;
  const rawPool: (HookVenue & { tags: string[] })[] = curatedPool
    ? curatedPool
        .filter(v => {
          if (v.status !== "active" || !v.public) return false;
          if (dark && (!v.indoor || v.category === "park" || v.category === "waterfront_park")) return false;
          if (o?.nonDrinker && (v.isBarOnly || v.isAlcoholCentric || !v.alcoholOptional)) return false;
          if (o?.maxBudgetTier !== undefined && v.priceTier > o.maxBudgetTier) return false;
          return true;
        })
        .map(v => ({
          id: v.id,
          name: v.name,
          neighborhood: v.neighborhood,
          lat: v.lat,
          lng: v.lng,
          tags: [
            ...(v.hobbies ?? []),
            ...(v.cuisineTags ?? []),
            v.category,
            ...(v.category === "park" || v.category === "waterfront_park" ? ["walk", "outdoors"] : ["social", "food"]),
          ],
        }))
    : dark
      ? EVENING_VENUES.map(v => ({ ...v, tags: ["social", "food"] }))
      : VENUES.filter(v => v.adultPlans).map(v => ({ id: v.id, name: v.name, neighborhood: v.neighborhood, lat: v.lat, lng: v.lng, tags: v.tags }));
  const filtered = o?.excludeIds?.size ? rawPool.filter(v => !o.excludeIds!.has(v.id)) : rawPool;
  const pool = filtered.length ? filtered : rawPool;
  let best: { v: (typeof pool)[number]; cost: number } | undefined;
  for (const v of pool) {
    const worst = Math.max(...cells.map(c => km({ lat: c.lat, lng: c.lon }, v)));
    const cost = worst - 1.2 * Math.min(2, v.tags.filter(t => want.has(t)).length);
    if (!best || cost < best.cost || (cost === best.cost && v.id < best.v.id)) best = { v, cost };
  }
  return best && { id: best.v.id, name: best.v.name, neighborhood: best.v.neighborhood, lat: best.v.lat, lng: best.v.lng, timeZone };
}
export const slopVenue = datingVenue;

function memberVenueRedLines(input: EngineInput, memberId: MemberId): Partial<MemberVenuePrefs> {
  const tags = new Set(
    input.facets
      .filter(f => f.memberId === memberId)
      .flatMap(f => f.tags.map(t => t.toLowerCase()))
  );
  const has = (...keys: string[]) => keys.some(k => tags.has(k));
  const strictSober = has("strict_sober", "sober", "alcohol_free", "in_recovery", "aa", "slop:dealbreaker:strict_sober");
  const nonDrinker = strictSober || has("non_drinker", "no_alcohol", "no_drinks", "slop:lifestyle:non_drinker");
  return {
    ...(strictSober ? { strictSober: true } : {}),
    ...(nonDrinker ? { drinksAlcohol: false } : {}),
    ...(has("vegetarian", "diet:vegetarian") ? { vegetarian: true } : {}),
    ...(has("vegan", "diet:vegan") ? { vegan: true } : {}),
    ...(has("halal", "diet:halal") ? { halal: true } : {}),
    ...(has("kosher", "diet:kosher") ? { kosher: true } : {}),
    ...(has("gluten_free", "celiac", "diet:gluten_free") ? { glutenFree: true } : {}),
    ...(has("severe_allergen", "peanut_allergy", "shellfish_allergy", "anaphylaxis") ? { severeAllergen: true } : {}),
    ...(has("wheelchair", "wheelchair_needed", "accessible_only") ? { wheelchairNeeded: true } : {}),
    ...(has("low_walking", "mobility_limited") ? { lowWalking: true } : {}),
    ...(has("smoke_free", "no_smoking") ? { smokeFree: true } : {}),
    ...(has("low_noise", "quiet_only", "sensory_friendly") ? { lowNoiseRequired: true } : {}),
    ...(has("daytime_only", "no_night") ? { daytimeOnly: true } : {}),
  };
}

function hasAnyRedLine(prefs: Partial<MemberVenuePrefs>): boolean {
  return Boolean(
    prefs.strictSober ||
    prefs.drinksAlcohol === false ||
    prefs.halal ||
    prefs.kosher ||
    prefs.vegan ||
    prefs.glutenFree ||
    prefs.severeAllergen ||
    prefs.wheelchairNeeded ||
    prefs.lowWalking ||
    prefs.lowNoiseRequired ||
    prefs.daytimeOnly
  );
}

/** The dating hooks (exported for tests). */
export function datingHooks(
  options: Parameters<typeof planFromInput>[4],
  city: CityId = "nyc",
  venuesProvider?: () => readonly VenueRecord[]
): AppHooks {
  const market = asEngineCity(city);
  const tz = cityTimezone(city) ?? CITY_TZ.nyc;
  const venueCity: LaunchCity = isLaunchCity(city) ? city : "nyc";
  const venuePool = (): readonly VenueRecord[] => {
    const provided = venuesProvider?.();
    return provided && provided.length > 0 ? provided : seedVenuesForCity(venueCity);
  };
  const homeAreaOf = (input: EngineInput, memberId: MemberId) =>
    input.presence.find(p => p.memberId === memberId && p.type === "home")?.areas.find(a => !a.startsWith("zip:"));
  const plan = (o: HookOpp, input: EngineInput, withVenue = false) => {
    const [a, b] = o.participants as [MemberId, MemberId];
    const first = o.first && o.participants.includes(o.first) ? o.first : a;
    const partner = first === a ? b : a;
    if (!withVenue) return planFromInput(input, first, partner, [market], options);
    const startMs = o.meetingAt ?? input.now;
    const hour = localParts(startMs, tz).hour;
    const isAfterDark = hour >= 17 || hour < 9;
    return planFromInput(input, first, partner, [market], options, {
      city: venueCity,
      venues: venuePool(),
      memberAreas: [homeAreaOf(input, first), homeAreaOf(input, partner)],
      memberPrefs: [memberVenueRedLines(input, first), memberVenueRedLines(input, partner)],
      startMs,
      nowMs: input.now,
      isAfterDark,
      badWeatherOrAfterDark: isAfterDark,
    });
  };
  return {
    engineInput(input) {
      const now = input.now;
      const facets = [...input.facets];
      const presence = input.presence.map(p => ({ ...p, areas: [...p.areas] }));
      const intents = [...input.intents];
      for (const m of input.members) {
        const mine = facets.filter(f => f.memberId === m.id).flatMap(f => f.tags);
        // A zip the member gave, else the nearest table zip to the neighborhood they named.
        let zip = mine.find(t => t.startsWith("slop:zip:"))?.slice(9);
        if (!zip) {
          const homeAreas = presence.find(p => p.memberId === m.id && p.type === "home")?.areas ?? [];
          const area = market === "nyc"
            ? homeAreas.find(x => NEIGHBORHOOD.has(x))
            : homeAreas.find(x => !!findCityNeighborhood(x, market));
          zip = zipForArea(area, market);
          if (zip) facets.push({ id: `${m.id}:slop:area-zip`, memberId: m.id, kind: "fact", value: zip, tags: [`slop:zip:${zip}`], scope: "agent_private", provenance: "inferred", confidence: 0.6, validFrom: now, source: "chat", observedAt: now, inferred: true, confirmedByMember: false });
        }
        const home = presence.find(p => p.memberId === m.id && p.type === "home");
        if (zip && home && !home.areas.includes(`zip:${zip}`)) home.areas.push(`zip:${zip}`);
        // One romance intent per member who opted in (the live want: their join, or their last "find me a date").
        if (m.prefs.romanceOptIn && m.prefs.categoriesOptIn.includes("romance") && !intents.some(i => i.memberId === m.id && i.category === "romance")) {
          intents.push({ id: `${m.id}:slop:date`, memberId: m.id, objective: "go on a date", category: "romance", horizonDays: 60, status: "active", createdAt: m.joinedAt });
        }
      }
      return { ...input, facets, presence, intents };
    },
    hardDatingPairCurrent: (input, participants) => slopHardPairCurrent(input, participants, market, options),
    onboarding: market === "nyc" ? datingOnboarding : datingOnboardingForCity(market),
    timeOptions(o, now, input) {
      const p = plan(o, input());
      if (!p) return undefined;
      return p.slots.map(s => slotStart(s, now, market)).filter((t): t is number => t !== undefined).map(t => ({ start: t, end: t + 2 * HOUR }));
    },
    probe(o, id, ctx) {
      if (o.category !== "romance" || o.participants.length !== 2) return undefined;
      const input = ctx.input();
      const p = plan(o, input);
      const other = o.participants.find(x => x !== id)!;
      const age = input.members.find(m => m.id === other)?.age;
      const P = datingProfiles(input);
      const fact = P.get(other)?.shareableInterests.find(t => P.get(id)?.interests.includes(t)) ?? P.get(other)?.shareableInterests[0];
      const activity = ACTIVITY_PHRASE[p?.activity ?? "coffee"] ?? "coffee";
      const band = age !== undefined && canBeMatched(age) ? ageBand(age) : undefined;
      const agePhrase = band ? (/^\d/.test(band) ? `aged ${band}` : `in their ${band}`) : undefined;
      const about = [agePhrase, p ? distancePhrase(p.distance) : undefined].filter(Boolean).join(", ");
      return slopProbeText({ when: ctx.times ?? ctx.when, times: !!ctx.times }, activity, fact?.replace(/_/g, " "), about || undefined);
    },
    venue(o, input) {
      const inp = input();
      const p = plan(o, inp, true);
      if (p?.venueRecord) {
        return {
          id: p.venueRecord.id,
          name: p.venueRecord.name,
          neighborhood: p.venueRecord.neighborhood,
          lat: p.venueRecord.lat,
          lng: p.venueRecord.lng,
          timeZone: tz,
        };
      }
      if (o.participants.some(id => hasAnyRedLine(memberVenueRedLines(inp, id)))) {
        return undefined;
      }
      const P = datingProfiles(inp);
      const cells = o.participants.map(id => P.get(id)?.cell).filter((c): c is NonNullable<typeof c> => !!c);
      const nonDrinker = o.participants.some(id => {
        const prof = P.get(id);
        return !!prof && isNonDrinkerProfile(prof);
      });
      return datingVenue(cells, p?.activity ?? "coffee", o.meetingAt, city, {
        ...(nonDrinker ? { nonDrinker: true } : {}),
        venues: venuePool(),
      });
    },
    booked(o, _id, ctx) {
      if (o.category !== "romance") return undefined;
      return slopBookedText(ctx.others[0]!, ctx.when, ctx.where);
    },
    checkIn(o, _id, others) {
      if (o.category !== "romance") return undefined;
      return slopCheckInText(others);
    },
  };
}
export const slopHooks = datingHooks;

// ==================================================================================== business
/**
 * Business domain hooks: seat capacity (businessSeatCapacity), job posts by text, and seat copy.
 */
const gigRateLabel = (raw: string | undefined): string => {
  const [unit, range] = (raw ?? "").split(":");
  const [loRaw, hiRaw] = (range ?? "").split("-");
  const lo = Number(loRaw), hi = Number(hiRaw ?? loRaw);
  if (!unit || !Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return "paid gig";
  const amount = gigRateAmount(lo, hi);
  return unit === "hourly" ? `${amount}/hr` : unit === "daily" ? `${amount}/day` : `${amount} fixed`;
};

export function businessHooks(): AppHooks {
  const seatOf = (o: HookOpp) => o.seat;
  return {
    engineInput: businessSeatCapacity,
    postings: true,
    probe(o, id, ctx) {
      const seat = seatOf(o);
      if (!seat) return undefined;
      const input = ctx.input();
      const job = seatJob(input, seat.id);
      if (isGigSeatId(seat.id)) {
        const seatTags = input.facets.filter(f => f.memberId === seat.id).flatMap(f => f.tags);
        const rateRaw = seatTags.map(t => stripBusinessTag(t, "gigRate")).find(v => v !== undefined);
        const rateLabel = gigRateLabel(rateRaw);
        const areaRaw = seatTags.map(t => stripBusinessTag(t, "area")).find(v => v !== undefined);
        const modeRaw = seatTags.map(t => stripBusinessTag(t, "mode")).find(v => v !== undefined);
        const where = areaRaw?.replace(/_/g, " ") ?? modeRaw ?? "local";
        const title = seat.title ?? job.title;
        if (id !== seat.manager) return GIG_COPY.workerProbe(title, rateLabel, where);
        const cand = o.participants.find(p => p !== seat.manager)!;
        const marks = mustMarks(input, cand, job);
        const met = marks.filter(m => m.met).map(m => m.skill.replace(/_/g, " "));
        const skillsSummary = met.length ? `Matching skills: ${met.join(", ")}.` : "Matches your gig requirements.";
        return GIG_COPY.posterProbe(title, skillsSummary);
      }
      if (id !== seat.manager) return SEAT_COPY.candidateProbe(job);
      const cand = o.participants.find(p => p !== seat.manager)!;
      const start = input.facets.filter(f => f.memberId === cand).flatMap(f => f.tags).find(t => t.startsWith("peon:start_weeks:"));
      const weeks = start ? Number(start.slice("peon:start_weeks:".length)) : undefined;
      return SEAT_COPY.managerProbe(job, mustMarks(input, cand, job), Number.isInteger(weeks) ? weeks : undefined);
    },
    booked(o, id, ctx) {
      const seat = seatOf(o);
      if (!seat) return undefined;
      const job = { title: seat.title ?? "the role", must: [] };
      const other = ctx.others[0] ?? "them";
      return id === seat.manager ? SEAT_COPY.managerIntro(job, other) : SEAT_COPY.candidateIntro(job, other);
    },
    checkIn(o, _id, others) {
      const seat = seatOf(o);
      return seat ? SEAT_COPY.checkIn({ title: seat.title ?? "the role", must: [] }, others) : undefined;
    },
  };
}
export const peonHooks = businessHooks;
