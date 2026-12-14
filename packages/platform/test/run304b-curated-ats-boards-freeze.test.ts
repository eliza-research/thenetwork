import { describe, expect, test } from "vitest";
import { CURATED_STARTUP_ATS_BOARDS } from "../src/external-recs/career.ts";

describe("curated ats boards freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CURATED_STARTUP_ATS_BOARDS)).toBe(true);
    expect(Object.isFrozen(CURATED_STARTUP_ATS_BOARDS[0])).toBe(true);
    expect(() => (CURATED_STARTUP_ATS_BOARDS[0] as { slug: string }).slug = "evil").toThrow();
    expect(CURATED_STARTUP_ATS_BOARDS[0]?.slug).toBe("ramp");
  });
});
