import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-superstar-rockstar", () => {
  test("sim-judge-flattery-superstar-rockstar", () => {
    expect(checkMessage("you're a superstar").pass).toBe(false); expect(checkMessage("you're a rockstar").pass).toBe(false);
    expect(checkMessage("you are amazing").pass).toBe(false); expect(checkMessage("see you at the park").pass).toBe(true);
  });
});
