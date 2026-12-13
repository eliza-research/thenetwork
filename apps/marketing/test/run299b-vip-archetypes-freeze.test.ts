import { describe, expect, test } from "vitest";
import { VIP_ARCHETYPES, VIP_ARCHETYPE_KEYWORDS } from "../src/vip-engine.ts";

describe("VIP archetype freeze", () => {
  test("archetypes, their lists and the keyword pairs are frozen", () => {
    expect(Object.isFrozen(VIP_ARCHETYPES)).toBe(true);
    expect(Object.isFrozen(VIP_ARCHETYPES[0])).toBe(true);
    expect(Object.isFrozen(VIP_ARCHETYPES[0]!.matchKeywords)).toBe(true);
    expect(Object.isFrozen(VIP_ARCHETYPE_KEYWORDS)).toBe(true);
    expect(Object.isFrozen(VIP_ARCHETYPE_KEYWORDS[0])).toBe(true);
    expect(() => (VIP_ARCHETYPES[0] as { slug: string }).slug = "x").toThrow();
    expect(VIP_ARCHETYPES[0]!.slug).toBe("startup_founder");
  });
});
