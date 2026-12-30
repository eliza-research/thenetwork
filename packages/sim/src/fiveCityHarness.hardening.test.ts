import { describe, expect, it } from "vitest";
import {
  FIVE_CITY_EPOCH,
  LiveConsentHarness,
  SimVenueProvider,
  formatLocalTime,
  generateFiveCityPopulation,
  type FiveCityMember,
} from "./fiveCityHarness.ts";

function makeMember(overrides: Partial<FiveCityMember> = {}): FiveCityMember {
  return {
    id: "sf-u1",
    name: "Alex Rivera",
    firstName: "Alex",
    city: "sf",
    neighborhood: "Mission District",
    age: 28,
    isMinor: false,
    archetype: "foodie",
    maxBudgetTier: 2,
    drinksAlcohol: true,
    vegetarian: false,
    vegan: false,
    wheelchairNeeded: false,
    apps: ["ntwrk", "love", "friendship"],
    canary: "CNRY-SF-ABC123",
    privateDisclosure: "private note",
    visitedVenueIds: [],
    rejectedVenueIds: [],
    dailyProactiveCount: 0,
    stoppedAll: false,
    leftApps: [],
    ...overrides,
  };
}

describe("fiveCityHarness hardening", () => {
  it("handles non-finite timestamps and prototype city keys in formatLocalTime", () => {
    expect(formatLocalTime(Number.NaN, "sf")).toBe("Invalid time");
    expect(formatLocalTime(FIVE_CITY_EPOCH, "toString" as never)).toContain("UTC");
  });

  it("avoids empty mention slugs and sanitizes non-finite perCity counts", () => {
    const provider = new SimVenueProvider();
    const v1 = provider.verifyUserMention("miami", "!!!", "Wynwood", FIVE_CITY_EPOCH);
    const v2 = provider.verifyUserMention("miami", "???", "Wynwood", FIVE_CITY_EPOCH);
    expect(v1.id).not.toBe("miami-mention-");
    expect(v1.id).not.toBe(v2.id);

    const negPop = generateFiveCityPopulation(1, -5);
    expect(negPop.members).toHaveLength(0);
    const nanPop = generateFiveCityPopulation(1, Number.NaN);
    expect(nanPop.members).toHaveLength(150);
  });

  it("treats age < 18 as minor even if isMinor is false and deduplicates addMember", () => {
    const h = new LiveConsentHarness({
      app: "love",
      city: "sf",
      startMs: FIVE_CITY_EPOCH,
      networkOptions: {},
    });
    const underAge = makeMember({ id: "sf-teen", age: 16, isMinor: false });
    h.addMember(underAge, { romanceOptIn: true });
    h.addMember(underAge, { romanceOptIn: true });

    expect(h.members).toHaveLength(1);
    expect(h.members[0]!.prefs.romanceOptIn).toBe(false);
    expect(h.members[0]!.prefs.categoriesOptIn).toEqual(["social"]);
    expect(h.facets.some(f => f.tags.includes("verify:age:pass"))).toBe(false);
  });

  it("prevents infinite loops on non-positive/NaN clock steps and ignores blank canaries", async () => {
    const h = new LiveConsentHarness({
      app: "friendship",
      city: "sf",
      startMs: FIVE_CITY_EPOCH,
      networkOptions: {},
    });
    const start = h.clock.now();
    await h.advanceTo(start + 30 * 60_000, 0);
    expect(h.clock.now()).toBe(start + 30 * 60_000);

    await h.run(60 * 60_000, Number.NaN);
    expect(h.clock.now()).toBe(start + 90 * 60_000);

    const done = await h.runUntil(() => false, 30 * 60_000, -100);
    expect(done).toBe(false);
    expect(h.clock.now()).toBe(start + 120 * 60_000);

    h.sent.push(
      { t: start, to: "sf-u2", body: "hello world", meta: {} },
      { t: start + 1, to: "sf-u2", body: "second msg", meta: {} },
    );
    expect(h.to("sf-u2", -5)).toHaveLength(2);
    expect(h.scanCanaries([makeMember({ id: "sf-u1", canary: "   " })])).toBe(0);
    expect(h.scanCanaries([makeMember({ id: "sf-u1", canary: "hello" })])).toBe(1);
  });
});
