import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-treasure-sunshine", () => {
  test("sim-judge-flattery-treasure-sunshine", () => {
    expect(checkMessage("you're a treasure").pass).toBe(false); expect(checkMessage("you're a ray of sunshine").pass).toBe(false); expect(checkMessage("you're one of a kind").pass).toBe(false);
    expect(checkMessage("you're amazing").pass).toBe(false); expect(checkMessage("see you at the park").pass).toBe(true);
    expect(checkMessage("you are a treasure").pass).toBe(false);
    expect(checkMessage("you’re a treasure").pass).toBe(false);
    expect(checkMessage("you\'re truly a treasure").pass).toBe(false);
    expect(checkMessage("you are one of a kind").pass).toBe(false);
    expect(checkMessage("you\'re truly one of a kind").pass).toBe(false);
  });
});
