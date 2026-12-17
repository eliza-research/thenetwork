import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-would-saturday-work-sunday-work", () => {
  test("sim-classify-would-saturday-work-sunday-work", () => {
    expect(classifyMessage("would Saturday work?")).toBe("scheduling"); expect(classifyMessage("would Sunday work?")).toBe("scheduling");
    expect(classifyMessage("which day works?")).toBe("scheduling"); expect(classifyMessage("Saturday works for me")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});
