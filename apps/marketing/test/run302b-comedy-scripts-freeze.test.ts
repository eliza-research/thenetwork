import { describe, expect, test } from "vitest";
import { EXTENDED_COMEDY_SCRIPTS, STARTER_COMEDY_SCRIPTS } from "../src/video-factory.ts";

describe("comedy scripts freeze", () => {
  test("both script lists and their entries are frozen", () => {
    expect(Object.isFrozen(STARTER_COMEDY_SCRIPTS)).toBe(true);
    expect(Object.isFrozen(EXTENDED_COMEDY_SCRIPTS)).toBe(true);
    expect(Object.isFrozen(STARTER_COMEDY_SCRIPTS[0])).toBe(true);
    expect(() => (STARTER_COMEDY_SCRIPTS[0] as { ctaText: string }).ctaText = "spam").toThrow();
    expect(STARTER_COMEDY_SCRIPTS[0]?.id).toBe("script-chadwick-01");
  });
});
