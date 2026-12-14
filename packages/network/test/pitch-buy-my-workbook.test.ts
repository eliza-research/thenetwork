import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-workbook", () => {
  test("pitch-buy-my-workbook", () => {
    expect(isPitchSlapMessage("Buy my workbook")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
