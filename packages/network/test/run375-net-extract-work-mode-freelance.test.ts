import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-freelance", () => {
  test("net-extract-work-mode-freelance", () => {
    expect(validateUnderstood({ work: { mode: "freelance" } }).work?.mode).toBe("gigs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
