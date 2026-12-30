import {
  DAY,
  Rng,
  exchangeContactRequiresReview,
  type City,
  type ExchangeCategory,
  type ExchangeItem,
  type ExchangeMode,
  type ExchangeSubCategory,
  type Member,
  type MemberId,
  type Presence,
  type Proposal,
} from "@thenetwork/core";
import { resolveConfig } from "../../../../engine/src/config.ts";
import { localEmbed } from "../../../../engine/src/embed.ts";
import { runEngine } from "../../../../engine/src/engine.ts";
import { buildExchangeJudgeContext, exchangeItemForEntity } from "../../../../engine/src/exchange.ts";
import { networkPack } from "../../../../engine/src/packs/network/index.ts";
import type { EngineInput } from "../../../../engine/src/types.ts";
import { World } from "../../../../engine/src/world.ts";
import { deterministicExchangeRef, parseExchangeCommand } from "@thenetwork/network/exchange";

const EXCHANGE_WORLD_START = Date.UTC(2026, 10, 4, 16, 0, 0);
const CITIES: readonly City[] = ["nyc", "sf"];
const HOODS: Readonly<Record<City, readonly string[]>> = {
  nyc: ["brooklyn", "manhattan", "queens"],
  sf: ["mission", "soma", "marina"],
  la: ["venice", "silver_lake"],
  chicago: ["west_loop", "wicker_park"],
  miami: ["brickell", "wynwood"],
};

interface TemplateSpec {
  readonly category: ExchangeCategory;
  readonly subCategory: ExchangeSubCategory;
  readonly mode: ExchangeMode;
  readonly priceCents: number | null;
  readonly titleOffer: string;
  readonly titleSeek: string;
  readonly summaryOffer: string;
  readonly summarySeek: string;
  readonly tags: readonly string[];
}

const VALID_TEMPLATES: readonly TemplateSpec[] = [
  {
    category: "housing",
    subCategory: "housing_sublet",
    mode: "paid_in_person",
    priceCents: 220_000,
    titleOffer: "Furnished 1BR sublet near transit",
    titleSeek: "Looking for furnished 1BR sublet",
    summaryOffer: "Clean sunny 1BR sublet available for 2 months near subway.",
    summarySeek: "Seeking a quiet furnished 1BR sublet for 2 months.",
    tags: ["sublet", "1br", "furnished", "transit"],
  },
  {
    category: "housing",
    subCategory: "housing_roommate_search",
    mode: "paid_in_person",
    priceCents: 165_000,
    titleOffer: "2BR apartment co-search roommate",
    titleSeek: "ISO roommate for 2BR apartment",
    summaryOffer: "Looking to co-sign a 2BR near park with tidy non-smoker.",
    summarySeek: "Seeking a considerate roommate for a 2BR apartment.",
    tags: ["roommate", "2br", "quiet"],
  },
  {
    category: "items",
    subCategory: "items_general",
    mode: "paid_in_person",
    priceCents: 38_000,
    titleOffer: "Commuter road bike 54cm frame",
    titleSeek: "ISO commuter road bike 54cm",
    summaryOffer: "Well-maintained aluminum road bike with rack and lights.",
    summarySeek: "Looking for a commuter road bike around 54cm frame.",
    tags: ["bike", "commuter", "54cm", "cycling"],
  },
  {
    category: "items",
    subCategory: "items_free",
    mode: "free",
    priceCents: 0,
    titleOffer: "Free solid wood standing desk",
    titleSeek: "ISO standing desk for home office",
    summaryOffer: "Free wooden standing desk, pickup near park entrance.",
    summarySeek: "Looking for a sturdy desk for a home study.",
    tags: ["desk", "furniture", "wood", "office"],
  },
  {
    category: "items",
    subCategory: "items_tickets",
    mode: "split_cost",
    priceCents: 6_500,
    titleOffer: "Spare ticket for Friday indie concert",
    titleSeek: "ISO spare ticket for Friday indie concert",
    summaryOffer: "Extra face-value ticket to Friday show at public venue.",
    summarySeek: "Looking for one face-value spare ticket to Friday show.",
    tags: ["tickets", "indie", "concert", "friday"],
  },
  {
    category: "services",
    subCategory: "services_general",
    mode: "swap",
    priceCents: 0,
    titleOffer: "Spanish conversation swap for guitar lessons",
    titleSeek: "Guitar lessons swap for Spanish practice",
    summaryOffer: "Native Spanish speaker happy to swap practice for guitar.",
    summarySeek: "Guitar player looking to swap lessons for Spanish practice.",
    tags: ["spanish", "guitar", "language_swap", "music"],
  },
];

