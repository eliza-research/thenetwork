import {
  checkChildcareOrRideshareBoundary,
  checkExchangeContraband,
  checkFhaCompliance,
  DAY,
  directedTagAffinityPm,
  estimateTravelMinutes,
  exchangeAgeAllowed,
  exchangeContactRequiresReview,
  exchangeGenderPrefAllowed,
  exchangeHousingPricePlausible,
  exchangeListingAllowedForTier,
  exchangePriceAllowed,
  exchangeSidesCompatible,
  exchangeSubCategoryRefused,
  listCities,
  toSpecExchangeCategory,
  toSpecExchangeMode,
  toSpecExchangeSide,
  toSpecExchangeSubCategory,
  type ExchangeItem,
  type MemberId,
} from "@thenetwork/core";
import { laneLimits } from "../../core/src/generated/matchLane.ts";
import { standingMiddle } from "../../core/src/generated/memberStanding.ts";
import { pairValueScale } from "../../core/src/generated/pairValue.ts";
import { isMinor, memberQualityBandOf } from "./filters.ts";
import { pairCandidate, searchFor, type GenCtx } from "./genkit.ts";
import { memberStructuredTags, tagIdfTableFor, type EntityStanding, type EntityTags, type MatchEntity, type MatchProfile, type Membership } from "./match/profile.ts";
import type { Candidate, Role } from "./types.ts";
import { pairKey, type World } from "./world.ts";

const EXCHANGE_ENTITY_PREFIX = "ex:";
const EXCHANGE_TAG_BONUS_CAP = 140;

export function isExchangeEntityId(entityId: string): boolean {
  return entityId.startsWith(EXCHANGE_ENTITY_PREFIX);
}

export function exchangeEntityId(itemId: string, role: "offer" | "seek"): string {
  return `${EXCHANGE_ENTITY_PREFIX}${itemId}:${role}`;
}

export function parseExchangeEntityId(entityId: string): { readonly itemId: string; readonly role: "offer" | "seek" } | null {
  if (!entityId.startsWith(EXCHANGE_ENTITY_PREFIX)) return null;
  const rest = entityId.slice(EXCHANGE_ENTITY_PREFIX.length);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const itemId = rest.slice(0, lastColon);
  const role = rest.slice(lastColon + 1);
  if (role !== "offer" && role !== "seek") return null;
  return { itemId, role };
}

interface ExchangeWorldIndex {
  readonly byId: ReadonlyMap<string, ExchangeItem>;
  readonly byMember: ReadonlyMap<MemberId, readonly ExchangeItem[]>;
}

const exchangeIndexCache = new WeakMap<World, ExchangeWorldIndex>();

function exchangeItemSafetyReason(item: ExchangeItem): string | null {
  if (item.appId !== "ntwrk") return "exchange_wrong_app";
  if (exchangeSubCategoryRefused(toSpecExchangeSubCategory(item.subCategory))) return "exchange_sub_category_refused";
  if (!exchangePriceAllowed(toSpecExchangeMode(item.mode), item.priceCents ?? 0)) return "exchange_price_invalid";
  if (!exchangeHousingPricePlausible(item)) return "exchange_scam_risk";
  const text = `${item.title} ${item.summary}`;
  const boundary = checkChildcareOrRideshareBoundary(text, item.city);
  if (boundary.blocked) return `exchange_boundary_${boundary.kind}`;
  const contraband = checkExchangeContraband(text);
  if (!contraband.ok) return "exchange_scam_risk";
  if (item.category === "housing") {
    const fha = checkFhaCompliance(text, item.subCategory);
    if (!fha.ok) return "fair_housing_violation";
    if (item.sharedRoommateGenderPref && !exchangeGenderPrefAllowed(toSpecExchangeSubCategory(item.subCategory))) {
      return "fair_housing_violation";
    }
  } else if (item.sharedRoommateGenderPref) {
    return "fair_housing_violation";
  }
  return null;
}

