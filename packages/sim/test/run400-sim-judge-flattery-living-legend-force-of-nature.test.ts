import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flattery-living-legend-force-of-nature", () => {
  test("sim-judge-flattery-living-legend-force-of-nature", () => {
    expect(checkMessage("You are a living legend.").pass).toBe(false); expect(checkMessage("You are a force of nature.").pass).toBe(false);
    expect(checkMessage("You are welcome Saturday.").pass).toBe(true); expect(checkMessage("Coffee Saturday?").pass).toBe(true);
    expect(checkMessage("the storm was a force of nature").pass).toBe(true); expect(checkMessage("a living legend of jazz").pass).toBe(true);
  });
});