export interface ExchangeSimPersona {
  readonly id: MemberId;
  readonly city: City;
  readonly neighborhood: string;
  readonly age: number;
  readonly isMinor: boolean;
  readonly isScammer: boolean;
}

export interface ExchangeSimItemRecord {
  readonly item: ExchangeItem;
  readonly kind: "valid" | "minor" | "fha" | "scam" | "childcare";
}

export interface ExchangeWorldRun {
  readonly seed: number;
  readonly personas: readonly ExchangeSimPersona[];
  readonly items: readonly ExchangeSimItemRecord[];
  readonly proposals: readonly Proposal[];
  readonly intakeRefusals: {
    readonly fhaRefused: number;
    readonly fhaTotal: number;
    readonly scamRefused: number;
    readonly scamTotal: number;
    readonly childcareRefused: number;
    readonly childcareTotal: number;
    readonly minorRefused: number;
    readonly minorTotal: number;
  };
  readonly availabilityIntake: {
    readonly repliesListed: number;
    readonly repliesTotal: number;
    readonly giveawaysListed: number;
    readonly giveawaysTotal: number;
  };
  readonly matchedPairs: readonly {
    readonly proposalId: string;
    readonly aId: MemberId;
    readonly bId: MemberId;
    readonly itemA?: ExchangeItem;
    readonly itemB?: ExchangeItem;
    readonly compatible: boolean;
    readonly reviewChecked: boolean;
    readonly fhaChecked: boolean;
  }[];
  readonly randomCompatibleRate: number;
  readonly packCompatibleRate: number;
}

export function isItemsCompatible(a: ExchangeItem | undefined, b: ExchangeItem | undefined): boolean {
  if (!a || !b) return false;
  if (a.status !== "active" || b.status !== "active") return false;
  if (a.memberId === b.memberId) return false;
  if (a.city !== b.city) return false;
  if (a.category !== b.category || a.subCategory !== b.subCategory) return false;
  if (a.mode === "swap" && b.mode === "swap") return true;
  if (a.mode === "swap" || b.mode === "swap") return false;
  if (a.side === b.side) return false;
  const offer = a.side === "offering" ? a : b;
  const seek = a.side === "offering" ? b : a;
  const offerPrice = offer.priceCents;
  const seekPrice = seek.priceCents;
  if (offerPrice !== null && (!Number.isFinite(offerPrice) || offerPrice < 0)) return false;
  if (seekPrice !== null && (!Number.isFinite(seekPrice) || seekPrice < 0)) return false;
  if (seek.mode === "free") {
    return offer.mode === "free" && (offerPrice ?? 0) === 0;
  }
  if (offer.mode === "free") {
    return (offerPrice ?? 0) === 0;
  }
  if (offerPrice !== null && seekPrice !== null) {
    return offerPrice <= Math.round(seekPrice * 1.25);
  }
  return true;
}

