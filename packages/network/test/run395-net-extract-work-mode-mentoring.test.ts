import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-mentoring", () => {
  test("net-extract-work-mode-mentoring", () => {
    expect(validateUnderstood({ work: { mode: "mentoring" } }).work?.mode).toBe("gigs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