function exchangeIndexOf(w: World): ExchangeWorldIndex {
  const cached = exchangeIndexCache.get(w);
  if (cached) return cached;
  const items = w.input.exchangeItems;
  const byId = new Map<string, ExchangeItem>();
  const byMember = new Map<MemberId, ExchangeItem[]>();
  if (items && items.length > 0) {
    const activeCountByMember = new Map<MemberId, number>();
    for (const raw of items) {
      const memberId = w.canonical(raw.memberId);
      const mi = w.get(memberId);
      if (!mi) continue;
      if (isMinor(w, memberId) || !exchangeAgeAllowed(mi.m.age)) continue;
      if (raw.status !== "active" || !Number.isFinite(raw.expiresAt) || raw.expiresAt <= w.now) continue;
      if (byId.has(raw.id)) continue;
      if (exchangeItemSafetyReason(raw) !== null) continue;
      const activeCount = activeCountByMember.get(memberId) ?? 0;
      const band = memberQualityBandOf(w, memberId);
      if (!exchangeListingAllowedForTier(band, raw.priceCents ?? 0, toSpecExchangeCategory(raw.category), activeCount)) continue;
      const item: ExchangeItem = memberId === raw.memberId ? raw : { ...raw, memberId };
      activeCountByMember.set(memberId, activeCount + 1);
      byId.set(item.id, item);
      let list = byMember.get(memberId);
      if (!list) { list = []; byMember.set(memberId, list); }
      list.push(item);
    }
  }
  const index: ExchangeWorldIndex = { byId, byMember };
  exchangeIndexCache.set(w, index);
  return index;
}

export function exchangeItemForEntity(w: World, entityId: string): ExchangeItem | undefined {
  const parsed = parseExchangeEntityId(entityId);
  return parsed ? exchangeIndexOf(w).byId.get(parsed.itemId) : undefined;
}

export function exchangeMemberships(w: World, memberId: MemberId): Membership[] {
  const items = exchangeIndexOf(w).byMember.get(memberId);
  if (!items || items.length === 0) return [];
  const mi = w.get(memberId);
  if (!mi || isMinor(w, memberId) || !exchangeAgeAllowed(mi.m.age)) return [];
  const capacity = laneLimits("Exchange").weeklyCapacity - mi.recentProactive;
  const out: Membership[] = [];
  for (const item of items) {
    if (item.mode === "swap") {
      out.push({ id: exchangeEntityId(item.id, "offer"), lane: "Exchange", side: "Offering", market: item.city, capacity });
      out.push({ id: exchangeEntityId(item.id, "seek"), lane: "Exchange", side: "Seeking", market: item.city, capacity });
    } else if (item.side === "offering") {
      out.push({ id: exchangeEntityId(item.id, "offer"), lane: "Exchange", side: "Offering", market: item.city, capacity });
    } else {
      out.push({ id: exchangeEntityId(item.id, "seek"), lane: "Exchange", side: "Seeking", market: item.city, capacity });
    }
  }
  return out;
}

const cleanToken = (s: string): string => s.trim().toLowerCase().replace(/[^a-z0-9:_-]+/g, "_");

export function exchangeTags(w: World, entity: MatchEntity): EntityTags {
  const item = exchangeItemForEntity(w, entity.id);
  if (!item) return { offers: [], seeks: [], interests: [] };
  const baseTokens = [
    `ex_cat:${item.category}`,
    `ex_sub:${item.subCategory}`,
    ...item.tags.map(t => cleanToken(t)).filter(t => t.length > 0),
  ];
  if (item.mode === "swap") baseTokens.push("ex_mode:swap");
  if (item.mode === "free") baseTokens.push("ex_mode:free");
  if (item.mode === "split_cost" || item.subCategory === "items_tickets") baseTokens.push("ex_spare_seat");
  if (item.neighborhood) baseTokens.push(`ex_hood:${cleanToken(item.neighborhood)}`);
  const tokens = [...new Set(baseTokens)];

  if (entity.side === "Offering") {
    return {
      offers: tokens,
      seeks: item.mode === "swap" ? tokens : [`ex_cat:${item.category}`],
      interests: tokens,
    };
  }
  return {
    offers: item.mode === "swap" ? tokens : [`ex_cat:${item.category}`],
    seeks: tokens,
    interests: tokens,
  };
}

