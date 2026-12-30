import { describe, expect, test } from "vitest";
import { explicitRepeatRequest, planAgainOf } from "../src/replies.ts";

describe("plan-again apostrophe-less lets forms", () => {
  test("lets forms read as explicit repeat requests, like their apostrophe twins", () => {
    for (const reply of [
      "lets do it again",
      "lets go again",
      "let's go again",
      "lets meet again",
      "lets meet up again",
      "lets see them again",
      "lets hang out again",
      "lets get together again",
      "lets do that again",
      "yes, lets do it again",
      "lets do it again next week",
      "lets go again tomorrow",
      "i want to go again",
      "i'd go again",
    ]) {
      expect(explicitRepeatRequest(reply), reply).toBe(true);
      expect(planAgainOf(reply), reply).toBe("yes");
    }
  });

  test("a courtesy opener keeps the lets answer, like the apostrophe form", () => {
    for (const reply of ["no worries, lets do it again", "no worries, let's do it again", "no worries, lets go again", "no worries, lets meet again"]) {
      expect(planAgainOf(reply), reply).toBe("yes");
    }
  });

  test("lookalikes and refusals are unchanged", () => {
    expect(planAgainOf("lets go")).toBe("unclear");
    expect(planAgainOf("let's go")).toBe("unclear");
    expect(explicitRepeatRequest("lets go")).toBe(false);
    expect(explicitRepeatRequest("he lets go again")).toBe(false);
    expect(explicitRepeatRequest("lets go again to work")).toBe(false);
    expect(planAgainOf("lets not do it again")).toBe("no");
    expect(explicitRepeatRequest("i don't want to meet again")).toBe(false);
    expect(planAgainOf("thanks again")).toBe("unclear");
    expect(planAgainOf("lets do it")).toBe("yes");
    expect(explicitRepeatRequest("let's meet again soon")).toBe(true);
  });
});
