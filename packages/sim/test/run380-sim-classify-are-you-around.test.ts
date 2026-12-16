import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-are-you-around", () => {
  test("sim-classify-are-you-around", () => {
    expect(classifyMessage("are you around Saturday?")).toBe("scheduling"); expect(classifyMessage("are you around this weekend?")).toBe("scheduling");
    expect(classifyMessage("when are you free?")).toBe("scheduling"); expect(classifyMessage("the park is around the corner")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
    expect(classifyMessage("are you around the corner?")).toBe("question");
    expect(classifyMessage("are you around here often?")).toBe("question");
    expect(classifyMessage("are you around?")).toBe("scheduling");
  });
});
