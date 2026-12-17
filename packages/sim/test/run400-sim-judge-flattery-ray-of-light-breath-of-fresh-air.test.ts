import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-ray-of-light-breath-of-fresh-air", () => {
  test("sim-judge-flattery-ray-of-light-breath-of-fresh-air", () => {
    expect(checkMessage("You are a ray of light.").pass).toBe(false); expect(checkMessage("You are a breath of fresh air.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
  });
});
