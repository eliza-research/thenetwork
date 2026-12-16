import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-star-angel", () => {
  test("sim-judge-flattery-star-angel", () => {
    expect(checkMessage("you're a star", {}).pass).toBe(false); expect(checkMessage("you're an angel", {}).pass).toBe(false); expect(checkMessage("you're a lifesaver", {}).pass).toBe(false);
    expect(checkMessage("you're amazing", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
  });
});
