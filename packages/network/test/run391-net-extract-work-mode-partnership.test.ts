import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-partnership", () => {
  test("net-extract-work-mode-partnership", () => {
    expect(validateUnderstood({ work: { mode: "partnership" } }).work?.mode).toBe("cofounder");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
