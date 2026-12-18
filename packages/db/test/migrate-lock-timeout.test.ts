import { describe, expect, test } from "vitest";
import { lockTimeoutSetting } from "../migrate.ts";

// The lock timeout used to be sanitized by deleting every character that is not a letter
// or digit, which silently rewrote the stated value: "1.5s" ran as '15s' (ten times the
// wait) and "-5s" as '5s'. A stated duration now passes through as written, and anything
// that is not a duration is refused instead of being edited into one.
describe("lockTimeoutSetting", () => {
  test("a stated duration is set as written", () => {
    expect(lockTimeoutSetting("5s")).toBe("set local lock_timeout = '5s'");
    expect(lockTimeoutSetting("500ms")).toBe("set local lock_timeout = '500ms'");
    expect(lockTimeoutSetting("1.5s")).toBe("set local lock_timeout = '1.5s'");
    expect(lockTimeoutSetting("2min")).toBe("set local lock_timeout = '2min'");
    expect(lockTimeoutSetting(" 5 S ")).toBe("set local lock_timeout = '5s'");
    expect(lockTimeoutSetting("0")).toBe("set local lock_timeout = '0'");
  });

  test("a value that is not a duration is refused, not rewritten", () => {
    for (const raw of ["-5s", "abc", "5; drop", "5x", "s", "", "1.5.2s"]) {
      expect(() => lockTimeoutSetting(raw), raw).toThrow(/lockTimeout must be a duration/);
    }
  });
});
