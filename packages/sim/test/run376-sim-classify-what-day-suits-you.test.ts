import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-classify-what-day-suits-you", () => {
  test("sim-classify-what-day-suits-you", () => {
    expect(classifyMessage("what day suits you?")).toBe("scheduling"); expect(classifyMessage("when suits you?")).toBe("scheduling"); expect(classifyMessage("are you free on Saturday?")).toBe("scheduling");
    expect(classifyMessage("what time Saturday?")).toBe("scheduling"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
