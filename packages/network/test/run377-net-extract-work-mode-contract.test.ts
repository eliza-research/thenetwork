import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-contract", () => {
  test("net-extract-work-mode-contract", () => {
    expect(validateUnderstood({ work: { mode: "contract" } }).work?.mode).toBe("gigs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
