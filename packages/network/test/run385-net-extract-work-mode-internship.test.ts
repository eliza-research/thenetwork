import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-mode-internship", () => {
  test("net-extract-work-mode-internship", () => {
    expect(validateUnderstood({ work: { mode: "internship" } }).work?.mode).toBe("jobs");
    expect(validateUnderstood({ work: { mode: "jobs" } }).work?.mode).toBe("jobs");
  });
});
