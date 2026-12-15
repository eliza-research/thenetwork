import { describe, expect, test } from "vitest";
import { readWorkMode } from "../src/jobs.ts";

describe("net-work-mode-negated", () => {
  test("net-work-mode-negated", () => {
    expect(readWorkMode("not remote, hybrid", false)).toBe("hybrid");
    expect(readWorkMode("remote unavailable, onsite", false)).toBe("onsite");
    expect(readWorkMode("remote", false)).toBe("remote");
    expect(readWorkMode("non-remote, hybrid", false)).toBe("hybrid");
    expect(readWorkMode("not in-office, remote", false)).toBe("remote");
    expect(readWorkMode("not remote or hybrid", false)).toBeUndefined();
    expect(readWorkMode("not fully remote", false)).toBeUndefined();
    expect(readWorkMode("neither remote nor hybrid", false)).toBeUndefined();
    expect(readWorkMode("not remote or hybrid, onsite", false)).toBe("onsite");
    expect(readWorkMode("isn't remote, hybrid", false)).toBe("hybrid");
    expect(readWorkMode("remote isn't offered", false)).toBeUndefined();
    expect(readWorkMode("work from home not allowed, onsite", false)).toBe("onsite");
    expect(readWorkMode("work from home not allowed", false)).toBeUndefined();
    expect(readWorkMode("remote work is not offered", false)).toBeUndefined();
  });
});
