import { describe, expect, test } from "vitest";
import { readWorkMode } from "../src/jobs.ts";

describe("network-read-work-mode-negated", () => {
  test("network-read-work-mode-negated", () => {
    expect(readWorkMode("not remote, hybrid", false)).toBe("hybrid");
    expect(readWorkMode("hybrid, not remote", false)).toBe("hybrid");
    expect(readWorkMode("fully remote", false)).toBe("remote");
  });
});
