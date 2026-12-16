import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-are-you-busy-free", () => {
  test("sim-classify-are-you-busy-free", () => {
    expect(classifyMessage("are you busy Saturday?")).toBe("scheduling"); expect(classifyMessage("are you free Saturday?")).toBe("scheduling");
    expect(classifyMessage("when are you free?")).toBe("scheduling"); expect(classifyMessage("the park is busy Saturday")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
