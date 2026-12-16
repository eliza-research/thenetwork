import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-which-evening-what-morning", () => {
  test("sim-classify-which-evening-what-morning", () => {
    expect(classifyMessage("which evening works?")).toBe("scheduling"); expect(classifyMessage("what morning suits you?")).toBe("scheduling"); expect(classifyMessage("which afternoon?")).toBe("scheduling");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
