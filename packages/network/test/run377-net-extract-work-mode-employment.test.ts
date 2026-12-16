import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-employment", () => {
  test("net-extract-work-mode-employment", () => {
    expect(validateUnderstood({ work: { mode: "employment" } }).work?.mode).toBe("jobs");
    expect(validateUnderstood({ work: { mode: "gigs" } }).work?.mode).toBe("gigs");
  });
});
