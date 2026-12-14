import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-template", () => {
  test("pitch-buy-my-template", () => {
    expect(isPitchSlapMessage("Buy my template")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
