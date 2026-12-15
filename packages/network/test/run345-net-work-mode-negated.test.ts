import { describe, expect, test } from "vitest";
import { readWorkMode } from "../src/jobs.ts";

describe("net-work-mode-negated", () => {
  test("net-work-mode-negated", () => {
    expect(readWorkMode("not remote, hybrid", false)).toBe("hybrid");
    expect(readWorkMode("remote unavailable, onsite", false)).toBe("onsite");
    expect(readWorkMode("remote", false)).toBe("remote");
  });
});