const EXCHANGE_GENERIC_TAG_PREFIXES = ["exchange:", "ex_cat:", "ex_sub:", "ex_mode:", "ex_hood:"] as const;
const EXCHANGE_TITLE_STOPWORDS = new Set([
  "iso", "for", "the", "and", "with", "near", "offer", "offering", "looking", "seeking", "wanted",
  "spare", "free", "swap", "barter", "local", "good", "nice", "new", "used", "item", "service",
  "needed", "need", "have", "extra", "great", "clean", "from", "this", "that", "today", "week",
]);

function specificExchangeTags(item: ExchangeItem): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of item.tags) {
    const t = cleanToken(raw);
    if (!t || seen.has(t)) continue;
    if (EXCHANGE_GENERIC_TAG_PREFIXES.some(p => t.startsWith(p))) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

let exchangePlaceTokens: ReadonlySet<string> | null = null;

function placeTitleTokens(): ReadonlySet<string> {
  if (exchangePlaceTokens) return exchangePlaceTokens;
  const out = new Set<string>();
  for (const city of listCities()) {
    const names = [city.name, city.shortName, ...city.aliases, ...city.neighborhoods.flatMap(n => [n.name, ...n.aliases])];
    for (const name of names) {
      for (const tok of name.toLowerCase().split(/[^a-z0-9]+/)) {
        if (tok.length >= 3) out.add(tok);
      }
    }
  }
  exchangePlaceTokens = out;
  return out;
}

function meaningfulTitleTokens(item: ExchangeItem): string[] {
  const place = placeTitleTokens();
  const tokens = item.title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(tok => tok.length >= 3 && !EXCHANGE_TITLE_STOPWORDS.has(tok) && !place.has(tok) && !/^\d+$/.test(tok));
  return [...new Set(tokens)];
}

function itemTagOverlap(a: ExchangeItem, b: ExchangeItem): number {
  const tagsA = specificExchangeTags(a);
  const tagsB = specificExchangeTags(b);
  if (tagsA.length === 0 || tagsB.length === 0) return 0;
  const setB = new Set(tagsB);
  let hits = 0;
  for (const t of tagsA) if (setB.has(t)) hits++;
  return hits;
}

function itemTitleOverlap(a: ExchangeItem, b: ExchangeItem): number {
  const tokA = meaningfulTitleTokens(a);
  const tokB = meaningfulTitleTokens(b);
  if (tokA.length === 0 || tokB.length === 0) return 0;
  const setB = new Set(tokB);
  let hits = 0;
  for (const t of tokA) if (setB.has(t)) hits++;
  return hits;
}

function exchangeItemsRelevant(a: ExchangeItem, b: ExchangeItem): boolean {
  if (a.category === "housing" && a.subCategory === b.subCategory) return true;
  if (itemTagOverlap(a, b) > 0) return true;
  if (itemTitleOverlap(a, b) > 0) return true;
  return false;
}

export function exchangeWindowsCompatible(a: ExchangeItem, b: ExchangeItem): boolean {
  // A present-but-non-finite date can never be shown to line up: NaN comparisons are all false,
  // so NaN event dates / availability windows used to read as compatible with everything.
  for (const d of [a.eventDate, b.eventDate, a.availableFrom, a.availableTo, b.availableFrom, b.availableTo]) {
    if (d !== undefined && !Number.isFinite(d)) return false;
  }
  if (a.eventDate !== undefined && b.eventDate !== undefined) {
    if (Math.abs(a.eventDate - b.eventDate) > DAY) return false;
  }
  if (
    a.availableFrom !== undefined && a.availableTo !== undefined
    && b.availableFrom !== undefined && b.availableTo !== undefined
  ) {
    const overlap = Math.min(a.availableTo, b.availableTo) - Math.max(a.availableFrom, b.availableFrom);
    if (overlap <= 0) return false;
    const shorter = Math.min(a.availableTo - a.availableFrom, b.availableTo - b.availableFrom);
    if (shorter > 0 && overlap / shorter < 0.5) return false;
  }
  return true;
}

function exchangeProximityBonus(a: ExchangeItem, b: ExchangeItem): number {
  if (!a.neighborhood || !b.neighborhood) return 0;
  const na = cleanToken(a.neighborhood);
  const nb = cleanToken(b.neighborhood);
  if (na === nb) return 120;
  const mins = estimateTravelMinutes(a.city, a.neighborhood, b.neighborhood);
  return Math.max(0, Math.min(120, Math.round(120 * Math.exp(-Math.max(0, mins) / 30))));
}

export function exchangeStanding(w: World, entity: MatchEntity): EntityStanding {
  const band = memberQualityBandOf(w, entity.memberId);
  const standing = band === "Q3HighSignal"
    ? 88
    : band === "Q2Standard"
      ? 60
      : band === "Q1Probationary"
        ? 40
        : band === "Q0Quarantine"
          ? 15
          : standingMiddle;
  return { standing, uncertainty: 0 };
}

export function exchangePriceCompatible(offer: ExchangeItem, seek: ExchangeItem): boolean {
  for (const price of [offer.priceCents, seek.priceCents]) {
    if (price !== null && (!Number.isFinite(price) || price < 0)) return false;
  }
  if (offer.mode === "free" || seek.mode === "free") return (offer.priceCents ?? 0) === 0;
  if (offer.mode === "swap" && seek.mode === "swap") return true;
  if (offer.priceCents === null || seek.priceCents === null) return true;
  if (offer.priceCents === 0) return true;
  return offer.priceCents <= Math.round(seek.priceCents * 1.25);
}

export function exchangePairReason(w: World, a: MatchProfile, b: MatchProfile): string | null {
  if (a.memberId === b.memberId) return "duplicate_participant";
  if (isMinor(w, a.memberId) || isMinor(w, b.memberId)) return "underage";
  if (
    (w.input.qualityByMember?.[a.memberId] && memberQualityBandOf(w, a.memberId) === "Q0Quarantine")
    || (w.input.qualityByMember?.[b.memberId] && memberQualityBandOf(w, b.memberId) === "Q0Quarantine")
  ) {
    return "exchange_quality_quarantine";
  }
  const itemA = exchangeItemForEntity(w, a.id);
  const itemB = exchangeItemForEntity(w, b.id);
  if (!itemA || !itemB) return "exchange_item_missing";
  if (itemA.id === itemB.id) return "duplicate_participant";
  if (itemA.city !== itemB.city) return "market_mismatch";
  if (itemA.category !== itemB.category) return "exchange_category_mismatch";
  if (!exchangeSidesCompatible(
    toSpecExchangeMode(itemA.mode),
    toSpecExchangeSide(itemA.side),
    toSpecExchangeMode(itemB.mode),
    toSpecExchangeSide(itemB.side),
  )) return "exchange_side_incompatible";

  const safetyA = exchangeItemSafetyReason(itemA);
  if (safetyA) return safetyA;
  const safetyB = exchangeItemSafetyReason(itemB);
  if (safetyB) return safetyB;

  if (!exchangeItemsRelevant(itemA, itemB)) return "exchange_item_mismatch";
  if (!exchangeWindowsCompatible(itemA, itemB)) return "exchange_window_mismatch";

  const offer = a.side === "Offering" ? itemA : itemB;
  const seek = a.side === "Offering" ? itemB : itemA;
  if (!exchangePriceCompatible(offer, seek)) return "exchange_price_mismatch";

  if (itemA.sharedRoommateGenderPref && itemB.sharedRoommateGenderPref
    && itemA.sharedRoommateGenderPref !== itemB.sharedRoommateGenderPref) {
    return "exchange_roommate_pref_mismatch";
  }
  return null;
}

export function exchangePackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  if (exchangePairReason(w, a, b) !== null) return 0;
  const itemA = exchangeItemForEntity(w, a.id)!;
  const itemB = exchangeItemForEntity(w, b.id)!;
  let score = 320;
  if (itemA.subCategory === itemB.subCategory) score += 180;
  const tagHits = itemTagOverlap(itemA, itemB);
  const titleHits = itemTitleOverlap(itemA, itemB);
  score += Math.min(120, tagHits * 50 + (tagHits === 0 ? titleHits * 40 : 0));
  score += exchangeProximityBonus(itemA, itemB);
  const offer = a.side === "Offering" ? itemA : itemB;
  const seek = a.side === "Offering" ? itemB : itemA;
  if (offer.mode === "free" || (offer.priceCents !== null && seek.priceCents !== null && offer.priceCents <= seek.priceCents)) {
    score += 140;
  } else if (offer.priceCents === null || seek.priceCents === null) {
    score += 70;
  }
  const bothSwap = itemA.mode === "swap" && itemB.mode === "swap";
  if (bothSwap && (tagHits > 0 || itemA.subCategory === itemB.subCategory)) {
    score += 120;
  }
  const bothSpareSeat = (itemA.mode === "split_cost" || itemA.subCategory === "items_tickets")
    && (itemB.mode === "split_cost" || itemB.subCategory === "items_tickets");
  if (bothSpareSeat) score += 100;

  const tagsA = memberStructuredTags(w, a.memberId, "Exchange");
  const tagsB = memberStructuredTags(w, b.memberId, "Exchange");
  if (tagsA.length > 0 && tagsB.length > 0) {
    const aff = directedTagAffinityPm(tagsA, tagsB, tagIdfTableFor(w, "Exchange"), "Exchange");
    if (aff.hasStructured) {
      score += Math.floor((aff.scorePm * EXCHANGE_TAG_BONUS_CAP) / 1000);
    }
  }
  return Math.max(0, Math.min(pairValueScale, score));
}

