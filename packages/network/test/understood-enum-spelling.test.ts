import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood enum spellings", () => {
  test("reads consent case and space respellings like the exact spelling", () => {
    expect(validateUnderstood({ consent: " Yes " }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "NO" }).consent).toBe("no");
    expect(validateUnderstood({ consent: "unclear" }).consent).toBe("unclear");
  });

  test("reads datingGoal hyphen, space and case respellings like the exact spelling", () => {
    expect(validateUnderstood({ datingGoal: "long-term" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "Long Term" }).datingGoal).toBe("long_term");
    expect(validateUnderstood({ datingGoal: "CASUAL" }).datingGoal).toBe("casual");
  });

  test("a genuinely different value still throws and discards the reply", () => {
    expect(() => validateUnderstood({ consent: "yess" })).toThrow("bad_consent");
    expect(() => validateUnderstood({ datingGoal: "long-term-ish" })).toThrow("bad_dating_goal");
  });
});
