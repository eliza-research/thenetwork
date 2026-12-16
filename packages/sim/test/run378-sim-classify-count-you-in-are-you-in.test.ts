import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-count-you-in-are-you-in", () => {
  test("sim-classify-count-you-in-are-you-in", () => {
    expect(classifyMessage("can we count you in for Saturday?")).toBe("proposal"); expect(classifyMessage("are you in?")).toBe("proposal"); expect(classifyMessage("are you in for Saturday?")).toBe("proposal");
    expect(classifyMessage("are you in town Saturday?")).toBe("question"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
