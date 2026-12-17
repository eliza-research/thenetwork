import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-contracting", () => {
  test("net-extract-work-mode-contracting", () => {
    expect(validateUnderstood({ work: { mode: "contracting" } }).work?.mode).toBe("gigs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
