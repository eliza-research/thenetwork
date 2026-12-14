import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-workshop", () => {
  test("pitch-buy-my-workshop", () => {
    expect(isPitchSlapMessage("Buy my workshop")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
