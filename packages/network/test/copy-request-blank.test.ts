import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";

describe("request copy blank slots", () => {
  test("blank slots fall back, real slots are kept", () => {
    expect(copy.requestConfirm(" ", " ")).toContain("someone nearby, and they could be a good fit. Want me to check if they're up for it soon?");
    expect(copy.requestConfirm("you both like jazz", "Friday")).toContain("and you both like jazz. Want me to check if they're up for it Friday?");
    expect(copy.requestTimes(" ", " ")).toContain("Which works for you: a time that works for you?");
    expect(copy.timesRetry(" ", 1)).toContain("Would another time work instead?");
    expect(copy.timesRetry("Saturday", 1)).toContain("Would Saturday work instead?");
  });
});
