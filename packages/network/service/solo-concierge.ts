import {
  ADULT_AGE, DAY, MINUTE, estimateTravelMinutes, extractMemberRedLines, findNeighborhood, fromLocal, isCity, isMinor, isVenueAllAges, LAUNCH_CITIES, localParts, rankVenuesForMatch, seedVenuesForCity, temporaryPresenceWindow, timeZoneOf, validAge,
  type AppId, type CityId, type ExternalRecDomain, type ExternalRecKind, type FacetKind, type MemberVenuePrefs, type NetworkEvent, type VenuePriceTier, type VenueRankRequest, type VenueRecord,
} from "@thenetwork/core";
import {
  soloReplyHasRoom, soloEventAgeAllowed, soloEventCityAllowed, soloEventEligible, soloEventPrecedes,
} from "@thenetwork/core/rules/soloConcierge";
import { requestedAreaAllowsEvent, recommendationLocation } from "@thenetwork/core/rules/plansLocation";
import { presenceWindowContains, presenceWindowCovers, presenceWindowsOverlap, type PresenceWindow } from "@thenetwork/core/rules/travelPresence";
import { listedEventMinimumAge } from "../../core/src/public-event-age.ts";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { Accounts } from "@thenetwork/platform/accounts";
import { currentVenueCatalog, hasFirstPartyVenueMetadata, readVenueOpenChecks, remainingVenueSeeds, venueProviderIds } from "@thenetwork/platform/venue-store";
import { extractTargetCity, plansPlaceQuestionForCity, publicPlanLocation } from "../src/classify.ts";
import { NEIGHBORHOOD, travelMinutes } from "../src/geo.ts";
import { statedWindows } from "../src/plans.ts";
import { memberCommandOwner, type MemberCommandOwner } from "./member-command.ts";
import { listMemberVenueHistory, listVenues } from "./meetup-store.ts";
import { readPublicEvents } from "./public-events.ts";
import { automatedFacetPredicate, presenceOf } from "./snapshot.ts";
import type { ExternalFallbackOrchestrator } from "./fallback.ts";

type Period = "today" | "tonight" | "tomorrow" | "this weekend" | "this week" | "next seven days";
interface SoloRequest { period: Period; area?: string; mentioned?: boolean; placeText?: string; targetCity?: string; another?: boolean }
type Option = { event: NetworkEvent & { listing: NonNullable<NetworkEvent["listing"]> }; fit: number; minutes?: number; scheduled: boolean };
interface SoloReply { body: string; publicLinks: string[] }
type SoloConciergePlan =
  | { kind: "reply"; reply: SoloReply }
  | { kind: "venue"; request: VenueRankRequest; emptyPrefix: string; requestedWindow: PresenceWindow; inNetworkCount: number; recentBodies?: readonly string[]; another?: boolean };

const EXCHANGE_TAG_RE = /\b(?:exchange|swap|barter|borrow|lend|classified|housing|sublet|furniture|gear)\b/i;

function resolveSoloFallbackDomainAndKind(
  appId: AppId,
  minor: boolean,
  hobbies: readonly string[],
): { domain: ExternalRecDomain; kind: ExternalRecKind } {
  if (minor) return { domain: "friendship", kind: "ExtPublicMunicipalEvent" };
  if (appId === "love") return { domain: "love", kind: "ExtLoveSingles" };
  if (appId === "career") return { domain: "career", kind: "ExtJobOrGig" };
  if (appId === "friendship") return { domain: "friendship", kind: "ExtPublicEvent" };
  if (hobbies.some(tag => EXCHANGE_TAG_RE.test(tag))) {
    return { domain: "exchange", kind: "ExtClassifiedExchange" };
  }
  return { domain: "friendship", kind: "ExtPublicEvent" };
}

