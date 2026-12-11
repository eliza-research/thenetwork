import { describe, expect, test } from "vitest";
import { HOUR, SimClock, type ExchangeItem, type MemberId } from "@thenetwork/core";
import { parseExchangeCommand, resolveMemberExchangeTarget } from "../src/exchange.ts";
import { parseGigPosting } from "../src/gigs.ts";
import {
  ExternalFallbackOrchestrator,
  FALLBACK_SMS_SESSION_TTL_MS,
  groupWarmSharedExternalEventPeers,
  parseFallbackSmsCommand,
} from "../service/fallback.ts";
import { parseMemberTagCommand } from "../service/service.ts";

const START_MS = Date.UTC(2026, 10, 20, 15, 0, 0);

describe("Wave 2B ux-core: natural tag & exchange commands, 2h fallback TTL, warm peers, multi-slot Peon", () => {
  test("parseMemberTagCommand handles natural swaps, removals, additions, CLI shortcuts, and rejects normal prose", () => {
    expect(parseMemberTagCommand("my tags")).toEqual({ kind: "list" });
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

  test("parseExchangeCommand keeps an item pickup from a sublet an item listing, not a sublet", () => {
    const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;
    const giveaway = parseExchangeCommand("free couch, pickup from my sublet in Brooklyn", ctx);
    expect(giveaway.kind).toBe("command");
    if (giveaway.kind === "command" && giveaway.command.kind === "create") {
      expect(giveaway.command.draft.category).toBe("items");
      expect(giveaway.command.draft.subCategory).toBe("items_free");
      expect(giveaway.command.draft.mode).toBe("free");
      expect(giveaway.command.draft.priceCents).toBe(0);
    }
    const sale = parseExchangeCommand("selling my bookshelf $30, in my sublet, pickup Saturday", ctx);
    expect(sale.kind).toBe("command");
    if (sale.kind === "command" && sale.command.kind === "create") {
      expect(sale.command.draft.category).toBe("items");
      expect(sale.command.draft.subCategory).toBe("items_general");
      expect(sale.command.draft.priceCents).toBe(3000);
    }
    const want = parseExchangeCommand("looking for a couch for my sublet", ctx);
    expect(want.kind).toBe("command");
    if (want.kind === "command" && want.command.kind === "create") {
      expect(want.command.draft.category).toBe("items");
      expect(want.command.draft.subCategory).toBe("items_general");
    }
    const stay = parseExchangeCommand("free couch, pickup during my short-term stay in Brooklyn", ctx);
    expect(stay.kind).toBe("command");
    if (stay.kind === "command" && stay.command.kind === "create") {
      expect(stay.command.draft.category).toBe("items");
      expect(stay.command.draft.subCategory).toBe("items_free");
    }
    // Genuine sublets still read as housing.
    const sublet = parseExchangeCommand("sublet my 1br $1200/mo in Brooklyn", ctx);
    expect(sublet.kind).toBe("command");
    if (sublet.kind === "command" && sublet.command.kind === "create") {
      expect(sublet.command.draft.category).toBe("housing");
      expect(sublet.command.draft.subCategory).toBe("housing_sublet");
    }
    const sublease = parseExchangeCommand("list sublease $1200/mo in Williamsburg", ctx);
    expect(sublease.kind).toBe("command");
    if (sublease.kind === "command" && sublease.command.kind === "create") {
      expect(sublease.command.draft.category).toBe("housing");
      expect(sublease.command.draft.subCategory).toBe("housing_sublet");
    }
    const shortStay = parseExchangeCommand("list short-term stay $1200/mo in Brooklyn", ctx);
    expect(shortStay.kind).toBe("command");
    if (shortStay.kind === "command" && shortStay.command.kind === "create") {
      expect(shortStay.command.draft.category).toBe("housing");
      expect(shortStay.command.draft.subCategory).toBe("housing_sublet");
    }
    // A furnished sublet stays housing even when it names the furniture inside.
    const furnishedSublet = parseExchangeCommand("sublet my 1br $1200/mo — couch, desk, tv included in my sublet", ctx);
    expect(furnishedSublet.kind).toBe("command");
    if (furnishedSublet.kind === "command" && furnishedSublet.command.kind === "create") {
      expect(furnishedSublet.command.draft.category).toBe("housing");
      expect(furnishedSublet.command.draft.subCategory).toBe("housing_sublet");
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

  test("groupWarmSharedExternalEventPeers pairs >=2 adult members only and excludes minors", () => {
    const groups = groupWarmSharedExternalEventPeers(
      [
        {
          appId: "friends",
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
          appId: "friends",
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
          appId: "friends",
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
          appId: "friends",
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
          appId: "friends",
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
      { appId: "friends", city: "nyc", now: START_MS },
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
});
