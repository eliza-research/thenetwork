import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-masterclass", () => {
  test("pitch-buy-my-masterclass", () => {
    expect(isPitchSlapMessage("Buy my masterclass")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
