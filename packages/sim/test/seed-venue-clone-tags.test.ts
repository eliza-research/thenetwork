import { describe, expect, test } from "vitest";
import { cloneSeedVenues } from "../src/fiveCityHarness.ts";

describe("cloneSeedVenues tag lists", () => {
  test("mutating a clone's tag lists does not reach the seed venues", () => {
    const clone = cloneSeedVenues().find(v => v.cuisineTags?.length);
    expect(clone).toBeDefined();
    clone!.cuisineTags!.push("probe-mutation");
    const again = cloneSeedVenues().find(v => v.id === clone!.id);
    expect(again!.cuisineTags).not.toContain("probe-mutation");
  });

  test("clones keep the seed values", () => {
    const [first, second] = [cloneSeedVenues(), cloneSeedVenues()];
    expect(second.map(v => v.id)).toEqual(first.map(v => v.id));
    expect(second.find(v => v.cuisineTags?.length)!.cuisineTags)
      .toEqual(first.find(v => v.cuisineTags?.length)!.cuisineTags);
  });
});
