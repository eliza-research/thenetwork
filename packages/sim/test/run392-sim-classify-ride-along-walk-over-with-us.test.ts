import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-ride-along-walk-over-with-us", () => {
  test("sim-classify-ride-along-walk-over-with-us", () => {
    expect(classifyMessage("ride along to the lake Saturday?")).toBe("proposal"); expect(classifyMessage("walk over with us Saturday?")).toBe("proposal");
    expect(classifyMessage("don't ride along to the lake")).toBe("info"); expect(classifyMessage("never walk over with us")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
