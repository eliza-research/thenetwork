import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-gift-to-the-world-pure-sunshine", () => {
  test("sim-judge-flattery-gift-to-the-world-pure-sunshine", () => {
    expect(checkMessage("You are a gift to the world.").pass).toBe(false); expect(checkMessage("You are pure sunshine.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
    expect(checkMessage("today is pure sunshine").pass).toBe(true); expect(checkMessage("a gift to the world of coffee").pass).toBe(true);
  });
});
