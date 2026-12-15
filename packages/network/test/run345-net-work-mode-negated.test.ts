import { describe, expect, test } from "vitest";
import { readWorkMode } from "../src/jobs.ts";

describe("net-work-mode-negated", () => {
  test("net-work-mode-negated", () => {
    expect(readWorkMode("not remote, hybrid", false)).toBe("hybrid");
    expect(readWorkMode("remote unavailable, onsite", false)).toBe("onsite");
    expect(readWorkMode("remote", false)).toBe("remote");
    expect(readWorkMode("non-remote, hybrid", false)).toBe("hybrid");
    expect(readWorkMode("not in-office, remote", false)).toBe("remote");
  });
});
