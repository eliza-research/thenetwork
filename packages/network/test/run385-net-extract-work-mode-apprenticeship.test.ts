import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-apprenticeship", () => {
  test("net-extract-work-mode-apprenticeship", () => {
    expect(validateUnderstood({ work: { mode: "apprenticeship" } }).work?.mode).toBe("jobs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
