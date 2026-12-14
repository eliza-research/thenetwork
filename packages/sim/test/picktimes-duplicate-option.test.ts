import { describe, expect, test } from "vitest";
import { pickTimes } from "../src/agent/availability.ts";
import { generatePersonas } from "../src/generator.ts";

describe("pickTimes", () => {
  test("the same offered option listed twice is picked once", () => {
    const p = generatePersonas({ n: 1, seed: 83, minorShare: 0, adversarialRate: 0 })[0]!;
    p.id = "traveler";
    p.homeCity = "nyc";
    p.secondaryCity = undefined;
    p.routine = { ...p.routine, wake: 8, sleep: 23, busyBlocks: [[9, 17]], freeEvenings: [1, 2, 3, 4, 5] };
    const evening = { key: "evening", start: Date.UTC(2026, 9, 5, 23) };
    const present = { presentIn: () => true };
    expect(pickTimes(p, [evening, evening], "nyc", 83, present)).toEqual(["evening"]);
    expect(pickTimes(p, [evening], "nyc", 83, present)).toEqual(["evening"]);
  });
});
