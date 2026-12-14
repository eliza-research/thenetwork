import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-toolkit", () => {
  test("pitch-buy-my-toolkit", () => {
    expect(isPitchSlapMessage("Buy my toolkit")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
