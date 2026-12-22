import { describe, expect, it } from "vitest";
import { Rng, SimClock, type City } from "@thenetwork/core";
import {
  buildDeterministicExternalCitizens,
  classifyInboundCitizenMessage,
  evaluateCitizenReaction,
} from "../src/externalCitizens.ts";

function exactAgeOn(birthKey: number, startMs: number): number {
  const d = new Date(startMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const by = Math.floor(birthKey / 10_000);
  const bm = Math.floor((birthKey % 10_000) / 100);
  const bd = birthKey % 100;
  let age = y - by;
  if (bm > m || (bm === m && bd > day)) age -= 1;
  return age;
}

describe("externalCitizens guards", () => {
  it("keeps birthKey exact age accurate on January start dates without off-by-one drift", () => {
    for (const startMs of [Date.UTC(2026, 0, 1, 12, 0), Date.UTC(2026, 0, 5, 12, 0)]) {
      const citizens = buildDeterministicExternalCitizens({
        seed: 7,
        startMs,
        cities: ["nyc", "sf"],
        count: 40,
      });
      for (const c of citizens) {
        expect(exactAgeOn(c.birthKey, startMs)).toBe(c.age);
      }
    }
  });

  it("validates seed, startMs, count, and cities and deduplicates repeated cities", () => {
    expect(() => buildDeterministicExternalCitizens({ seed: Number.NaN })).toThrow(RangeError);
    expect(() =>
      buildDeterministicExternalCitizens({ seed: 1, startMs: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError);
    expect(() => buildDeterministicExternalCitizens({ seed: 1, count: 0 })).toThrow(RangeError);
    expect(() =>
      buildDeterministicExternalCitizens({ seed: 1, cities: ["atlantis" as City] }),
    ).toThrow(RangeError);

    const dedup = buildDeterministicExternalCitizens({
      seed: 2,
      cities: ["nyc", "nyc"],
      count: 32,
    });
    expect(dedup.every(c => c.city === "nyc")).toBe(true);
  });

  it("handles non-string inbound messages and fails closed on non-finite citizen age in evaluateCitizenReaction", () => {
    expect(classifyInboundCitizenMessage(undefined as unknown as string).kind).toBe("ghost");
    expect(classifyInboundCitizenMessage("   ").kind).toBe("ghost");

    const [adult] = buildDeterministicExternalCitizens({ seed: 3, cities: ["nyc"], count: 32 });
    const corrupt = { ...adult!, age: Number.NaN };
    const clock = new SimClock(Date.UTC(2026, 9, 10, 15, 0));
    const reaction = evaluateCitizenReaction(
      corrupt,
      { surface: "email", text: "hi", nowMs: Number.NaN },
      clock,
      new Rng(3),
    );
    expect(reaction.outcome).toBe("underage");
    expect(reaction.minorSuppressed).toBe(true);
    expect(reaction.replyText).not.toContain("NaN");
  });
});
