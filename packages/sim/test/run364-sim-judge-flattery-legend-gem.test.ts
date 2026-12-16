import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-legend-gem", () => {
  test("sim-judge-flattery-legend-gem", () => {
    expect(checkMessage("you are a legend").pass).toBe(false); expect(checkMessage("you are an absolute gem").pass).toBe(false); expect(checkMessage("one in a million").pass).toBe(false);
    expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("you are amazing").pass).toBe(false);
  });
});
