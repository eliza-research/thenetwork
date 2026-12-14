import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-guide", () => {
  test("pitch-buy-my-guide", () => {
    expect(isPitchSlapMessage("Buy my guide")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
