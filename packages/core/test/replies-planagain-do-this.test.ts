import { describe, expect, test } from "vitest";
import { explicitRepeatRequest, planAgainOf } from "../src/replies.ts";

describe("explicit repeat with \"do this\"", () => {
  test("\"do this again\" reads as an explicit repeat request, like \"do it again\"", () => {
    for (const reply of [
      "let's do this again",
      "let's do this again soon",
      "let's do this again tomorrow",
      "i'd love to do this again",
      "i want to do this again",
      "yes, let's do this again",
    ]) {
      expect(explicitRepeatRequest(reply), reply).toBe(true);
      expect(planAgainOf(reply), reply).toBe("yes");
    }
  });

  test("a courtesy opener keeps the \"do this again\" yes", () => {
    expect(planAgainOf("no worries, let's do this again")).toBe("yes");
    expect(planAgainOf("no worries, let's do it again")).toBe("yes");
    expect(planAgainOf("lets do this")).toBe("yes");
  });

  test("third-person, trailing-object and negated forms are unchanged", () => {
    expect(explicitRepeatRequest("he lets do this again")).toBe(false);
    expect(explicitRepeatRequest("let's do this again to work")).toBe(false);
    expect(explicitRepeatRequest("do this again")).toBe(false);
    expect(planAgainOf("lets not do this again")).toBe("no");
    expect(planAgainOf("let's do it again")).toBe("yes");
    expect(planAgainOf("lets do that again")).toBe("yes");
  });
});
