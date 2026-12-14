import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-merch", () => {
  test("pitch-buy-my-merch", () => {
    expect(isPitchSlapMessage("Buy my merch")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
