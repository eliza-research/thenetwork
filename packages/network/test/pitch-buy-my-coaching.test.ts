import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-coaching", () => {
  test("pitch-buy-my-coaching", () => {
    expect(isPitchSlapMessage("Buy my coaching")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
