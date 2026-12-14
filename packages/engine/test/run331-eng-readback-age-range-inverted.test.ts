import { describe, expect, test } from "vitest";
import { readBackFacts } from "../src/packs/dating/onboard.ts";

describe("eng-readback-age-range-inverted", () => {
  test("eng-readback-age-range-inverted", () => {
    const facts = readBackFacts({ interests: [], activities: [], dealbreakers: [], ageRange: { value: [40, 30], confidence: 1 } } as never); expect(facts.some(f => f.field === "ageRange")).toBe(false); const nanFacts = readBackFacts({ interests: [], activities: [], dealbreakers: [], ageRange: { value: [Number.NaN, 30], confidence: 1 } } as never); expect(nanFacts.some(f => f.field === "ageRange")).toBe(false);
    const facts2 = readBackFacts({ interests: [], activities: [], dealbreakers: [], ageRange: { value: [25, 35], confidence: 1 } } as never); expect(facts2.find(f => f.field === "ageRange")?.text).toBe("25-35");
  });
});
