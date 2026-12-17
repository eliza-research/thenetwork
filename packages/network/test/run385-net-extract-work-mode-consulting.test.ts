import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-consulting", () => {
  test("net-extract-work-mode-consulting", () => {
    expect(validateUnderstood({ work: { mode: "consulting" } }).work?.mode).toBe("gigs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