export function exchangePackBound(w: World, a: MatchProfile, b: MatchProfile): number {
  if (exchangePairReason(w, a, b) !== null) return 0;
  const itemA = exchangeItemForEntity(w, a.id)!;
  const itemB = exchangeItemForEntity(w, b.id)!;
  let bound = 320;
  if (itemA.subCategory === itemB.subCategory) bound += 180;
  bound += 120; // max item tag/title overlap bonus
  if (itemA.neighborhood && itemB.neighborhood) bound += 120;
  bound += 140;
  if (itemA.mode === "swap" && itemB.mode === "swap") bound += 120;
  if ((itemA.mode === "split_cost" || itemA.subCategory === "items_tickets")
    && (itemB.mode === "split_cost" || itemB.subCategory === "items_tickets")) {
    bound += 100;
  }
  if (memberStructuredTags(w, a.memberId, "Exchange").length > 0 && memberStructuredTags(w, b.memberId, "Exchange").length > 0) {
    bound += EXCHANGE_TAG_BONUS_CAP;
  }
  return Math.min(pairValueScale, bound);
}

export function exchangeGenerator(ctx: GenCtx): Candidate[] {
  const { w } = ctx;
  const profiles = w.match.profiles.filter(p => p.lane === "Exchange");
  if (profiles.length === 0) return [];
  const out: Candidate[] = [];
  const paired = new Map<string, { value: number; index: number }>();
  const pairedGeneric = new Set<string>();
  for (const profile of profiles) {
    if (profile.side !== "Offering") continue;
    if (isExchangeEntityId(profile.id)) {
      const itemA = exchangeItemForEntity(w, profile.id);
      if (!itemA) continue;
      for (const { profile: partner, value } of searchFor(ctx, profile).kept) {
        if (exchangePairReason(w, profile, partner) !== null) continue;
        const itemB = exchangeItemForEntity(w, partner.id);
        if (!itemB) continue;
        const k = `${pairKey(profile.memberId, partner.memberId)}|${itemA.category}`;
        const packValue = exchangePackValue(w, profile, partner);
        const seen = paired.get(k);
        if (seen !== undefined && packValue <= seen.value) continue;
        const isSwap = itemA.mode === "swap" && itemB.mode === "swap";
        const roles: Record<MemberId, Role> = isSwap
          ? { [profile.memberId]: "peer", [partner.memberId]: "peer" }
          : { [profile.memberId]: "provider", [partner.memberId]: "seeker" };
        const objective = isSwap
          ? `Local swap: ${itemA.title} ↔ ${itemB.title}`
          : `Local exchange: ${itemA.title}`;
        const candidate = pairCandidate(w, profile, partner, value, {
          kind: "help",
          generator: "local_exchange",
          category: "help",
          roles,
          format: "one_to_one",
          objective,
          anchor: { type: "intent", id: itemA.ref, label: itemA.title },
          preferredCity: itemA.city,
          channels: new Set(["local_exchange"]),
          evidence: { [profile.memberId]: [], [partner.memberId]: [] },
          riskText: `${itemA.title} ${itemA.summary} ${itemB.title} ${itemB.summary}`,
          confidenceHint: 0.85,
        });
        if (seen !== undefined) {
          out[seen.index] = candidate;
          paired.set(k, { value: packValue, index: seen.index });
        } else {
          paired.set(k, { value: packValue, index: out.length });
          out.push(candidate);
        }
      }
      continue;
    }
    const miA = w.get(profile.memberId);
    if (!miA || isMinor(w, profile.memberId) || !exchangeAgeAllowed(miA.m.age)) continue;
    for (const { profile: partner, value } of searchFor(ctx, profile).kept) {
      if (isExchangeEntityId(partner.id) || profile.memberId === partner.memberId) continue;
      const miB = w.get(partner.memberId);
      if (!miB || isMinor(w, partner.memberId) || !exchangeAgeAllowed(miB.m.age)) continue;
      const k = `${pairKey(profile.memberId, partner.memberId)}|generic`;
      if (pairedGeneric.has(k)) continue;
      pairedGeneric.add(k);
      out.push(pairCandidate(w, profile, partner, value, {
        kind: "help",
        generator: "local_exchange",
        category: "help",
        roles: { [profile.memberId]: "provider", [partner.memberId]: "seeker" },
        format: "one_to_one",
        objective: "Local exchange match",
        preferredCity: profile.market,
        channels: new Set(["local_exchange"]),
        evidence: { [profile.memberId]: [], [partner.memberId]: [] },
        riskText: "local exchange introduction",
        confidenceHint: 0.85,
      }));
    }
  }
  return out;
}

