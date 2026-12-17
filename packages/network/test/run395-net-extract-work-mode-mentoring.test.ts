import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-mentoring", () => {
  test("net-extract-work-mode-mentoring", () => {
    expect(validateUnderstood({ work: { mode: "mentoring" } }).work?.mode).toBe("gigs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
    expect(validateUnderstood({ work: { mode: "mentoring", side: "offering" } }).work).toEqual({ mode: "gigs", side: "offering" });
    expect(validateUnderstood({ work: { mode: "cofounder" } }).work?.mode).toBe("cofounder");
    expect(() => validateUnderstood({ work: { mode: "bogus" } })).toThrow(/bad_work_mode/);
  });
});
