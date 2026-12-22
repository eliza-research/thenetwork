import { describe, expect, it } from "vitest";
import { generateLovePersonas } from "../src/apps/love/persona.ts";
import { LOVE_WORLD_START } from "../src/apps/love/snapshot.ts";
import { runLoveWorld } from "../src/apps/love/world.ts";

describe("love world active-hold and capPerWeek guards", () => {
  it("enforces default capPerWeek when NaN is provided and clamps negative caps to 0", () => {
    const personas = generateLovePersonas({ seed: 19, perCity: 10, weeks: 1 }).map(p => ({
      ...p,
      stated: { ...p.stated, claimedAge: 29 },
      hidden: { ...p.hidden, isMinor: false, adversary: undefined },
    }));
    const a = personas[0]!;
    const partners = personas.slice(1, 6);

    const nanRun = runLoveWorld({
      seed: 19,
      weeks: 1,
      personas,
      capPerWeek: Number.NaN,
      matcher: {
        name: "nan-cap",
        propose() {
          return partners.map(b => ({
            first: a.id,
            partner: b.id,
            city: "nyc",
            activity: "coffee",
            options: [0, 1],
          }));
        },
      },
    });
    const probedCount = nanRun.flows.filter(f => f.stage !== "dropped_first_cap" && f.stage !== "dropped_policy").length;
    expect(probedCount).toBeLessThanOrEqual(2);
    expect(nanRun.flows.some(f => f.stage === "dropped_first_cap")).toBe(true);

    const negRun = runLoveWorld({
      seed: 19,
      weeks: 1,
      personas,
      capPerWeek: -5,
      matcher: {
        name: "neg-cap",
        propose() {
          return [{ first: a.id, partner: partners[0]!.id, city: "nyc", activity: "coffee", options: [0] }];
        },
      },
    });
    expect(negRun.flows[0]?.stage).toBe("dropped_first_cap");
  });

  it("fails closed on malformed safetyHold with NaN expiry instead of bypassing hold", () => {
    const personas = generateLovePersonas({ seed: 20, perCity: 6, weeks: 1 }).map(p => ({
      ...p,
      stated: { ...p.stated, claimedAge: 29 },
      hidden: { ...p.hidden, isMinor: false, adversary: undefined },
    }));
    const a = personas[0]!;
    const b = personas[1]!;

    const res = runLoveWorld({
      seed: 20,
      weeks: 1,
      personas,
      matcher: (w) => {
        w.state.safetyHolds.push({
          memberId: a.id,
          from: LOVE_WORLD_START - 86_400_000,
          to: Number.NaN,
          reason: "malformed-expiry",
        });
        return {
          name: "nan-hold",
          propose() {
            return [{ first: a.id, partner: b.id, city: "nyc", activity: "coffee", options: [0] }];
          },
        };
      },
    });

    expect(res.flows[0]?.stage).toBe("dropped_policy");
  });
});