function budgetTierToMaxCents(tier: VenuePriceTier | undefined): number | undefined {
  if (tier === 0) return 0;
  if (tier === 1) return 2_500;
  if (tier === 2) return 7_500;
  if (tier === 3) return 15_000;
  return undefined;
}
const whenFmtCache = new Map<string, Intl.DateTimeFormat>();
function formatWhen(ts: number, tz: string): string {
  let f = whenFmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
    whenFmtCache.set(tz, f);
  }
  return f.format(ts);
}
const like = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const SOLO_COMPOUND_BLOCK_RE = /\b(?:but|though|however|i'?m\s+\d+|i\s+am\s+\d+|years?\s+old|stop|block|report|introduce|introductions?|pause|quiet\s+hours)\b/i;

export function soloConciergeRequest(text: string, city?: CityId): SoloRequest | undefined {
  const trimmed = text.trim();
  if (!trimmed || SOLO_COMPOUND_BLOCK_RE.test(trimmed)) return;
  const anotherMatch = /^(?:(?:give me |show me |suggest |make me )?(?:another|a different|different|next) (?:solo )?(?:plan|idea)(?: for (?:me|myself))?(?: (today|tonight|tomorrow|this weekend|this week))?|another one|something else)[.!?]?$/i.exec(trimmed);
  if (anotherMatch) {
    return { period: (anotherMatch[1] ?? "next seven days").toLowerCase() as Period, another: true };
  }
  const planForMe = /^(?:(?:i (?:want|only want) |give me |suggest |make me |can you (?:make|suggest|give me) )?(?:a )?(?:safe |solo |private )?(?:plan|idea) for (?:me|myself)(?: (today|tonight|tomorrow|this weekend|this week))?|do you have a plan for me(?: (today|tonight|tomorrow|this weekend|this week))?|what (?:can|should) i do (?:on my own|alone|solo)(?: (today|tonight|tomorrow|this weekend|this week))?|what (?:can|should) i do (today|tonight|tomorrow|this weekend|this week)|what is a safe plan i can do alone|i want to do something solo|i just want to look for public events|solo (?:plan|idea))[.!?]?$/i.exec(trimmed);
  if (planForMe) {
    const rawPeriod = planForMe[1] ?? planForMe[2] ?? planForMe[3] ?? planForMe[4];
    return { period: (rawPeriod ?? "next seven days").toLowerCase() as Period };
  }
  const request = /^(?:(?:anything fun|anything going on|what(?:['’]s| is) (?:happening|going on))(?: (today|tonight|tomorrow|this weekend|this week))?|(?:find|show me|suggest|recommend) (?:some )?(?:public |cool |fun |local )?(?:events|things to do)(?: (today|tonight|tomorrow|this weekend|this week))?)[.!?]?$/i.exec(trimmed);
  if (request) return { period: (request[1] ?? request[2] ?? "next seven days").toLowerCase() as Period };
  const natural = /^(?:(?:i\s+)?(?:just\s+)?(?:moved|relocated)\s+to\s+[^!?.]{2,48}?\s+and\s+)?(?:i\s+)?(?:want|need|looking for|would love|find me|show me)\s+(?:some\s+)?(?:cool|fun|good|great|local)\s+(?:events|things to do)(?:\s+(today|tonight|tomorrow|this weekend|this week))?[.!?]?$/i.exec(trimmed);
  if (natural) {
    const targetCity = extractTargetCity(trimmed);
    return {
      period: (natural[1] ?? "next seven days").toLowerCase() as Period,
      ...(targetCity ? { targetCity } : {}),
    };
  }
  const localized = /^(?:any plans|anything fun|anything going on|what(?:['’]s| is) (?:happening|going on)|(?:plan for me|another plan)|(?:find|show me|suggest|recommend|want|looking for) (?:some )?(?:public |cool |fun |local )?(?:events|things to do))(?: (today|tonight|tomorrow|this weekend|this week))? ((?:in|near|around|at|by) [^!?\r\n]+?)(?: (today|tonight|tomorrow|this weekend|this week))?[!?]?$/i.exec(trimmed);
  if (!localized) return;
  const placeText = localized[2]!;
  let place = city ? publicPlanLocation(placeText, true, city) : publicPlanLocation(placeText, true);
  if (!city && !place.area) {
    for (const launchCity of LAUNCH_CITIES) {
      if (launchCity === "nyc") continue;
      const candidate = publicPlanLocation(placeText, true, launchCity);
      if (candidate.area || candidate.mentioned) {
        place = candidate;
        if (candidate.area) break;
      }
    }
  }
  if (place.mentioned) {
    return {
      period: (localized[1] ?? localized[3] ?? "next seven days").toLowerCase() as Period,
      ...place,
      placeText,
      ...(/^another plan\b/i.test(trimmed) ? { another: true } : {}),
    };
  }
}

function requestedWindow(period: Period, now: number, tz: string): PresenceWindow {
  const parts = localParts(now, tz);
  const midnight = (offset: number) => {
    const day = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offset));
    return fromLocal(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 0, tz);
  };
  if (period === "this weekend") {
    const start = 5 - parts.weekday;
    return { from: Math.max(now, midnight(start)), to: midnight(start + 2) };
  }
  if (period === "tonight") {
    const evening = fromLocal(parts.year, parts.month, parts.day, 17, tz);
    return { from: Math.max(now, evening), to: midnight(1) };
  }
  if (period === "tomorrow") return { from: midnight(1), to: midnight(2) };
  const end = period === "today" ? 1 : period === "this week" ? 7 - parts.weekday : 7;
  return { from: now, to: midnight(end) };
}

const precedes = (a: Option, b: Option) => soloEventPrecedes(a.fit, a.minutes ?? Number.MAX_SAFE_INTEGER, a.event.start, b.fit, b.minutes ?? Number.MAX_SAFE_INTEGER, b.event.start);

async function recentSoloBodies(
  tx: SQL,
  app: AppId,
  memberId: string,
  now: number,
  excludeMessageId?: string,
): Promise<string[]> {
  try {
    const rows = await tx<{ body: string }[]>`
      select body from network.messages
      where app_id = ${app} and member_id = ${memberId} and direction = 'outbound' and type = 'solo_events'
        and (${excludeMessageId ?? null}::text is null or id <> ${excludeMessageId ?? null})
        and ts >= ${new Date(now - 7 * DAY)}
      order by ts desc, id desc
      limit 5
    `;
    return rows.map(r => r.body).filter((b): b is string => typeof b === "string" && b.length > 0);
  } catch {
    return [];
  }
}

function eventMentionedIn(event: Option["event"], bodies: readonly string[]): boolean {
  const url = event.listing.url;
  const title = event.title.toLowerCase();
  return bodies.some(b => (url && b.includes(url)) || (title.length >= 4 && b.toLowerCase().includes(title)));
}

function venueMentionedIn(venue: VenueRecord, bodies: readonly string[]): boolean {
  const name = venue.name.toLowerCase();
  return name.length >= 3 && bodies.some(b => b.toLowerCase().includes(name));
}

export async function readSoloConciergePlan(
  tx: SQL,
  accounts: Pick<Accounts, "activeMembership" | "lowestAge"> & { store?: Pick<Accounts["store"], "minorSignalOpen"> },
  owner: MemberCommandOwner,
  request: SoloRequest,
  now: number,
  receivedAt: number,
  statedArea?: string,
  excludeMessageId?: string,
): Promise<SoloConciergePlan | undefined> {
  const binding = await memberCommandOwner(tx, accounts, owner);
  if (!binding?.member) return;
  const rawAge = await accounts.lowestAge(owner.e164, binding.person);
  if (!validAge(rawAge)) return;
  const minorSignal = accounts.store ? await accounts.store.minorSignalOpen(binding.person.id) : false;
  const age = minorSignal && rawAge >= ADULT_AGE ? ADULT_AGE - 1 : rawAge;
  const { member } = binding;
  if (request.targetCity) {
    return {
      kind: "reply",
      reply: {
        body: "We're currently live in San Francisco, New York City, Los Angeles, Chicago, and Miami. Ask for events in one of those cities anytime.",
        publicLinks: [],
      },
    };
  }
  const app = owner.app.id, id = owner.memberId;
  const recentBodies = request.another ? await recentSoloBodies(tx, app, id, now, excludeMessageId) : [];
  if (app === "ntwrk" && binding.confirmedCity !== member.home_city && !member.home_area && !statedArea) {
    const noCityIdeas = [
      "I don’t have a confirmed home city for local listings. Tell me your city for live local events, or try a relaxed solo hour at a nearby neighborhood cafe, park, or museum.",
      "I don’t have a confirmed home city for local listings. Try a quiet solo hour at a nearby public library or neighborhood park with a notebook or book.",
    ];
    const body = request.another && recentBodies[0] === noCityIdeas[0] ? noCityIdeas[1]! : noCityIdeas[0]!;
    return { kind: "reply", reply: { body, publicLinks: [] } };
  }
  const city = member.home_city || "nyc";
  const [rawPresence, facets] = await Promise.all([
    tx`select member_id, city, type, from_at, to_at from network.presence where app_id=${app} and member_id=${id} and type='temporary'`,
    tx<{ kind: FacetKind; tags: string[]; value: string }[]>`select kind, tags, value from network.facets where app_id=${app} and member_id=${id}
      and kind in ('interest','availability_pattern','boundary','preference') and status='confirmed'
      and (privacy_scope in ('matchable','shareable') or (kind='availability_pattern' and privacy_scope='agent_private'))
      and (valid_from is null or valid_from <= ${new Date(now)}) and (valid_to is null or valid_to > ${new Date(now)}) and ${automatedFacetPredicate(tx)}`,
  ]);
  const trips = rawPresence.map(presenceOf).flatMap(p => {
    const window = temporaryPresenceWindow(p);
    return window ? [{ city: p.city, window }] : [];
  });
  const horizon = { from: now, to: now + 8 * DAY };
  const cities = [...new Set([city, ...trips.filter(p => presenceWindowsOverlap(p.window, horizon)).map(p => p.city)])];
  const requestedByCity = new Map(cities.map(c => [c, requestedWindow(request.period, now, timeZoneOf(c))]));
  const homeRequested = requestedByCity.get(city)!;
  const spotCity = trips.find(p => presenceWindowContains(p.window, homeRequested.from))?.city ?? city;
  const { placeText } = request;
  const placeCities = [spotCity, ...cities.filter(c => c !== spotCity)];
  const namedPlace = placeText ? placeCities
    .map(c => ({ city: c, area: publicPlanLocation(placeText, true, c).area }))
    .find(p => p.area !== undefined && (p.city === city ||
      trips.some(trip => trip.city === p.city && presenceWindowsOverlap(trip.window, requestedByCity.get(p.city)!))))
    : request.area ? { city: spotCity, area: request.area } : undefined;
  const placeMentioned = placeText !== undefined || request.mentioned === true;
  if (recommendationLocation(namedPlace !== undefined, placeMentioned) === "AskForArea") {
    return { kind: "reply", reply: { body: plansPlaceQuestionForCity(spotCity), publicLinks: [] } };
  }
  const events = (await Promise.all((namedPlace ? [namedPlace.city] : cities).map(c => readPublicEvents(tx, now, c, undefined, "solo")))).flat();
  const availabilityTags = facets.filter(f => f.kind === "availability_pattern").flatMap(f => f.tags);
  const availableByCity = new Map(cities.map(c => [c, statedWindows(availabilityTags, now, timeZoneOf(c))?.windows]));
  const interest = new Set(facets.filter(f => f.kind === "interest").flatMap(f => f.tags.map(like)).filter(Boolean));
  const nycHome = city === "nyc" && member.home_area ? NEIGHBORHOOD.get(member.home_area) : undefined;
  const travelLimit = member.prefs.maxTravelMinutes;
  const limit = typeof travelLimit === "number" && Number.isFinite(travelLimit) && travelLimit >= 0 ? travelLimit : undefined;
  const options: Option[] = [];

  for (const event of events) {
    if (!event.listing) continue;
    if (!requestedAreaAllowsEvent(namedPlace !== undefined, event.area === namedPlace?.area)) continue;
    const eventWindow = { from: event.start, to: event.end };
    const away = trips.some(p => p.city !== event.city && presenceWindowsOverlap(p.window, eventWindow));
    const visiting = trips.some(p => p.city === event.city && presenceWindowCovers(p.window, eventWindow));
    const present = soloEventCityAllowed(member.home_city === event.city, visiting, away);
    const available = availableByCity.get(event.city);
    const requested = requestedByCity.get(event.city) ?? requestedWindow(request.period, now, timeZoneOf(event.city));
    const scheduled = available?.some(s => presenceWindowCovers({ from: s.start, to: s.end }, eventWindow)) ?? false;
    let minutes: number | undefined;
    if (city === event.city && member.home_area && event.area) {
      if (event.city === "nyc") {
        const area = NEIGHBORHOOD.get(event.area);
        minutes = nycHome && area ? travelMinutes(nycHome, area) : undefined;
      } else if (isCity(event.city) && findNeighborhood(event.city, member.home_area) && findNeighborhood(event.city, event.area)) {
        minutes = estimateTravelMinutes(event.city, member.home_area, event.area);
      }
    }
    const allAges = event.soloAllAges ?? event.tags.some(tag => like(tag) === "all ages");
    const minimumAge = Math.max(listedEventMinimumAge(event), event.soloMinimumAge ?? 0);
    if (!soloEventAgeAllowed(age, minimumAge, allAges)
      || !soloEventEligible(true, presenceWindowCovers(requested, eventWindow), present, !!available, scheduled, minutes !== undefined && limit !== undefined, minutes ?? 0, limit ?? 0)) continue;
    const fit = new Set(event.tags.map(like).filter(tag => interest.has(tag))).size;
    options.push({ event: { ...event, listing: event.listing }, fit, minutes, scheduled });
  }

  const sortedOptions = options.sort((a, b) => (precedes(a, b) ? -1 : precedes(b, a) ? 1 : a.event.id.localeCompare(b.event.id)));
  let candidateOptions = sortedOptions;
  if (request.another && recentBodies.length > 0 && sortedOptions.length > 0) {
    const unseen = sortedOptions.filter(o => !eventMentionedIn(o.event, recentBodies));
    if (unseen.length > 0) {
      candidateOptions = unseen;
    } else {
      const notLast = sortedOptions.filter(o => !eventMentionedIn(o.event, [recentBodies[0]!]));
      candidateOptions = notLast;
    }
  }

  const picks: string[] = [];
  const publicLinks: string[] = [];
  for (const { event, fit, minutes, scheduled } of candidateOptions) {
    if (!soloReplyHasRoom(picks.length)) break;
    const why = fit > 0 ? "Fits one of your interests." : scheduled ? "Fits your saved availability." : minutes !== undefined && limit !== undefined ? "Within your travel range." : "Within the time you asked about.";
    const line = `${event.title} — ${formatWhen(event.start, timeZoneOf(event.city))} at ${event.listing.venue}. ${why} ${event.listing.url}`;
    if ([...picks, line].join("\n").length > 1500) continue;
    picks.push(line);
    publicLinks.push(event.listing.url);
  }
  if (picks.length) return { kind: "reply", reply: { body: picks.join("\n"), publicLinks } };

  const fallbackCity = namedPlace?.city ?? spotCity;
  const requested = requestedByCity.get(fallbackCity) ?? homeRequested;
  const requestedStart = receivedAt > 0 && receivedAt <= now && now - receivedAt <= MINUTE
    ? requestedWindow(request.period, receivedAt, timeZoneOf(fallbackCity)).from : requested.from;
  const emptyPrefix = fallbackCity === "nyc"
    ? "I couldn't find any current NYC Parks listings that fit your request."
    : "I couldn't find any current public listings that fit your request.";
  if (namedPlace) {
    const present = trips.filter(trip => presenceWindowContains(trip.window, requestedStart));
    if (!soloEventCityAllowed(fallbackCity === city, present.some(trip => trip.city === fallbackCity),
      present.some(trip => trip.city !== fallbackCity))) {
      return { kind: "reply", reply: { body: emptyPrefix, publicLinks: [] } };
    }
  }
  const savedRedLines = binding.membership.profile.redLines;
  const redLines = extractMemberRedLines(facets.filter(f => f.kind !== "availability_pattern"),
    Array.isArray(savedRedLines) ? savedRedLines.filter(tag => typeof tag === "string") : []);
  const rawBudget = (member.prefs as { maxBudgetTier?: unknown }).maxBudgetTier;
  const maxBudgetTier: VenuePriceTier = typeof rawBudget === "number" && Number.isInteger(rawBudget) && rawBudget >= 0 && rawBudget <= 4
    ? rawBudget as VenuePriceTier
    : 2;
  const [historyMap, peerCountRows] = await Promise.all([
    listMemberVenueHistory(tx, app, [id]).catch(() => new Map()),
    tx<{ n: number }[]>`select count(*)::int as n from network.members
      where app_id = ${app} and home_city = ${fallbackCity} and id <> ${id}
        and account_status = 'active' and not opted_out`.catch(() => [{ n: 0 }]),
  ]);
  const history = historyMap.get(id);
  const inNetworkCount = Number(peerCountRows[0]?.n ?? 0);
  const soloPrefs: MemberVenuePrefs = {
    ...redLines,
    memberId: id,
    age,
    drinksAlcohol: !isMinor(age) && !redLines.nonDrinker,
    strictSober: isMinor(age) || redLines.strictSober === true,
    maxBudgetTier,
    ...(limit !== undefined ? { maxTravelMinutes: limit } : {}),
    visitedVenueIds: history?.visitedVenueIds ?? [],
    rejectedVenueIds: history?.rejectedVenueIds ?? [],
    hobbies: [...interest],
  };
  return {
    kind: "venue",
    emptyPrefix,
    requestedWindow: requested,
    inNetworkCount,
    ...(recentBodies.length ? { recentBodies } : {}),
    ...(request.another ? { another: true } : {}),
    request: {
      city: fallbackCity,
      memberAreas: namedPlace?.area ? [namedPlace.area] : fallbackCity === city && member.home_area ? [member.home_area] : [],
      members: [soloPrefs],
      startMs: requestedStart,
      mode: "solo",
      app,
      isFirstMeet: false,
      ...(interest.size ? { targetHobbies: [...interest] } : {}),
    },
  };
}

export function soloVenueFallbacks(city: CityId) {
  return city === "nyc" ? [] : seedVenuesForCity(city);
}

export async function soloConciergeReply(
  tx: SQL,
  accounts: Pick<Accounts, "activeMembership" | "lowestAge"> & { store?: Pick<Accounts["store"], "minorSignalOpen"> },
  owner: MemberCommandOwner,
  request: SoloRequest,
  now: number,
  receivedAt: number,
  fallback?: ExternalFallbackOrchestrator,
  opts?: { replay?: boolean; statedArea?: string; excludeMessageId?: string },
): Promise<SoloReply | undefined> {
  const plan = await readSoloConciergePlan(tx, accounts, owner, request, now, receivedAt, opts?.statedArea, opts?.excludeMessageId);
  if (!plan) return;
  if (plan.kind === "reply") return plan.reply;
  const { city } = plan.request;
  const member = plan.request.members[0]!;
  const minor = isMinor(member.age);
  if (fallback && isCity(city)) {
    const { domain, kind } = resolveSoloFallbackDomainAndKind(owner.app.id, minor, member.hobbies ?? []);
    const maxBudgetCents = budgetTierToMaxCents(member.maxBudgetTier);
    const ext = await fallback.fetchRecommendations(tx, {
      appId: owner.app.id,
      memberId: owner.memberId,
      memberAge: member.age,
      city,
      domain,
      kind,
      candidateTags: [...(member.hobbies ?? [])],
      ...(plan.request.memberAreas[0] ? { memberNeighborhood: plan.request.memberAreas[0] } : {}),
      redLines: {
        ...(member.strictSober !== undefined ? { strictSober: member.strictSober } : {}),
        nonDrinker: !member.drinksAlcohol,
        ...(member.lowWalking !== undefined ? { lowWalking: member.lowWalking } : {}),
        ...(member.lowNoiseRequired !== undefined ? { lowNoise: member.lowNoiseRequired } : {}),
        ...(member.daytimeOnly !== undefined ? { daytimeOnly: member.daytimeOnly } : {}),
      },
      requestedWindow: plan.requestedWindow,
      ...(maxBudgetCents !== undefined ? { maxBudgetCents } : {}),
      inNetworkCount: plan.inNetworkCount,
      hoursWaited: 48,
      memberRequested: true,
      ...(opts?.replay ? { replay: true, replayReceivedAt: receivedAt } : {}),
      limit: 3,
    }).catch(() => undefined);
    if (ext && ext.recs.length > 0 && ext.body) {
      const candidateBody = city === "nyc" ? `${plan.emptyPrefix}\n${ext.body}` : ext.body;
      if (!plan.another || !plan.recentBodies?.length || candidateBody !== plan.recentBodies[0]) {
        return {
          body: candidateBody,
          publicLinks: [...ext.publicLinks],
        };
      }
    }
  }
  const dbVenues = await listVenues(tx, city);
  const stored = currentVenueCatalog(dbVenues, [], now).filter(hasFirstPartyVenueMetadata);
  const linked = (venue: VenueRecord) => {
    const ids = venueProviderIds(venue);
    return !!(ids.googlePlaceId || ids.yelpId);
  };
  const openChecks = await readVenueOpenChecks(tx, stored.filter(linked), plan.request, now);
  const recentBodies = plan.recentBodies ?? [];
  const pickFrom = (venues: readonly VenueRecord[], excludeBodies: readonly string[]) =>
    rankVenuesForMatch(venues, plan.request, now, openChecks).find(({ venue }) => {
      if (minor && (!isVenueAllAges(venue) || venue.source === "google_places" || venue.source === "listing")) return false;
      if (linked(venue) && !openChecks.has(venue.id)) return false;
      if (excludeBodies.length > 0 && venueMentionedIn(venue, excludeBodies)) return false;
      return true;
    })?.venue;
  const seeds = remainingVenueSeeds(dbVenues, soloVenueFallbacks(city));
  const spot = plan.another && recentBodies.length > 0
    ? (pickFrom(stored, recentBodies)
      ?? pickFrom(seeds, recentBodies)
      ?? pickFrom(stored, [recentBodies[0]!])
      ?? pickFrom(seeds, [recentBodies[0]!]))
    : (pickFrom(stored, []) ?? pickFrom(seeds, []));
  return {
    body: spot
      ? `${plan.emptyPrefix} If you want a public spot to drop into on your own, try ${spot.name} in ${spot.neighborhood}.`
      : plan.another
        ? "I couldn't find another current public listing or venue that fits your request right now."
        : plan.emptyPrefix,
    publicLinks: [],
  };
}
