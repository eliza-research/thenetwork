import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-what-afternoon-which-night", () => {
  test("sim-classify-what-afternoon-which-night", () => {
    expect(classifyMessage("what afternoon suits you?")).toBe("scheduling"); expect(classifyMessage("which night works?")).toBe("scheduling"); expect(classifyMessage("what night suits you?")).toBe("scheduling");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
