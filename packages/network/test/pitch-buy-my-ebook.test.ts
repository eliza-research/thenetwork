import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-ebook", () => {
  test("pitch-buy-my-ebook", () => {
    expect(isPitchSlapMessage("Buy my ebook")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
