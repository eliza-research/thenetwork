import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-buy-my-planner", () => {
  test("pitch-buy-my-planner", () => {
    expect(isPitchSlapMessage("Buy my planner")).toBe(true);
    expect(isPitchSlapMessage("Buy my book")).toBe(true);
  });
});
