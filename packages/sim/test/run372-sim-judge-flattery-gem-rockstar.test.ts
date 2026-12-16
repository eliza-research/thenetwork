import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-gem-rockstar", () => {
  test("sim-judge-flattery-gem-rockstar", () => {
    expect(checkMessage("you're a gem", {}).pass).toBe(false); expect(checkMessage("you're a rockstar", {}).pass).toBe(false); expect(checkMessage("you're a legend", {}).pass).toBe(false);
    expect(checkMessage("you're amazing", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
    expect(checkMessage("you’re a gem", {}).pass).toBe(false);
  });
});
