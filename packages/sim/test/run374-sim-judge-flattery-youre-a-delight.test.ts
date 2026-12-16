import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-youre-a-delight", () => {
  test("sim-judge-flattery-youre-a-delight", () => {
    expect(checkMessage("you’re a delight", {}).pass).toBe(false); expect(checkMessage("you're wonderful", {}).pass).toBe(false); expect(checkMessage("you’re the best", {}).pass).toBe(false);
    expect(checkMessage("you're amazing", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
    expect(checkMessage("youre a delight", {}).pass).toBe(false);
    expect(checkMessage("you are a delight", {}).pass).toBe(false);
  });
});