export interface RedactedExchangeJudgeContext {
  readonly lane: "Exchange";
  readonly reviewRequired: boolean;
  readonly fhaChecked: boolean;
  readonly city: string;
  readonly items: readonly {
    readonly ref: string;
    readonly itemRef: string;
    readonly side: ExchangeItem["side"];
    readonly category: ExchangeItem["category"];
    readonly subCategory: ExchangeItem["subCategory"];
    readonly mode: ExchangeItem["mode"];
    readonly title: string;
    readonly summary: string;
    readonly neighborhood?: string;
    readonly priceCents: number | null;
    readonly tags: readonly string[];
  }[];
}

export function buildExchangeJudgeContext(
  w: World,
  c: Pick<Candidate, "participants" | "entities" | "city">,
): RedactedExchangeJudgeContext | undefined {
  if (!c.entities) return undefined;
  const items: RedactedExchangeJudgeContext["items"][number][] = [];
  let firstCity: string | undefined;
  c.participants.forEach((memberId, idx) => {
    const eid = c.entities?.[memberId];
    if (!eid || !isExchangeEntityId(eid)) return;
    const item = exchangeItemForEntity(w, eid);
    if (!item) return;
    if (!firstCity) firstCity = item.city;
    items.push({
      ref: `P${idx + 1}`,
      itemRef: item.ref,
      side: item.side,
      category: item.category,
      subCategory: item.subCategory,
      mode: item.mode,
      title: item.title.slice(0, 140),
      summary: item.summary.slice(0, 280),
      ...(item.neighborhood ? { neighborhood: item.neighborhood } : {}),
      priceCents: item.priceCents,
      tags: [...item.tags].slice(0, 10),
    });
  });
  if (items.length === 0) return undefined;
  return {
    lane: "Exchange",
    reviewRequired: exchangeContactRequiresReview,
    fhaChecked: true,
    city: c.city ?? firstCity ?? "",
    items,
  };
}
