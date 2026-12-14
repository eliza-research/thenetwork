import { describe, expect, test } from "vitest";
import { GLUTEN_FREE_TOKENS, HALAL_TOKENS, KOSHER_TOKENS, SEVERE_ALLERGEN_TOKENS, VEGAN_TOKENS, VEGETARIAN_TOKENS } from "../src/redLines.ts";

describe("dietary/allergen red-line token sets", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (VEGETARIAN_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (VEGETARIAN_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (VEGETARIAN_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (VEGAN_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (VEGAN_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (VEGAN_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (HALAL_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (HALAL_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (HALAL_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (KOSHER_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (KOSHER_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (KOSHER_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (GLUTEN_FREE_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (GLUTEN_FREE_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (GLUTEN_FREE_TOKENS as Set<string>).clear()).toThrow(TypeError);
    expect(() => (SEVERE_ALLERGEN_TOKENS as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (SEVERE_ALLERGEN_TOKENS as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (SEVERE_ALLERGEN_TOKENS as Set<string>).clear()).toThrow(TypeError);
  });
});