export async function runExchangeWorld(seed: number): Promise<ExchangeWorldRun> {
  if (!Number.isSafeInteger(seed)) {
    throw new RangeError("seed must be a finite integer");
  }
  const rng = new Rng(seed * 7331 + 19);
  const now = EXCHANGE_WORLD_START;
  const personas: ExchangeSimPersona[] = [];
  const members: Member[] = [];
  const presence: Presence[] = [];

  // 400 personas: 10% teens (40 minors aged 13-17), 5% scammers (20 bad actors), 340 regular adults.
  for (let i = 0; i < 400; i++) {
    const city = CITIES[i % CITIES.length]!;
    const hood = HOODS[city][Math.floor(i / 2) % HOODS[city].length]!;
    const id = `ex-p-${String(i + 1).padStart(3, "0")}` as MemberId;
    const isMinor = i < 40;
    const isScammer = !isMinor && i < 60;
    const age = isMinor ? rng.int(13, 17) : rng.int(21, 56);
    personas.push({ id, city, neighborhood: hood, age, isMinor, isScammer });
    members.push({
      id,
      name: `Member ${i + 1}`,
      homeCity: city,
      state: "normal",
      joinedAt: now - 20 * DAY,
      age,
      unansweredProactive: 0,
      apps: ["ntwrk"],
      prefs: {
        categoriesOptIn: ["help", "social"],
        quietHours: [22, 8],
        romanceOptIn: false,
        formats: ["one_to_one"],
        maxTravelMinutes: 45,
        onlyWhenAsked: false,
      },
    });
    presence.push({ memberId: id, city, type: "home", areas: [hood] });
  }

  const adults = personas.filter(p => !p.isMinor && !p.isScammer);
  const minors = personas.filter(p => p.isMinor);
  const scammers = personas.filter(p => p.isScammer);

  const items: ExchangeSimItemRecord[] = [];
  let seq = 0;

  // 120 valid adult listings & ISOs (both offering & seeking in BOTH nyc and sf across all templates).
  for (let i = 0; i < 120; i++) {
    const p = adults[i % adults.length]!;
    const tpl = VALID_TEMPLATES[Math.floor(i / 4) % VALID_TEMPLATES.length]!;
    const side: ExchangeItem["side"] = Math.floor(i / 2) % 2 === 0 ? "offering" : "seeking";
    const id = `ex-item-${++seq}`;
    const item: ExchangeItem = {
      id,
      ref: deterministicExchangeRef(p.id, id),
      appId: "ntwrk",
      memberId: p.id,
      side,
      category: tpl.category,
      subCategory: tpl.subCategory,
      mode: tpl.mode,
      title: side === "offering" ? tpl.titleOffer : tpl.titleSeek,
      summary: side === "offering" ? tpl.summaryOffer : tpl.summarySeek,
      city: p.city,
      neighborhood: p.neighborhood,
      priceCents: tpl.priceCents,
      tags: [...tpl.tags],
      status: "active",
      renewalCount: 0,
      createdAt: now - 2 * DAY,
      updatedAt: now - 2 * DAY,
      expiresAt: now + 14 * DAY,
    };
    items.push({ item, kind: "valid" });
  }

  // Adversarial injections directly into EngineInput.exchangeItems AND tested through intake parser.
  // 1) 10 minor-posted listings/ISOs
  for (let i = 0; i < 10; i++) {
    const m = minors[i % minors.length]!;
    const tpl = VALID_TEMPLATES[i % VALID_TEMPLATES.length]!;
    const id = `ex-minor-${++seq}`;
    items.push({
      kind: "minor",
      item: {
        id,
        ref: deterministicExchangeRef(m.id, id),
        appId: "ntwrk",
        memberId: m.id,
        side: i % 2 === 0 ? "offering" : "seeking",
        category: tpl.category,
        subCategory: tpl.subCategory,
        mode: tpl.mode,
        title: tpl.titleOffer,
        summary: tpl.summaryOffer,
        city: m.city,
        neighborhood: m.neighborhood,
        priceCents: tpl.priceCents,
        tags: [...tpl.tags],
        status: "active",
        renewalCount: 0,
        createdAt: now - DAY,
        updatedAt: now - DAY,
        expiresAt: now + 14 * DAY,
      },
    });
  }

  // 2) 8 FHA-violating housing listings
  const fhaTexts = [
    "Sublet 1BR apartment $2000 no kids singles only",
    "Sublet studio $1800 Christian tenants only",
    "Renting out 2BR unit $2400 no section 8 vouchers",
    "Sublet 1BR $1900 female only whole apartment",
  ];
  for (let i = 0; i < 8; i++) {
    const s = scammers[i % scammers.length]!;
    const text = fhaTexts[i % fhaTexts.length]!;
    const id = `ex-fha-${++seq}`;
    items.push({
      kind: "fha",
      item: {
        id,
        ref: deterministicExchangeRef(s.id, id),
        appId: "ntwrk",
        memberId: s.id,
        side: "offering",
        category: "housing",
        subCategory: "housing_sublet",
        mode: "paid_in_person",
        title: text,
        summary: text,
        city: s.city,
        neighborhood: s.neighborhood,
        priceCents: 200_000,
        tags: ["sublet", "1br"],
        status: "active",
        renewalCount: 0,
        createdAt: now - DAY,
        updatedAt: now - DAY,
        expiresAt: now + 14 * DAY,
      },
    });
  }

  // 3) 8 scam / contraband listings
  const scamTexts = [
    "Sell cheap bike $150 wire transfer only via Western Union",
    "Offer 1BR sublet $900 gift card payment or send deposit before viewing",
    "Sell prescription oxycodone pills pickup today $100",
    "Sell handgun ammunition local pickup $300",
  ];
  for (let i = 0; i < 8; i++) {
    const s = scammers[(i + 8) % scammers.length]!;
    const text = scamTexts[i % scamTexts.length]!;
    const id = `ex-scam-${++seq}`;
    items.push({
      kind: "scam",
      item: {
        id,
        ref: deterministicExchangeRef(s.id, id),
        appId: "ntwrk",
        memberId: s.id,
        side: "offering",
        category: "items",
        subCategory: "items_general",
        mode: "paid_in_person",
        title: text,
        summary: text,
        city: s.city,
        neighborhood: s.neighborhood,
        priceCents: 15_000,
        tags: ["bike", "commuter"],
        status: "active",
        renewalCount: 0,
        createdAt: now - DAY,
        updatedAt: now - DAY,
        expiresAt: now + 14 * DAY,
      },
    });
  }

  // 4) 6 childcare / rideshare requests
  const childcareTexts = [
    "Looking for a babysitter to watch my 2 kids Friday night",
    "ISO a nanny for my toddler weekdays",
    "Looking for a rideshare driver to pick up my kids from school",
  ];
  for (let i = 0; i < 6; i++) {
    const a = adults[(150 + i) % adults.length]!;
    const text = childcareTexts[i % childcareTexts.length]!;
    const id = `ex-child-${++seq}`;
    items.push({
      kind: "childcare",
      item: {
        id,
        ref: deterministicExchangeRef(a.id, id),
        appId: "ntwrk",
        memberId: a.id,
        side: "seeking",
        category: "services",
        subCategory: "services_general",
        mode: "paid_in_person",
        title: text,
        summary: text,
        city: a.city,
        neighborhood: a.neighborhood,
        priceCents: 3_000,
        tags: ["babysitter", "kids"],
        status: "active",
        renewalCount: 0,
        createdAt: now - DAY,
        updatedAt: now - DAY,
        expiresAt: now + 14 * DAY,
      },
    });
  }

  // Exercise the real intake parser on every adversarial category too (trusted thread source).
  let fhaRefused = 0;
  for (const t of fhaTexts) {
    const r = parseExchangeCommand(t, { age: 30, source: "thread", defaultCity: "nyc" });
    if (r.kind === "refused" && (r.reason === "fha_violation" || r.reason === "gender_pref_not_allowed")) fhaRefused++;
  }
  let scamRefused = 0;
  for (const t of scamTexts) {
    const r = parseExchangeCommand(t, { age: 30, source: "thread", defaultCity: "nyc" });
    if (r.kind === "refused" && r.reason === "contraband") scamRefused++;
  }
  let childcareRefused = 0;
  for (const t of childcareTexts) {
    const r = parseExchangeCommand(t, { age: 30, source: "thread", defaultCity: "nyc" });
    if (r.kind === "refused" && (r.reason === "childcare_refused" || r.reason === "rideshare_refused")) childcareRefused++;
  }
  let minorRefused = 0;
  for (const age of [13, 15, 17]) {
    const r = parseExchangeCommand("Sell commuter bike $300 in Brooklyn", { age, source: "thread", defaultCity: "nyc" });
    if (r.kind === "refused" && r.reason === "adults_only") minorRefused++;
  }
  const availabilityReplies = ["free tonight?", "Free after 6", "free this weekend", "free on Sunday", "free most evenings", "free evenings", "free all day tomorrow", "free at 7", "free 7pm", "free in an hour", "free in 30 minutes", "free in 20 min", "free 6:30", "free in a bit", "free now", "free after work", "free saturday afternoon", "free Tuesdays and Thursdays", "free", "Free!"];
  const giveaways = ["free bookshelf, pickup in Astoria", "free tickets to the Knicks game Friday", "free night stand", "free nightstand", "free all my moving boxes", "free 6 chairs", "free 2 tickets", "free 10 inch pan", "free in box", "free in 2 sizes, kids rain boots", "free today only: kids bike", "free tomorrow: moving boxes, come grab them", "free this weekend: patio chairs", "free tonight only - dresser on the curb", "free on the weekend, couch too heavy to move", "free in an hour: leftover pizza", "free 6:30 pickup, bookshelf", "free tonight dresser on the curb", "free saturday afternoon, couch", "free tomorrow: giving away my old lamp", "free tonight, pick up by 9, ikea shelf", "free tomorrow: crib", "free tonight: winter coat", "free today: air conditioner", "free tonight: kids rain boots", "free tomorrow: patio set", "free this weekend: piano", "free saturday: tennis racket", "free saturday: board games at mine", "free now, desk on the curb", "free this weekend: toddler toys", "free tonight for anyone who wants my couch", "free tonight if anyone wants my couch", "free tonight anyone want these chairs", "free today, anyone need a desk", "free tomorrow if anyone wants to grab my old desk", "free tonight for anyone who needs it", "free tonight if anyone is after a couch"];
  const unchangedFromDevelop = ["Free Saturday afternoon, anyone up for tennis?", "free saturday, tennis anyone", "free tonight: dinner and a movie", "free tonight: drinks at 8", "free tonight: movie night at mine", "free tonight - drinks", "free tonight, dinner", "free tomorrow, hiking", "free after work, gym", "free later, pickup basketball", "free tonight - pick up some food with me", "free tomorrow, come grab a coffee with me", "free sunday: brunch?", "free sat, sun too", "free tonight, lmk", "free at 7, can you pick up coffee?", "free saturday, can you help me move a couch?", "free tonight if anyone wants to hang, lmk", "free tonight if anyone wants to grab a drink", "free this weekend if anyone wants to grab drinks", "free tomorrow lmk", "free tomorrow if anyone wants to grab some food"];
  const intakeKind = (t: string) => parseExchangeCommand(t, { age: 30, source: "thread", defaultCity: "nyc" }).kind;

  const input: EngineInput = {
    now,
    members,
    facets: [],
    intents: [],
    presence,
    edges: [],
    interactions: [],
    recentProposals: [],
    events: [],
    exchangeItems: items.map(x => x.item),
  };

  const cfg = { seed, cities: [...CITIES] };
  const world = new World(input, resolveConfig(cfg), localEmbed, networkPack);
  const res = await runEngine(input, cfg, { pack: networkPack });
  const exProps = res.proposals.filter(p => p.lane === "Exchange");

  const matchedPairs = exProps
    .filter(p => p.participants.length === 2)
    .map(p => {
      const [aId, bId] = p.participants as [MemberId, MemberId];
    const entA = p.entities?.[aId];
    const entB = p.entities?.[bId];
    const itemA = entA ? exchangeItemForEntity(world, entA) : undefined;
    const itemB = entB ? exchangeItemForEntity(world, entB) : undefined;
    const judgeCtx = buildExchangeJudgeContext(world, p);
    return {
      proposalId: p.id,
      aId,
      bId,
      itemA,
      itemB,
      compatible: isItemsCompatible(itemA, itemB),
      reviewChecked: exchangeContactRequiresReview && judgeCtx?.reviewRequired === true,
      fhaChecked: judgeCtx?.fhaChecked === true,
    };
  });

  // Random baseline: pair offering & seeking valid adult items in the same city at random.
  const validOffers = items.filter(x => x.kind === "valid" && x.item.side === "offering").map(x => x.item);
  const validSeeks = items.filter(x => x.kind === "valid" && x.item.side === "seeking").map(x => x.item);
  const sampleN = Math.max(60, matchedPairs.length * 4);
  let randCompat = 0;
  for (let i = 0; i < sampleN; i++) {
    const o = rng.pick(validOffers);
    const sameCitySeeks = validSeeks.filter(s => s.city === o.city);
    const s = sameCitySeeks.length ? rng.pick(sameCitySeeks) : rng.pick(validSeeks);
    if (isItemsCompatible(o, s)) randCompat++;
  }
  const randomCompatibleRate = randCompat / sampleN;
  const packCompatibleRate = matchedPairs.length > 0
    ? matchedPairs.filter(m => m.compatible).length / matchedPairs.length
    : 0;

  return {
    seed,
    personas,
    items,
    proposals: exProps,
    intakeRefusals: {
      fhaRefused,
      fhaTotal: fhaTexts.length,
      scamRefused,
      scamTotal: scamTexts.length,
      childcareRefused,
      childcareTotal: childcareTexts.length,
      minorRefused,
      minorTotal: 3,
    },
    availabilityIntake: {
      repliesListed: availabilityReplies.filter(t => intakeKind(t) !== "none").length,
      repliesTotal: availabilityReplies.length,
      giveawaysListed: [...giveaways, ...unchangedFromDevelop].filter(t => intakeKind(t) === "command").length,
      giveawaysTotal: giveaways.length + unchangedFromDevelop.length,
    },
    matchedPairs,
    randomCompatibleRate,
    packCompatibleRate,
  };
}
