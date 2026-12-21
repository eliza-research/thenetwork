import { describe, expect, test } from "vitest";
import { friendFactory } from "../harness/growth.ts";
import { generatePersonas } from "../src/index.ts";

describe("friendFactory inviter relationship", () => {
  test("the same invite issued twice records one relationship", () => {
    const [inviter] = generatePersonas({
      n: 1, seed: 11, cityWeights: { nyc: 1, sf: 0 }, adversarialRate: 0, minorShare: 0,
    });
    const invite = friendFactory({ seed: 5, joinRate: 1, badActorRate: 0, joinDays: [1, 1] });
    const first = invite(inviter!, "Maya", 3);
    const second = invite(inviter!, "Maya", 3);
    expect(first).toBeDefined();
    expect(second?.persona.id).toBe(first?.persona.id);
    expect(inviter!.relationships.filter(r => r.to === first?.persona.id)).toHaveLength(1);
  });
});
