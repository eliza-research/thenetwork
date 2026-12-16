import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-cofounder-hyphen", () => {
  test("net-extract-work-mode-cofounder-hyphen", () => {
    expect(validateUnderstood({ work: { mode: "co-founder" } }).work?.mode).toBe("cofounder");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
