import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-ride-along-roll-with", () => {
  test("sim-classify-ride-along-roll-with", () => {
    expect(classifyMessage("ride along with us Saturday?")).toBe("proposal"); expect(classifyMessage("roll with us saturday Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: ride along with us Saturday?")).toBe("relay");
    expect(classifyMessage("don't ride along with us")).toBe("info"); expect(classifyMessage("don't want to ride along with us")).toBe("info"); expect(classifyMessage("can't wait to roll with us saturday")).toBe("proposal"); expect(classifyMessage("won't ever roll with us saturday")).toBe("info"); expect(classifyMessage("can't really ride along with us")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
