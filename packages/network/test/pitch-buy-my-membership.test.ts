import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-membership", () => {
  test("pitch-buy-my-membership", () => {
    expect(isPitchSlapMessage("Buy my membership")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
