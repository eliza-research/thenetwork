import { describe, expect, test } from "vitest";
import { HOUR, SimClock, canonicalizeTagInput, directedTagAffinityPm, extractTagsDeterministic, type ExchangeItem, type MemberId, type RawExternalCandidate } from "@thenetwork/core";
import { CompositeExternalRecProvider, type ExternalRecProvider } from "../../platform/src/external-recs/index.ts";
import { parseExchangeCommand, resolveMemberExchangeTarget } from "../src/exchange.ts";
import { gigProblem, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";
import {
  ExternalFallbackOrchestrator,
  FALLBACK_SMS_SESSION_TTL_MS,
  groupWarmSharedExternalEventPeers,
  parseFallbackSmsCommand,
} from "../service/fallback.ts";
import { deriveFallbackMemberFilters, parseMemberTagCommand } from "../service/service.ts";
import { budgetTierToMaxCents, normalizeBudgetTier } from "../service/solo-concierge.ts";

const START_MS = Date.UTC(2026, 10, 20, 15, 0, 0);

describe("Wave 2B ux-core: natural tag & exchange commands, 2h fallback TTL, warm peers, multi-slot Career", () => {
  test("parseMemberTagCommand handles natural swaps, removals, additions, CLI shortcuts, and rejects normal prose", () => {
    expect(parseMemberTagCommand("my tags")).toEqual({ kind: "list" });
    expect(parseMemberTagCommand("my tags 2")).toEqual({ kind: "list", page: 2 });
    expect(parseMemberTagCommand("add tag pottery")).toEqual({ kind: "cli", action: "add", phrase: "pottery" });
    expect(parseMemberTagCommand("remove tag climbing")).toEqual({ kind: "cli", action: "remove", phrase: "climbing" });

    expect(parseMemberTagCommand("stopped climbing, into running")).toEqual({
      kind: "natural",
      remove: ["climbing"],
      add: ["running"],
    });
    expect(parseMemberTagCommand("no longer into chess")).toEqual({
      kind: "natural",
      remove: ["chess"],
      add: [],
    });
    expect(parseMemberTagCommand("I'm really into pottery")).toEqual({
      kind: "natural",
      remove: [],
      add: ["pottery"],
    });

    // Must not hijack normal questions or unrecognized conversation
    expect(parseMemberTagCommand("Are you into climbing?")).toBeUndefined();
    expect(parseMemberTagCommand("stopped by the coffee shop on my way home")).toBeUndefined();
  });

  test("a spoken-language correction reaches tag removal and drops the language from scoring", () => {
    // Baseline: stating a language stores it, and introduction scoring counts it.
    const learned = extractTagsDeterministic("I speak Spanish", { lane: "Friend", isMinor: false }).tags;
    expect(learned.some(t => t.tagId === "language:spanish" && t.polarity === "has")).toBe(true);
    const partner = extractTagsDeterministic("I speak Spanish", { lane: "Friend", isMinor: false }).tags;
    expect(directedTagAffinityPm(learned, partner, undefined, "Friend").matchedTags).toContain("language:spanish");

    // Correction (Story F61): both natural forms reach the removal path, and the
    // learning path must not re-add the language or turn it into a hard block.
    for (const text of ["I stopped speaking Spanish", "I don't speak Spanish anymore", "Stopped speaking Spanish", "Don't speak Spanish anymore"]) {
      const cmd = parseMemberTagCommand(text);
      expect(cmd?.kind).toBe("natural");
      if (cmd?.kind === "natural") {
        expect(cmd.remove.map(p => canonicalizeTagInput(p)?.tagId)).toContain("language:spanish");
      }
      const relearned = extractTagsDeterministic(text, { lane: "Friend", isMinor: false }).tags;
      expect(relearned.some(t => t.tagId === "language:spanish")).toBe(false);
    }

    // Guards: ordinary prose and positive statements keep their meaning.
    expect(parseMemberTagCommand("stopped by the coffee shop on my way home")).toBeUndefined();
    expect(
      extractTagsDeterministic("I speak Spanish", { lane: "Friend", isMinor: false }).tags
        .some(t => t.tagId === "language:spanish" && t.polarity === "has"),
    ).toBe(true);
  });

  test("parseExchangeCommand & resolveMemberExchangeTarget support numbered & title commands while keeping thread/adult guards", () => {
    expect(parseExchangeCommand("pause 1", { age: 29, source: "thread", defaultCity: "nyc" })).toEqual({
      kind: "command",
      command: { kind: "pause", index: 1 },
    });
    expect(parseExchangeCommand("keep listing 2", { age: 29, source: "thread", defaultCity: "nyc" })).toEqual({
      kind: "command",
      command: { kind: "keep", index: 2 },
    });
    expect(parseExchangeCommand("close bike listing", { age: 29, source: "thread", defaultCity: "nyc" })).toEqual({
      kind: "command",
      command: { kind: "close", query: "bike" },
    });

    // Assistant source and minors are still refused (lawAssistantNeverPublishesListing / adults_only)
    const assistantBlocked = parseExchangeCommand("pause 1", { age: 29, source: "assistant", defaultCity: "nyc" });
    expect(assistantBlocked.kind).toBe("refused");
    const minorBlocked = parseExchangeCommand("close bike listing", { age: 16, source: "thread", defaultCity: "nyc" });
    expect(minorBlocked.kind).toBe("refused");

    const items: Pick<ExchangeItem, "ref" | "title" | "subCategory">[] = [
      { ref: "EX-AAAAAAAAAAAA", title: "Commuter road bike in Brooklyn", subCategory: "items_general" },
      { ref: "EX-BBBBBBBBBBBB", title: "Sunny sublet in Williamsburg", subCategory: "housing_sublet" },
      { ref: "EX-CCCCCCCCCCCC", title: "Vintage road bike frame", subCategory: "items_general" },
    ];
    expect(resolveMemberExchangeTarget(items, { index: 2 })).toEqual({ ok: true, item: items[1] });
    expect(resolveMemberExchangeTarget(items, { query: "sublet" })).toEqual({ ok: true, item: items[1] });
    expect(resolveMemberExchangeTarget(items, { query: "commuter bike" })).toEqual({ ok: true, item: items[0] });
    const ambig = resolveMemberExchangeTarget(items, { query: "bike" });
    expect(ambig.ok).toBe(false);
    if (!ambig.ok) {
      expect(ambig.reason).toBe("ambiguous");
      expect(ambig.matches?.length).toBe(2);
    }
  });

  test("resolveMemberExchangeTarget matches whole title words, not substrings", () => {
    const items: Pick<ExchangeItem, "ref" | "title" | "subCategory">[] = [
      { ref: "EX-AAAAAAAAAAAA", title: "Cardboard boxes", subCategory: "items_free" },
      { ref: "EX-BBBBBBBBBBBB", title: "Party supplies", subCategory: "items_general" },
      { ref: "EX-CCCCCCCCCCCC", title: "Two road bikes", subCategory: "items_general" },
    ];
    expect(resolveMemberExchangeTarget(items, { query: "car" })).toEqual({ ok: false, reason: "not_found" });
    expect(resolveMemberExchangeTarget(items, { query: "art" })).toEqual({ ok: false, reason: "not_found" });
    expect(resolveMemberExchangeTarget(items, { query: "cardboard" })).toEqual({ ok: true, item: items[0] });
    expect(resolveMemberExchangeTarget(items, { query: "bike" })).toEqual({ ok: true, item: items[2] });
    expect(resolveMemberExchangeTarget(items, { query: "boxes" })).toEqual({ ok: true, item: items[0] });
  });

  test("parseExchangeCommand keeps a priced smoke-free or free-delivery listing paid, not free", () => {
    const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;
    const apartment = parseExchangeCommand("list smoke-free 1br apartment $2400/mo in Brooklyn", ctx);
    expect(apartment.kind).toBe("command");
    if (apartment.kind === "command" && apartment.command.kind === "create") {
      expect(apartment.command.draft.mode).toBe("paid_in_person");
      expect(apartment.command.draft.priceCents).toBe(240000);
    }
    const bike = parseExchangeCommand("selling bike $300, free delivery", ctx);
    expect(bike.kind).toBe("command");
    if (bike.kind === "command" && bike.command.kind === "create") {
      expect(bike.command.draft.mode).toBe("paid_in_person");
      expect(bike.command.draft.priceCents).toBe(30000);
    }
    for (const giveaway of ["list free parking spot in Brooklyn", "free shipping boxes for pickup"]) {
      const result = parseExchangeCommand(giveaway, ctx);
      expect(result.kind).toBe("command");
      if (result.kind === "command" && result.command.kind === "create") {
        expect(result.command.draft.mode).toBe("free");
        expect(result.command.draft.priceCents).toBe(0);
      }
    }
    const couch = parseExchangeCommand("free couch, pickup in Brooklyn", ctx);
    expect(couch.kind).toBe("command");
    if (couch.kind === "command" && couch.command.kind === "create") {
      expect(couch.command.draft.mode).toBe("free");
      expect(couch.command.draft.priceCents).toBe(0);
    }
  });

  test("parseExchangeCommand reads a $0 listing as free and a sub-dollar price as paid", () => {
    const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;
    for (const text of ["list couch $0", "list couch $0.00", "list couch $ 0"]) {
      const result = parseExchangeCommand(text, ctx);
      expect(result.kind, text).toBe("command");
      if (result.kind !== "command") throw new Error(text);
      expect(result.command.kind, text).toBe("create");
      if (result.command.kind !== "create") throw new Error(text);
      expect(result.command.draft.mode, text).toBe("free");
      expect(result.command.draft.subCategory, text).toBe("items_free");
      expect(result.command.draft.priceCents, text).toBe(0);
    }
    const stickers = parseExchangeCommand("sell stickers $0.50", ctx);
    expect(stickers.kind).toBe("command");
    if (stickers.kind !== "command") throw new Error("sell stickers $0.50");
    expect(stickers.command.kind).toBe("create");
    if (stickers.command.kind !== "create") throw new Error("sell stickers $0.50");
    expect(stickers.command.draft.mode).toBe("paid_in_person");
    expect(stickers.command.draft.priceCents).toBe(50);
    expect(parseExchangeCommand("sell bike $300, $0 delivery", ctx)).toMatchObject({
      command: { kind: "create", draft: { mode: "paid_in_person", priceCents: 30000 } },
    });
    expect(parseExchangeCommand("sell bike $0,500", ctx)).toMatchObject({
      command: { kind: "create", draft: { mode: "paid_in_person", priceCents: 50000 } },
    });
  });

  test("parseExchangeCommand reads selling gear as an item sale, not a rental", () => {
    const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;
    const sale = parseExchangeCommand("selling my drill $40", ctx);
    expect(sale.kind).toBe("command");
    if (sale.kind === "command" && sale.command.kind === "create") {
      expect(sale.command.draft.category).toBe("items");
      expect(sale.command.draft.subCategory).toBe("items_general");
      expect(sale.command.draft.priceCents).toBe(4000);
    }
    const rental = parseExchangeCommand("rent out my drill $20/day", ctx);
    expect(rental.kind).toBe("command");
    if (rental.kind === "command" && rental.command.kind === "create") {
      expect(rental.command.draft.category).toBe("rentals");
      expect(rental.command.draft.subCategory).toBe("rentals_gear");
    }
  });
  test("parseExchangeCommand infers neighborhood only from whole words, not alias substrings", () => {
    const hoodOf = (text: string, defaultCity: "nyc" | "sf") => {
      const parsed = parseExchangeCommand(text, { age: 29, source: "thread", defaultCity });
      expect(parsed.kind, text).toBe("command");
      if (parsed.kind !== "command" || parsed.command.kind !== "create") throw new Error(text);
      return parsed.command.draft.neighborhood;
    };
    expect(hoodOf("selling wireless headphones $40", "nyc")).toBeUndefined();
    expect(hoodOf("selling a public transit card $20", "nyc")).toBeUndefined();
    expect(hoodOf("selling a canoe $300", "sf")).toBeUndefined();
    expect(hoodOf("selling a desk, no commission $80", "sf")).toBeUndefined();
    expect(hoodOf("selling a bike in the LES $150", "nyc")).toBe("Lower East Side");
    expect(hoodOf("selling a bike in the Lower East Side $150", "nyc")).toBe("Lower East Side");
    expect(hoodOf("selling a bike in Long Island City $150", "nyc")).toBe("Astoria / LIC");
    expect(hoodOf("selling a bike in the UES $150", "nyc")).toBe("Upper East Side");
    expect(hoodOf("selling a bike in Noe Valley $150", "sf")).toBe("Castro / Noe Valley");
    expect(hoodOf("selling a bike in the Mission $150", "sf")).toBe("Mission District");
  });

  test("parseExchangeCommand treats possessive housing offers as offering, not ISO seeking", () => {
    const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;
    for (const text of [
      "looking for a roommate for shared room in my apartment $200",
      "looking for a roommate for the spare bedroom in my apartment $200/mo",
      "looking for someone to sublet my apartment $200/mo",
      "looking for a tenant for my apartment $200/mo",
      "wanted: roommate for my spare bedroom $200",
      "need a roommate for the extra bedroom in my place $250",
      "looking for a roommate to share my apartment $200",
    ]) {
      expect(parseExchangeCommand(text, ctx)).toMatchObject({ kind: "refused", reason: "price_outlier_scam" });
    }
    expect(parseExchangeCommand("looking for a roommate for shared room in my apartment $900", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { side: "offering", mode: "paid_in_person", priceCents: 90_000 } },
    });
    expect(parseExchangeCommand("looking for a spare bedroom in my home $900", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { side: "offering", mode: "paid_in_person", priceCents: 90_000 } },
    });
    for (const text of [
      "looking for a roommate, budget $200",
      "looking for a roommate near my apartment, budget $200",
      "looking for a roommate in my neighborhood, budget $200",
      "looking for a spare bedroom in my neighborhood, budget $200",
      "looking for a spare bedroom in my building, budget $200",
      "looking for a spare room in my neighborhood, budget $200",
      "looking for a roommate, no spare room in my apartment, budget $200",
      "looking for a roommate, I don't have a spare bedroom in my apartment, budget $200",
    ]) {
      expect(parseExchangeCommand(text, ctx)).toMatchObject({
        kind: "command",
        command: { kind: "create", draft: { side: "seeking", mode: "iso" } },
      });
    }
  });
  test("ExternalFallbackOrchestrator enforces 2h Clock TTL and clears session on newer member probe", async () => {
    expect(FALLBACK_SMS_SESSION_TTL_MS).toBe(2 * HOUR);
    expect(parseFallbackSmsCommand("going to #1")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("save 1 please")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("please save 1")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("can you save 1?")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("more please")).toEqual({ kind: "more" });
    expect(parseFallbackSmsCommand("report 1 please")).toEqual({ kind: "report", index: 1 });
    expect(parseFallbackSmsCommand("save 1please")).toBeUndefined();
    expect(parseFallbackSmsCommand("moreplease")).toBeUndefined();
    expect(parseFallbackSmsCommand("report 1pls")).toBeUndefined();
    expect(parseFallbackSmsCommand("should I save 1?")).toBeUndefined();
    expect(parseFallbackSmsCommand("save 1 later")).toBeUndefined();
    expect(parseFallbackSmsCommand("don't save 1")).toBeUndefined();
    expect(parseFallbackSmsCommand("would you like 2?")).toBeUndefined();
    expect(parseFallbackSmsCommand("will you like 1?")).toBeUndefined();
    expect(parseFallbackSmsCommand("would you please like 2?")).toBeUndefined();
    expect(parseFallbackSmsCommand("hi, can you please save 1 please")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("save 1, thanks!")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("next pls thx")).toEqual({ kind: "more" });
    expect(parseFallbackSmsCommand("not interested, thank you")).toEqual({ kind: "skip" });
    expect(parseFallbackSmsCommand("report 2 ty")).toEqual({ kind: "report", index: 2 });
    expect(parseFallbackSmsCommand("no thanks")).toBeUndefined();
    expect(parseFallbackSmsCommand("thanks")).toBeUndefined();
    expect(parseFallbackSmsCommand("save 1thanks")).toBeUndefined();
    expect(parseFallbackSmsCommand("don't save 1 thanks")).toBeUndefined();
    expect(parseFallbackSmsCommand("save 1 later, thanks")).toBeUndefined();
    expect(parseFallbackSmsCommand("save 2 thanks for nothing")).toBeUndefined();

    const clock = new SimClock(START_MS);
    const orch = new ExternalFallbackOrchestrator({ clock, allowLiveNetwork: false });
    const res = await orch.fetchRecommendations(null, {
      appId: "ntwrk",
      memberId: "m-adult" as MemberId,
      memberAge: 28,
      city: "nyc",
      domain: "friendship",
      candidateTags: ["interest:hiking"],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 2,
    });
    expect(res.recs.length).toBeGreaterThan(0);
    expect(orch.hasActiveSession("ntwrk", "m-adult" as MemberId)).toBe(true);

    // Still active at 1h 59m
    clock.advance(2 * HOUR - 60_000);
    expect(orch.hasActiveSession("ntwrk", "m-adult" as MemberId)).toBe(true);

    // Expired past 2h
    clock.advance(120_000);
    expect(orch.hasActiveSession("ntwrk", "m-adult" as MemberId)).toBe(false);
    const stale = await orch.handleSmsCommand(null, {
      appId: "ntwrk",
      memberId: "m-adult" as MemberId,
      memberAge: 28,
      command: { kind: "more" },
    });
    expect(stale).toBeUndefined();

    // Newer member probe invalidates an active fallback session immediately
    await orch.fetchRecommendations(null, {
      appId: "ntwrk",
      memberId: "m-adult" as MemberId,
      memberAge: 28,
      city: "nyc",
      domain: "friendship",
      candidateTags: ["interest:hiking"],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 2,
    });
    expect(orch.hasActiveSession("ntwrk", "m-adult" as MemberId)).toBe(true);
    orch.invalidateOnNewerMemberProbe("ntwrk", "m-adult" as MemberId, clock.now() + 1_000);
    expect(orch.hasActiveSession("ntwrk", "m-adult" as MemberId)).toBe(false);
  });

  test("ExternalFallbackOrchestrator caps a page at the remaining daily/weekly budget", async () => {
    const clock = new SimClock(START_MS);
    const orch = new ExternalFallbackOrchestrator({ clock, allowLiveNetwork: false });
    const tx = Object.assign(
      async (strings: TemplateStringsArray) => (strings.join(" ").includes("as daily") ? [{ daily: 2, weekly: 9 }] : []),
      { array: () => [] },
    );
    const res = await orch.fetchRecommendations(tx as never, {
      appId: "ntwrk",
      memberId: "m-adult" as MemberId,
      memberAge: 28,
      city: "nyc",
      domain: "friendship",
      candidateTags: ["interest:hiking"],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 3,
    });
    expect(res.recs).toHaveLength(1);
  });

  test("ExternalFallbackOrchestrator fetches past recs already shown to the member", async () => {
    const items = Array.from({ length: 9 }, (_, i) => ({
      id: `rec-${i + 1}`,
      provider: "luma",
      kind: "ExtPublicEvent",
      domain: "friendship",
      city: "nyc",
      title: `Rec ${i + 1}`,
      summary: "s",
      url: `https://example.com/${i + 1}`,
      tags: ["interest:hiking"],
      audienceCeiling: "AudienceAllAges",
      vettedAllAges: true,
    }));
    let requestedLimit = 0;
    const provider = {
      getHealthSnapshots: () => ({ luma: {} }),
      query: async (q: { limit: number }) => {
        requestedLimit = q.limit;
        return { ok: true, items: items.slice(0, q.limit) };
      },
    };
    const orch = new ExternalFallbackOrchestrator({
      clock: new SimClock(START_MS),
      provider: provider as never,
    });
    const tx = Object.assign(
      async (strings: TemplateStringsArray) => {
        const sql = strings.join(" ");
        if (sql.includes("as daily")) return [{ daily: 0, weekly: 6 }];
        if (sql.includes("distinct rec_id")) {
          return items.slice(0, 6).map((r) => ({ rec_id: r.id }));
        }
        return [];
      },
      { array: (v: unknown) => v },
    );
    const res = await orch.fetchRecommendations(tx as never, {
      appId: "ntwrk",
      memberId: "m-adult" as MemberId,
      memberAge: 28,
      city: "nyc",
      domain: "friendship",
      candidateTags: ["interest:hiking"],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 3,
    });
    expect(requestedLimit).toBeGreaterThan(6);
    expect(res.recs.map((r) => r.id)).toEqual(["rec-7", "rec-8", "rec-9"]);
  });

  test("groupWarmSharedExternalEventPeers pairs >=2 adult members only and excludes minors", () => {
    const groups = groupWarmSharedExternalEventPeers(
      [
        {
          appId: "friendship",
          memberId: "m1" as MemberId,
          memberAge: 26,
          recId: "evt-1",
          provider: "luma",
          domain: "friendship",
          city: "nyc",
          tags: ["interest:running"],
          action: "saved",
          createdAt: START_MS - HOUR,
        },
        {
          appId: "friendship",
          memberId: "m2" as MemberId,
          memberAge: 29,
          recId: "evt-1",
          provider: "luma",
          domain: "friendship",
          city: "nyc",
          tags: ["interest:running"],
          action: "liked",
          createdAt: START_MS - 30 * 60_000,
        },
        // Minor saving evt-1 and evt-minor must NEVER be included
        {
          appId: "friendship",
          memberId: "m-teen-1" as MemberId,
          memberAge: 16,
          recId: "evt-1",
          provider: "luma",
          domain: "friendship",
          city: "nyc",
          tags: ["interest:running"],
          action: "saved",
          createdAt: START_MS - 10 * 60_000,
        },
        {
          appId: "friendship",
          memberId: "m-teen-2" as MemberId,
          memberAge: 15,
          recId: "evt-minor",
          provider: "municipal_opendata",
          domain: "friendship",
          city: "nyc",
          tags: ["interest:books"],
          action: "saved",
          createdAt: START_MS - 10 * 60_000,
        },
        {
          appId: "friendship",
          memberId: "m-adult-solo" as MemberId,
          memberAge: 25,
          recId: "evt-minor",
          provider: "municipal_opendata",
          domain: "friendship",
          city: "nyc",
          tags: ["interest:books"],
          action: "saved",
          createdAt: START_MS - 10 * 60_000,
        },
      ],
      { appId: "friendship", city: "nyc", now: START_MS },
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]!.recId).toBe("evt-1");
    expect(groups[0]!.memberIds).toEqual(["m1", "m2"]);
  });

  test("parseGigPosting extracts multi-slot title, rate, mode, area, and skills in a single pass", () => {
    const parsed = parseGigPosting("looking for a React developer remote $75/hr using TypeScript and Figma");
    expect(parsed.title).toContain("react developer");
    expect(parsed.mode).toBe("remote");
    expect(parsed.rateUnit).toBe("hourly");
    expect(parsed.rateMinCents).toBe(7500);
    expect(parsed.skills).toEqual(expect.arrayContaining(["react", "typescript", "figma"]));
  });
  test("parseExchangeCommand reads a six-digit price in full instead of dropping it", () => {
    const priceOf = (text: string) => {
      const parsed = parseExchangeCommand(text, { age: 29, source: "thread", defaultCity: "nyc" });
      if (parsed.kind !== "command" || parsed.command.kind !== "create") {
        throw new Error(`expected exchange create command for: ${text}`);
      }
      return parsed.command.draft.priceCents;
    };
    // Same $100,000 amount in every spelling must land on the draft.
    expect(priceOf("sell my car $100000")).toBe(10_000_000);
    expect(priceOf("sell my car $100000.50")).toBe(10_000_050);
    expect(priceOf("sell my car $100,000")).toBe(10_000_000);
    expect(priceOf("sell my car $100k")).toBe(10_000_000);
    // Controls: amounts that already parsed keep their values.
    expect(priceOf("sell my bike $99999")).toBe(9_999_900);
    expect(priceOf("sell my bike $50")).toBe(5_000);
  });
  test("parseExchangeCommand refuses a price above the storage bound and keeps the boundary price", () => {
    const over = parseExchangeCommand("sell my boat $21474836.48", { age: 29, source: "thread", defaultCity: "nyc" });
    expect(over.kind).toBe("refused");
    if (over.kind === "refused") {
      expect(over.reason).toBe("price_invalid");
    }
    const boundary = parseExchangeCommand("sell my boat $21474836.47", { age: 29, source: "thread", defaultCity: "nyc" });
    if (boundary.kind !== "command" || boundary.command.kind !== "create") {
      throw new Error("expected exchange create command for the boundary price");
    }
    expect(boundary.command.draft.priceCents).toBe(2_147_483_647);
    const kOverflow = parseExchangeCommand("sell my boat $21474837k", { age: 29, source: "thread", defaultCity: "nyc" });
    expect(kOverflow.kind).toBe("refused");
  });

  test("parseGigPosting reads a repeated-unit rate range and an an-hour rate", () => {
    const repeated = parseGigPosting("need a mover in Brooklyn, $50/hr-$75/hr");
    expect(repeated.rateUnit).toBe("hourly");
    expect(repeated.rateMinCents).toBe(5000);
    expect(repeated.rateMaxCents).toBe(7500);
    const anHour = parseGigPosting("need a mover in Brooklyn, $50-$75 an hour");
    expect(anHour.rateUnit).toBe("hourly");
    expect(anHour.rateMinCents).toBe(5000);
    expect(anHour.rateMaxCents).toBe(7500);
    const plain = parseGigPosting("need a mover in Brooklyn, $50-$75/hr");
    expect(plain.rateUnit).toBe("hourly");
    expect(plain.rateMaxCents).toBe(7500);
    const flat = parseGigPosting("need a mover in Brooklyn, $150 flat to $200 flat");
    expect(flat.rateUnit).toBe("fixed");
    expect(flat.rateMinCents).toBe(15000);
    expect(flat.rateMaxCents).toBe(20000);
    const conflict = parseGigPosting("need a mover in Brooklyn, $75 flat to $150/day");
    expect(conflict.rateConflict).toBe(true);
    expect(conflict.rateMinCents).toBeUndefined();
  });

  test("parseGigPosting reads work from home as remote and a refused mode as not remote", () => {
    expect(parseGigPosting("need a React developer, work from home, $75/hr").mode).toBe("remote");
    expect(parseGigPosting("need a React developer, WFH, $75/hr").mode).toBe("remote");
    expect(parseGigPosting("post a gig for a photographer, not remote, in Brooklyn, $200 fixed").mode).toBe("onsite");
    expect(parseGigPosting("post a gig for a photographer, hybrid, not remote, in Brooklyn, $200 fixed").mode).toBe("hybrid");
    expect(parseGigPosting("need a mover, WFH not available, in Brooklyn, $50/hr").mode).toBe("onsite");
    expect(parseGigPosting("need a React developer, hybrid, 2 days WFH, $75/hr").mode).toBe("hybrid");
    for (const refusal of ["cannot WFH", "WFH unavailable", "WFH is no longer available", "remote isn't possible"]) {
      expect(parseGigPosting("need a developer, " + refusal + ", $75/hr").mode).toBe("onsite");
    }
    expect(parseGigPosting("need a developer, remote unavailable, hybrid, $75/hr").mode).toBe("hybrid");
    expect(parseGigPosting("need a developer, onsite unavailable, WFH, $75/hr").mode).toBe("remote");
    expect(parseGigPosting("need a developer, not remote or onsite, $75/hr").mode).toBeUndefined();
    expect(parseGigPosting("need a developer, onsite or WFH not available, $75/hr").mode).toBeUndefined();
    expect(parseGigPosting("need a photographer at the venue, $75/hr").mode).toBe("onsite");
    expect(parsePosting("Hiring a photographer at the venue, $75k").mode).toBeUndefined();
    expect(parsePosting("Hiring a photographer, not remote, hybrid in Brooklyn, $75k")).toMatchObject({
      mode: "hybrid", area: "brooklyn",
    });
  });

  test("parseGigPosting reads a six-digit fixed rate in full instead of truncating it", () => {
    expect(parseGigPosting("post a gig for a mural $100000 fixed in Williamsburg").rateMinCents).toBe(10_000_000);
    expect(parseGigPosting("post a gig for a mural $500000 fixed in Williamsburg").rateMinCents).toBe(50_000_000);
    expect(parseGigPosting("post a gig for a mural $100,000 fixed in Williamsburg").rateMinCents).toBe(10_000_000);
    expect(parseGigPosting("post a gig for a mural $50-$100 fixed in Williamsburg").rateMaxCents).toBe(10_000);
  });

  test("parseGigPosting does not invent slots or a rate from malformed numbers", () => {
    expect(parseGigPosting("post a gig for movers in Brooklyn, 2.5 spots, $50/hr").slots).toBeUndefined();
    expect(parseGigPosting("post a gig for movers in Brooklyn, 2 spots, $50/hr").slots).toBe(2);
    expect(parseGigPosting("need a mover in Brooklyn, $50.999/hr").rateMinCents).toBeUndefined();
    expect(parseGigPosting("need a mover in Brooklyn, $1,2345 fixed").rateMinCents).toBeUndefined();
    expect(parseGigPosting("need a mover in Brooklyn, $50.99/hr"))
      .toMatchObject({ rateUnit: "hourly", rateMinCents: 5099, rateMaxCents: 5099 });
    expect(parseGigPosting("need a photographer in Brooklyn $1.5k fixed").rateMinCents).toBe(150_000);
    expect(parseGigPosting("need movers in Brooklyn,2 slots, $50/hr").slots).toBe(2);
    expect(parseGigPosting("need movers in Brooklyn, 2,5 slots, $50/hr").slots).toBeUndefined();
    for (const rate of ["$50-$60.999/hr", "$50.999-$80/hr", "$50 to $1,2345 fixed"]) {
      const draft = parseGigPosting("need a mover in Brooklyn, " + rate);
      expect(draft.rateConflict).toBe(true);
      expect(draft.rateMinCents).toBeUndefined();
      expect(draft.rateMaxCents).toBeUndefined();
    }
  });

  test("an over-cap parsed gig rate is refused instead of posting at a truncated value", () => {
    const now = Date.now();
    const g: GigPosting = {
      id: "m1-gig-1", ownerId: "m1", title: "mural", category: "creative",
      rateUnit: "fixed", rateMinCents: 10_000_000, rateMaxCents: 10_000_000,
      mode: "onsite", area: "williamsburg", city: "nyc", skills: [], slots: 1,
      status: "active", createdAt: now, updatedAt: now,
    };
    expect(gigProblem(g, now)).toBe("gig_rate_invalid");
  });

  test("replying \"more\" keeps redLines, excludedEmployers, maxBudgetCents, and memberNeighborhood filters", async () => {
    const clock = new SimClock(START_MS);
    const pacing = {
      complianceMode: "official_api_opt_in" as const,
      cacheTtlMs: HOUR,
      staleWhileRevalidateMs: HOUR,
      providerLimitPerHour: 1000,
      cityLimitPerHour: 1000,
      burst: 100,
      maxConcurrency: 10,
      maxResponseBytes: 1_000_000,
      timeoutMs: 5000,
    };
    const event = (id: string, title: string, venue: string, priceCents: number, adult = false): RawExternalCandidate => ({
      id, provider: "meetup", domain: "friendship", kind: "ExtPublicEvent",
      title, summary: title, venue, url: `https://www.meetup.com/nyc-books/events/${id}/`,
      tags: ["books"], priceCents, vettedAllAges: !adult, startsAt: START_MS + 24 * HOUR,
    });
    const job = (id: string, employer: string): RawExternalCandidate => ({
      id, provider: "public_ats", domain: "career", kind: "ExtJobOrGig",
      title: `Staff Backend Engineer at ${employer}`, summary: "TypeScript backend role in NYC.",
      venue: employer, url: `https://boards.greenhouse.io/example/jobs/${id}`,
      tags: ["backend"], vettedAllAges: false,
    });
    const providers: ExternalRecProvider[] = [
      {
        id: "meetup", supportedDomains: ["friendship"], supportedKinds: ["ExtPublicEvent"],
        allowsMinors: false, pacing, isConfigured: () => true,
        fetchCandidates: async () => ({
          ok: true, provider: "meetup", status: 200,
          candidates: [
            event("evt_coffee", "Sunday Morning Coffee & Book Swap", "Central Library Courtyard", 0),
            event("evt_bar_free", "Craft Cocktail Bar & Wine Tasting Crawl", "The Whiskey Lounge", 0, true),
            event("evt_paid", "Paid Rare Books Exhibition", "Central Library", 5000),
            event("evt_tea", "Afternoon Tea & Poetry Reading", "Central Library Courtyard", 0),
          ],
        }),
      },
      {
        id: "public_ats", supportedDomains: ["career"], supportedKinds: ["ExtJobOrGig"],
        allowsMinors: false, pacing, isConfigured: () => true,
        fetchCandidates: async () => ({
          ok: true, provider: "public_ats", status: 200,
          candidates: [job("job_beta", "Beta Labs"), job("job_acme", "Acme Corp"), job("job_gamma", "Gamma Inc")],
        }),
      },
    ];
    const composite = new CompositeExternalRecProvider({
      clock, providers, allowLiveNetwork: true, env: { PLATFORM_ENV: "dev" },
    });
    const queryOpts: Array<Record<string, unknown>> = [];
    const origQuery = composite.query.bind(composite);
    composite.query = async (opts) => {
      queryOpts.push(opts as unknown as Record<string, unknown>);
      return origQuery(opts);
    };
    const orch = new ExternalFallbackOrchestrator({ clock, provider: composite, env: { PLATFORM_ENV: "dev" } });
    const more = parseFallbackSmsCommand("more")!;

    // Strict-sober, free-only member: page 1 is the safe free event, and "more"
    // must not surface the free cocktail bar (redLines) or the paid event (budget).
    const filters = {
      redLines: { strictSober: true, nonDrinker: true },
      maxBudgetCents: 0,
      memberNeighborhood: "williamsburg",
    };
    const page1 = await orch.fetchRecommendations(null, {
      appId: "friendship", memberId: "m-sober" as MemberId, memberAge: 29, city: "nyc",
      domain: "friendship", kind: "ExtPublicEvent", candidateTags: ["books"], ...filters,
      inNetworkCount: 0, hoursWaited: 48, memberRequested: true, limit: 1,
    });
    expect(page1.recs).toHaveLength(1);
    expect(["evt_coffee", "evt_tea"]).toContain(page1.recs[0]!.id);
    const page2 = await orch.handleSmsCommand(null, {
      appId: "friendship", memberId: "m-sober" as MemberId, memberAge: 29, command: more, ...filters,
    });
    expect(page2?.body).toContain(page1.recs[0]!.id === "evt_coffee" ? "Afternoon Tea" : "Coffee & Book Swap");
    expect(page2?.body).not.toContain("Cocktail");
    expect(page2?.body).not.toContain("Paid Rare Books");
    expect(queryOpts.at(-1)).toMatchObject(filters);

    // Peon member who excluded their current employer: "more" must not surface it.
    const jobPage1 = await orch.fetchRecommendations(null, {
      appId: "career", memberId: "m-peon" as MemberId, memberAge: 31, city: "nyc",
      domain: "career", kind: "ExtJobOrGig", candidateTags: ["backend"],
      excludedEmployers: ["Acme Corp"],
      inNetworkCount: 0, hoursWaited: 48, memberRequested: true, limit: 1,
    });
    expect(jobPage1.recs.map(r => r.id)).toEqual(["job_beta"]);
    const jobPage2 = await orch.handleSmsCommand(null, {
      appId: "career", memberId: "m-peon" as MemberId, memberAge: 31, command: more,
      excludedEmployers: ["Acme Corp"],
    });
    expect(jobPage2?.body).toContain("Gamma Inc");
    expect(jobPage2?.body).not.toContain("Acme Corp");
    expect(queryOpts.at(-1)).toMatchObject({ excludedEmployers: ["Acme Corp"] });

    // Control: a member with no filters still sees the unfiltered next page.
    await orch.fetchRecommendations(null, {
      appId: "friendship", memberId: "m-open" as MemberId, memberAge: 29, city: "nyc",
      domain: "friendship", kind: "ExtPublicEvent", candidateTags: ["books"],
      inNetworkCount: 0, hoursWaited: 48, memberRequested: true, limit: 1,
    });
    const openPage2 = await orch.handleSmsCommand(null, {
      appId: "friendship", memberId: "m-open" as MemberId, memberAge: 29, command: more,
    });
    expect(openPage2?.body).toContain("Cocktail");
  });

  test('"more" budget reload keeps the solo default tier-2 cap', () => {
    // fallbackMemberFilters derives the tier cap through this shared helper,
    // the same one the solo first page uses.
    const reloadCap = (raw: unknown) => budgetTierToMaxCents(normalizeBudgetTier(raw));
    expect(reloadCap(undefined)).toBe(7_500);
    expect(reloadCap(null)).toBe(7_500);
    expect(reloadCap("2")).toBe(7_500);
    expect(reloadCap(9)).toBe(7_500);
    expect(reloadCap(0)).toBe(0);
    expect(reloadCap(1)).toBe(2_500);
    expect(reloadCap(3)).toBe(15_000);
    expect(reloadCap(4)).toBeUndefined();
  });

  test('service-level "more" reload derives filters from stored facets', () => {
    // Stored-shape confirmed facets, as fallbackMemberFilters selects them.
    const facets = [
      { kind: "boundary", tags: ["peon:exclude:Acme Corp"], value: "never work at Acme Corp" },
      { kind: "boundary", tags: ["redline:strict_sober"], value: "strict sober" },
      { kind: "preference", tags: [], value: "events under $20 please" },
      { kind: "availability_pattern", tags: ["redline:daytime_only"], value: "daytime only" },
    ];
    const filters = deriveFallbackMemberFilters(
      facets,
      { home_area: "Astoria", prefs: {} },
      ["low_walking"],
      31,
    );
    expect(filters.memberNeighborhood).toBe("Astoria");
    expect(filters.excludedEmployers).toEqual(["Acme Corp"]);
    // strict_sober from facet tags, low_walking from profile red lines;
    // availability_pattern facets do not contribute red lines.
    expect(filters.redLines).toEqual({ strictSober: true, nonDrinker: true, lowWalking: true });
    // Facet budget ($20) is stricter than the tier-2 default ($75) and wins.
    expect(filters.maxBudgetCents).toBe(2_000);

    // No stored tier and no budget facet: the solo tier-2 default ($75)
    // applies on "more" in every domain, so page 2 is never less screened
    // than the solo first page. Tier 4 stays uncapped.
    expect(deriveFallbackMemberFilters([], { home_area: null, prefs: null }, [], 31).maxBudgetCents).toBe(7_500);
    expect(deriveFallbackMemberFilters([], { home_area: null, prefs: { maxBudgetTier: 4 } }, [], 31).maxBudgetCents).toBeUndefined();

    // Minors reload strict-sober/non-drinker even with no stored red lines.
    expect(deriveFallbackMemberFilters([], { home_area: null, prefs: {} }, "not-an-array", 16).redLines)
      .toEqual({ strictSober: true, nonDrinker: true });
  });
});
