import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood enum spellings", () => {
  test("reads consent case and space respellings like the exact spelling", () => {
    expect(validateUnderstood({ consent: " Yes " }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "NO" }).consent).toBe("no");
    expect(validateUnderstood({ consent: "unclear" }).consent).toBe("unclear");
  });

  test("reads loveGoal hyphen, space and case respellings like the exact spelling", () => {
    expect(validateUnderstood({ loveGoal: "long-term" }).loveGoal).toBe("long_term");
    expect(validateUnderstood({ loveGoal: "Long Term" }).loveGoal).toBe("long_term");
    expect(validateUnderstood({ loveGoal: "CASUAL" }).loveGoal).toBe("casual");
  });

  test("a genuinely different value still throws and discards the reply", () => {
    expect(() => validateUnderstood({ consent: "yess" })).toThrow("bad_consent");
    expect(() => validateUnderstood({ loveGoal: "long-term-ish" })).toThrow("bad_love_goal");
  });
});
